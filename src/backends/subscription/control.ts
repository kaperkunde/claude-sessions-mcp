import { randomUUID } from "node:crypto"

import { Refusal } from "../../core/errors.ts"
import { POLL_PAGE } from "../../core/rules.ts"
import { EgressError } from "../../egress.ts"
import type { ApiEvent, SessionsApi } from "./api.ts"
import { controlResponse, payloadOf, typeOf } from "./events.ts"

/** Control requests posted into a session, and waiting for what they bring. */

export const POLL_MS = 1500
export const INTERRUPT_ACK_MS = 15_000

/** The sequence number of the last event of a page, as a cursor. */
export function lastSeq(events: ApiEvent[]): string | undefined {
  const seq = events.at(-1)?.sequence_num
  return typeof seq === "number" && Number.isSafeInteger(seq)
    ? String(seq)
    : undefined
}

/** What a side question's request showed while it was waited for. */
export type Progress = {
  /** The worker said it took the request up (control_request_progress). */
  started: boolean
  /** The worker said it was retrying the model API. */
  retried: boolean
  /** A read of the session's events ran out of time. */
  readSlow: boolean
  /** The newest MAX_READ_PAGES pages held neither the answer nor the request. */
  truncated: boolean
}

export function newProgress(): Progress {
  return { started: false, retried: false, readSlow: false, truncated: false }
}

export function noteProgress(
  events: ApiEvent[],
  requestId: string,
  out: Progress,
) {
  for (const event of events) {
    if (typeOf(event) !== "system") continue
    const payload = payloadOf(event)
    if (
      payload.subtype !== "control_request_progress" ||
      payload.request_id !== requestId
    )
      continue
    if (payload.status === "started") out.started = true
    if (payload.status === "api_retry") out.retried = true
  }
}

export type Clocked = {
  api: SessionsApi
  now: () => number
  sleep: (ms: number) => Promise<void>
}

export function controls({ api, now, sleep }: Clocked) {
  /** What is left until `deadline`, at least 1 ms. */
  function left(deadline: number): number {
    return Math.max(1, deadline - now())
  }

  /**
   * The newest event's sequence number, to page forward from. Read before
   * anything is posted, so when it is too slow the refusal says so.
   */
  async function newestSeq(
    id: string,
    deadline: number,
  ): Promise<string | undefined> {
    try {
      const { events } = await api.events(id, {
        order: "desc",
        limit: 1,
        timeoutMs: left(deadline),
      })
      return lastSeq(events)
    } catch (error) {
      if (error instanceof EgressError)
        throw new Refusal(
          "The sessions API did not answer in time when the session's newest event was read, so nothing was sent. Try again; a session with a very long history can be slow to read.",
        )
      throw error
    }
  }

  /**
   * Pages forward from `after` (a sequence number noted before the
   * request was posted) until the control_response to `requestId`, so an
   * answer is found however many events a busy session writes after it.
   * Each request gets what is left until the deadline. A page whose cursor
   * does not move ends the paging until the next poll: it never spins.
   */
  async function awaitResponse(
    id: string,
    requestId: string,
    after: string | undefined,
    deadline: number,
  ): Promise<{ response?: Record<string, unknown>; progress: Progress }> {
    const progress = newProgress()
    let cursor = after
    for (;;) {
      for (;;) {
        if (now() >= deadline) return { progress }
        let page
        try {
          page = await api.events(id, {
            order: "asc",
            limit: POLL_PAGE,
            ...(cursor !== undefined ? { cursor } : {}),
            timeoutMs: left(deadline),
          })
        } catch (error) {
          // The request is already in: a read that ran out of the time left
          // is the wait ending, not a failure of the question.
          if (error instanceof EgressError) {
            progress.readSlow = true
            return { progress }
          }
          throw error
        }
        const response = controlResponse(page.events, requestId)
        noteProgress(page.events, requestId, progress)
        if (response) return { response, progress }
        const next = lastSeq(page.events) ?? page.nextCursor ?? undefined
        const moved = next !== undefined && next !== cursor
        if (moved) cursor = next
        if (!page.nextCursor || !moved) break
      }
      if (now() + POLL_MS > deadline) return { progress }
      await sleep(POLL_MS)
    }
  }

  /** Posts a control request within the time left until `deadline`. */
  async function postRequest(
    id: string,
    request: Record<string, unknown>,
    deadline: number,
  ): Promise<string> {
    const requestId = randomUUID()
    await api.postEvents(
      id,
      [
        {
          event_type: "control_request",
          payload: {
            type: "control_request",
            uuid: randomUUID(),
            session_id: id,
            request_id: requestId,
            request,
          },
        },
      ],
      left(deadline),
    )
    return requestId
  }

  /**
   * Posts a control request and waits for its answer, all within `ms`:
   * the deadline is set here, and every request (the newest event, the
   * POST, each poll) gets only what is left of it.
   */
  async function control(
    id: string,
    request: Record<string, unknown>,
    ms: number,
  ) {
    const deadline = now() + ms
    const after = await newestSeq(id, deadline)
    const requestId = await postRequest(id, request, deadline)
    const awaited = await awaitResponse(id, requestId, after, deadline)
    return { requestId, response: awaited.response, progress: awaited.progress }
  }

  async function interrupt(id: string): Promise<boolean> {
    const { response } = await control(
      id,
      {
        subtype: "interrupt",
        // As the CLI sends it: stop the turn, drop what was queued, and
        // leave background tasks running.
        cancel_queued: true,
        spare_background_tasks: true,
        send_now: true,
      },
      INTERRUPT_ACK_MS,
    )
    return response !== undefined && response.subtype !== "error"
  }

  return { left, newestSeq, postRequest, interrupt }
}
