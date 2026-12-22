import { z } from "zod"

import type { SessionBackend } from "../../src/core/backend.ts"
import { Refusal } from "../../src/core/errors.ts"
import {
  clean,
  MAX_ITEM_CHARS,
  MAX_MESSAGE_CHARS,
} from "../../src/core/rules.ts"
import { READ } from "../../src/core/tool.ts"
import type {
  Item,
  PendingPrompt,
  Session,
  State,
  Waiting,
} from "../../src/core/types.ts"
import type { Harness, Sent } from "./contract.ts"

/** A backend in memory: sessions that do what the test says. */

type Pending = { prompt: PendingPrompt; input: Record<string, unknown> }

type FakeSession = {
  id: string
  title: string
  repos: string[]
  archived: boolean
  /** Oldest first. */
  items: Item[]
  pending?: Pending
}

export function fakeHarness(): Harness {
  const sessions = new Map<string, FakeSession>()
  const sent: { requestId: string; response: Sent }[] = []
  let made = 0
  let seq = 0

  function add(repos = ["kaperkunde/pcp"], title?: string): string {
    const id = `fake-${++made}`
    sessions.set(id, {
      id,
      title: title ?? `Session ${id}`,
      repos,
      archived: false,
      items: [],
    })
    return id
  }
  function get(id: string): FakeSession {
    const session = sessions.get(id)
    if (!session) throw new Refusal("No such session.")
    return session
  }
  function view(s: FakeSession): Session {
    return {
      id: s.id,
      title: s.title,
      status: s.archived ? "archived" : "active",
      updated_at: null,
      repo: s.repos[0] ?? null,
    }
  }
  function note(id: string, item: Item) {
    const text = item.text && clean(item.text, MAX_ITEM_CHARS)
    get(id).items.push({ ...item, ...(text ? { text } : {}), seq: ++seq })
  }
  function state(s: FakeSession): State {
    if (s.archived) return "done"
    if (s.pending)
      return s.pending.prompt.kind === "question"
        ? "needs_answer"
        : "needs_permission"
    const last = s.items.at(-1)
    if (!last) return "unknown"
    return last.kind === "result" ? "waiting" : "working"
  }
  const waiting = (s: FakeSession): Waiting => ({
    prompt: s.pending?.prompt,
    note: null,
  })
  function ask(
    id: string,
    requestId: string,
    kind: PendingPrompt["kind"],
    tool: string,
    input: Record<string, unknown>,
  ) {
    get(id).pending = {
      prompt: { requestId, kind, tool, description: null, handle: null },
      input,
    }
  }

  const backend: SessionBackend = {
    sessionId(value) {
      if (!/^fake-\d+$/.test(value))
        throw new Refusal("That is not a session id.")
      return value
    },
    async list(limit) {
      return {
        sessions: [...sessions.values()]
          .slice(0, limit)
          .map((s) => ({ ...view(s), launch_id: null })),
        note: null,
      }
    },
    async get(id) {
      const s = get(id)
      return {
        session: {
          ...view(s),
          repos: s.repos,
          worker_status: null,
          connection_status: null,
          environment_id: null,
          environment_kind: null,
          created_at: null,
          branch: null,
          model: null,
          summary: null,
          summary_as_of: null,
          url: null,
        },
        waiting: waiting(s),
      }
    },
    async status(id, query) {
      const s = get(id)
      const newest = [...s.items].reverse()
      return {
        session: view(s),
        state: state(s),
        recent: newest.slice(0, query.events),
        nextCursor: null,
        messages: newest
          .filter((i) => i.kind === "assistant" && i.text)
          .slice(0, query.messages)
          .map((i) => ({
            seq: i.seq,
            text: clean(i.text!, MAX_MESSAGE_CHARS),
          })),
        messagesNote: null,
        lastEventAt: null,
        waiting: waiting(s),
      }
    },
    async send(id, message) {
      note(id, { kind: "user", text: message })
    },
    async interrupt(id) {
      get(id)
      return true
    },
    async start(spec) {
      const repos = spec.repos.map((r) => r.repo)
      const id = add(repos, spec.title)
      note(id, { kind: "user", text: spec.task })
      return {
        sessionId: id,
        url: null,
        title: spec.title,
        environmentId: spec.environmentId ?? "env_fake",
        launchId: null,
        repos,
        connectors: [],
        listed: true,
        note: null,
      }
    },
    async pendingPrompt(id) {
      return get(id).pending?.prompt
    },
    async promptInput(id) {
      return get(id).pending?.input
    },
    async respond(id, prompt, response) {
      sent.push({
        requestId: prompt.requestId,
        response:
          response.kind === "answer"
            ? {
                kind: "allow",
                input: { ...response.input, answers: response.answers },
              }
            : response,
      })
      delete get(id).pending
    },
    async archive(id) {
      const s = get(id)
      const changed = !s.archived
      s.archived = true
      return changed
    },
    async unarchive(id) {
      get(id).archived = false
    },
    async rename(id, title) {
      get(id).title = title
    },
    sideQuestions: {
      async ask(id) {
        get(id)
        return {
          answered: true,
          answer: "Fine.",
          request_id: "fake_question_1",
          waited_seconds: 0,
          taken_up: true,
          needs_wake: false,
          note: null,
        }
      },
      async answer(id, requestId) {
        get(id)
        return {
          answered: false,
          request_id: requestId,
          waited_seconds: 0,
          taken_up: false,
          needs_wake: false,
          note: "Nothing yet.",
        }
      },
    },
    compaction: {
      async compact(id) {
        get(id)
        return { command: "compact", compacted: true }
      },
    },
    commands: {
      known: ["/model"],
      async run(id) {
        get(id)
        return { compacted: null }
      },
    },
    repos: {
      async add(id, repos) {
        return {
          requested: repos,
          already_attached: get(id).repos,
          note: "Asked.",
        }
      },
    },
    environments: {
      async list() {
        return [{ id: "env_fake", name: "Default", kind: "fake" }]
      },
    },
    usage: {
      async plan() {
        return {
          five_hour: {
            key: "five_hour",
            label: "5-hour block",
            used_percent: 1,
            resets_at: null,
          },
          weekly: [],
          extra_usage: null,
        }
      },
    },
    tools: [
      {
        name: "fake_own",
        title: "The fake's own",
        description: "A tool only this backend has.",
        input: z.strictObject({}),
        output: z.object({}),
        annotations: READ,
        run: async () => ({}),
      },
    ],
  }

  return {
    backend,
    addSession: () => add(),
    hear: (id, text) => note(id, { kind: "user", text }),
    work: (id, did) => note(id, { kind: "assistant", text: did.text }),
    endTurn: (id, result) =>
      note(id, { kind: "result", outcome: "success", text: result }),
    askPermission: (id, requestId, tool, input) =>
      ask(id, requestId, "permission", tool, input),
    askQuestion: (id, requestId, input) =>
      ask(id, requestId, "question", "AskUserQuestion", input),
    answers: () => sent,
  }
}
