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
