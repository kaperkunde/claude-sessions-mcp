import type { PlanUsage, UsageWindow } from "../core/types.ts"

/** The plan usage as the plan_usage tool's text. */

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
