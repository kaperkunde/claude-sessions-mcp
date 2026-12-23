import { randomUUID } from "node:crypto"

import type { SessionBackend } from "../../core/backend.ts"
import { Refusal } from "../../core/errors.ts"
import { clean, MESSAGE_SCAN_PAGES, POLL_PAGE } from "../../core/rules.ts"
import type { Message } from "../../core/types.ts"
import type { Cli } from "../../cli.ts"
import type { Credentials } from "../../credentials.ts"
import { EgressError } from "../../egress.ts"
import type { Logger } from "../../log.ts"
import {
  ApiError,
  CLIENT_PLATFORM,
  CURSOR,
  sessionRepos,
  type SessionsApi,
} from "./api.ts"
import { controls, lastSeq, POLL_MS } from "./control.ts"
import {
  messageOf,
  payloadOf,
  pendingAction,
  stateOf,
  summarise,
  turnSignals,
  typeOf,
} from "./events.ts"
import { actionOf, promptOf, prompts } from "./prompts.ts"
import { withRoutineSessions } from "./routine-sessions.ts"
import { sideQuestions } from "./side-questions.ts"
import { signInTools } from "./sign-in-tools.ts"
import { startSession } from "./start.ts"
import type { StartedLog } from "./started.ts"
import { parsePlanUsage } from "./usage.ts"
import {
  environmentView,
  requireSession,
  sessionDetail,
  sessionView,
} from "./views.ts"

/**
 * The owner's Claude Code cloud sessions, on their own claude.ai login:
 * the sessions API, and the CLI for the sign-in.
 */

export type SubscriptionDeps = {
  api: SessionsApi
  cli: Cli
  credentials: Credentials
  logger: Logger
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** The sessions start_session made, kept in the volume (started.ts). */
  started?: StartedLog
}

/** How long compact_session waits to see the session write its compact boundary. */
export const COMPACT_ACK_MS = 30_000

/** How long reading back for those may take. */
export const MESSAGE_SCAN_MS = 15_000
/**
 * The CLI's built-in commands a remote client may run in a session (its
 * bridge-safe set, read from 2.1.331), besides every skill and prompt
 * command. Others may arrive as plain text. Not checked here: the session
 * decides.
 */
export const DISPATCHED_COMMANDS = [
  "/compact",
  "/autocompact",
  "/clear",
  "/goal",
  "/context",
  "/usage",
  "/usage-credits",
  "/extra-usage",
  "/config",
  "/model",
  "/effort",
  "/fast",
  "/advisor",
  "/focus",
  "/output-style",
  "/mcp",
  "/rename",
  "/color",
  "/version",
  "/auto-mode-setup",
  "/skill-doctor",
  "/reload-skills",
  "/exit",
]

