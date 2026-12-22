import type { SessionBackend } from "../core/backend.ts"
import { MAX_STATUS_MESSAGES, POLL_PAGE } from "../core/rules.ts"
import type { Item, SessionStatus } from "../core/types.ts"

/**
 * A session's turns, read from its events. A turn has no id of its own, so
 * it is named by the sequence number of what ended the turn before it (0
 * for the first): the same from its first event on, and after a restart.
 *
 * A turn ends with a `result`; with the backend's other mark of a turn's
 * end, once the session has written something; or with an interrupt the
 * session answered, asked for while the turn had something in it. Messages
 * sent while a turn runs are part of that turn: one result may cover
 * several of them.
 */

export type Turn = {
  start: number
  /** Oldest first, without the result that ended it. */
  items: Item[]
  /** Set once there is evidence that it ended. */
  end?: {
    at: string | undefined
    result: Item | undefined
    interrupted: boolean
    failed: boolean
  }
}

export type Reading = {
  /** The newest page: what the session is doing now. */
  status: SessionStatus
  /** The turns that ended, oldest first. */
  ended: Turn[]
  /**
   * What came after the last end, perhaps nothing; undefined when what
   * was read does not reach back to where it started.
   */
  open: Turn | undefined
  /** Whether the reading reaches the start of the session. */
  complete: boolean
  /** The newest sequence number seen. */
  newest: number
}

/** Pages of POLL_PAGE events one reading goes back, at most. */
export const MAX_PAGES = 30
/** The sessions whose events are kept between readings. */
const MAX_SESSIONS = 30
/** Items kept of one session; past it, only the newest are. */
const MAX_ITEMS = 5000
/** How the sessions API names the result of a turn cut short. */
const CUT_SHORT = "error_during_execution"

type Known = {
  items: Map<number, Item>
  ends: Set<number>
  interrupts: Map<number, string>
  acknowledged: Set<string>
  failed: Set<number>
  /** To read what is older than all of it; null at the session's start. */
  older: string | null
  /** Set once older items were dropped: where the oldest turn kept starts. */
  base?: number
}

const fresh = (): Known => ({
  items: new Map(),
  ends: new Set(),
  interrupts: new Map(),
  acknowledged: new Set(),
  failed: new Set(),
  older: null,
})

/** Adds a page; its oldest item's number, or undefined without one. */
function add(known: Known, page: SessionStatus): number | undefined {
  let oldest: number | undefined
  for (const item of page.recent) {
    if (item.seq === undefined) continue
    known.items.set(item.seq, item)
    if (oldest === undefined || item.seq < oldest) oldest = item.seq
  }
  for (const seq of page.turns?.ends ?? []) known.ends.add(seq)
  for (const { seq, requestId } of page.turns?.interrupts ?? [])
    known.interrupts.set(seq, requestId)
  for (const id of page.turns?.acknowledged ?? []) known.acknowledged.add(id)
  for (const seq of page.turns?.failed ?? []) known.failed.add(seq)
  return oldest
}

export function splitTurns(
  known: Omit<Known, "older">,
  complete: boolean,
  /** Where this door's own interrupts ended a turn. */
  cuts: ReadonlySet<number> = new Set(),
): { ended: Turn[]; open: Turn | undefined } {
  type Entry = { seq: number; item?: Item; mark?: "end" | "interrupt" }
  const entries: Entry[] = [...known.items].map(([seq, item]) => ({
    seq,
    item,
  }))
  for (const seq of known.ends) entries.push({ seq, mark: "end" })
  for (const [seq, requestId] of known.interrupts)
    if (known.acknowledged.has(requestId))
      entries.push({ seq, mark: "interrupt" })
  for (const seq of cuts) entries.push({ seq, mark: "interrupt" })
  entries.sort((a, b) => a.seq - b.seq)

  const ended: Turn[] = []
  let start: number | undefined = known.base ?? (complete ? 0 : undefined)
  let items: Item[] = []
  /** A turn an interrupt just ended, whose own result may still follow. */
  let interrupted: Turn | undefined
  const close = (at: number, end: NonNullable<Turn["end"]>) => {
    // Without its start it is not named, so it is left out.
    const turn =
      start === undefined ? undefined : { start, items, end: { ...end } }
    if (turn) ended.push(turn)
    start = at
    items = []
    return turn
  }

  for (const { seq, item, mark } of entries) {
    const wrote = items.some((i) => i.kind === "assistant")
    if (!item) {
      if (mark === "interrupt" ? items.length === 0 : !wrote) continue
      const turn = close(seq, {
        at: items.at(-1)?.at,
        result: undefined,
        interrupted: mark === "interrupt",
        failed: false,
      })
      interrupted = mark === "interrupt" ? turn : undefined
    } else if (item.kind === "result") {
      const failed =
        known.failed.has(seq) || (item.outcome ?? "").startsWith("error")
      // The interrupted turn's own result, and what it still wrote.
      if (interrupted && !items.some((i) => i.kind === "user")) {
        interrupted.items.push(...items)
        items = []
        interrupted.end = {
          at: item.at,
          result: item,
          interrupted: true,
          failed,
        }
        interrupted = undefined
        continue
      }
      // The same, come after the next message: that message's turn has
      // written nothing yet, so the cut-short result is not its own.
      const next = items.findIndex((i) => i.kind === "user")
      if (
        interrupted &&
        item.outcome === CUT_SHORT &&
        !items.slice(next).some((i) => i.kind === "assistant")
      ) {
        interrupted.items.push(...items.slice(0, next))
        items = items.slice(next)
        interrupted.end = {
          at: item.at,
          result: item,
          interrupted: true,
          failed,
        }
        interrupted = undefined
        continue
      }
      interrupted = undefined
      close(seq, { at: item.at, result: item, interrupted: false, failed })
    } else items.push(item)
  }
  return {
    ended,
    open: start === undefined ? undefined : { start, items },
  }
}

