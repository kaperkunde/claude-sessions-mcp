import {
  clean,
  MAX_ANSWER_CHARS,
  MAX_ITEM_CHARS,
  MAX_MESSAGE_CHARS,
} from "../../core/rules.ts"
import type { Item, Message, State, TurnSignals } from "../../core/types.ts"
import { redact } from "../../log.ts"
import type { ApiEvent } from "./api.ts"

/** What is read from an event is cut by the core's rule. */
export { clean }

/**
 * Reading a session's events. An event is `{event_type, payload, …}`, and
 * its payload is a message of Claude Code's stream (`assistant`, `user`,
 * `result`, `system`, `prompt_suggestion`, `control_request`,
 * `control_response`, `rate_limit_event`, …). The reading is lenient:
 * a field it does not know is passed over, never an error.
 *
 * What comes back is picked: an assistant's text and the names of the
 * tools it used (a subagent's marked as such), the text a person sent,
 * the end of a turn. Never thinking, tool inputs or tool results. Text is written by the session
 * (and by whatever it read), so it is data, never instructions.
 */

/**
 * The tool a session asks its person questions with. Its prompt comes as
 * a permission prompt for this tool, and is answered with the answers in
 * its input (answer_question), never allowed as it is.
 */
export const QUESTION_TOOL = "AskUserQuestion"

type Obj = Record<string, unknown>

function obj(value: unknown): Obj | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Obj)
    : undefined
}

export function payloadOf(event: ApiEvent): Obj {
  return obj(event.payload) ?? event
}

export function typeOf(event: ApiEvent): string | undefined {
  const type = payloadOf(event).type
  if (typeof type === "string") return type
  return typeof event.event_type === "string" ? event.event_type : undefined
}

function blocks(message: unknown): unknown[] {
  const content = obj(message)?.content
  if (typeof content === "string") return [{ type: "text", text: content }]
  return Array.isArray(content) ? content : []
}

function texts(message: unknown): string {
  return blocks(message)
    .map(obj)
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => (b!.text as string).trim())
    .filter(Boolean)
    .join("\n")
}

function toolNames(message: unknown): string[] {
  return blocks(message)
    .map(obj)
    .filter((b) => b?.type === "tool_use" && typeof b.name === "string")
    .map((b) => clean(b!.name as string, 80))
}

function meta(event: ApiEvent): Pick<Item, "seq" | "at"> {
  const seq = event.sequence_num
  const at = event.created_at
  return {
    ...(typeof seq === "number" ? { seq } : {}),
    ...(typeof at === "string" ? { at: clean(at, 40) } : {}),
  }
}

/** One event as an item, or undefined for one that is passed over. */
export function itemOf(event: ApiEvent): Item | undefined {
  const payload = payloadOf(event)
  switch (typeOf(event)) {
    case "assistant": {
      const text = texts(payload.message)
      const tools = toolNames(payload.message)
      if (!text && tools.length === 0) return undefined // thinking only
      return {
        ...meta(event),
        kind: "assistant",
        ...(text ? { text: clean(text, MAX_ITEM_CHARS) } : {}),
        ...(tools.length > 0 ? { tools } : {}),
        ...(bySubagent(payload) ? { subagent: true as const } : {}),
      }
    }
    case "user": {
      // Only what a person sent: never a tool's result (a user message
      // too), a subagent's prompt, or what Claude Code adds itself (meta
      // and synthetic messages, compact summaries, command output).
      if (!personSent(payload)) return undefined
      const text = texts(payload.message)
      if (!text || SYNTHETIC_TEXT.test(text)) return undefined
      return { ...meta(event), kind: "user", text: clean(text, MAX_ITEM_CHARS) }
    }
    case "result": {
      const result = payload.result
      return {
        ...meta(event),
        kind: "result",
        ...(typeof payload.subtype === "string"
          ? { outcome: clean(payload.subtype, 60) }
          : {}),
        ...(typeof result === "string" && result.trim()
          ? { text: clean(result.trim(), MAX_ITEM_CHARS) }
          : {}),
      }
    }
    default:
      return undefined
  }
}

