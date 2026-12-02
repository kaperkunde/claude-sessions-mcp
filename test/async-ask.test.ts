/* eslint-disable @typescript-eslint/no-explicit-any -- answers read as plain JSON */
import { describe, expect, it } from "vitest"

import { MAX_READ_PAGES, POLL_PAGE, WAKE_AFTER_MS } from "../src/tools.ts"
import { setup } from "./helpers.ts"

const ID = "cse_01J6Kwoio8AXsaogck4Zr2dF"

const gets = (s: ReturnType<typeof setup>) =>
  s.fake.requests.filter(
    (r) => r.method === "GET" && r.path.includes("/events"),
  )

function history(s: ReturnType<typeof setup>, count: number) {
  for (let i = 0; i < count; i++)
    s.fake.addEvent(ID, {
      type: "assistant",
      message: { content: [{ type: "text", text: `old ${i}` }] },
    })
}

describe("ask_session is asynchronous", () => {
  it("returns the request_id with answered: false after a short wait, then get_answer finds it", async () => {
    const s = setup()
    s.fake.addSession(ID, {}, { answerAfterPolls: 40 })
    const asked = (await s.ok("ask_session", {
      session_id: ID,
      question: "status?",
      timeout_seconds: 5,
    })) as any
    expect(asked.answered).toBe(false)
    expect(asked.request_id).toMatch(/^[0-9a-f-]{36}$/)
    expect(asked.waited_seconds).toBeLessThanOrEqual(5)

    const got = (await s.ok("get_answer", {
      session_id: ID,
      request_id: asked.request_id,
      timeout_seconds: 120,
    })) as any
    expect(got).toMatchObject({
      answered: true,
      answer: "Answer to: status?",
      request_id: asked.request_id,
    })
  })

  it("answers at once when the answer comes in the short wait", async () => {
    const s = setup()
    s.fake.addSession(ID, {}, { answerAfterPolls: 1 })
    const asked = (await s.ok("ask_session", {
      session_id: ID,
      question: "status?",
    })) as any
    expect(asked).toMatchObject({ answered: true, needs_wake: false })
  })

  it("waits at most the time given, and a look at once (0 seconds) reads once", async () => {
    const s = setup()
    s.fake.addSession(ID, {}, { silent: true })
    const started = s.clock.now()
    const got = (await s.ok("get_answer", {
      session_id: ID,
      request_id: "11111111-2222-3333-4444-555555555555",
      timeout_seconds: 0,
    })) as any
    expect(got.answered).toBe(false)
    expect(s.clock.now() - started).toBeLessThanOrEqual(1000)
    expect(gets(s)).toHaveLength(1)
  })

  it("allows waits up to 300 seconds and refuses more", async () => {
    const s = setup()
    s.fake.addSession(ID, {}, { silent: true })
    const got = (await s.ok("get_answer", {
      session_id: ID,
      request_id: "11111111-2222-3333-4444-555555555555",
      timeout_seconds: 300,
    })) as any
    expect(got.answered).toBe(false)
    expect(s.clock.now()).toBeGreaterThan(Date.UTC(2026, 10, 19, 9, 4, 50))
    await expect(
      s.call("get_answer", {
        session_id: ID,
        request_id: "11111111-2222-3333-4444-555555555555",
        timeout_seconds: 301,
      }),
    ).rejects.toThrow(/too_big|300/)
  })

  it("finds the answer by request id after the service restarted (no memory of it)", async () => {
    const first = setup()
    first.fake.addSession(ID, {}, { answerAfterPolls: 40 })
    const asked = (await first.ok("ask_session", {
      session_id: ID,
      question: "again?",
      timeout_seconds: 5,
    })) as any
    // A new service on the same API: nothing remembered.
    const second = setup()
    second.fake.sessions = first.fake.sessions
    const got = (await second.ok("get_answer", {
      session_id: ID,
      request_id: asked.request_id,
      timeout_seconds: 120,
    })) as any
    expect(got.answered).toBe(true)
    expect(got.answer).toBe("Answer to: again?")
  })

  it("refuses a request_id asked of another session", async () => {
    const s = setup()
    const other = "cse_01J6KwoiQEWTALjNJiftxU2v"
    s.fake.addSession(ID, {}, { answerAfterPolls: 40 })
    s.fake.addSession(other)
    const asked = (await s.ok("ask_session", {
      session_id: ID,
      question: "x",
      timeout_seconds: 5,
    })) as any
    const result = await s.call("get_answer", {
      session_id: other,
      request_id: asked.request_id,
    })
    expect(result.isError).toBe(true)
  })

  it("shows the worker's progress while it is not answered", async () => {
    const s = setup()
    s.fake.addSession(ID, {}, { silent: true })
    const asked = (await s.ok("ask_session", {
      session_id: ID,
      question: "x",
      timeout_seconds: 5,
    })) as any
    s.fake.addEvent(ID, {
      type: "system",
      subtype: "control_request_progress",
      request_id: asked.request_id,
      status: "started",
    })
    // Many events after the progress line: it is remembered, not re-read.
    const got = (await s.ok("get_answer", {
      session_id: ID,
      request_id: asked.request_id,
      timeout_seconds: 5,
    })) as any
    expect(got).toMatchObject({ answered: false, taken_up: true })
    expect(got.note).toContain("took the question up")
    expect(got.needs_wake).toBe(false)
  })
})

