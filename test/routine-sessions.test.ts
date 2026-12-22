import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { ROUTINE_MARK } from "../src/backends/subscription/api.ts"
import {
  LOOKUP_CONCURRENCY,
  MAX_ROUTINE_LOOKUPS,
} from "../src/backends/subscription/routine-sessions.ts"
import {
  MAX_STARTED,
  STARTED_FILE,
} from "../src/backends/subscription/started.ts"
import { setup } from "./helpers.ts"

type Listed = { id: string; routine_id: string | null; updated_at: string }
const sessionsOf = (a: Record<string, unknown>) => a.sessions as Listed[]
const lookups = (s: ReturnType<typeof setup>) =>
  s.fake.requests.filter((r) => r.path.includes("trigger_id="))

describe("list_sessions and routine-started sessions", () => {
  it("shows a session start_session made, with its routine, which the plain list leaves out", async () => {
    const s = setup()
    s.fake.addSession("cse_plain0000001")
    const started = await s.ok("start_session", { repo: "a/b", task: "go" })
    const answer = await s.ok("list_sessions")
    const ids = sessionsOf(answer).map((x) => x.id)
    expect(ids).toContain(started.session_id)
    expect(
      sessionsOf(answer).find((x) => x.id === started.session_id)!.routine_id,
    ).toBe(started.routine_id)
    expect(
      sessionsOf(answer).find((x) => x.id === "cse_plain0000001")!.routine_id,
    ).toBeNull()
    expect(answer.note).toBeNull()
  })

  it("finds routine-started sessions by the routine's name when nothing was recorded", async () => {
    const s = setup()
    const started = await s.ok("start_session", { repo: "a/b", task: "go" })
    writeFileSync(join(s.dir, STARTED_FILE), "[]")
    // A routine of the owner's own, not made here: never looked up.
    s.fake.routines.push({ id: "trig_other", name: "Daily digest" })
    const answer = await s.ok("list_sessions")
    expect(sessionsOf(answer)).toMatchObject([
      { id: started.session_id, routine_id: started.routine_id },
    ])
    expect(lookups(s).map((r) => r.path)).toEqual([
      expect.stringContaining(`trigger_id=${started.routine_id}`),
    ])
    expect(s.fake.routines[0]!.name.startsWith(ROUTINE_MARK)).toBe(true)
  })

  it("finds them from the record alone when the routine list fails, and says so", async () => {
    const s = setup()
    const started = await s.ok("start_session", { repo: "a/b", task: "go" })
    s.fake.routineListFailure = 500
    const answer = await s.ok("list_sessions")
    expect(sessionsOf(answer).map((x) => x.id)).toEqual([started.session_id])
    expect(answer.note).toMatch(/routines could not be listed/)
  })

  it("de-duplicates by id and merges newest first within the limit", async () => {
    const s = setup()
    const first = await s.ok("start_session", { repo: "a/b", task: "one" })
    s.clock.advance(60_000)
    s.fake.addSession("cse_plain0000001", {
      updated_at: new Date(s.clock.now()).toISOString(),
    })
    s.clock.advance(60_000)
    const second = await s.ok("start_session", { repo: "a/b", task: "two" })
    // The plain list shows one of them too (as claude.ai once may): one row.
    s.fake.hiddenFromList.delete(first.session_id as string)
    const all = sessionsOf(await s.ok("list_sessions"))
    expect(all.map((x) => x.id)).toEqual([
      second.session_id,
      "cse_plain0000001",
      first.session_id,
    ])
    expect(all[2]!.routine_id).toBe(first.routine_id)
    const two = sessionsOf(await s.ok("list_sessions", { limit: 2 }))
    expect(two.map((x) => x.id)).toEqual([
      second.session_id,
      "cse_plain0000001",
    ])
  })

  it("does not look up a routine whose session the plain list already shows", async () => {
    const s = setup()
    const started = await s.ok("start_session", { repo: "a/b", task: "go" })
    s.fake.hiddenFromList.clear()
    const answer = await s.ok("list_sessions")
    expect(sessionsOf(answer)).toHaveLength(1)
    expect(sessionsOf(answer)[0]!.routine_id).toBe(started.routine_id)
    expect(lookups(s)).toHaveLength(0)
  })

  it("respects include_archived for routine-started sessions", async () => {
    const s = setup()
    const started = await s.ok("start_session", { repo: "a/b", task: "go" })
    s.fake.sessions.get(started.session_id as string)!.record.status =
      "archived"
    expect(sessionsOf(await s.ok("list_sessions"))).toHaveLength(0)
    const all = await s.ok("list_sessions", { include_archived: true })
    expect(sessionsOf(all)).toHaveLength(1)
  })

  it("bounds the lookups, and runs them a few at a time", async () => {
    const s = setup()
    const total = MAX_ROUTINE_LOOKUPS + 5
    for (let i = 0; i < total; i++) {
      s.clock.advance(1000)
      await s.ok("start_session", { repo: "a/b", task: `task ${i}` })
    }
    let live = 0
    let peak = 0
    const inner = s.fake.transport
    const transport = async (r: Parameters<typeof inner>[0]) => {
      const lookup = r.path.includes("trigger_id=")
      if (lookup) peak = Math.max(peak, ++live)
      try {
        if (lookup) await new Promise((x) => setTimeout(x, 5))
        return await inner(r)
      } finally {
        if (lookup) live--
      }
    }
    const t = setup({ dir: s.dir, transport: () => transport })
    t.fake.sessions = s.fake.sessions
    t.fake.routines = s.fake.routines
    t.fake.hiddenFromList = s.fake.hiddenFromList
    // Every routine is known twice (record and list), still one lookup each.
    const answer = await t.ok("list_sessions", { limit: 100 })
    expect(sessionsOf(answer)).toHaveLength(MAX_ROUTINE_LOOKUPS)
    expect(lookups(s)).toHaveLength(MAX_ROUTINE_LOOKUPS)
    expect(peak).toBeGreaterThan(1)
    expect(peak).toBeLessThanOrEqual(LOOKUP_CONCURRENCY)
    expect(answer.note).toMatch(
      new RegExp(`newest ${MAX_ROUTINE_LOOKUPS} of ${total} routines`),
    )
    // Newest first: the ones left out are the oldest.
    expect(
      sessionsOf(answer)[0]!.updated_at >=
        sessionsOf(answer).at(-1)!.updated_at,
    ).toBe(true)
  })

  it("reads at most three pages of routines, and says when more were left", async () => {
    const s = setup()
    s.fake.routinePageSize = 1
    for (let i = 0; i < 5; i++)
      s.fake.routines.push({ id: `trig_x${i}`, name: "Other" })
    const answer = await s.ok("list_sessions")
    const pages = s.fake.requests.filter((r) =>
      r.path.startsWith("/v1/code/triggers"),
    )
    expect(pages).toHaveLength(3)
    expect(answer.note).toMatch(/first 300 routines/)
  })

  it("a failed lookup adds a note and keeps the rest of the list", async () => {
    const s = setup()
    s.fake.addSession("cse_plain0000001")
    const a = await s.ok("start_session", { repo: "a/b", task: "one" })
    const b = await s.ok("start_session", { repo: "a/b", task: "two" })
    s.fake.routineLookupFailures.set(a.routine_id as string, 500)
    const result = await s.call("list_sessions")
    expect(result.isError).toBeFalsy()
    const answer = result.structuredContent as Record<string, unknown>
    expect(
      sessionsOf(answer)
        .map((x) => x.id)
        .sort(),
    ).toEqual(["cse_plain0000001", b.session_id as string].sort())
    expect(answer.note).toMatch(/1 of 2 routines could not be read/)
  })
})

