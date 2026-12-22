import { randomUUID } from "node:crypto"

import type { PendingPrompt, Waiting } from "../../core/types.ts"
import { POLL_PAGE } from "../../core/rules.ts"
import type { Logger } from "../../log.ts"
import type { SessionsApi } from "./api.ts"
import {
  isQuestion,
  payloadOf,
  pendingAction,
  pendingFromEvents,
  summaryNamesQuestion,
  typeOf,
  UNREAD_QUESTION_NOTE,
  unreadablePromptShape,
  withPendingAction,
  type PendingAction,
} from "./events.ts"

/** The prompts a session waits on, and the answers sent to them. */

/** How many events back a prompt missing from the record is looked for. */
export const PENDING_SCAN_EVENTS = 500

/** A prompt as the tools take it, the record's reading of it kept. */
export function promptOf(action: PendingAction): PendingPrompt {
  return {
    requestId: action.requestId,
    kind: isQuestion(action) ? "question" : "permission",
    tool: action.tool,
    description: action.description,
    handle: action,
  }
}

/** The record's reading behind a prompt this backend answered. */
export function actionOf(prompt: PendingPrompt): PendingAction {
  return prompt.handle as PendingAction
}

export function prompts({ api, logger }: { api: SessionsApi; logger: Logger }) {
  const unreadable = new Set<string>()

  /**
   * The record, with the prompt it waits on found when it does not carry
   * it: a worker `requires_action` whose record names no readable prompt
   * (a question from a subagent, a slimmed card) still has its unanswered
   * can_use_tool request among its newest events, read back up to
   * PENDING_SCAN_EVENTS of them.
   */
  async function withPending(
    id: string,
    session: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (session.worker_status !== "requires_action" || pendingAction(session))
      return session
    try {
      let cursor: string | undefined
      let scanned = 0
      while (scanned < PENDING_SCAN_EVENTS) {
        const page = await api.events(id, {
          order: "desc",
          limit: POLL_PAGE,
          ...(cursor !== undefined ? { cursor } : {}),
        })
        const found = pendingFromEvents(page.events)
        if (found) return withPendingAction(session, found)
        scanned += page.events.length
        if (!page.nextCursor || page.events.length === 0) break
        cursor = page.nextCursor
      }
    } catch (error) {
      logger.warn("pending_scan_failed", {
        session: id,
        error: error instanceof Error ? error.name : "error",
      })
    }
    return session
  }

  /**
   * What the session waits on: the prompt its record names, or a note when
   * it is a question that cannot be read.
   */
  function waiting(id: string, session: Record<string, unknown>): Waiting {
    const action: PendingAction | undefined = pendingAction(session)
    if (!action && summaryNamesQuestion(session)) {
      return { note: UNREAD_QUESTION_NOTE }
    }
    if (!action) {
      // Waiting on the owner with a prompt that cannot be read: say once per
      // session what shape the record has (key names only, never values).
      const shape = unreadablePromptShape(session)
      if (shape && !unreadable.has(id)) {
        if (unreadable.size >= 1000) unreadable.clear()
        unreadable.add(id)
        logger.warn("unreadable_pending_action", {
          session: id,
          metadata_keys: shape.metadata,
          action_keys: shape.action,
        })
      }
      return { note: null }
    }
    return { prompt: promptOf(action), note: null }
  }

  /** The control_response that answers a prompt. */
  async function postAnswer(
    id: string,
    requestId: string,
    response: Record<string, unknown>,
  ) {
    await api.postEvents(id, [
      {
        event_type: "control_response",
        payload: {
          type: "control_response",
          uuid: randomUUID(),
          response: { subtype: "success", request_id: requestId, response },
        },
      },
    ])
  }

  /** A permission request's tool input, from its control_request event. */
  async function requestInput(
    id: string,
    requestId: string,
  ): Promise<Record<string, unknown> | undefined> {
    const events = await api.newestEvents(id, 100)
    for (const event of events) {
      if (typeOf(event) !== "control_request") continue
      const payload = payloadOf(event)
      if (payload.request_id !== requestId) continue
      const request = payload.request as { input?: unknown } | undefined
      if (
        request?.input &&
        typeof request.input === "object" &&
        !Array.isArray(request.input)
      )
        return request.input as Record<string, unknown>
    }
    return undefined
  }

  return { withPending, waiting, postAnswer, requestInput }
}
