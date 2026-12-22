import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs"
import { randomBytes } from "node:crypto"
import { join } from "node:path"

import { ROUTINE_ID } from "./api.ts"
import type { Logger } from "../../log.ts"

/**
 * The sessions start_session made: `{routine_id, session_id, created_at}`
 * each, newest last, in a small file in the config folder (the service's
 * one volume). Only ids and a time: nothing secret. list_sessions reads
 * it to find routine-started sessions the plain list leaves out, also
 * where the account's routines cannot be listed.
 */
export const STARTED_FILE = "started-sessions.json"
/** The newest this many are kept; older ones are dropped. */
export const MAX_STARTED = 300

export type StartedSession = {
  routine_id: string
  session_id: string
  created_at: string
}

const SESSION_ID = /^[A-Za-z0-9_-]{3,140}$/

function valid(value: unknown): StartedSession | null {
  if (!value || typeof value !== "object") return null
  const v = value as Record<string, unknown>
  if (
    typeof v.routine_id !== "string" ||
    !ROUTINE_ID.test(v.routine_id) ||
    typeof v.session_id !== "string" ||
    !SESSION_ID.test(v.session_id) ||
    typeof v.created_at !== "string" ||
    Number.isNaN(Date.parse(v.created_at))
  )
    return null
  return {
    routine_id: v.routine_id,
    session_id: v.session_id,
    created_at: v.created_at,
  }
}

export class StartedLog {
  private readonly dir: string
  private readonly logger: Logger
  private readonly file: string

  constructor(dir: string, logger: Logger) {
    this.dir = dir
    this.logger = logger
    this.file = join(dir, STARTED_FILE)
  }

  /** What the file holds, oldest first; none when it is missing or unreadable. */
  read(): StartedSession[] {
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as unknown
      if (!Array.isArray(parsed)) return []
      return parsed
        .map(valid)
        .filter((e): e is StartedSession => e !== null)
        .slice(-MAX_STARTED)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        this.logger.warn("started_unreadable")
      return []
    }
  }

  /** Adds one, drops the oldest past the bound, writes whole and renames into place. */
  record(entry: StartedSession): void {
    const kept = this.read().filter((e) => e.session_id !== entry.session_id)
    const next = [...kept, entry].slice(-MAX_STARTED)
    const part = `${this.file}.${randomBytes(6).toString("hex")}.part`
    let fd: number | undefined
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      fd = openSync(part, "wx", 0o600)
      writeSync(fd, JSON.stringify(next))
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      renameSync(part, this.file)
    } catch {
      if (fd !== undefined) closeSync(fd)
      try {
        unlinkSync(part)
      } catch {
        // already gone
      }
      // The session started all the same: not recording it is no failure.
      this.logger.warn("started_unwritable")
    }
  }
}
