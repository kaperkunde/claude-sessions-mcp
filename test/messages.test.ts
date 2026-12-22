import { describe, expect, it } from "vitest"

import { EgressError } from "../src/egress.ts"
import { itemOf, messageOf } from "../src/backends/subscription/events.ts"
import { MESSAGE_SCAN_PAGES, POLL_PAGE, timeOf } from "../src/tools.ts"
import { setup } from "./helpers.ts"

/**
 * kaperkunde/pcp#224: a busy session's subagents and tools write most of
 * its events, so its own words fell out of session_status's window and a
 * caller took it for hung. session_status now gives its latest text
 * messages however far back, marks a subagent's steps, and says when it
 * last wrote and when anything last happened; get_session says how old
 * its summary is.
 */

const ID = "cse_0123456789abcdef"

type Message = { seq?: number; at?: string; text: string }
type Status = {
  state: string
  recent: { kind: string; text?: string; tools?: string[]; subagent?: true }[]
  messages: Message[]
  messages_note: string | null
  last_text_at: string | null
  last_event_at: string | null
}

const said = (text: string) => ({
  type: "assistant",
  message: { content: [{ type: "text", text }] },
})

/** One step of a subagent: a Bash call and its result. */
function subagentStep(s: ReturnType<typeof setup>, n: number) {
  s.fake.addEvent(ID, {
    type: "assistant",
    parent_tool_use_id: "toolu_agent1",
    message: {
      content: [
        { type: "text", text: `SUBAGENT NOTE ${n}` },
        { type: "tool_use", name: "Bash", input: { command: "curl x" } },
      ],
    },
  })
  s.fake.addEvent(ID, {
    type: "user",
    parent_tool_use_id: "toolu_agent1",
    message: {
      content: [{ type: "tool_result", tool_use_id: "t", content: "OUT" }],
    },
  })
}

const eventRequests = (s: ReturnType<typeof setup>) =>
  s.fake.requests.filter((r) => r.path.includes("/events?"))

describe("session_status's messages (#224)", () => {
  it("finds the session's own words behind a subagent's many steps", async () => {
    const s = setup()
    s.fake.addSession(ID, { worker_status: "running" })
    s.fake.addEvent(ID, { type: "user", message: { content: "Order it" } })
    s.fake.addEvent(ID, said("Ordering the frame now."))
    s.clock.advance(60_000)
    s.fake.addEvent(ID, said("I'm not stuck: the order is done."))
    const saidAt = new Date(s.clock.now()).toISOString()
    s.fake.addEvent(ID, {
      type: "assistant",
      message: {
        content: [
          { type: "thinking", thinking: "SECRET THOUGHTS" },
          { type: "tool_use", name: "Agent", input: { prompt: "research" } },
        ],
      },
    })
    for (let n = 0; n < 120; n++) {
      s.clock.advance(1000)
      subagentStep(s, n)
    }
    const lastAt = new Date(s.clock.now()).toISOString()

    const status = (await s.ok("session_status", {
      session_id: ID,
    })) as Status
    expect(status.state).toBe("working")
    // The window of 30 events is all the subagent's, and says so.
    expect(status.recent.length).toBeGreaterThan(0)
    expect(status.recent.every((r) => r.subagent === true)).toBe(true)
    expect(status.recent[0]).toMatchObject({
      kind: "assistant",
      text: "SUBAGENT NOTE 119",
      tools: ["Bash"],
      subagent: true,
    })
    // Its own words, newest first, from beyond that window.
    expect(status.messages.map((m) => m.text)).toEqual([
      "I'm not stuck: the order is done.",
      "Ordering the frame now.",
    ])
    expect(status.messages_note).toBeNull()
    expect(status.last_text_at).toBe(saidAt)
    expect(status.last_event_at).toBe(lastAt)
    const text = JSON.stringify(status)
    expect(text).not.toContain("SECRET THOUGHTS")
    expect(text).not.toContain("curl x")
    expect(text).not.toContain('"OUT"')
  })

  it("gives as many as asked, newest first, never a subagent's or a person's", async () => {
    const s = setup()
    s.fake.addSession(ID)
    for (let n = 1; n <= 5; n++) {
      s.fake.addEvent(ID, said(`update ${n}`))
      s.fake.addEvent(ID, { type: "user", message: { content: `person ${n}` } })
      subagentStep(s, n)
    }
    const two = (await s.ok("session_status", {
      session_id: ID,
      messages: 2,
    })) as Status
    expect(two.messages.map((m) => m.text)).toEqual(["update 5", "update 4"])
    expect(two.messages[0]).toEqual({
      seq: expect.any(Number),
      at: expect.any(String),
      text: "update 5",
    })
    const all = (await s.ok("session_status", {
      session_id: ID,
      messages: 10,
    })) as Status
    // The start of its history was reached: all there are, no note.
    expect(all.messages.map((m) => m.text)).toEqual([
      "update 5",
      "update 4",
      "update 3",
      "update 2",
      "update 1",
    ])
    expect(all.messages_note).toBeNull()
  })

  it("stays the newest whatever page of recent the cursor reads", async () => {
    const s = setup()
    s.fake.addSession(ID)
    for (let n = 0; n < 12; n++) s.fake.addEvent(ID, said(`step ${n}`))
    const first = (await s.ok("session_status", {
      session_id: ID,
      events: 5,
    })) as Status & { next_cursor: string }
    const older = (await s.ok("session_status", {
      session_id: ID,
      events: 5,
      cursor: first.next_cursor,
    })) as Status
    expect(older.recent[0]!.text).toBe("step 6")
    expect(older.messages.map((m) => m.text)).toEqual([
      "step 11",
      "step 10",
      "step 9",
    ])
    expect(older.last_event_at).toBe(first.last_event_at)
  })

  it("reads back at most its bound, and says so when it found too few", async () => {
    const s = setup()
    s.fake.addSession(ID)
    s.fake.addEvent(ID, said("Far back."))
    for (let n = 0; n < MESSAGE_SCAN_PAGES * POLL_PAGE; n++)
      s.fake.addEvent(ID, {
        type: "assistant",
        message: { content: [{ type: "tool_use", name: "Read", input: {} }] },
      })
    const status = (await s.ok("session_status", {
      session_id: ID,
    })) as Status
    expect(status.messages).toEqual([])
    expect(status.last_text_at).toBeNull()
    expect(status.last_event_at).toEqual(expect.any(String))
    expect(status.messages_note).toMatch(
      new RegExp(
        `No text messages are among its newest ${MESSAGE_SCAN_PAGES * POLL_PAGE} events`,
      ),
    )
    // The window, and the bounded read back: nothing more.
    expect(eventRequests(s)).toHaveLength(1 + MESSAGE_SCAN_PAGES)
  })

  it("reads nothing more with messages: 0", async () => {
    const s = setup()
    s.fake.addSession(ID)
    s.fake.addEvent(ID, said("Hello."))
    const status = (await s.ok("session_status", {
      session_id: ID,
      messages: 0,
    })) as Status
    expect(status.messages).toEqual([])
    expect(status.last_text_at).toBeNull()
    expect(status.last_event_at).toEqual(expect.any(String))
    expect(eventRequests(s)).toHaveLength(1)
  })

  it("answers what it found when reading back is slow", async () => {
    let reads = 0
    const s = setup({
      transport: (fake) => async (request) => {
        // The window's read and the first page back go through; the next
        // page back runs out of time.
        if (request.path.includes("/events?limit=100") && ++reads > 1)
          throw new EgressError("The request timed out.")
        return fake.transport(request)
      },
    })
    s.fake.addSession(ID)
    s.fake.addEvent(ID, said("Older words."))
    for (let n = 0; n < 60; n++) subagentStep(s, n)
    s.fake.addEvent(ID, said("Newest words."))
    for (let n = 0; n < 40; n++) subagentStep(s, n)
    const status = (await s.ok("session_status", {
      session_id: ID,
    })) as Status
    expect(status.messages.map((m) => m.text)).toEqual(["Newest words."])
    expect(status.messages_note).toMatch(
      /slow, so only its newest 100 were looked through/,
    )
  })

  it("masks what looks like a credential in a message", async () => {
    const s = setup()
    s.fake.addSession(ID)
    s.fake.addEvent(
      ID,
      said("Use sk-ant-oat01-abcdefghijklmnopqrstuvwxyz0123 to deploy."),
    )
    const status = (await s.ok("session_status", {
      session_id: ID,
    })) as Status
    expect(status.messages[0]!.text).not.toContain("sk-ant-oat01")
    expect(status.messages[0]!.text).toContain("to deploy.")
  })
})