export function subscriptionBackend(deps: SubscriptionDeps): SessionBackend {
  const { api, logger } = deps
  const now = deps.now ?? Date.now
  const sleep =
    deps.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const clocked = { api, now, sleep }
  const { left, newestSeq, interrupt } = controls(clocked)
  const { withPending, waiting, postAnswer, requestInput } = prompts({
    api,
    logger,
  })

  const slowScanNote = (read: number) =>
    `Reading its events was slow, so only its newest ${read} were looked through for messages. Call session_status again, or ask_session.`

  /**
   * The session's latest `want` text messages (messageOf), newest first,
   * from the newest end of its events: at most MESSAGE_SCAN_PAGES pages,
   * within MESSAGE_SCAN_MS. A busy session's subagents and tools write
   * most of its events, so its last words can be hundreds of events back.
   */
  async function latestMessages(
    id: string,
    want: number,
  ): Promise<{ messages: Message[]; note: string | null }> {
    const deadline = now() + MESSAGE_SCAN_MS
    const messages: Message[] = []
    let cursor: string | undefined
    let read = 0
    for (let page = 0; page < MESSAGE_SCAN_PAGES; page++) {
      let got
      try {
        got = await api.events(id, {
          order: "desc",
          limit: POLL_PAGE,
          ...(cursor !== undefined ? { cursor } : {}),
          timeoutMs: left(deadline),
        })
      } catch (error) {
        if (!(error instanceof EgressError)) throw error
        return { messages, note: slowScanNote(read) }
      }
      read += got.events.length
      for (const event of got.events) {
        const message = messageOf(event)
        if (message) messages.push(message)
        if (messages.length >= want) return { messages, note: null }
      }
      const next = got.nextCursor ?? undefined
      // The start of its history: every message it wrote is here.
      if (!next || next === cursor || got.events.length === 0)
        return { messages, note: null }
      cursor = next
      if (now() >= deadline) return { messages, note: slowScanNote(read) }
    }
    return {
      messages,
      note: `${messages.length === 0 ? "No" : `Only ${messages.length}`} text message${messages.length === 1 ? " is" : "s are"} among its newest ${read} events (a busy session's tools and subagents write many). Ask it with ask_session, or page back through recent with cursor.`,
    }
  }

  /**
   * Pages forward from `after` until the session writes a compact boundary
   * (a `system` event with subtype `compact_boundary`, as the CLI writes
   * when a compaction finished), within `ms`.
   */
  async function awaitCompaction(
    id: string,
    after: string | undefined,
    ms: number,
  ): Promise<boolean> {
    const deadline = now() + ms
    let cursor = after
    for (;;) {
      for (;;) {
        if (now() >= deadline) return false
        let page
        try {
          page = await api.events(id, {
            order: "asc",
            limit: POLL_PAGE,
            ...(cursor !== undefined ? { cursor } : {}),
            timeoutMs: left(deadline),
          })
        } catch (error) {
          // The command is already in: a read that ran out of the time left
          // is the wait ending, not a failure of the compaction.
          if (error instanceof EgressError) return false
          throw error
        }
        if (
          page.events.some(
            (e) =>
              typeOf(e) === "system" &&
              payloadOf(e).subtype === "compact_boundary",
          )
        )
          return true
        const next = lastSeq(page.events) ?? page.nextCursor ?? undefined
        const moved = next !== undefined && next !== cursor
        if (moved) cursor = next
        if (!page.nextCursor || !moved) break
      }
      if (now() + POLL_MS > deadline) return false
      await sleep(POLL_MS)
    }
  }

  /**
   * Posts a slash command as the CLI's own client (see CLIENT_PLATFORM).
   * With `watch`, waits for the compact boundary a /compact writes.
   */
  async function sendCommand(
    id: string,
    command: string,
    watch: boolean,
  ): Promise<{ compacted: boolean | null }> {
    const deadline = now() + COMPACT_ACK_MS
    const after = watch ? await newestSeq(id, deadline) : undefined
    try {
      await api.postEvents(
        id,
        [
          {
            event_type: "user",
            payload: {
              type: "user",
              uuid: randomUUID(),
              session_id: id,
              parent_tool_use_id: null,
              message: { role: "user", content: command },
            },
          },
        ],
        left(deadline),
        CLIENT_PLATFORM,
      )
    } catch (error) {
      if (error instanceof EgressError)
        throw new Refusal(
          "The sessions API did not answer in time when the command was sent, so it may have gone in all the same: check session_status before trying again, so it is not run twice.",
        )
      throw error
    }
    return {
      compacted: watch
        ? await awaitCompaction(id, after, left(deadline))
        : null,
    }
  }

  return {
    sessionId: requireSession,

    async list(limit) {
      const raw = await api.listSessions(limit)
      const { sessions, notes } = await withRoutineSessions(
        api,
        deps.started,
        raw,
        logger,
      )
      return {
        sessions: sessions.map((m) => ({
          ...sessionView(m.raw),
          launch_id: m.routineId,
        })),
        note: notes.length ? notes.join(" ") : null,
      }
    },

    async get(id) {
      const raw = await api.getSession(id)
      const session = sessionDetail({ id, ...raw })
      return { session, waiting: waiting(id, await withPending(id, raw)) }
    },

    async status(id, query) {
      const { cursor, messages: want } = query
      if (cursor !== undefined && !CURSOR.test(cursor))
        throw new Refusal("cursor is a next_cursor from session_status.")
      const [record, page, newest, latest] = await Promise.all([
        api.getSession(id),
        api.events(id, {
          order: "desc",
          limit: query.events,
          ...(cursor !== undefined ? { cursor } : {}),
        }),
        // The state is the newest events', whichever page is read.
        cursor === undefined
          ? Promise.resolve(undefined)
          : api.newestEvents(id, 20),
        want > 0 ? latestMessages(id, want) : Promise.resolve(undefined),
      ])
      const session = await withPending(id, record)
      const newestEvents = newest ?? page.events
      const lastEvent = newestEvents[0]?.created_at
      return {
        session: sessionView({ id, ...record }),
        state: stateOf(newestEvents, session),
        recent: summarise(page.events),
        nextCursor: page.nextCursor,
        messages: latest?.messages ?? [],
        messagesNote: latest?.note ?? null,
        lastEventAt:
          typeof lastEvent === "string" ? clean(lastEvent, 40) : null,
        waiting: waiting(id, session),
        turns: turnSignals(page.events),
      }
    },

    async send(id, message, priority) {
      await api.postEvents(id, [
        {
          event_type: "user",
          payload: {
            type: "user",
            uuid: randomUUID(),
            session_id: id,
            parent_tool_use_id: null,
            message: { role: "user", content: message },
            ...(priority !== undefined ? { priority } : {}),
          },
        },
      ])
    },

    interrupt,

    start: (spec) =>
      startSession({ ...clocked, logger, started: deps.started }, spec),

    async pendingPrompt(id) {
      const session = await withPending(id, await api.getSession(id))
      const action = pendingAction(session)
      return action && promptOf(action)
    },

    async promptInput(id, prompt) {
      const action = actionOf(prompt)
      return action.input ?? (await requestInput(id, action.requestId))
    },

    async respond(id, prompt, response) {
      const action = actionOf(prompt)
      const toolUse = action.toolUseId ? { toolUseID: action.toolUseId } : {}
      await postAnswer(
        id,
        action.requestId,
        response.kind === "deny"
          ? { behavior: "deny", message: response.message, ...toolUse }
          : response.kind === "answer"
            ? {
                behavior: "allow",
                updatedInput: { ...response.input, answers: response.answers },
                ...toolUse,
              }
            : {
                behavior: "allow",
                updatedInput: response.input,
                ...toolUse,
                ...(action.toolName ? { tool_name: action.toolName } : {}),
              },
      )
    },

    archive: (id) => api.archive(id),

    async unarchive(id) {
      try {
        await api.unarchive(id)
      } catch (error) {
        if (error instanceof ApiError && error.status === 403)
          throw new Refusal(
            "Claude would not unarchive it from here: it asks for a trusted device. Unarchive it on claude.ai/code.",
          )
        throw error
      }
    },

    rename: (id, title) => api.rename(id, title),

    sideQuestions: sideQuestions(clocked),

    compaction: {
      async compact(id, instructions) {
        const command = instructions ? `/compact ${instructions}` : "/compact"
        const sent = await sendCommand(id, command, true)
        return { command, compacted: sent.compacted === true }
      },
    },

    commands: {
      known: DISPATCHED_COMMANDS,
      async run(id, command) {
        const watch = /^\/compact(?:\s|$)/.test(command)
        const sent = await sendCommand(id, command, watch)
        return { compacted: sent.compacted }
      },
    },

    repos: {
      async add(id, repos) {
        const have = sessionRepos(await api.getSession(id))
        const known = new Set(have.map((r) => r.toLowerCase()))
        const requested: string[] = []
        for (const r of repos)
          if (!known.has(r.toLowerCase())) {
            known.add(r.toLowerCase())
            requested.push(r)
          }
        if (requested.length === 0)
          return {
            requested,
            already_attached: have,
            note: "It has them all already: nothing was sent.",
          }
        await api.postEvents(id, [
          {
            event_type: "user",
            payload: {
              type: "user",
              uuid: randomUUID(),
              session_id: id,
              parent_tool_use_id: null,
              message: {
                role: "user",
                content: `The owner asked for these GitHub repositories to be attached to this session: ${requested.join(", ")}. Attach each with your add_repo tool (access: push) and clone it as its result says; the owner approves the attach. Then say in one line which are attached.`,
              },
            },
          },
        ])
        return {
          requested,
          already_attached: have,
          note: "Sent. The session asks the owner to approve add_repo (a permission prompt: session_status shows it, and claude.ai/code). Until then it does not have them; get_session's repos and session_status show how it went.",
        }
      },
    },

    environments: {
      async list(limit) {
        const raw = await api.environments(limit)
        return raw.map(environmentView).filter((e) => e.id !== "")
      },
    },

    usage: {
      async plan() {
        const usage = parsePlanUsage(await api.planUsage())
        if (usage.five_hour === null && usage.weekly.length === 0)
          throw new Refusal(
            "Claude reported no plan usage for this account: it is only shown for subscription plans (Pro, Max, Team). login_status says the plan.",
          )
        return usage
      },
    },

    tools: signInTools(deps),
  }
}