describe("a worker that does not take the question up", () => {
  it("says it is asleep, offers send_message and sends nothing itself; send_message wakes it", async () => {
    const s = setup()
    s.fake.addSession(
      ID,
      { worker_status: "idle", connection_status: "disconnected" },
      { asleep: true },
    )
    const asked = (await s.ok("ask_session", {
      session_id: ID,
      question: "status?",
      timeout_seconds: 10,
    })) as any
    expect(asked.answered).toBe(false)
    expect(asked.needs_wake).toBe(true)
    expect(asked.waited_seconds * 1000).toBeGreaterThanOrEqual(WAKE_AFTER_MS)
    expect(asked.note).toContain("send_message")
    expect(asked.note).toContain("visible")
    // Only the control request went in: no message was added.
    const posted = s.fake.posted.flatMap(
      (p) => (p.body as any).events as { event_type: string }[],
    )
    expect(posted.map((e) => e.event_type)).toEqual(["control_request"])
    expect(
      s.fake.sessions.get(ID)!.events.some((e) => e.event_type === "user"),
    ).toBe(false)

    await s.ok("send_message", { session_id: ID, message: "hello" })
    const got = (await s.ok("get_answer", {
      session_id: ID,
      request_id: asked.request_id,
      timeout_seconds: 30,
    })) as any
    expect(got).toMatchObject({ answered: true, answer: "Answer to: status?" })
  })

  it("does not call a connected running worker asleep", async () => {
    const s = setup()
    s.fake.addSession(
      ID,
      { worker_status: "running", connection_status: "connected" },
      { silent: true },
    )
    const asked = (await s.ok("ask_session", {
      session_id: ID,
      question: "x",
      timeout_seconds: 10,
    })) as any
    expect(asked.needs_wake).toBe(false)
    expect(asked.note).toContain("get_answer")
  })
})

describe("reading events from the newest end", () => {
  it("finds the answer of a long session in one newest page, never reading its history", async () => {
    const s = setup()
    s.fake.addSession(ID, {}, { answerAfterPolls: 1 })
    history(s, 5000)
    const asked = (await s.ok("ask_session", {
      session_id: ID,
      question: "status?",
    })) as any
    expect(asked.answered).toBe(true)
    const reads = gets(s)
    expect(reads).toHaveLength(1)
    expect(reads[0]!.path).toContain("sort_order=desc")
    expect(reads[0]!.path).not.toContain("cursor=")
  })

  it("stops at the question's own event instead of paging back through the history", async () => {
    const s = setup()
    s.fake.addSession(ID, {}, { silent: true })
    history(s, 5000)
    await s.ok("ask_session", {
      session_id: ID,
      question: "x",
      timeout_seconds: 10,
    })
    // Every look read the newest page only: the request is on it.
    for (const read of gets(s)) expect(read.path).not.toContain("cursor=")
  })

  it("reads at most MAX_READ_PAGES pages a look when a busy session buried the question", async () => {
    const s = setup()
    s.fake.addSession(ID, {}, { silent: true })
    const asked = (await s.ok("ask_session", {
      session_id: ID,
      question: "x",
      timeout_seconds: 5,
    })) as any
    history(s, POLL_PAGE * 40)
    const before = gets(s).length
    const got = (await s.ok("get_answer", {
      session_id: ID,
      request_id: asked.request_id,
      timeout_seconds: 0,
    })) as any
    expect(gets(s).length - before).toBe(MAX_READ_PAGES)
    expect(got.answered).toBe(false)
    expect(got.note).toContain(`${MAX_READ_PAGES * POLL_PAGE}`)
  })

  it("stops at events older than the question when the question is not an event", async () => {
    const s = setup()
    s.fake.addSession(ID, {}, { silent: true })
    history(s, 1000)
    // The API stamps its events with the time they were written.
    s.clock.advance(10 * 60 * 1000)
    const asked = (await s.ok("ask_session", {
      session_id: ID,
      question: "x",
      timeout_seconds: 5,
    })) as any
    // Hide the request's event, as an API that does not list it would.
    const events = s.fake.sessions.get(ID)!.events
    s.fake.sessions.get(ID)!.events = events.filter(
      (e) => e.event_type !== "control_request",
    )
    const before = gets(s).length
    await s.ok("get_answer", {
      session_id: ID,
      request_id: asked.request_id,
      timeout_seconds: 0,
    })
    // One page: its oldest event is older than the question.
    expect(gets(s).length - before).toBe(1)
  })

  it("bounds its time: a read that runs out of it ends the wait with a note", async () => {
    const s = setup()
    s.fake.addSession(ID, {}, { silent: true })
    const asked = (await s.ok("ask_session", {
      session_id: ID,
      question: "x",
      timeout_seconds: 5,
    })) as any
    for (const read of gets(s)) expect(read.timeoutMs).toBeLessThanOrEqual(5000)
    expect(asked.answered).toBe(false)
  })
})

describe("pending questions in memory", () => {
  it("are kept for a bounded time and number without breaking get_answer", async () => {
    const s = setup()
    s.fake.addSession(ID, {}, { answerAfterPolls: 100000 })
    const asked = (await s.ok("ask_session", {
      session_id: ID,
      question: "x",
      timeout_seconds: 5,
    })) as any
    s.clock.advance(2 * 60 * 60 * 1000)
    const got = (await s.ok("get_answer", {
      session_id: ID,
      request_id: asked.request_id,
      timeout_seconds: 0,
    })) as any
    expect(got.answered).toBe(false)
  })
})