describe("the record of started sessions", () => {
  it("holds ids and a time only, in the config folder", async () => {
    const s = setup()
    const started = await s.ok("start_session", {
      repo: "a/b",
      task: "secret?",
    })
    const text = readFileSync(join(s.dir, STARTED_FILE), "utf8")
    expect(JSON.parse(text)).toEqual([
      {
        routine_id: started.routine_id,
        session_id: started.session_id,
        created_at: new Date(s.clock.now()).toISOString(),
      },
    ])
    expect(text).not.toContain("secret?")
    expect(text).not.toContain("a/b")
  })

  it("drops the oldest past its bound, and ignores what is not a record", () => {
    const s = setup()
    const log = s.deps.started!
    writeFileSync(join(s.dir, STARTED_FILE), "not json")
    expect(log.read()).toEqual([])
    for (let i = 0; i < MAX_STARTED + 5; i++)
      log.record({
        routine_id: `trig_${i}`,
        session_id: `cse_${i}`,
        created_at: "2026-11-19T09:00:00.000Z",
      })
    const kept = log.read()
    expect(kept).toHaveLength(MAX_STARTED)
    expect(kept[0]!.routine_id).toBe("trig_5")
    expect(kept.at(-1)!.routine_id).toBe(`trig_${MAX_STARTED + 4}`)
    writeFileSync(
      join(s.dir, STARTED_FILE),
      JSON.stringify([{ routine_id: "x y", session_id: 1 }, kept[0]]),
    )
    expect(log.read()).toEqual([kept[0]])
  })
})