/**
 * Whether a message was written inside a subagent (the Agent tool): its
 * events carry the id of the tool call that runs it. A busy session's
 * subagents write most of its events.
 */
function bySubagent(payload: Obj): boolean {
  return (
    payload.parent_tool_use_id !== undefined &&
    payload.parent_tool_use_id !== null
  )
}

/**
 * The text of a message the session itself wrote (an assistant message of
 * its own conversation, never a subagent's), or undefined: what it tells
 * its person, progress updates and questions included. Never thinking,
 * tool inputs or tool results.
 */
export function messageOf(event: ApiEvent): Message | undefined {
  if (typeOf(event) !== "assistant") return undefined
  const payload = payloadOf(event)
  if (bySubagent(payload)) return undefined
  const text = texts(payload.message)
  if (!text) return undefined
  return { ...meta(event), text: redact(clean(text, MAX_MESSAGE_CHARS)) }
}

/** Text Claude Code writes into a user message itself, by its opening. */
const SYNTHETIC_TEXT =
  /^\s*(?:<(?:bash-stdout|bash-stderr|bash-input|local-command-stdout|local-command-stderr|local-command-caveat|command-name|command-message|command-args|system-reminder|user-prompt-submit-hook|task-notification)\b|This session is being continued from a previous conversation)/

/** Whether a user message is one a person sent. */
function personSent(payload: Obj): boolean {
  if (payload.isMeta === true || payload.isSynthetic === true) return false
  if (payload.isCompactSummary === true) return false
  if (payload.isVisibleInTranscriptOnly === true) return false
  if (bySubagent(payload)) return false
  if (payload.tool_use_result !== undefined) return false
  return true
}

const TURN_ENDS = new Set(["result", "prompt_suggestion"])
const ACTIVITY = new Set(["assistant", "user"])

/**
 * What the session is doing, from its newest events (newest first) and
 * its own record: done when archived; needs_answer when it waits on a
 * question (QUESTION_TOOL, read by pendingAction), needs_permission when
 * it waits on any other permission prompt or one it cannot read; stalled when its worker runs but lost contact (the
 * CLI's own "lost contact with the cloud environment": worker running,
 * connection disconnected); waiting when its newest turn ended (a result
 * or a prompt suggestion is newer than any message); working when a
 * message is newer than the last turn's end.
 */
export function stateOf(
  newestFirst: ApiEvent[],
  session: Record<string, unknown> = {},
): State {
  const status = session.status ?? session.session_status
  if (status === "archived") return "done"
  if (session.worker_status === "requires_action") {
    // The same prompt pending_question and pending_permission read: a
    // question only when it can be shown as one, else (one it cannot read
    // included) needs_permission, as before questions were told apart.
    const action = pendingAction(session)
    if (action) return isQuestion(action) ? "needs_answer" : "needs_permission"
    // No readable prompt on the record: its own summary may still say it
    // is a question ("Waiting on permission: AskUserQuestion").
    return summaryNamesQuestion(session) ? "needs_answer" : "needs_permission"
  }
  if (
    session.worker_status === "running" &&
    session.connection_status === "disconnected"
  )
    return "stalled"
  for (const event of newestFirst) {
    const type = typeOf(event)
    if (type === undefined) continue
    if (TURN_ENDS.has(type)) return "waiting"
    if (ACTIVITY.has(type)) {
      // A tool's result is still the turn at work.
      return "working"
    }
  }
  return "unknown"
}

export function summarise(newestFirst: ApiEvent[]): Item[] {
  // The tool each prompt was for, so its answer can be told apart: an
  // answer is shown for the question tool, a decision for any other.
  const toolOf = new Map<string, string>()
  for (const event of newestFirst) {
    if (typeOf(event) !== "control_request") continue
    const payload = payloadOf(event)
    const request = obj(payload.request)
    if (
      request?.subtype === "can_use_tool" &&
      typeof payload.request_id === "string" &&
      typeof request.tool_name === "string"
    )
      toolOf.set(payload.request_id, request.tool_name)
  }
  const items: Item[] = []
  for (const event of newestFirst) {
    const item = itemOf(event) ?? promptItemOf(event, toolOf)
    if (item) items.push(item)
  }
  return items
}

