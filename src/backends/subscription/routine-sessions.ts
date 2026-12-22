import { ApiError, ROUTINE_MARK, type SessionsApi } from "./api.ts"
import { RenewalError, SignedOut } from "../../credentials.ts"
import type { Logger } from "../../log.ts"
import type { StartedLog } from "./started.ts"

/**
 * Sessions start_session made are started by a routine, and the plain
 * sessions list leaves those out: they come only from
 * `GET /v1/code/sessions?trigger_id=<routine>`. list_sessions finds the
 * routines two ways, the account's routine list (the ones whose name
 * starts with ROUTINE_MARK) and the file of what start_session started
 * (started.ts), and looks each one up, within the bounds below.
 */

/** Pages (of 100) of the routine list read at most. */
export const MAX_ROUTINE_PAGES = 3
/** Routines whose sessions are looked up at most, per list_sessions. */
export const MAX_ROUTINE_LOOKUPS = 10
/** Lookups in flight at once. */
export const LOOKUP_CONCURRENCY = 4

export type Listed = {
  raw: Record<string, unknown>
  routineId: string | null
}

function stamp(raw: Record<string, unknown>): number {
  for (const key of ["updated_at", "created_at"]) {
    const value = raw[key]
    if (typeof value === "string") {
      const ms = Date.parse(value)
      if (!Number.isNaN(ms)) return ms
    }
  }
  return Number.NEGATIVE_INFINITY
}

function sessionKey(raw: Record<string, unknown>): string | null {
  return typeof raw.id === "string" && raw.id !== "" ? raw.id : null
}

/**
 * The plain list's sessions and the ones routines started, each id once
 * with its routine when it has one, newest first. `notes` say what could
 * not be read or was left out.
 */
export async function withRoutineSessions(
  api: SessionsApi,
  log: StartedLog | undefined,
  plain: Record<string, unknown>[],
  logger: Logger,
): Promise<{ sessions: Listed[]; notes: string[] }> {
  const notes: string[] = []
  const started = log?.read() ?? []
  const plainIds = new Set(plain.map(sessionKey))
  const routineOfSession = new Map(
    started.map((e) => [e.session_id, e.routine_id]),
  )

  // Routines to look up, newest first where a time is known.
  const candidates = new Map<string, number | null>()
  const covered = new Set<string>()
  for (const e of started) {
    if (plainIds.has(e.session_id)) covered.add(e.routine_id)
    else candidates.set(e.routine_id, Date.parse(e.created_at))
  }
  try {
    const { routines, truncated } = await api.listRoutines(MAX_ROUTINE_PAGES)
    for (const r of routines) {
      if (!r.name.startsWith(ROUTINE_MARK)) continue
      if (covered.has(r.id) || candidates.has(r.id)) continue
      const ms = r.createdAt === null ? Number.NaN : Date.parse(r.createdAt)
      candidates.set(r.id, Number.isNaN(ms) ? null : ms)
    }
    if (truncated)
      notes.push(
        `Only the first ${MAX_ROUTINE_PAGES * 100} routines were read, so older routine-started sessions may be missing.`,
      )
  } catch (error) {
    if (error instanceof SignedOut || error instanceof RenewalError) throw error
    logger.warn("routines_unlisted", {
      status: error instanceof ApiError ? error.status : undefined,
    })
    notes.push(
      "The account's routines could not be listed, so only the sessions start_session recorded are shown: older routine-started sessions may be missing.",
    )
  }

  let ids = [...candidates.entries()]
    .sort(
      (a, b) =>
        (b[1] ?? Number.NEGATIVE_INFINITY) - (a[1] ?? Number.NEGATIVE_INFINITY),
    )
    .map(([id]) => id)
  if (ids.length > MAX_ROUTINE_LOOKUPS) {
    notes.push(
      `Only the newest ${MAX_ROUTINE_LOOKUPS} of ${ids.length} routines were looked up, so some routine-started sessions may be missing.`,
    )
    ids = ids.slice(0, MAX_ROUTINE_LOOKUPS)
  }

  const found: { routineId: string; raw: Record<string, unknown> }[] = []
  let failed = 0
  let next = 0
  const worker = async () => {
    while (next < ids.length) {
      const routineId = ids[next++]!
      try {
        for (const raw of await api.routineSessionRecords(routineId))
          found.push({ routineId, raw })
      } catch (error) {
        if (error instanceof SignedOut || error instanceof RenewalError)
          throw error
        failed++
        logger.warn("routine_sessions_unread", {
          status: error instanceof ApiError ? error.status : undefined,
        })
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(LOOKUP_CONCURRENCY, ids.length) }, worker),
  )
  if (failed > 0)
    notes.push(
      `The sessions of ${failed} of ${ids.length} routines could not be read, so some routine-started sessions may be missing.`,
    )

  const merged = new Map<string, Listed>()
  for (const raw of plain) {
    const id = sessionKey(raw)
    if (id === null || merged.has(id)) continue
    merged.set(id, { raw, routineId: routineOfSession.get(id) ?? null })
  }
  for (const { routineId, raw } of found) {
    const id = sessionKey(raw)
    if (id === null) continue
    const have = merged.get(id)
    if (have) have.routineId ??= routineId
    else merged.set(id, { raw, routineId })
  }
  // Array.sort is stable: equal times keep the plain list's order.
  const sessions = [...merged.values()].sort(
    (a, b) => stamp(b.raw) - stamp(a.raw),
  )
  return { sessions, notes }
}
