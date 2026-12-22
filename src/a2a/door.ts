import {
  AnswerRefusal,
  answerPermission,
  answerQuestion,
  type AnswerProblem,
} from "../core/answer.ts"
import type { SessionBackend } from "../core/backend.ts"
import { Refusal, SignedOut } from "../core/errors.ts"
import { listSessions } from "../core/list.ts"
import { clean, MAX_ITEM_CHARS } from "../core/rules.ts"
import { GITHUB_REPO, startSpec } from "../core/start.ts"
import type { Logger } from "../log.ts"
import { agentCard, type Agent } from "./card.ts"
import {
  a2aError,
  invalidParams,
  invalidRequest,
  isMissing,
  methodNotFound,
  parse,
  parseError,
  rpcError,
  signedOutText,
} from "./errors.ts"
import {
  camel,
  EXTENSION_URI,
  extensionMethods,
  MessageParams,
  PermissionAnswerData,
  QuestionAnswerData,
} from "./extension.ts"
import {
  heldTask,
  HeldTasks,
  NEW_CONTEXT,
  presentAs,
  type Held,
} from "./held.ts"
import { ends, Feeds } from "./stream.ts"
import {
  agentMessage,
  parseTaskId,
  status,
  taskId,
  taskOf,
  trimmed,
  turnsOf,
  type Built,
} from "./tasks.ts"
import { TurnReader, type Reading } from "./turns.ts"
import {
  GetTaskParams,
  ListTasksParams,
  PROTOCOL_VERSION,
  RpcRequest,
  SendParams,
  TaskIdParams,
  TERMINAL,
  type Message,
  type StreamEvent,
  type Task,
} from "./wire.ts"

/**
 * The A2A door: A2A 1.0's JSON-RPC binding over a SessionBackend. A context
 * is a session and a task one turn of it (turns.ts). It takes a request's
 * body and headers and answers a web Response; who may call it is the
 * server's check, not its own. It knows nothing of any backend's service or
 * of how one signs in.
 */