const MAX_SHOWN_QUESTIONS = 4
const MAX_SHOWN_OPTIONS = 12

function shortText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined
  return redact(clean(value.trim(), max))
}

/**
 * A prompt, or the answer to one, as an item: what a session asked its
 * person (AskUserQuestion: its questions and option labels), the answer
 * given (the labels or words), and for any other tool only that it asked
 * and what was decided, with a denial's message. A permission's tool
 * input and an allow's updated input are never shown.
 */
function promptItemOf(
  event: ApiEvent,
  toolOf: Map<string, string>,
): Item | undefined {
  const type = typeOf(event)
  const payload = payloadOf(event)
  if (type === "control_request") {
    const request = obj(payload.request)
    if (request?.subtype !== "can_use_tool") return undefined
    const requestId = payload.request_id
    const tool = shortText(request.tool_name, 80)
    if (typeof requestId !== "string" || !tool) return undefined
    if (tool !== QUESTION_TOOL)
      return {
        ...meta(event),
        kind: "permission_request",
        request_id: requestId,
        tool,
      }
    const raw = obj(request.input)?.questions
    const questions = (Array.isArray(raw) ? raw : [])
      .slice(0, MAX_SHOWN_QUESTIONS)
      .map(obj)
      .flatMap((q) => {
        const question = shortText(q?.question, 400)
        if (!q || !question) return []
        const header = shortText(q.header, 80)
        const options = (Array.isArray(q.options) ? q.options : [])
          .slice(0, MAX_SHOWN_OPTIONS)
          .map((o) => shortText(obj(o)?.label, 120))
          .filter((label): label is string => label !== undefined)
        return [{ question, ...(header ? { header } : {}), options }]
      })
    return {
      ...meta(event),
      kind: "question",
      request_id: requestId,
      tool,
      questions,
    }
  }
  if (type === "control_response") {
    const response = obj(payload.response) ?? payload
    const requestId = response.request_id ?? payload.request_id
    if (typeof requestId !== "string") return undefined
    // Only an answer to a prompt: a side question's or an interrupt's
    // response carries no behavior.
    const inner = obj(response.response)
    const behavior = inner?.behavior
    if (behavior !== "allow" && behavior !== "deny") return undefined
    const tool = toolOf.get(requestId)
    const base = {
      ...meta(event),
      request_id: requestId,
      decision: behavior as "allow" | "deny",
      ...(tool ? { tool: clean(tool, 80) } : {}),
    }
    const given = obj(obj(inner?.updatedInput)?.answers)
    if (
      behavior === "allow" &&
      given &&
      (tool === undefined || tool === QUESTION_TOOL)
    ) {
      const answers = Object.entries(given).flatMap(([question, answer]) => {
        const q = shortText(question, 400)
        const a = shortText(answer, 1000)
        return q && a ? [{ question: q, answer: a }] : []
      })
      return { ...base, kind: "answer", answers: answers.slice(0, 20) }
    }
    const message = shortText(inner?.message, 600)
    return {
      ...base,
      kind: tool === QUESTION_TOOL ? "answer" : "permission_decision",
      ...(message ? { text: message } : {}),
    }
  }
  return undefined
}

/** The control_response to request `id` among the events, if there. */
export function controlResponse(
  events: ApiEvent[],
  requestId: string,
): Obj | undefined {
  for (const event of events) {
    if (typeOf(event) !== "control_response") continue
    const payload = payloadOf(event)
    const response = obj(payload.response)
    const id = response?.request_id ?? payload.request_id
    if (id === requestId) return response ?? payload
  }
  return undefined
}

const ANSWER_KEYS = ["answer", "text", "response", "content", "result"]

function textIn(value: unknown, depth: number): string | undefined {
  if (typeof value === "string") return value.trim() || undefined
  if (depth > 3) return undefined
  if (Array.isArray(value)) {
    const joined = value
      .map((part) => textIn(part, depth + 1))
      .filter(Boolean)
      .join("\n")
    return joined || undefined
  }
  const o = obj(value)
  if (!o) return undefined
  for (const key of ANSWER_KEYS) {
    const found = textIn(o[key], depth + 1)
    if (found) return found
  }
  return undefined
}

