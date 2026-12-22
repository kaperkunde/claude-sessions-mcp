/* eslint-disable @typescript-eslint/no-explicit-any -- answers read as untrusted JSON */
import { describe, expect, it } from "vitest"

import { EgressError } from "../src/egress.ts"
import {
  pendingFromEvents,
  summarise,
} from "../src/backends/subscription/events.ts"
import type { FakeAnthropic } from "./fake-api.ts"
import { setup } from "./helpers.ts"

/**
 * A session whose record names no readable prompt (worker requires_action,
 * its summary "Waiting on permission: AskUserQuestion", no pending_action),
 * as seen live on a session with subagents: the question is only an
 * unanswered can_use_tool control_request among its events.
 */

const ID = "cse_0123456789abcdef"

const QUESTIONS = [
  {
    question: "Which branch should I merge?",
    header: "Branch",
    multiSelect: false,
    options: [
      { label: "main", description: "Stable" },
      { label: "develop", description: "Next" },
    ],
  },
]

function questionRequest(extra: Record<string, unknown> = {}) {
  return {
    type: "control_request",
    request_id: "req_sub_1",
    request: {
      subtype: "can_use_tool",
      tool_name: "AskUserQuestion",
      tool_use_id: "toolu_sub_1",
      input: { questions: QUESTIONS },
    },
    ...extra,
  }
}

function waiting(events: Record<string, unknown>[], noise = 0) {
  const s = setup()
  s.fake.addSession(ID, {
    worker_status: "requires_action",
    external_metadata: {
      post_turn_summary: {
        status_detail: "Waiting on permission: AskUserQuestion",
      },
    },
  })
  for (const event of events) s.fake.addEvent(ID, event)
  for (let i = 0; i < noise; i++)
    s.fake.addEvent(ID, {
      type: "assistant",
      message: {
        content: [{ type: "tool_use", name: "SubagentHandback", input: {} }],
      },
    })
  return s
}

describe("a question only the events show", () => {
  it("is needs_answer with its questions in session_status and get_session", async () => {
    // A subagent's own request, older than the newest page of events.
    const s = waiting(
      [questionRequest({ parent_tool_use_id: "toolu_agent_1" })],
      150,
    )
    const status = await s.ok("session_status", { session_id: ID })
    expect(status.state).toBe("needs_answer")
    expect(status.pending_permission).toBeNull()
    expect(status.pending_question).toMatchObject({
      request_id: "req_sub_1",
      input_withheld: null,
      questions: [
        {
          question: "Which branch should I merge?",
          header: "Branch",
          kind: "choice",
          multi_select: false,
          options: [{ label: "main" }, { label: "develop" }],
        },
      ],
    })
    const { session } = (await s.ok("get_session", {
      session_id: ID,
    })) as any
    expect(session.pending_question.request_id).toBe("req_sub_1")
    expect(session.pending_permission).toBeNull()
  })

  it("is answered with answer_question as the CLI takes it", async () => {
    const s = waiting([questionRequest()])
    const sent = await s.ok("answer_question", {
      session_id: ID,
      request_id: "req_sub_1",
      answers: [
        { question: "Which branch should I merge?", choices: ["main"] },
      ],
    })
    expect(sent.sent).toBe(true)
    const posted = s.fake.posted.at(-1)!.body as any
    expect(posted.events[0].payload.response).toEqual({
      subtype: "success",
      request_id: "req_sub_1",
      response: {
        behavior: "allow",
        updatedInput: {
          questions: QUESTIONS,
          answers: { "Which branch should I merge?": "main" },
        },
        toolUseID: "toolu_sub_1",
      },
    })
  })

  it("is not pending once a response or a cancel followed it", () => {
    const events = (extra: Record<string, unknown>) =>
      [{ payload: extra }, { payload: questionRequest() }] as any[] // newest first
    expect(pendingFromEvents(events({ type: "assistant" }))?.requestId).toBe(
      "req_sub_1",
    )
    expect(
      pendingFromEvents(
        events({
          type: "control_response",
          response: { subtype: "success", request_id: "req_sub_1" },
        }),
      ),
    ).toBeUndefined()
    expect(
      pendingFromEvents(
        events({ type: "control_cancel_request", request_id: "req_sub_1" }),
      ),
    ).toBeUndefined()
  })

  it("is needs_answer with a note when only the summary names it", async () => {
    const s = waiting([])
    const status = await s.ok("session_status", { session_id: ID })
    expect(status.state).toBe("needs_answer")
    expect(status.pending_permission).toBeNull()
    expect(status.pending_question).toBeNull()
    expect(String(status.pending_note)).toContain("ask_session")
    const { session } = (await s.ok("get_session", {
      session_id: ID,
    })) as any
    expect(session.pending_note).toContain("claude.ai/code")
  })

  it("stays needs_permission for another tool's summary", async () => {
    const s = setup()
    s.fake.addSession(ID, {
      worker_status: "requires_action",
      external_metadata: {
        post_turn_summary: { status_detail: "Waiting on permission: Bash" },
      },
    })
    const status = await s.ok("session_status", { session_id: ID })
    expect(status.state).toBe("needs_permission")
    expect(status.pending_note).toBeNull()
  })
})

