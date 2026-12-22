import type { CallToolResult } from "@modelcontextprotocol/server"
import { describe, expect, it } from "vitest"

import type { SessionBackend } from "../../src/core/backend.ts"
import { MAX_ITEM_CHARS, MAX_SHOWN_INPUT_CHARS } from "../../src/core/rules.ts"
import type { PromptResponse } from "../../src/core/types.ts"
import { createLogger } from "../../src/log.ts"
import { mcpTools, runTool } from "../../src/mcp/tools.ts"

/**
 * What the tools need of a SessionBackend, whichever it is: run the suite
 * with a harness that can stage what a session does. Tool calls go through
 * the shared MCP tools, so a backend that passes serves them as they are.
 */

export type Harness = {
  backend: SessionBackend
  /** Adds an idle session with nothing in it, and returns its id. */
  addSession(): string
  /** A person's message arrives, and the session starts a turn on it. */
  hear(id: string, text: string): void
  /** The session thinks, uses a tool, and writes a message. */
  work(
    id: string,
    did: { thinking: string; input: string; result: string; text: string },
  ): void
  endTurn(id: string, result: string): void
  /** The session waits on a permission prompt for `tool`. */
  askPermission(
    id: string,
    requestId: string,
    tool: string,
    input: Record<string, unknown>,
  ): void
  /** The session waits on questions, as the question tool's input. */
  askQuestion(
    id: string,
    requestId: string,
    input: Record<string, unknown>,
  ): void
  /** The answers to prompts that reached the session, oldest first. */
  answers(): { requestId: string; response: Sent }[]
}

/** An answer as the session got it. */
export type Sent =
  | { kind: "allow"; input: Record<string, unknown> }
  | Extract<PromptResponse, { kind: "deny" }>

/** Each optional capability, and the shared tools it brings. */
const CAPABILITIES = {
  sideQuestions: ["ask_session", "get_answer"],
  environments: ["list_environments"],
  usage: ["plan_usage"],
  compaction: ["compact_session"],
  commands: ["run_command"],
  repos: ["add_session_repos"],
} as const

/** The tools every backend serves. */
const ALWAYS = [
  "list_sessions",
  "get_session",
  "session_status",
  "send_message",
  "interrupt_session",
  "answer_permission",
  "answer_question",
  "start_session",
  "archive_session",
  "unarchive_session",
  "rename_session",
]

const QUESTIONS = {
  questions: [
    {
      question: "Which one?",
      header: "Pick",
      multiSelect: false,
      options: [
        { label: "A", description: "a" },
        { label: "B", description: "b" },
      ],
    },
  ],
}

