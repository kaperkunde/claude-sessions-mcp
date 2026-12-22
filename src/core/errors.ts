/**
 * What a backend (and the rules above it) throws for a failure the
 * caller can act on. A door answers each with its message; anything else
 * is a bug or an unknown failure, and its text is not shown.
 */

/** A refusal the assistant can act on: its message is the answer. */
export class Refusal extends Error {
  override name = "Refusal"
}

/**
 * The backend, or what is behind it, could not do what was asked. Its
 * message is the answer, and it is logged as a warning under `event`.
 */
export class BackendFailure extends Error {
  override name = "BackendFailure"
  /** The log line's event. */
  readonly event: string = "tool_backend_error"
  /** The status the service behind the backend answered, for the log. */
  readonly status?: number
}

/**
 * The backend is signed out, so nothing reaches the sessions until its
 * owner signs in. How that is done is the backend's own business; it may
 * give the address of its own page for it.
 */
export class SignedOut extends BackendFailure {
  override name = "SignedOut"
  override readonly event: string = "signed_out"
  readonly link: string | undefined
  constructor(message: string, link?: string) {
    super(message)
    this.link = link
  }
}

/** The session a failed start made, or may have made (null: no id known). */
export type StartedSession = { sessionId: string | null }

const startedSessions = new WeakMap<object, StartedSession>()

/**
 * Marks what `backend.start` throws once a session may exist, so that the
 * same request never starts a second one. The error itself is unchanged.
 */
export function markStarted<T>(error: T, sessionId: string | null): T {
  if (typeof error === "object" && error !== null)
    startedSessions.set(error, { sessionId })
  return error
}

export function startedBy(error: unknown): StartedSession | undefined {
  return typeof error === "object" && error !== null
    ? startedSessions.get(error)
    : undefined
}
