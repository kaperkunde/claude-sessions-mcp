import type { SessionBackend } from "./backend.ts"
import type { ListedSession } from "./types.ts"

/** The newest `limit` sessions, without the archived ones unless asked. */
export async function listSessions(
  backend: Pick<SessionBackend, "list">,
  limit: number,
  includeArchived: boolean,
): Promise<{ sessions: ListedSession[]; note: string | null }> {
  const { sessions, note } = await backend.list(limit)
  return {
    sessions: sessions
      .filter((s) => includeArchived || s.status !== "archived")
      .slice(0, limit),
    note,
  }
}