describe("question and answer events in the summary", () => {
  const event = (payload: Record<string, unknown>) => ({
    event_type: payload.type as string,
    payload,
  })
  const asked = event(questionRequest())
  const answered = event({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: "req_sub_1",
      response: {
        behavior: "allow",
        updatedInput: {
          questions: QUESTIONS,
          answers: { "Which branch should I merge?": "main, Other words" },
        },
      },
    },
  })
  const bashAsked = event({
    type: "control_request",
    request_id: "req_b",
    request: {
      subtype: "can_use_tool",
      tool_name: "Bash",
      tool_use_id: "toolu_b",
      input: { command: "echo super-private-command" },
    },
  })
  const bashDenied = event({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: "req_b",
      response: {
        behavior: "deny",
        message: "Not now",
        updatedInput: { command: "echo super-private-command" },
      },
    },
  })

  it("shows the question, the answer, and a permission with its decision", () => {
    const items = summarise([bashDenied, bashAsked, answered, asked] as any[])
    expect(items).toMatchObject([
      {
        kind: "permission_decision",
        decision: "deny",
        tool: "Bash",
        text: "Not now",
      },
      { kind: "permission_request", tool: "Bash", request_id: "req_b" },
      {
        kind: "answer",
        decision: "allow",
        request_id: "req_sub_1",
        answers: [
          {
            question: "Which branch should I merge?",
            answer: "main, Other words",
          },
        ],
      },
      {
        kind: "question",
        request_id: "req_sub_1",
        questions: [
          {
            question: "Which branch should I merge?",
            header: "Branch",
            options: ["main", "develop"],
          },
        ],
      },
    ])
    // Never a tool's input.
    expect(JSON.stringify(items)).not.toContain("super-private-command")
  })

  it("passes over a side question's or an interrupt's response", () => {
    expect(
      summarise([
        event({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: "x",
            response: { response: "An answer" },
          },
        }),
      ] as any[]),
    ).toEqual([])
  })

  it("reaches session_status's recent", async () => {
    const s = setup()
    s.fake.addSession(ID)
    s.fake.addEvent(ID, questionRequest())
    s.fake.addEvent(ID, answered.payload)
    const status = (await s.ok("session_status", { session_id: ID })) as any
    expect(status.recent.map((i: any) => i.kind)).toEqual([
      "answer",
      "question",
    ])
  })
})

describe("ask_session that gets no answer", () => {
  it("answers answered: false with a reason when a read runs out of time", async () => {
    const s = setup({
      transport: (fake) => async (request) => {
        if (
          request.method === "GET" &&
          request.path.includes("sort_order=desc")
        )
          throw new EgressError("api.anthropic.com did not answer in time.")
        return fake.transport(request)
      },
    })
    s.fake.addSession(ID)
    const answer = (await s.ok("ask_session", {
      session_id: ID,
      question: "status?",
      timeout_seconds: 40,
    })) as any
    expect(answer.answered).toBe(false)
    expect(answer.note).toContain("get_answer")
    expect(answer.note).toContain("slower")
  })

  it("says the worker took the question up when it showed progress", async () => {
    let sent: string | undefined
    let fake: FakeAnthropic | undefined
    const s = setup({
      transport: (f) => {
        fake = f
        return async (request) => {
          if (request.method === "POST")
            sent = JSON.parse(request.body ?? "{}").events[0].payload.request_id
          if (request.method === "GET" && sent)
            f.addEvent(ID, {
              type: "system",
              subtype: "control_request_progress",
              request_id: sent,
              status: "started",
            })
          return f.transport(request)
        }
      },
    })
    fake!.addSession(ID, {}, { silent: true })
    const answer = (await s.ok("ask_session", {
      session_id: ID,
      question: "status?",
      timeout_seconds: 5,
    })) as any
    expect(answer.answered).toBe(false)
    expect(answer.note).toContain("took the question up but")
  })
})