export function describeBackend(name: string, harness: () => Harness) {
  function tools() {
    const h = harness()
    const specs = mcpTools(h.backend)
    const logger = createLogger(() => {})
    async function call(tool: string, args: Record<string, unknown> = {}) {
      const spec = specs.find((s) => s.name === tool)
      if (!spec) throw new Error(`no tool ${tool}`)
      return runTool(
        spec,
        spec.input.parse(args) as Record<string, unknown>,
        logger,
      )
    }
    async function ok(tool: string, args: Record<string, unknown> = {}) {
      const result = await call(tool, args)
      if (result.isError) throw new Error(`${tool}: ${said(result)}`)
      // What a door serves must fit the tool's own output schema.
      specs.find((s) => s.name === tool)!.output.parse(result.structuredContent)
      return result.structuredContent as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
    }
    return { h, specs, call, ok }
  }
  const said = (result: CallToolResult) =>
    (result.content[0] as { text: string }).text

  describe(`the backend contract: ${name}`, () => {
    it("lists a tool only with its capability, and the backend's own last", () => {
      const { backend } = harness()
      const own = (backend.tools ?? []).map((t) => t.name)
      const bare: SessionBackend = { ...backend }
      for (const key of Object.keys(CAPABILITIES) as Cap[]) delete bare[key]
      delete bare.tools
      const names = (b: SessionBackend) => mcpTools(b).map((t) => t.name)
      expect(names(bare).sort()).toEqual([...ALWAYS].sort())
      for (const [key, added] of Object.entries(CAPABILITIES))
        expect(
          names({ ...bare, [key]: backend[key as Cap] })
            .filter((n) => !ALWAYS.includes(n))
            .sort(),
          key,
        ).toEqual(backend[key as Cap] ? [...added].sort() : [])
      expect(names(backend).slice(names(backend).length - own.length)).toEqual(
        own,
      )
    })

    it("refuses what is not one of its session ids", () => {
      const { backend, addSession } = harness()
      const id = addSession()
      expect(backend.sessionId(id)).toBe(id)
      expect(() => backend.sessionId("../etc")).toThrow(/session id/)
    })

    it("lists sessions, and leaves archived ones out unless asked", async () => {
      const { h, ok } = tools()
      const id = h.addSession()
      const other = h.addSession()
      expect(await ok("archive_session", { session_id: other })).toEqual({
        archived: true,
        already: false,
      })
      expect(await ok("archive_session", { session_id: other })).toMatchObject({
        already: true,
      })
      const ids = async (include_archived: boolean) =>
        (await ok("list_sessions", { include_archived })).sessions
          .map((s: { id: string }) => s.id)
          .sort()
      expect(await ids(false)).toEqual([id])
      expect(await ids(true)).toEqual([id, other].sort())
      expect((await ok("session_status", { session_id: other })).state).toBe(
        "done",
      )
      await ok("unarchive_session", { session_id: other })
      expect(await ids(false)).toEqual([id, other].sort())
    })

    it("renames a session", async () => {
      const { h, ok } = tools()
      const id = h.addSession()
      await ok("rename_session", { session_id: id, title: "New name" })
      const { session } = await ok("get_session", { session_id: id })
      expect(session.title).toBe("New name")
    })

    it("ends each turn with a result item, newer than what it wrote", async () => {
      const { h, ok } = tools()
      const id = h.addSession()
      for (const turn of ["one", "two"]) {
        h.hear(id, `ask ${turn}`)
        h.work(id, {
          thinking: "THOUGHTS",
          input: "TOOL INPUT",
          result: "TOOL RESULT",
          text: `did ${turn}`,
        })
        expect((await ok("session_status", { session_id: id })).state).toBe(
          "working",
        )
        h.endTurn(id, `done ${turn}`)
      }
      const status = await ok("session_status", { session_id: id })
      expect(status.state).toBe("waiting")
      // Items with no text (a tool used, named) may lie in between.
      expect(
        status.recent
          .filter((i: { text?: string }) => i.text !== undefined)
          .map((i: { kind: string; text: string }) => [i.kind, i.text]),
      ).toEqual(
        ["two", "one"].flatMap((turn) => [
          ["result", `done ${turn}`],
          ["assistant", `did ${turn}`],
          ["user", `ask ${turn}`],
        ]),
      )
      const seqs = status.recent.map((i: { seq: number }) => i.seq)
      expect(seqs).toEqual([...seqs].sort((a, b) => b - a))
      expect(status.messages.map((m: { text: string }) => m.text)).toEqual([
        "did two",
        "did one",
      ])
      expect(JSON.stringify(status)).not.toMatch(/THOUGHTS|TOOL INPUT|RESULT/)
    })

    it("cuts long text", async () => {
      const { h, ok } = tools()
      const id = h.addSession()
      h.hear(id, "x".repeat(MAX_ITEM_CHARS * 2))
      const { recent } = await ok("session_status", { session_id: id })
      expect(recent[0].text.length).toBeLessThanOrEqual(MAX_ITEM_CHARS + 1)
    })

    it("allows a permission prompt once, and only with its input as shown", async () => {
      const { h, call, ok } = tools()
      const id = h.addSession()
      h.askPermission(id, "req_1", "Bash", { command: "echo hi" })
      const status = await ok("session_status", { session_id: id })
      expect(status.state).toBe("needs_permission")
      expect(status.pending_permission).toMatchObject({
        request_id: "req_1",
        tool: "Bash",
        input: '{"command":"echo hi"}',
        input_withheld: null,
      })
      const allow = {
        session_id: id,
        request_id: "req_1",
        decision: "allow",
      }
      expect((await call("answer_permission", allow)).isError).toBe(true)
      expect(
        (
          await call("answer_permission", {
            ...allow,
            expected_input: '{"command":"rm"}',
          })
        ).isError,
      ).toBe(true)
      expect(h.answers()).toEqual([])
      const right = {
        ...allow,
        expected_input: status.pending_permission.input,
      }
      const both = await Promise.all([
        call("answer_permission", right),
        call("answer_permission", right),
      ])
      expect(both.map((r) => r.isError ?? false)).toEqual([false, true])
      expect(said(both[1]!)).toMatch(/answered once/)
      expect(h.answers()).toEqual([
        {
          requestId: "req_1",
          response: { kind: "allow", input: { command: "echo hi" } },
        },
      ])
    })

    it.each([
      ["a secret", { command: `echo sk-ant-oat01-${"a".repeat(40)}` }],
      ["hidden characters", { command: "echo \u202e hi" }],
      ["too much", { command: "x".repeat(MAX_SHOWN_INPUT_CHARS) }],
    ])(
      "withholds an input with %s, which can then only be denied",
      async (_why, input) => {
        const { h, call, ok } = tools()
        const id = h.addSession()
        h.askPermission(id, "req_1", "Bash", input)
        const { session } = await ok("get_session", { session_id: id })
        expect(session.pending_permission.input).toBeNull()
        expect(session.pending_permission.input_withheld).toBeTruthy()
        const answer = { session_id: id, request_id: "req_1" }
        expect(
          (
            await call("answer_permission", {
              ...answer,
              decision: "allow",
              expected_input: JSON.stringify(input),
            })
          ).isError,
        ).toBe(true)
        expect(h.answers()).toEqual([])
        await ok("answer_permission", { ...answer, decision: "deny" })
        expect(h.answers()).toEqual([
          {
            requestId: "req_1",
            response: { kind: "deny", message: "The owner denied this." },
          },
        ])
      },
    )

    it("answers a question once, and never as a permission", async () => {
      const { h, call, ok } = tools()
      const id = h.addSession()
      h.askQuestion(id, "req_q", QUESTIONS)
      const status = await ok("session_status", { session_id: id })
      expect(status.state).toBe("needs_answer")
      expect(status.pending_permission).toBeNull()
      expect(status.pending_question.questions[0].question).toBe("Which one?")
      const wrong = await call("answer_permission", {
        session_id: id,
        request_id: "req_q",
        decision: "deny",
      })
      expect(said(wrong)).toMatch(/answer_question/)
      const answer = {
        session_id: id,
        request_id: "req_q",
        answers: [{ question: "Which one?", choices: ["A"] }],
      }
      expect((await ok("answer_question", answer)).answers).toEqual([
        { question: "Which one?", answer: "A" },
      ])
      expect((await call("answer_question", answer)).isError).toBe(true)
      expect(h.answers()).toEqual([
        {
          requestId: "req_q",
          response: {
            kind: "allow",
            input: { ...QUESTIONS, answers: { "Which one?": "A" } },
          },
        },
      ])
    })

    it("serves what its optional capabilities answer", async () => {
      const { h, ok } = tools()
      const id = h.addSession()
      const { backend } = h
      if (backend.sideQuestions)
        expect(
          await ok("ask_session", { session_id: id, question: "Well?" }),
        ).toMatchObject({ answered: true, request_id: expect.any(String) })
      if (backend.environments)
        expect(
          (await ok("list_environments")).environments.length,
        ).toBeGreaterThan(0)
      if (backend.usage)
        expect((await ok("plan_usage")).summary).toMatch(/used/)
      if (backend.compaction)
        expect(await ok("compact_session", { session_id: id })).toMatchObject({
          sent: true,
        })
      if (backend.commands)
        expect(
          await ok("run_command", { session_id: id, command: "/model x" }),
        ).toMatchObject({ sent: true, compacted: null })
      if (backend.repos)
        expect(
          await ok("add_session_repos", {
            session_id: id,
            repos: ["kaperkunde/other"],
          }),
        ).toMatchObject({ requested: ["kaperkunde/other"] })
    })

    it("sends a message, interrupts and starts", async () => {
      const { h, ok } = tools()
      const id = h.addSession()
      expect(
        await ok("send_message", { session_id: id, message: "go" }),
      ).toEqual({ sent: true, interrupted: null })
      expect(await ok("interrupt_session", { session_id: id })).toMatchObject({
        sent: true,
      })
      const started = await ok("start_session", {
        repo: "kaperkunde/pcp",
        task: "Fix it",
      })
      expect(started.repos).toEqual(["kaperkunde/pcp"])
    })
  })
}

type Cap = keyof typeof CAPABILITIES
