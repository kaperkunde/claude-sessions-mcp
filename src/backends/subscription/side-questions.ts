import { Refusal } from "../../core/errors.ts"
import { POLL_PAGE } from "../../core/rules.ts"
import type { SessionBackend } from "../../core/backend.ts"
import type { SideAnswer } from "../../core/types.ts"
import { EgressError } from "../../egress.ts"
import {
  controls,
  newProgress,
  noteProgress,
  POLL_MS,
  type Clocked,
  type Progress,
} from "./control.ts"
import { answerOf, controlResponse, payloadOf, typeOf } from "./events.ts"

/** Side questions, as /btw asks them: ask_session and get_answer. */

/** A side question the service sent, remembered in memory for a while. */
type PendingAsk = {
  sessionId: string
  postedAt: number
  expiresAt: number
  progress: Progress
}

/** How long a side question is remembered (its answer is read from the events anyway). */
export const PENDING_ASK_TTL_MS = 60 * 60 * 1000
/** How many side questions are remembered; the oldest go first. */
export const MAX_PENDING_ASKS = 200
/** Pages of events (newest first) one look for an answer reads at most. */
export const MAX_READ_PAGES = 5
/**
 * How long a worker that has said nothing about a question is given before
 * the answer says it may be asleep and offers send_message.
 */
export const WAKE_AFTER_MS = 5_000
/** An event this much older than the question cannot hold its answer. */
const CLOCK_SKEW_MS = 120_000

/** The session's state as the record says it, for a question nobody took up. */
type WorkerState = { worker?: string; connection?: string }

/** Whether a worker that says nothing is idle or disconnected (asleep). */
function asleep(state: WorkerState): boolean {
  return state.connection === "disconnected" || state.worker === "idle"
}

/** Why a side question is not answered yet, and what to do instead. */
function unansweredNote(
  progress: Progress,
  elapsedMs: number,
  state: WorkerState,
): string {
  const later =
    "It may still answer: call get_answer with the request_id (it waits up to 300 seconds), read session_status for its state and newest events"
  if (progress.retried)
    return `The session took the question up but its model requests were being retried (the model API was slow or refusing), so no answer came. ${later}.`
  if (progress.started)
    return `The session took the question up but had not answered it yet: a session with a very long context, or many subagents, can need longer. ${later}.`
  if (progress.readSlow)
    return `Reading the session's events was slower than the time given (a long session has many), so the answer could not be looked for. ${later}.`
  if (progress.truncated)
    return `Neither the answer nor the question was among the session's newest ${MAX_READ_PAGES * POLL_PAGE} events (a busy session), so it could not be told whether it was taken up. ${later}.`
  if (elapsedMs >= WAKE_AFTER_MS && asleep(state))
    return `The session's worker has not taken the question up (worker ${state.worker ?? "unknown"}, connection ${state.connection ?? "unknown"}): it may be asleep. A side question cannot wake it: only a message in its conversation does, and that is visible there, so it is not sent for you. If the owner agrees, send_message wakes it (then get_answer with this request_id). ${later}.`
  return `The session did not take the question up yet: its worker may be busy, disconnected or stopped (see session_status). ${later}.`
}

/** The CLI's own refusal codes for a side question, in words. */
function sideQuestionError(error: string): string {
  return /side_question_busy|busy/i.test(error)
    ? `${error} The session is already running as many side questions as it may: ask again when one has ended.`
    : error
}

/** Whether the answer is the CLI's placeholder (`synthetic`). */
function syntheticAnswer(response: Record<string, unknown>): boolean {
  const inner = (response.response ?? response) as Record<string, unknown>
  return inner !== null && typeof inner === "object" && inner.synthetic === true
}

