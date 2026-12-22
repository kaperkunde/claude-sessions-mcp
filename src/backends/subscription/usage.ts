/**
 * The plan usage answer (`GET /api/oauth/usage`, README.md, "The API it
 * relies on"), read as untrusted input: only numbers and dates survive,
 * and nothing else of the body is passed on.
 */

import type { PlanUsage, UsageWindow } from "../../core/types.ts"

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
