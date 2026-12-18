/**
 * The plan usage answer (`GET /api/oauth/usage`, README.md, "The API it
 * relies on"), read as untrusted input: only numbers and dates survive,
 * and nothing else of the body is passed on.
 */

export type UsageWindow = {
  /** The API's key: `five_hour`, `seven_day`, `seven_day_sonnet`, … */
  key: string
  label: string
  used_percent: number
  resets_at: string | null
}

export type ExtraUsage = {
  enabled: boolean
  used_percent: number | null
  used_credits: number | null
  monthly_limit: number | null
}

export type PlanUsage = {
  five_hour: UsageWindow | null
  weekly: UsageWindow[]
  extra_usage: ExtraUsage | null
}

const WEEKLY_LABELS: Record<string, string> = {
  seven_day: "weekly, all models",
  seven_day_sonnet: "weekly, Sonnet",
  seven_day_opus: "weekly, Opus",
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function window(
  key: string,
  label: string,
  value: unknown,
): UsageWindow | null {
  const row = record(value)
  const used = number(row?.utilization)
  if (row === undefined || used === null) return null
  const at = typeof row.resets_at === "string" ? Date.parse(row.resets_at) : NaN
  return {
    key,
    label,
    used_percent: Math.round(used * 10) / 10,
    resets_at: Number.isNaN(at) ? null : new Date(at).toISOString(),
  }
}

export function parsePlanUsage(body: Record<string, unknown>): PlanUsage {
  const weekly: UsageWindow[] = []
  for (const key of Object.keys(body)) {
    if (!/^seven_day(?:_[a-z0-9_]{1,40})?$/.test(key)) continue
    const label =
      WEEKLY_LABELS[key] ?? `weekly, ${key.slice("seven_day_".length)}`
    const found = window(key, label, body[key])
    if (found) weekly.push(found)
  }
  // All models first, then the rest as the API lists them.
  weekly.sort(
    (a, b) => Number(b.key === "seven_day") - Number(a.key === "seven_day"),
  )
  const extra = record(body.extra_usage)
  return {
    five_hour: window("five_hour", "5-hour block", body.five_hour),
    weekly,
    extra_usage:
      extra === undefined
        ? null
        : {
            enabled: extra.is_enabled === true,
            used_percent: number(extra.utilization),
            used_credits: number(extra.used_credits),
            monthly_limit: number(extra.monthly_limit),
          },
  }
}

const DAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
]

function clock(at: Date): string {
  return `${String(at.getUTCHours()).padStart(2, "0")}:${String(at.getUTCMinutes()).padStart(2, "0")} UTC`
}

function percent(value: number): string {
  return `${Number.isInteger(value) ? value : value.toFixed(1)}%`
}

function resets(window: UsageWindow, weekday: boolean): string {
  if (window.resets_at === null) return "no reset time given"
  const at = new Date(window.resets_at)
  return `resets ${weekday ? `${DAYS[at.getUTCDay()]!} ` : "at "}${clock(at)}`
}

/** One line, easy to read aloud. */
export function usageLine(usage: PlanUsage): string {
  const parts: string[] = []
  if (usage.five_hour)
    parts.push(
      `5-hour block: ${percent(usage.five_hour.used_percent)} used, ${resets(usage.five_hour, false)}`,
    )
  for (const w of usage.weekly) {
    const name = w.key === "seven_day" ? "weekly" : w.label
    parts.push(`${name}: ${percent(w.used_percent)} used, ${resets(w, true)}`)
  }
  const extra = usage.extra_usage
  if (extra?.enabled && extra.used_percent !== null)
    parts.push(`extra usage: ${percent(extra.used_percent)} of its limit used`)
  return parts.join("; ")
}