export type DoorOptions = {
  backend: SessionBackend
  /** The prompts answered so far: one set for every door. */
  answered: Set<string>
  agent: Agent
  logger: Logger
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export type DoorRequest = {
  body: string
  /** The A2A-Version header, or the request parameter of that name. */
  version: string | undefined
  /** The A2A-Extensions header. */
  extensions?: string
  /** Aborted when the caller has gone. */
  signal?: AbortSignal
}

export const POLL_MS = 3000
/** The longest a blocking SendMessage waits for its turn to end. */
export const MAX_WAIT_MS = 60 * 60 * 1000
/** A stream is closed after this long; the client subscribes again. */
export const MAX_STREAM_MS = 30 * 60 * 1000
/** Sessions one page of tasks reads when no context is named. */
export const LIST_SESSIONS_READ = 10
const MAX_TEXT_CHARS = 20000
/** Finished tasks and starts remembered, in memory. */
const MAX_REMEMBERED = 500

/** Why an answer was refused, in this door's words. */
const REFUSALS: Record<AnswerProblem, (detail: string) => string> = {
  answered: () =>
    "That prompt was already answered, or is being answered now; a prompt is answered once. Get the task again.",
  gone: () =>
    "The session no longer waits on that prompt (it was answered, withdrawn or replaced). Get the task again.",
  is_question: () =>
    "That prompt is a question: answer it with answers or decline.",
  is_permission: () =>
    "That prompt asks a permission: answer it with decision.",
  withheld: (why) => `${why} It cannot be allowed or answered from here.`,
  no_expected_input: () =>
    "To allow, give expectedInput: the input exactly as the task's status message shows it.",
  input_mismatch: () =>
    "expectedInput is not the input the session would run with: get the task again and show the owner its input.",
  both: () => "Either answer or decline: with decline, leave answers empty.",
  empty_decline: () => "decline says what to tell the session.",
  answers: (why) => why,
}

const EXPECTS_DATA =
  "This task waits on a prompt, which is answered with a data part as its status message says. To send the session a message instead, leave taskId out and give contextId."

const ASK_REPO =
  "Which GitHub repository should this work in? Reply with owner/name, or owner/name@branch."

const SIGNED_OUT_NEXT = "Then send the request again as a message to this task."

type Sent = { task: Task } | { message: Message }

export function createA2aDoor(options: DoorOptions) {
  const { backend, logger } = options
  const now = options.now ?? Date.now
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms).unref()))
  const reader = new TurnReader(backend)
  const held = new HeldTasks()
  const built: Built = {
    backend,
    answered: options.answered,
    contexts: new Map(),
  }
  const methods = extensionMethods(backend)
  const feeds = new Feeds({ read: getTask, sleep, pollMs: POLL_MS })
  const isoNow = () => new Date(now()).toISOString()

  /** A finished task never changes, so it can be said while signed out. */
  const finished = new Map<string, Task>()
  /** The starts by their message's id, so a retry starts no second one. */
  const starts = new Map<string, Promise<Task>>()

  function remember<T>(map: Map<string, T>, key: string, value: T) {
    map.set(key, value)
    if (map.size > MAX_REMEMBERED) map.delete(map.keys().next().value!)
  }

  function once(messageId: string, begin: () => Promise<Task>): Promise<Task> {
    const known = starts.get(messageId)
    if (known) return known.then((task) => getTask(task.id))
    const made = begin()
    remember(starts, messageId, made)
    made.catch(() => starts.delete(messageId))
    return made
  }

  /** The session named by a context. */
  function sessionOf(contextId: string): string {
    const became = held.ofContext(contextId)?.became
    if (became) return parseTaskId(became)!.session
    try {
      return backend.sessionId(contextId)
    } catch (error) {
      if (error instanceof Refusal)
        throw invalidParams(`Unknown contextId. ${error.message}`)
      throw error
    }
  }

  /** The turn a task id names, as it is now. */
  async function turnTask(
    id: string,
  ): Promise<{ task: Task; session: string; reading: Reading }> {
    const parsed = parseTaskId(id)
    if (!parsed) throw a2aError("TASK_NOT_FOUND")
    let session: string
    let reading: Reading
    try {
      session = backend.sessionId(parsed.session)
      reading = await reader.read(session, parsed.start)
    } catch (error) {
      if (!(error instanceof SignedOut) && isMissing(error))
        throw a2aError("TASK_NOT_FOUND")
      throw error
    }
    let turn = turnsOf(reading).find((t) => t.start === parsed.start)
    // A new session whose first turn has nothing to show yet.
    if (!turn && parsed.start === 0 && reading.complete)
      if (reading.ended.length === 0) turn = reading.open
    if (!turn) throw a2aError("TASK_NOT_FOUND")
    const task = await taskOf(built, session, turn, reading)
    if (!turn.end && turn.items.length === 0)
      if (task.status.state === "TASK_STATE_UNSPECIFIED")
        task.status = { state: "TASK_STATE_SUBMITTED" }
    if (TERMINAL.has(task.status.state)) remember(finished, id, task)
    return { task, session, reading }
  }

  /** A task that waits for the service to be signed in. */
  function signInTask(task: Task, error: SignedOut): Task {
    return {
      ...task,
      status: status(
        "TASK_STATE_AUTH_REQUIRED",
        agentMessage(task, "sign-in", [{ text: signedOutText(error.link) }]),
        isoNow(),
      ),
    }
  }

  async function getTask(id: string): Promise<Task> {
    const waiting = held.get(id)
    if (waiting)
      return waiting.became
        ? presentAs(await getTask(waiting.became), waiting)
        : heldTask(waiting)
    try {
      return (await turnTask(id)).task
    } catch (error) {
      const parsed = parseTaskId(id)
      if (!(error instanceof SignedOut) || !parsed) throw error
      const contextId = sessionOf(parsed.session)
      const known = finished.get(id)
      if (known) return known
      const unknown = status("TASK_STATE_UNSPECIFIED")
      return signInTask({ id, contextId, status: unknown }, error)
    }
  }

  function signInNote(error: SignedOut): Message["parts"] {
    return [{ text: `${signedOutText(error.link)} ${SIGNED_OUT_NEXT}` }]
  }

  /** Starts a session: for a new message, or for a task that was waiting. */
  async function start(
    text: string,
    params: MessageParams & { repo: string },
    waiting: Held | undefined,
  ): Promise<Task> {
    const spec = startSpec({ ...params, task: text })
    let started
    try {
      started = await backend.start(spec)
    } catch (error) {
      if (!(error instanceof SignedOut)) throw error
      const task =
        waiting ??
        held.add({
          waits: "sign_in",
          params,
          text,
          note: [],
          at: isoNow(),
        })
      Object.assign(task, {
        waits: "sign_in",
        params,
        note: signInNote(error),
        at: isoNow(),
      })
      return heldTask(task)
    }
    const info = { [EXTENSION_URI]: { start: camel(started) } }
    const session = started.sessionId
    if (session === null) {
      const task =
        waiting ??
        held.add({ waits: "session", params, text, note: [], at: isoNow() })
      Object.assign(task, {
        waits: "session",
        note: [
          {
            text: `The session was started but has not shown yet. ${started.note ?? "It appears in sessions/list shortly."}`,
          },
        ],
      })
      return { ...heldTask(task), metadata: info }
    }
    const id = taskId(session, 0)
    let task: Task
    try {
      task = await getTask(id)
    } catch {
      // Started, but not readable yet: never a reason to start it again.
      task = {
        id,
        contextId: session,
        status: status("TASK_STATE_SUBMITTED", undefined, isoNow()),
        history: [],
        artifacts: [],
      }
    }
    task.metadata = { ...task.metadata, ...info }
    if (!waiting) return task
    waiting.became = id
    if (waiting.contextId !== session)
      remember(built.contexts, session, waiting.contextId)
    task.contextId = waiting.contextId
    return { ...presentAs(task, waiting), metadata: task.metadata }
  }

  /**
   * Sends a message into a session and finds the turn that took it: by the
   * message's own event where there is one, else the turn under way.
   */
  async function deliver(
    session: string,
    text: string,
    params: MessageParams,
    messageId: string,
  ): Promise<Sent> {
    let before: Reading
    try {
      before = await reader.read(session)
    } catch (error) {
      if (!(error instanceof SignedOut) && isMissing(error))
        throw invalidParams("Unknown contextId: there is no such session.")
      throw error
    }
    if (params.interruptFirst) await backend.interrupt(session)
    await backend.send(session, text, params.priority)
    const note = (said: string): Sent => ({
      message: {
        messageId: `${messageId}:sent`,
        contextId: built.contexts.get(session) ?? session,
        role: "ROLE_AGENT",
        parts: [{ text: said }],
      },
    })
    try {
      const after = await reader.read(session)
      const shown = clean(text.trim(), MAX_ITEM_CHARS)
      const turns = turnsOf(after)
      const took =
        turns.find((turn) =>
          turn.items.some(
            (item) =>
              item.kind === "user" &&
              item.seq! > before.newest &&
              item.text === shown,
          ),
        ) ?? (after.open ? turns.find((turn) => !turn.end) : undefined)
      if (!took)
        return note(
          "Sent. Which turn took it could not be told, so there is no task to follow: read sessions/status.",
        )
      return { task: await taskOf(built, session, took, after) }
    } catch (error) {
      // It went in: a failure to read after is not a failure to send.
      logger.warn("a2a_read_after_send_failed", {
        error: error instanceof Error ? error.name : "error",
      })
      return note("Sent, but the session could not be read back.")
    }
  }

  /** Delivers, or holds the request while the service is signed out. */
  async function deliverOrHold(
    session: string,
    text: string,
    params: MessageParams,
    messageId: string,
  ): Promise<Sent> {
    try {
      return await deliver(session, text, params, messageId)
    } catch (error) {
      if (!(error instanceof SignedOut)) throw error
      return {
        task: heldTask(
          held.add(
            {
              waits: "sign_in",
              session,
              params,
              text,
              note: signInNote(error),
              at: isoNow(),
            },
            session,
          ),
        ),
      }
    }
  }

  /** Answers the prompt a task waits on. */
  async function answer(session: string, data: unknown): Promise<void> {
    const answering = { backend, answered: options.answered }
    try {
      if (data && typeof data === "object" && "decision" in data)
        await answerPermission(
          answering,
          session,
          parse(PermissionAnswerData, data),
        )
      else
        await answerQuestion(
          answering,
          session,
          parse(QuestionAnswerData, data),
        )
    } catch (error) {
      if (error instanceof AnswerRefusal)
        throw invalidParams(REFUSALS[error.problem](error.detail ?? ""))
      throw error
    }
  }

  type Given = {
    text: string
    data: unknown
    params: MessageParams
    messageId: string
    contextId: string | undefined
  }

  /** A message to a task that waits to become a turn. */
  async function toHeld(task: Held, given: Given): Promise<Sent> {
    if (task.canceled || task.waits === "session")
      throw a2aError(
        "UNSUPPORTED_OPERATION",
        task.canceled
          ? "The task is canceled and takes no more messages."
          : "The session has not shown yet: find it with sessions/list and use its contextId.",
      )
    if (task.busy)
      throw a2aError("UNSUPPORTED_OPERATION", "The task is being started now.")
    if (given.data !== undefined)
      throw invalidParams("This task waits for text, not data.")
    task.busy = true
    try {
      const params = { ...task.params, ...given.params }
      if (task.waits === "repo") {
        const [repo, branch] = given.text.trim().split("@")
        const named =
          given.params.repo !== undefined
            ? params
            : repo && GITHUB_REPO.test(repo)
              ? { ...params, repo, ...(branch ? { branch } : {}) }
              : undefined
        if (!named?.repo) {
          task.note = [{ text: `That is not a repository. ${ASK_REPO}` }]
          return { task: heldTask(task) }
        }
        return {
          task: await start(task.text, { ...named, repo: named.repo }, task),
        }
      }
      const text = given.text.trim() ? given.text : task.text
      if (!task.session) {
        const { repo } = params
        return { task: await start(text, { ...params, repo: repo! }, task) }
      }
      try {
        const sent = await deliver(task.session, text, params, given.messageId)
        if (!("task" in sent)) return sent
        task.became = sent.task.id
        return { task: presentAs(sent.task, task) }
      } catch (error) {
        if (!(error instanceof SignedOut)) throw error
        task.note = signInNote(error)
        return { task: heldTask(task) }
      }
    } finally {
      task.busy = false
    }
  }

  /** A message that names a task. */
  async function toTask(id: string, given: Given): Promise<Sent> {
    const waiting = held.get(id)
    const context = given.contextId
    if (waiting) {
      if (context !== undefined && context !== waiting.contextId)
        throw invalidParams("contextId is not that of the task.")
      if (!waiting.became) return toHeld(waiting, given)
      const sent = await toTask(waiting.became, {
        ...given,
        contextId: undefined,
      })
      return "task" in sent && sent.task.id === waiting.became
        ? { task: presentAs(sent.task, waiting) }
        : sent
    }
    let found
    try {
      found = await turnTask(id)
    } catch (error) {
      const parsed = parseTaskId(id)
      if (!(error instanceof SignedOut) || !parsed) throw error
      return deliverOrHold(
        sessionOf(parsed.session),
        given.text,
        given.params,
        given.messageId,
      )
    }
    const { task, session } = found
    if (context !== undefined && sessionOf(context) !== session)
      throw invalidParams("contextId is not that of the task.")
    if (TERMINAL.has(task.status.state))
      throw a2aError(
        "UNSUPPORTED_OPERATION",
        "The task has ended and takes no more messages: send one with its contextId instead.",
      )
    if (task.status.state === "TASK_STATE_INPUT_REQUIRED") {
      if (given.data === undefined) throw invalidParams(EXPECTS_DATA)
      await answer(session, given.data)
      return { task: (await turnTask(id)).task }
    }
    if (given.data !== undefined)
      throw invalidParams(
        "The task waits on no prompt: there is nothing to answer.",
      )
    if (given.params.interruptFirst)
      throw invalidParams(
        "interruptFirst would cancel this very task: use CancelTask, then send with the contextId.",
      )
    return deliverOrHold(session, given.text, given.params, given.messageId)
  }

  /** What a message holds, checked. */
  function read({ message, metadata }: SendParams): Given {
    const texts: string[] = []
    const datas: unknown[] = []
    for (const part of message.parts) {
      if (part.text !== undefined) texts.push(part.text)
      else if (part.data !== undefined) datas.push(part.data)
      else
        throw a2aError(
          "CONTENT_TYPE_NOT_SUPPORTED",
          "Text and data parts only.",
        )
    }
    const text = texts.join("\n")
    if (datas.length > 1 || (datas.length === 1 && text.trim()))
      throw invalidParams(
        "A message holds text, or one data part that answers a prompt.",
      )
    if (datas.length === 0 && !text.trim())
      throw invalidParams("The message has no text.")
    if (text.length > MAX_TEXT_CHARS)
      throw invalidParams(`A message is at most ${MAX_TEXT_CHARS} characters.`)
    const params = parse(
      MessageParams,
      message.metadata?.[EXTENSION_URI] ?? metadata?.[EXTENSION_URI],
    )
    return {
      text,
      data: datas[0],
      params,
      messageId: message.messageId,
      contextId: message.contextId,
    }
  }

  async function send(params: SendParams): Promise<Sent> {
    if (params.configuration?.taskPushNotificationConfig !== undefined)
      throw a2aError("PUSH_NOTIFICATION_NOT_SUPPORTED")
    const given = read(params)
    if (params.message.taskId !== undefined)
      return toTask(params.message.taskId, given)
    if (given.data !== undefined)
      throw invalidParams("An answer names the task it answers: give taskId.")
    const { contextId } = given
    if (contextId?.startsWith(NEW_CONTEXT)) {
      const waiting = held.ofContext(contextId)
      if (!waiting) throw invalidParams("Unknown contextId.")
      if (!waiting.became) return toHeld(waiting, given)
    }
    if (contextId !== undefined)
      return deliverOrHold(
        sessionOf(contextId),
        given.text,
        given.params,
        given.messageId,
      )
    const { repo } = given.params
    if (repo === undefined)
      return {
        task: heldTask(
          held.add({
            waits: "repo",
            params: given.params,
            text: given.text,
            note: [{ text: ASK_REPO }],
            at: isoNow(),
          }),
        ),
      }
    return {
      task: await once(given.messageId, () =>
        start(given.text, { ...given.params, repo }, undefined),
      ),
    }
  }

  /** Waits until a task ends or needs its client, as a blocking send does. */
  async function settled(task: Task, signal?: AbortSignal): Promise<Task> {
    const deadline = now() + MAX_WAIT_MS
    let latest = task
    while (
      (latest.status.state === "TASK_STATE_WORKING" ||
        latest.status.state === "TASK_STATE_SUBMITTED") &&
      !(held.get(latest.id)?.waits === "session") &&
      now() < deadline &&
      !signal?.aborted
    ) {
      await sleep(POLL_MS)
      try {
        const next = await getTask(latest.id)
        latest = {
          ...next,
          ...(task.metadata
            ? { metadata: { ...task.metadata, ...next.metadata } }
            : {}),
        }
      } catch (error) {
        logger.warn("a2a_wait_read_failed", {
          error: error instanceof Error ? error.name : "error",
        })
        break
      }
    }
    return latest
  }

  async function cancel(id: string): Promise<Task> {
    const waiting = held.get(id)
    if (waiting) {
      if (waiting.became)
        return presentAs(await cancel(waiting.became), waiting)
      if (waiting.canceled || waiting.waits === "session")
        throw a2aError("TASK_NOT_CANCELABLE")
      waiting.canceled = true
      return heldTask(waiting)
    }
    const { task, session } = await turnTask(id)
    if (TERMINAL.has(task.status.state)) throw a2aError("TASK_NOT_CANCELABLE")
    if (!(await backend.interrupt(session))) {
      const current = (await turnTask(id)).task
      return {
        ...current,
        status: {
          ...current.status,
          message: agentMessage(current, "not-canceled", [
            {
              text: "The interrupt was sent but the session has not acknowledged it. Get the task again.",
            },
          ]),
        },
      }
    }
    let after = await turnTask(id)
    // Its events may not show the interrupt: end the turn here then.
    if (!TERMINAL.has(after.task.status.state)) {
      reader.interrupted(session, after.reading.newest)
      after = await turnTask(id)
    }
    // It finished before the interrupt reached it.
    if (after.task.status.state !== "TASK_STATE_CANCELED")
      throw a2aError("TASK_NOT_CANCELABLE", "The turn had already ended.")
    return after.task
  }

  /** Every turn of one session that can be read, newest first. */
  async function sessionTasks(session: string): Promise<Task[]> {
    const reading = await reader.read(session, 0)
    const turns = turnsOf(reading).reverse()
    return Promise.all(
      turns.map((turn) => taskOf(built, session, turn, reading)),
    )
  }

  async function listTasks(params: unknown) {
    const p = parse(ListTasksParams, params)
    const pageSize = p.pageSize ?? 50
    const after = p.statusTimestampAfter
      ? Date.parse(p.statusTimestampAfter)
      : undefined
    const wanted = (task: Task) =>
      (p.status === undefined || task.status.state === p.status) &&
      (after === undefined || Date.parse(task.status.timestamp ?? "") >= after)
    const newestFirst = (a: Task, b: Task) =>
      (b.status.timestamp ?? "").localeCompare(a.status.timestamp ?? "")
    const token = p.pageToken ? Number(p.pageToken) : undefined
    if (token !== undefined && !Number.isSafeInteger(token))
      throw invalidParams("Unknown pageToken.")
    const unstarted = held.waiting().map(heldTask)

    let tasks: Task[]
    let next = ""
    let total: number
    if (p.contextId !== undefined) {
      const own = unstarted.filter((t) => t.contextId === p.contextId)
      // A stand-in with no session yet has only its held task.
      const none =
        p.contextId.startsWith(NEW_CONTEXT) &&
        !held.ofContext(p.contextId)?.became
      const turns = none ? [] : await sessionTasks(sessionOf(p.contextId))
      // The token is the start of the last turn given.
      const all = [...own, ...turns].filter(wanted)
      total = all.length
      const from =
        token === undefined
          ? 0
          : all.findIndex((t) => (parseTaskId(t.id)?.start ?? Infinity) < token)
      tasks = from < 0 ? [] : all.slice(from, from + pageSize)
      const last = tasks.at(-1)
      if (last && from + pageSize < all.length)
        next = String(parseTaskId(last.id)?.start ?? "")
    } else {
      // Across sessions: the latest turn of each, a few sessions a page.
      const { sessions } = await listSessions(backend, 100, false)
      const offset = token ?? 0
      tasks = offset === 0 ? unstarted.filter(wanted) : []
      let index = offset
      for (
        ;
        index < sessions.length &&
        index - offset < LIST_SESSIONS_READ &&
        tasks.length < pageSize;
        index++
      ) {
        const session = sessions[index]!.id
        const reading = await reader.read(session)
        const turn = turnsOf(reading).at(-1)
        if (!turn) continue
        const task = await taskOf(built, session, turn, reading)
        if (wanted(task)) tasks.push(task)
      }
      tasks.sort(newestFirst)
      if (index < sessions.length) next = String(index)
      total = sessions.length + unstarted.length
    }
    return {
      tasks: tasks.map((t) =>
        trimmed(t, p.historyLength, p.includeArtifacts === true),
      ),
      nextPageToken: next,
      pageSize,
      totalSize: total,
    }
  }

  const reply = (body: unknown) =>
    new Response(JSON.stringify(body), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    })

  /** An SSE response of what `begin` sends, until it says null. */
  function events(
    id: string | number,
    method: string,
    begin: (send: (event: StreamEvent | Error | null) => void) => () => void,
  ): Response {
    const encoder = new TextEncoder()
    let stop = () => {}
    let timer: NodeJS.Timeout | undefined
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let open = true
        const end = () => {
          if (!open) return
          open = false
          clearInterval(timer)
          stop()
          controller.close()
        }
        const write = (text: string) => controller.enqueue(encoder.encode(text))
        const started = now()
        const send = (event: StreamEvent | Error | null) => {
          if (!open) return
          if (event === null) return end()
          const body =
            event instanceof Error
              ? {
                  error: errorBody(
                    rpcError(event, method, EXTENSION_URI, logger),
                  ),
                }
              : { result: event }
          write(`data: ${JSON.stringify({ jsonrpc: "2.0", id, ...body })}\n\n`)
          if (now() - started > MAX_STREAM_MS) end()
        }
        timer = setInterval(() => {
          if (!open) return
          if (now() - started > MAX_STREAM_MS) end()
          else write(": keepalive\n\n")
        }, 15_000)
        timer.unref()
        stop = begin(send)
        if (!open) stop()
      },
      cancel() {
        clearInterval(timer)
        stop()
      },
    })
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
      },
    })
  }

  const errorBody = (error: ReturnType<typeof rpcError>) => ({
    code: error.code,
    message: error.message,
    ...(error.data ? { data: error.data } : {}),
  })

  /** The answer's result, or for a streaming method its events. */
  async function dispatch(
    id: string | number,
    method: string,
    params: unknown,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    const result = (value: unknown) =>
      reply({ jsonrpc: "2.0", id, result: value })
    switch (method) {
      case "SendMessage": {
        const p = parse(SendParams, params)
        const sent = await send(p)
        if (!("task" in sent)) return result(sent)
        const task = p.configuration?.returnImmediately
          ? sent.task
          : await settled(sent.task, signal)
        return result({
          task: trimmed(task, p.configuration?.historyLength),
        })
      }
      case "SendStreamingMessage": {
        const p = parse(SendParams, params)
        const sent = await send(p)
        return events(id, method, (emit) => {
          if (!("task" in sent)) {
            emit(sent)
            emit(null)
            return () => {}
          }
          // A message's stream ends where the client has something to do.
          let stop = () => {}
          let over = false
          const close = () => {
            over = true
            stop()
            emit(null)
          }
          stop = feeds.follow(sent.task, (event) => {
            if (over) return
            emit(event)
            const state =
              event && !(event instanceof Error)
                ? "task" in event
                  ? event.task.status.state
                  : "statusUpdate" in event
                    ? event.statusUpdate.status.state
                    : undefined
                : undefined
            if (state !== undefined && ends(state)) close()
          })
          if (over) stop()
          return () => stop()
        })
      }
      case "SubscribeToTask": {
        const task = await getTask(parse(TaskIdParams, params).id)
        if (TERMINAL.has(task.status.state))
          throw a2aError("UNSUPPORTED_OPERATION", "The task has ended.")
        return events(id, method, (emit) => feeds.follow(task, emit))
      }
      case "GetTask": {
        const p = parse(GetTaskParams, params)
        return result(trimmed(await getTask(p.id), p.historyLength))
      }
      case "ListTasks":
        return result(await listTasks(params))
      case "CancelTask":
        return result(await cancel(parse(TaskIdParams, params).id))
      case "CreateTaskPushNotificationConfig":
      case "GetTaskPushNotificationConfig":
      case "ListTaskPushNotificationConfigs":
      case "DeleteTaskPushNotificationConfig":
        throw a2aError("PUSH_NOTIFICATION_NOT_SUPPORTED")
      case "GetExtendedAgentCard":
        throw a2aError("UNSUPPORTED_OPERATION")
      default: {
        const extension = methods.get(method)
        if (!extension) throw methodNotFound()
        return result(await extension(params))
      }
    }
  }

  return {
    card(url: string, bearer: boolean) {
      return agentCard(options.agent, url, bearer, [...methods.keys()])
    },

    async handle(request: DoorRequest): Promise<Response> {
      let id: string | number | null = null
      let method = "unknown"
      try {
        let body: unknown
        try {
          body = JSON.parse(request.body)
        } catch {
          throw parseError()
        }
        const rpc = RpcRequest.safeParse(body)
        if (!rpc.success) throw invalidRequest()
        id = rpc.data.id
        method = rpc.data.method
        // Major.Minor; none at all means 0.3 (the spec's 3.6.2).
        const version = request.version?.trim() || "0.3"
        if (version.split(".").slice(0, 2).join(".") !== PROTOCOL_VERSION)
          throw a2aError(
            "VERSION_NOT_SUPPORTED",
            `A2A version ${version.slice(0, 20)} is not supported: send A2A-Version: ${PROTOCOL_VERSION}.`,
          )
        const response = await dispatch(
          id,
          method,
          rpc.data.params,
          request.signal,
        )
        const asked = request.extensions?.split(",").map((uri) => uri.trim())
        if (asked?.includes(EXTENSION_URI))
          response.headers.set("A2A-Extensions", EXTENSION_URI)
        return response
      } catch (error) {
        return reply({
          jsonrpc: "2.0",
          id,
          error: errorBody(rpcError(error, method, EXTENSION_URI, logger)),
        })
      }
    },
  }
}

export type A2aDoor = ReturnType<typeof createA2aDoor>