describe("reading a subagent's events", () => {
  const wrap = (payload: Record<string, unknown>) => ({
    event_type: payload.type,
    sequence_num: 7,
    created_at: "2026-12-09T13:32:02Z",
    payload,
  })

  it("marks a subagent's step, and keeps it out of messages", () => {
    const step = wrap({
      type: "assistant",
      parent_tool_use_id: "toolu_1",
      message: { content: [{ type: "text", text: "checking" }] },
    })
    expect(itemOf(step)).toMatchObject({ kind: "assistant", subagent: true })
    expect(messageOf(step)).toBeUndefined()
    const own = wrap({ ...said("Done."), parent_tool_use_id: null })
    expect(itemOf(own)).not.toHaveProperty("subagent")
    expect(messageOf(own)).toEqual({
      seq: 7,
      at: "2026-12-09T13:32:02Z",
      text: "Done.",
    })
  })

  it("gives no message for a tool call, thinking or a person's text", () => {
    for (const payload of [
      {
        type: "assistant",
        message: { content: [{ type: "tool_use", name: "Bash", input: {} }] },
      },
      { type: "assistant", message: { content: [{ type: "thinking" }] } },
      { type: "user", message: { content: "Please go on" } },
      { type: "result", subtype: "success", result: "All done." },
    ])
      expect(messageOf(wrap(payload))).toBeUndefined()
  })
})

describe("the summary's age (#224)", () => {
  it("is the record's last turn end, and null when it gives none", async () => {
    const s = setup()
    s.fake.addSession(ID, {
      external_metadata: {
        post_turn_summary: { status_detail: "Awaiting go-ahead" },
      },
    })
    const { session } = (await s.ok("get_session", { session_id: ID })) as {
      session: { summary: string; summary_as_of: string | null }
    }
    expect(session.summary).toBe("Awaiting go-ahead")
    expect(session.summary_as_of).toBeNull()
  })

  it("reads a time as epoch milliseconds or ISO text, and nothing else", () => {
    expect(timeOf(1796823377615)).toBe("2026-12-09T13:36:17.615Z")
    expect(timeOf("2026-12-09T13:36:17Z")).toBe("2026-12-09T13:36:17.000Z")
    for (const value of [undefined, null, 0, 1796823377, "soon", {}, NaN])
      expect(timeOf(value)).toBeNull()
  })
})