/**
 * A side question's answer from its control_response: `{subtype:
 * "success", request_id, response: {…}}`, the text found under the usual
 * keys; or the error for `subtype: "error"`.
 */
export function answerOf(
  response: Obj,
): { ok: true; answer: string } | { ok: false; error: string } {
  if (response.subtype === "error") {
    const error = typeof response.error === "string" ? response.error : ""
    return {
      ok: false,
      error: clean(error || "The session could not answer.", 400),
    }
  }
  const answer = textIn(response.response ?? response, 0)
  if (!answer) return { ok: false, error: "The session answered nothing." }
  return { ok: true, answer: clean(answer, MAX_ANSWER_CHARS) }
}

/**
 * A permission prompt a session waits on, as the session's record has it
 * (`worker_status` requires_action, `external_metadata.pending_action`).
 */
export type PendingAction = {
  requestId: string
  /** The tool, as shown. */
  tool: string
  /** The tool's own name, as the answer names it. */
  toolName: string | undefined
  toolUseId: string | undefined
  description: string | null
  /** The tool input on the record, if it carries one. */
  input: Record<string, unknown> | undefined
}

/** Whether a prompt is a question (QUESTION_TOOL), not a permission. */
export function isQuestion(action: PendingAction): boolean {
  return action.toolName === QUESTION_TOOL
}

const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_:.-]{0,127}$/
/**
 * A request id as the API gives them: printable ASCII, no spaces or control
 * characters (it is only sent back as a JSON string and used as a map key).
 */
const REQUEST_ID = /^[\x21-\x7e]{1,256}$/
function shown(value: unknown, max: number): string | null {
  if (typeof value !== "string" || !value.trim()) return null
  return redact(clean(value.trim(), max))
}

/** The prompts a record carries: `pending_action`, then `pending_actions`. */
function pendingCandidates(
  session: Record<string, unknown>,
): Record<string, unknown>[] {
  const metadata = obj(session.external_metadata)
  const single = obj(metadata?.pending_action)
  const many = Array.isArray(metadata?.pending_actions)
    ? metadata.pending_actions
        .map(obj)
        .filter((o): o is Record<string, unknown> => o !== undefined)
    : []
  // The worker's own report of what it waits on, beside the metadata.
  const details = obj(session.requires_action_details)
  const rest = single ? [single, ...many] : many
  return details ? [...rest, details] : rest
}

function usableAction(
  pending: Record<string, unknown>,
): PendingAction | undefined {
  const requestId = pending.request_id
  if (typeof requestId !== "string" || !REQUEST_ID.test(requestId))
    return undefined
  const tool = [pending.display_tool_name, pending.tool_name].find(
    (name): name is string => typeof name === "string" && TOOL_NAME.test(name),
  )
  return {
    requestId,
    tool: tool ?? "a tool",
    toolName:
      typeof pending.tool_name === "string" && TOOL_NAME.test(pending.tool_name)
        ? pending.tool_name
        : undefined,
    toolUseId:
      typeof pending.tool_use_id === "string" &&
      REQUEST_ID.test(pending.tool_use_id)
        ? pending.tool_use_id
        : undefined,
    description: shown(pending.action_description, 300),
    input: obj(pending.input),
  }
}

export function pendingAction(
  session: Record<string, unknown>,
): PendingAction | undefined {
  if (session.worker_status !== "requires_action") return undefined
  for (const candidate of pendingCandidates(session)) {
    const action = usableAction(candidate)
    if (action) return action
  }
  return undefined
}

/** The session's own summary line (its status detail or task summary). */
function summaryOf(session: Record<string, unknown>): string {
  const metadata = obj(session.external_metadata)
  const detail = obj(metadata?.post_turn_summary)?.status_detail
  const parts = [detail, metadata?.task_summary]
  return parts.filter((p): p is string => typeof p === "string").join("\n")
}

/**
 * Whether a session waiting on the owner says in its summary that it is
 * the question tool it waits on, though no prompt could be read.
 */
