import { Refusal } from "../../core/errors.ts"
import { ENVIRONMENT_ID } from "../../core/start.ts"
import type { Session, SessionDetail } from "../../core/types.ts"
import { clean } from "../../core/rules.ts"
import { sessionIdOf, sessionRepos } from "./api.ts"

/** The API's records, cut to what is shown. */

function str(value: unknown, max = 200): string | null {
  return typeof value === "string" ? clean(value, max) : null
}

/** A session record as the API answers it, cut to the fields shown. */
export function sessionView(raw: Record<string, unknown>): Session {
  const repo = sessionRepos(raw)[0] ?? null
  return {
    id: str(raw.id, 140) ?? "",
    title: str(raw.title) ?? "Untitled",
    status: str(raw.status ?? raw.session_status, 40) ?? "unknown",
    updated_at: str(raw.updated_at, 40),
    repo,
  }
}

/**
 * The environment to start in when none is named: the one the account marks
 * default (`is_default` or `default`), else one named exactly "Default",
 * else the first Anthropic cloud one.
 */
export function defaultEnvironment(
  raw: Record<string, unknown>[],
): string | undefined {
  const cloud = raw
    .map((r) => ({ raw: r, view: environmentView(r) }))
    .filter((e) => e.view.kind === "anthropic_cloud" && e.view.id)
  return (
    cloud.find((e) => e.raw.is_default === true || e.raw.default === true) ??
    cloud.find((e) => e.view.name === "Default") ??
    cloud[0]
  )?.view.id
}

/** A connector's name as a routine takes it: letters, digits, _ and -. */
export function connectorName(display: string): string {
  return (
    display
      .trim()
      .replace(/[\s.]+/g, "_")
      .replace(/[^A-Za-z0-9_-]/g, "")
      .slice(0, 60) || "connector"
  )
}

export function uniqueName(name: string, taken: Set<string>): string {
  let candidate = name
  for (let n = 2; taken.has(candidate); n++) candidate = `${name}_${n}`
  taken.add(candidate)
  return candidate
}

/** An environment as list_environments shows it. */
export function environmentView(raw: Record<string, unknown>) {
  const kind = str(raw.kind, 40) ?? "unknown"
  const id = kind === "self_hosted_pool" ? raw.pool_id : raw.environment_id
  return {
    id: typeof id === "string" && ENVIRONMENT_ID.test(id) ? id : "",
    name: str(raw.name, 120) ?? "Unnamed",
    kind,
  }
}

/** One session's record, the fields worth showing. */
export function sessionDetail(raw: Record<string, unknown>): SessionDetail {
  const config = (raw.config ?? {}) as {
    outcomes?: unknown
    model?: unknown
  }
  const outcomes = Array.isArray(config.outcomes) ? config.outcomes : []
  const git = outcomes
    .map((o: unknown) =>
      o && typeof o === "object"
        ? (o as { type?: unknown; git_info?: { branches?: unknown } })
        : undefined,
    )
    .find((o) => o?.type === "git_repository")?.git_info
  const branch = Array.isArray(git?.branches) ? git.branches[0] : undefined
  const metadata = (raw.external_metadata ?? {}) as {
    post_turn_summary?: { status_detail?: unknown }
    task_summary?: unknown
    turn?: { ended_at?: unknown }
  }
  const id = str(raw.id, 140) ?? ""
  return {
    ...sessionView(raw),
    repos: sessionRepos(raw),
    worker_status: str(raw.worker_status, 40),
    connection_status: str(raw.connection_status, 40),
    environment_id: str(raw.environment_id, 140),
    environment_kind: str(raw.environment_kind, 40),
    created_at: str(raw.created_at, 40),
    branch: str(branch, 200),
    model: str(config.model, 100),
    summary: str(
      metadata.post_turn_summary?.status_detail ?? metadata.task_summary,
      600,
    ),
    summary_as_of: timeOf(metadata.turn?.ended_at),
    url: SESSION_URL(id),
  }
}

/**
 * A time the record gives as epoch milliseconds (or an ISO text), as ISO
 * text; null when it is not a plausible one.
 */
export function timeOf(value: unknown): string | null {
  const ms =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.length <= 40
        ? Date.parse(value)
        : NaN
  // From 2020 to 2100: anything else is not a time this record means.
  if (!Number.isFinite(ms) || ms < 1_577_836_800_000 || ms > 4_102_444_800_000)
    return null
  return new Date(ms).toISOString()
}

export function SESSION_URL(id: string): string | null {
  return sessionIdOf(id) ? `https://claude.ai/code/${id}` : null
}

/** The session id in what a caller gives. */
export function requireSession(value: string): string {
  const id = sessionIdOf(value)
  if (!id) {
    throw new Refusal(
      "That is not a session id: use an id from list_sessions (cse_…) or a claude.ai/code address.",
    )
  }
  return id
}
