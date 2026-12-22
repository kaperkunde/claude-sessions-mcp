import type { SessionBackend } from "../core/backend.ts"
import { promptViews } from "../core/rules.ts"
import type { Item } from "../core/types.ts"
import { redact } from "../log.ts"
import { camel, EXTENSION_URI } from "./extension.ts"
import type { Reading, Turn } from "./turns.ts"
import type { Message, Part, Task, TaskState, TaskStatus } from "./wire.ts"

/** A turn as an A2A task: what it is, said only on evidence. */

/** A cut of this door's own (turns.ts) is named by the number before it. */
export const taskId = (session: string, start: number) =>
  `${session}:${Math.floor(start)}`

export function parseTaskId(
  value: string,
): { session: string; start: number } | undefined {
  const match = /^(.+):([0-9]{1,15})$/.exec(value)
  return match ? { session: match[1]!, start: Number(match[2]) } : undefined
}

export function timestamp(at: string | null | undefined): string | undefined {
  const ms = at ? Date.parse(at) : NaN
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
}

export function agentMessage(
  task: { id: string; contextId: string },
  key: string,
  parts: Part[],
): Message {
  return {
    messageId: `${task.id}:${key}`,
    role: "ROLE_AGENT",
    contextId: task.contextId,
    taskId: task.id,
    parts,
  }
}

export function status(
  state: TaskState,
  message?: Message,
  at?: string,
): TaskStatus {
  return {
    state,
    ...(message ? { message } : {}),
    ...(at ? { timestamp: at } : {}),
  }
}

/** The extension's data as a part. */
export const dataPart = (data: unknown): Part => ({
  data,
  mediaType: "application/json",
  metadata: { [EXTENSION_URI]: true },
})

function history(
  turn: Turn,
  reading: Reading,
  task: { id: string; contextId: string },
): Message[] {
  const full = new Map(reading.status.messages.map((m) => [m.seq, m.text]))
  return turn.items.flatMap((item) => {
    if (item.kind !== "user" && item.kind !== "assistant") return []
    if (item.subagent || !item.text) return []
    const text =
      item.kind === "assistant" ? (full.get(item.seq) ?? item.text) : item.text
    const shown = redact(text)
    return [
      {
        messageId: `${task.id}:${item.seq}`,
        role: item.kind === "user" ? "ROLE_USER" : "ROLE_AGENT",
        contextId: task.contextId,
        taskId: task.id,
        parts: [{ text: shown }],
      } satisfies Message,
    ]
  })
}

/** The turn's answer: its result's text, whole where the last message is it. */
function resultText(
  result: Item,
  messages: Message[] | undefined,
): string | undefined {
  const text = result.text && redact(result.text)
  if (!text?.endsWith("…")) return text
  const last = messages?.filter((m) => m.role === "ROLE_AGENT").at(-1)
  const whole = last?.parts[0]?.text
  return whole?.startsWith(text.slice(0, -1)) ? whole : text
}

const PROMPT_HELP = {
  permission:
    'To answer, send a message to this task with a data part: {"requestId", "decision": "allow" or "deny", "expectedInput" (to allow: the input above, exactly), "message" (with deny, optional)}.',
  question:
    'To answer, send a message to this task with a data part: {"requestId", "answers": [{"question", "choices" or "text"}]}, or {"requestId", "decline": "why"}.',
}

/** What the session asks its person, as the message of input-required. */
async function promptMessage(
  backend: SessionBackend,
  session: string,
  reading: Reading,
  task: { id: string; contextId: string },
): Promise<Message> {
  const { waiting } = reading.status
  const views = await promptViews(backend, session, waiting)
  const permission = views.pending_permission
  if (permission) {
    const input = permission.input
      ? `Input: ${permission.input}. ${PROMPT_HELP.permission}`
      : `${permission.input_withheld} It cannot be allowed from here, only denied. ${PROMPT_HELP.permission}`
    return agentMessage(task, `prompt:${permission.request_id}`, [
      {
        text: `The session asks permission to use ${permission.tool}${permission.description ? `: ${permission.description}` : ""}. ${input}`,
      },
      dataPart({
        kind: "permission",
        requestId: permission.request_id,
        permission: camel(permission),
      }),
    ])
  }
  const question = views.pending_question
  if (question) {
    const asked = question.input_withheld
      ? `${question.input_withheld} They cannot be answered from here, only declined.`
      : question.questions
          .map((q) => {
            const options = q.options.map((o) => o.label).join(", ")
            return options ? `${q.question} (${options})` : q.question
          })
          .join(" ")
    return agentMessage(task, `prompt:${question.request_id}`, [
      { text: `The session asks: ${asked} ${PROMPT_HELP.question}` },
      dataPart({
        kind: "question",
        requestId: question.request_id,
        question: camel(question),
      }),
    ])
  }
  return agentMessage(task, "prompt", [
    {
      text:
        views.pending_note ??
        "The session waits on a prompt that cannot be read here: answer it in the coding agent's own app.",
    },
  ])
}