export class TurnReader {
  private readonly sessions = new Map<string, Known>()
  private readonly cuts = new Map<string, Set<number>>()
  private readonly backend: Pick<SessionBackend, "status">

  private readonly maxItems: number

  constructor(
    backend: Pick<SessionBackend, "status">,
    limits: { maxItems?: number } = {},
  ) {
    this.backend = backend
    this.maxItems = limits.maxItems ?? MAX_ITEMS
  }

  /**
   * Drops the oldest items, keeping where the oldest turn left starts; false
   * when that start is not known, so that what is left cannot be used.
   */
  private trim(known: Known, cuts: ReadonlySet<number> | undefined): boolean {
    if (known.items.size <= this.maxItems) return true
    const seqs = [...known.items.keys()].sort((a, b) => a - b)
    const cut = seqs[seqs.length - this.maxItems - 1]!
    const { ended, open } = splitTurns(known, known.older === null, cuts)
    const base = [...ended, ...(open ? [open] : [])]
      .map((turn) => turn.start)
      .filter((start) => start <= cut)
      .at(-1)
    if (base === undefined) return false
    for (const seq of seqs) if (seq <= cut) known.items.delete(seq)
    for (const seq of known.ends) if (seq <= cut) known.ends.delete(seq)
    for (const seq of known.failed) if (seq <= cut) known.failed.delete(seq)
    for (const [seq, requestId] of known.interrupts)
      if (seq <= cut) {
        known.interrupts.delete(seq)
        known.acknowledged.delete(requestId)
      }
    known.base = Math.floor(base)
    known.older = null
    return true
  }

  /**
   * Ends the turn at `newest` as interrupted, for a backend whose events
   * do not show the interrupt. Kept in memory: a restart forgets it.
   */
  interrupted(id: string, newest: number): void {
    const cuts = this.cuts.get(id) ?? new Set<number>()
    cuts.add(newest + 0.5)
    this.cuts.set(id, cuts)
    if (this.cuts.size > MAX_SESSIONS)
      this.cuts.delete(this.cuts.keys().next().value!)
  }

  private page(id: string, cursor?: string): Promise<SessionStatus> {
    return this.backend.status(id, {
      events: POLL_PAGE,
      messages: cursor === undefined ? MAX_STATUS_MESSAGES : 0,
      ...(cursor !== undefined ? { cursor } : {}),
    })
  }

  /**
   * The session's turns: back to the event `since` when given (all there
   * is with 0), else at least back to the last turn's end.
   */
  async read(id: string, since?: number): Promise<Reading> {
    let known = this.sessions.get(id)
    // Older than what was kept: read it all again.
    if (since !== undefined && known?.base !== undefined && since < known.base)
      known = undefined
    const before = known ? Math.max(0, ...known.items.keys()) : 0
    const status = await this.page(id)
    let pages = 1
    let cursor = status.nextCursor
    if (known) {
      // Read forward to what is already known, or start again.
      let oldest = add(known, status)
      while (cursor !== null && !(oldest !== undefined && oldest <= before)) {
        if (pages >= MAX_PAGES) break
        const page = await this.page(id, cursor)
        pages++
        cursor = page.nextCursor
        oldest = add(known, page) ?? oldest
      }
      if (cursor !== null && !(oldest !== undefined && oldest <= before))
        known = undefined
      else if (cursor === null) {
        known.older = null
        delete known.base
      }
    }
    if (!known) {
      known = fresh()
      add(known, status)
      // What was read forward above is read again, older pages included.
      known.older = status.nextCursor
      pages = 1
    }

    const cuts = this.cuts.get(id)
    const enough = () => {
      if (known.older === null) return true
      if (since !== undefined)
        return [...known.items.keys()].some((seq) => seq <= since)
      const { ended, open } = splitTurns(known, false, cuts)
      return open !== undefined || ended.length > 0
    }
    while (!enough() && pages < MAX_PAGES) {
      const page = await this.page(id, known.older!)
      pages++
      known.older = page.nextCursor === known.older ? null : page.nextCursor
      add(known, page)
    }

    const complete = known.older === null && known.base === undefined
    const turns = splitTurns(known, complete, cuts)
    const newest = Math.max(0, ...known.items.keys())

    this.sessions.delete(id)
    if (this.trim(known, cuts)) this.sessions.set(id, known)
    if (this.sessions.size > MAX_SESSIONS)
      this.sessions.delete(this.sessions.keys().next().value!)

    return { status, ...turns, complete, newest }
  }
}