export function sideQuestions(
  clocked: Clocked,
): NonNullable<SessionBackend["sideQuestions"]> {
  const { api, now, sleep } = clocked
  const { left, postRequest } = controls(clocked)

  /** Side questions sent and not yet answered to the caller, newest last. */
  const pendingAsks = new Map<string, PendingAsk>()

  function prunePending() {
    const t = now()
    for (const [key, ask] of pendingAsks)
      if (ask.expiresAt <= t) pendingAsks.delete(key)
    while (pendingAsks.size > MAX_PENDING_ASKS) {
      const oldest = pendingAsks.keys().next().value
      if (oldest === undefined) break
      pendingAsks.delete(oldest)
    }
  }

  /**
   * Looks for the answer to `requestId` from the newest end of the events,
   * at most MAX_READ_PAGES pages, and stops at the first of: the answer, the
   * request's own event, an event older than the question, the end of the
   * history, the deadline. A long session's old events are never read.
   */
  async function findAnswer(
    id: string,
    requestId: string,
    deadline: number,
    progress: Progress,
    postedAt: number | undefined,
  ): Promise<Record<string, unknown> | undefined> {
    let cursor: string | undefined
    for (let page = 0; page < MAX_READ_PAGES; page++) {
      if (now() >= deadline) return undefined
      let read
      try {
        read = await api.events(id, {
          order: "desc",
          limit: POLL_PAGE,
          ...(cursor !== undefined ? { cursor } : {}),
          timeoutMs: left(deadline),
        })
      } catch (error) {
        // The request is already in: a read that ran out of the time left
        // is the wait ending, not a failure of the question.
        if (error instanceof EgressError) {
          progress.readSlow = true
          return undefined
        }
        throw error
      }
      const response = controlResponse(read.events, requestId)
      noteProgress(read.events, requestId, progress)
      if (response) return response
      const reachedRequest = read.events.some(
        (e) =>
          typeOf(e) === "control_request" &&
          payloadOf(e).request_id === requestId,
      )
      const oldest = read.events.at(-1)?.created_at
      const oldestMs = typeof oldest === "string" ? Date.parse(oldest) : NaN
      const beforeQuestion =
        postedAt !== undefined &&
        Number.isFinite(oldestMs) &&
        oldestMs < postedAt - CLOCK_SKEW_MS
      const next = read.nextCursor ?? undefined
      if (
        reachedRequest ||
        beforeQuestion ||
        !next ||
        next === cursor ||
        read.events.length === 0
      )
        return undefined
      cursor = next
    }
    progress.truncated = true
    return undefined
  }

  /** findAnswer, again every POLL_MS until the deadline. */
  async function waitForAnswer(
    id: string,
    requestId: string,
    deadline: number,
    progress: Progress,
    postedAt: number | undefined,
  ): Promise<Record<string, unknown> | undefined> {
    for (;;) {
      progress.truncated = false
      const response = await findAnswer(
        id,
        requestId,
        deadline,
        progress,
        postedAt,
      )
      if (response) return response
      if (progress.readSlow || now() + POLL_MS > deadline) return undefined
      await sleep(POLL_MS)
    }
  }

  /** The record's worker and connection status, or nothing when unreadable. */
  async function workerState(id: string): Promise<WorkerState> {
    try {
      const record = await api.getSession(id)
      return {
        ...(typeof record.worker_status === "string"
          ? { worker: record.worker_status }
          : {}),
        ...(typeof record.connection_status === "string"
          ? { connection: record.connection_status }
          : {}),
      }
    } catch {
      return {}
    }
  }

  /** The answer of ask_session and get_answer, from what the wait found. */
  async function sideAnswer(
    id: string,
    requestId: string,
    response: Record<string, unknown> | undefined,
    progress: Progress,
    waitedMs: number,
    elapsedMs: number,
  ): Promise<SideAnswer> {
    const waited = Math.round(waitedMs / 100) / 10
    const known = pendingAsks.get(requestId)
    if (known) {
      known.progress.started ||= progress.started
      known.progress.retried ||= progress.retried
    }
    if (!response) {
      const merged: Progress = {
        ...progress,
        started: progress.started || (known?.progress.started ?? false),
        retried: progress.retried || (known?.progress.retried ?? false),
      }
      const state =
        !merged.started && !merged.retried && elapsedMs >= WAKE_AFTER_MS
          ? await workerState(id)
          : {}
      return {
        answered: false,
        request_id: requestId,
        waited_seconds: waited,
        taken_up: merged.started,
        needs_wake:
          !merged.started &&
          !merged.retried &&
          elapsedMs >= WAKE_AFTER_MS &&
          asleep(state),
        note: unansweredNote(merged, elapsedMs, state),
      }
    }
    pendingAsks.delete(requestId)
    const answer = answerOf(response)
    if (!answer.ok) throw new Refusal(sideQuestionError(answer.error))
    return {
      answered: true,
      answer: answer.answer,
      request_id: requestId,
      waited_seconds: waited,
      taken_up: true,
      needs_wake: false,
      note: syntheticAnswer(response)
        ? "The session had no answer to give (its own placeholder). Ask again, or use send_message to ask in its conversation."
        : null,
    }
  }

  return {
    async ask(id, question, waitMs) {
      const started = now()
      const deadline = started + waitMs
      const requestId = await postRequest(
        id,
        {
          subtype: "side_question",
          question,
          history: [],
        },
        deadline,
      )
      const progress = newProgress()
      pendingAsks.set(requestId, {
        sessionId: id,
        postedAt: started,
        expiresAt: started + PENDING_ASK_TTL_MS,
        progress: newProgress(),
      })
      prunePending()
      const response = await waitForAnswer(
        id,
        requestId,
        deadline,
        progress,
        started,
      )
      const waitedMs = now() - started
      return sideAnswer(id, requestId, response, progress, waitedMs, waitedMs)
    },

    async answer(id, requestId, waitMs) {
      prunePending()
      const known = pendingAsks.get(requestId)
      if (known && known.sessionId !== id)
        throw new Refusal(
          "That request_id was asked of another session: use the session_id ask_session was given.",
        )
      const started = now()
      const deadline = started + waitMs
      const progress = newProgress()
      const response = await waitForAnswer(
        id,
        requestId,
        // A look at once still gets a second to read.
        Math.max(deadline, started + 1000),
        progress,
        known?.postedAt,
      )
      const waitedMs = now() - started
      return sideAnswer(
        id,
        requestId,
        response,
        progress,
        waitedMs,
        known ? now() - known.postedAt : waitedMs,
      )
    },
  }
}