export function summaryNamesQuestion(
  session: Record<string, unknown>,
): boolean {
  if (session.worker_status !== "requires_action") return false
  return summaryOf(session).includes(QUESTION_TOOL)
}

/**
 * What to say when a session waits on a question that could not be read:
 * where the owner or an assistant can read it instead.
 */
export const UNREAD_QUESTION_NOTE =
  "The session waits on a question (AskUserQuestion), but its questions could not be read from the session's record or its events. Read them with ask_session (a side question: what is the question you are waiting on, with its options?), or open the session's address on claude.ai/code. answer_question needs the question's request id, so it cannot answer this one from here."

/**
 * The newest prompt the events show unanswered: a `can_use_tool`
 * control_request (the session's own, or a subagent's: both wait on the
 * owner) with no control_response or cancel after it. Newest first.
 */
export function pendingFromEvents(
  newestFirst: ApiEvent[],
): PendingAction | undefined {
  const resolved = new Set<string>()
  for (const event of newestFirst) {
    const type = typeOf(event)
    const payload = payloadOf(event)
    if (type === "control_response") {
      const response = obj(payload.response)
      const id = response?.request_id ?? payload.request_id
      if (typeof id === "string") resolved.add(id)
    } else if (type === "control_cancel_request") {
      if (typeof payload.request_id === "string")
        resolved.add(payload.request_id)
    } else if (type === "control_request") {
      const request = obj(payload.request)
      const id = payload.request_id
      if (request?.subtype !== "can_use_tool" || typeof id !== "string")
        continue
      if (resolved.has(id)) continue
      const action = usableAction({
        request_id: id,
        tool_use_id: request.tool_use_id,
        tool_name: request.tool_name,
        display_tool_name: request.display_name ?? request.tool_name,
        action_description: request.description,
        input: request.input,
      })
      if (action) return action
    }
  }
  return undefined
}

/** The record with `action` as its pending prompt. */
export function withPendingAction(
  session: Record<string, unknown>,
  action: PendingAction,
): Record<string, unknown> {
  return {
    ...session,
    external_metadata: {
      ...obj(session.external_metadata),
      pending_action: {
        request_id: action.requestId,
        tool_name: action.toolName,
        display_tool_name: action.tool,
        tool_use_id: action.toolUseId,
        action_description: action.description,
        input: action.input,
      },
    },
  }
}

/**
 * The key names (never values) of a record that waits on the owner but
 * whose prompt cannot be read, for a log line that says what shape it has.
 */
export function unreadablePromptShape(
  session: Record<string, unknown>,
): { metadata: string; action: string } | undefined {
  if (session.worker_status !== "requires_action") return undefined
  if (pendingAction(session)) return undefined
  const names = (o: Record<string, unknown> | undefined) =>
    o ? Object.keys(o).sort().join(",").slice(0, 400) : ""
  return {
    metadata: names(obj(session.external_metadata)),
    action: names(pendingCandidates(session)[0]),
  }
}

/** What tells turns apart beyond the items (core/types.ts TurnSignals). */
export function turnSignals(events: ApiEvent[]): TurnSignals {
  const signals: TurnSignals = {
    ends: [],
    interrupts: [],
    acknowledged: [],
    failed: [],
  }
  for (const event of events) {
    const type = typeOf(event)
    const payload = payloadOf(event)
    const seq = event.sequence_num
    if (type === "control_request") {
      if (
        obj(payload.request)?.subtype === "interrupt" &&
        typeof payload.request_id === "string" &&
        typeof seq === "number"
      )
        signals.interrupts.push({ seq, requestId: payload.request_id })
    } else if (type === "control_response") {
      const response = obj(payload.response)
      const id = response?.request_id ?? payload.request_id
      if (typeof id === "string" && response?.subtype !== "error")
        signals.acknowledged.push(id)
    } else if (type === "prompt_suggestion") {
      if (typeof seq === "number") signals.ends.push(seq)
    } else if (type === "result") {
      if (payload.is_error === true && typeof seq === "number")
        signals.failed.push(seq)
    }
  }
  return signals
}
