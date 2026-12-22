import { randomUUID } from "node:crypto"

import type { MessageParams } from "./extension.ts"
import { agentMessage, status } from "./tasks.ts"
import type { Message, Task, TaskState } from "./wire.ts"

/**
 * Tasks that are not (yet) a turn of a session: a start that waits for a
 * repository, a request that waits for the service to be signed in, a
 * start whose session has not shown yet, and a held message that went in
 * with no turn to follow. They are kept in memory, so a
 * restart forgets them; the sessions they became stay.
 */

export type Held = {
  id: string
  /** A session's id, or a stand-in until there is one. */
  contextId: string
  waits: "repo" | "sign_in" | "session" | "sent"
  /** The session the request is for; none for a start. */
  session?: string
  /** What to start or send with, but for the text of a signed-out send. */
  params: MessageParams
  /** The task of a start that waits for its repository. */
  text: string
  /** The turn this became: the same task from then on. */
  became?: string
  canceled?: boolean
  busy?: boolean
  note: Message["parts"]
  at: string
}

const MAX_HELD = 200

export const NEW_CONTEXT = "new-"

export class HeldTasks {
  private readonly tasks = new Map<string, Held>()

  get(id: string): Held | undefined {
    return this.tasks.get(id)
  }

  /** The held task whose stand-in context this is. */
  ofContext(contextId: string): Held | undefined {
    if (!contextId.startsWith(NEW_CONTEXT)) return undefined
    return [...this.tasks.values()].find((h) => h.contextId === contextId)
  }

  add(held: Omit<Held, "id" | "contextId">, contextId?: string): Held {
    const made: Held = {
      id: `pending-${randomUUID()}`,
      contextId: contextId ?? `${NEW_CONTEXT}${randomUUID()}`,
      ...held,
    }
    this.tasks.set(made.id, made)
    if (this.tasks.size > MAX_HELD)
      this.tasks.delete(this.tasks.keys().next().value!)
    return made
  }

  /** Those that never became a turn. */
  waiting(): Held[] {
    return [...this.tasks.values()].filter((h) => !h.became)
  }
}

const STATES: Record<Held["waits"], TaskState> = {
  repo: "TASK_STATE_INPUT_REQUIRED",
  sign_in: "TASK_STATE_AUTH_REQUIRED",
  session: "TASK_STATE_SUBMITTED",
  sent: "TASK_STATE_SUBMITTED",
}

export function heldTask(held: Held): Task {
  const base = { id: held.id, contextId: held.contextId }
  return {
    ...base,
    status: status(
      held.canceled ? "TASK_STATE_CANCELED" : STATES[held.waits],
      held.canceled ? undefined : agentMessage(base, "status", held.note),
      held.at,
    ),
    history: [],
    artifacts: [],
  }
}

/** A turn's task under the ids its client already holds. */
export function presentAs(task: Task, held: Held): Task {
  const ids = { taskId: held.id, contextId: held.contextId }
  const rename = (m: Message): Message => ({ ...m, ...ids })
  return {
    ...task,
    id: held.id,
    contextId: held.contextId,
    status: {
      ...task.status,
      ...(task.status.message ? { message: rename(task.status.message) } : {}),
    },
    ...(task.history ? { history: task.history.map(rename) } : {}),
  }
}