const NOTES: Partial<Record<string, string>> = {
  stalled:
    "The session lost contact with its environment: nothing moves until it is back.",
  done: "The session was archived before this turn's end was seen.",
  unknown: "What the session is doing cannot be told.",
}

export type Built = {
  backend: SessionBackend
  /** The prompts answered from here, by `session\nrequestId`. */
  answered: Set<string>
  /**
   * The stand-in context a session's client was given before the session
   * was there, by session: its tasks keep it, until a restart.
   */
  contexts: Map<string, string>
}

/** The session's turns that are tasks: the ended ones, and the one under way. */
export function turnsOf(reading: Reading): Turn[] {
  const { ended, open } = reading
  const waits =
    reading.status.state === "needs_permission" ||
    reading.status.state === "needs_answer"
  return open && (open.items.length > 0 || waits) ? [...ended, open] : ended
}

export async function taskOf(
  built: Built,
  session: string,
  turn: Turn,
  reading: Reading,
): Promise<Task> {
  const id = taskId(session, turn.start)
  const base = { id, contextId: built.contexts.get(session) ?? session }
  const messages = history(turn, reading, base)
  const { end } = turn
  let state: TaskState
  let message: Message | undefined
  let at: string | undefined
  if (end) {
    const success = end.result !== undefined && !end.failed
    state = end.interrupted
      ? success
        ? "TASK_STATE_COMPLETED"
        : "TASK_STATE_CANCELED"
      : end.failed
        ? "TASK_STATE_FAILED"
        : "TASK_STATE_COMPLETED"
    if (end.failed && !end.interrupted && end.result)
      message = agentMessage(base, "status", [
        { text: `The turn failed: ${end.result.outcome ?? "error"}.` },
      ])
    at = timestamp(end.at)
  } else {
    const now = reading.status.state
    const prompt = reading.status.waiting.prompt
    at = timestamp(turn.items.at(-1)?.at ?? reading.status.lastEventAt)
    if (now === "needs_permission" || now === "needs_answer") {
      // A record may show a prompt for a moment after it was answered.
      if (prompt && built.answered.has(`${session}\n${prompt.requestId}`))
        state = "TASK_STATE_WORKING"
      else {
        state = "TASK_STATE_INPUT_REQUIRED"
        message = await promptMessage(built.backend, session, reading, base)
      }
    } else if (now === "working" || now === "stalled")
      state = "TASK_STATE_WORKING"
    else if (
      now === "waiting" &&
      !turn.items.some((item) => item.kind === "assistant")
    )
      // The session still shows the last turn's end: not taken up yet.
      state = "TASK_STATE_SUBMITTED"
    else state = "TASK_STATE_UNSPECIFIED"
    const note = NOTES[now]
    if (note) message = agentMessage(base, "status", [{ text: note }])
  }
  const answer = end?.result && resultText(end.result, messages)
  return {
    ...base,
    status: status(state, message, at),
    history: messages,
    artifacts: answer
      ? [
          {
            artifactId: `${id}:result`,
            name: "result",
            parts: [{ text: answer }],
          },
        ]
      : [],
    ...(end
      ? {}
      : {
          metadata: {
            [EXTENSION_URI]: { sessionState: reading.status.state },
          },
        }),
  }
}

/** The task with at most `historyLength` of its history, none with 0. */
export function trimmed(
  task: Task,
  historyLength: number | undefined,
  includeArtifacts = true,
): Task {
  const { history, artifacts, ...rest } = task
  const kept =
    historyLength === undefined
      ? history
      : historyLength > 0
        ? history?.slice(-historyLength)
        : undefined
  return {
    ...rest,
    ...(kept ? { history: kept } : {}),
    ...(includeArtifacts && artifacts ? { artifacts } : {}),
  }
}
