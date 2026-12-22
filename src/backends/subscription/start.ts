import { markStarted, Refusal } from "../../core/errors.ts"
import type { Started, StartSpec } from "../../core/types.ts"
import { RenewalError, SignedOut } from "../../credentials.ts"
import type { Logger } from "../../log.ts"
import { ApiError, routineName, sessionRepos } from "./api.ts"
import type { Clocked } from "./control.ts"
import type { StartedLog } from "./started.ts"
import {
  connectorName,
  defaultEnvironment,
  environmentView,
  SESSION_URL,
  uniqueName,
} from "./views.ts"

/**
 * Starting a session: through a one-off routine when it should have the
 * connectors, else straight away.
 */

/** How long start_session looks for the routine's session, and how often. */
const FIND_SESSION_MS = 20_000
const FIND_SESSION_POLL_MS = 2_000

type StartDeps = Clocked & { logger: Logger; started?: StartedLog }

/** The session a start has made, or may have made, so far. */
type Made = { session?: { sessionId: string | null } }

/**
 * Whether a request that failed may have made its session all the same: no
 * answer, a server's error or a time-out. A refusal made nothing, nor does
 * a sign-in that failed, which stops a request before it is taken.
 */
function mayHaveStarted(error: unknown): boolean {
  if (error instanceof SignedOut || error instanceof RenewalError) return false
  if (!(error instanceof ApiError)) return true
  return (
    error.status === 200 ||
    error.status === 0 ||
    error.status >= 500 ||
    error.status === 408
  )
}

export async function startSession(
  deps: StartDeps,
  spec: StartSpec,
): Promise<Started> {
  const made: Made = {}
  try {
    return await start(deps, spec, made)
  } catch (error) {
    if (made.session) markStarted(error, made.session.sessionId)
    throw error
  }
}

async function start(
  deps: StartDeps,
  spec: StartSpec,
  made: Made,
): Promise<Started> {
  const { api, now, sleep, logger, started } = deps
  const { repos, task, title } = spec
  const withConnectors = spec.connectors
  const requested = spec.environmentId
  // Every check is made before the one request that starts anything.
  const all = await api.allEnvironments()
  let environmentId: string
  if (requested !== undefined) {
    if (!all.map(environmentView).some((e) => e.id === requested))
      throw new Refusal(
        `No environment ${requested}: use an id from list_environments.`,
      )
    environmentId = requested
  } else {
    const chosen = defaultEnvironment(all)
    if (!chosen)
      throw new Refusal(
        "The account has no cloud environment to start a session in: set one up on claude.ai/code, or name one with environment_id (list_environments).",
      )
    environmentId = chosen
  }
  const notes: string[] = []
  let sessionId: string | null
  let routineId: string | null = null
  let named: { id: string; displayName: string; url: string }[] = []
  if (!withConnectors) {
    try {
      sessionId = await api.createSession({
        title,
        repos,
        task,
        environmentId,
      })
    } catch (error) {
      if (mayHaveStarted(error)) made.session = { sessionId: null }
      throw error
    }
    made.session = { sessionId }
  } else {
    // The account's connectors, named so the routine attaches them. A
    // failure here is not a failure to start: the server then attaches
    // the account's own, and the answer says they could not be named.
    let listFailed = false
    try {
      named = await api.connectors()
    } catch (error) {
      if (error instanceof SignedOut || error instanceof RenewalError)
        throw error
      listFailed = true
      logger.warn("connectors_unlisted", {
        status: error instanceof ApiError ? error.status : undefined,
      })
    }
    const taken = new Set<string>()
    const connections = named.map((c) => ({
      connector_uuid: c.id,
      name: uniqueName(connectorName(c.displayName), taken),
      url: c.url,
    }))
    const madeId = await api.createRoutine({
      name: routineName(task),
      repos,
      task,
      environmentId,
      connections,
    })
    routineId = madeId
    try {
      sessionId = await api.runRoutine(madeId)
      made.session = { sessionId }
    } catch (error) {
      if (mayHaveStarted(error)) made.session = { sessionId: null }
      const unsure =
        error instanceof ApiError &&
        (error.status === 0 || error.status >= 500 || error.status === 408)
      // A refusal started nothing; the routine stays, poke-only and off.
      if (error instanceof ApiError)
        throw new ApiError(
          error.status,
          unsure
            ? `${error.message} (Its routine is ${madeId}.)`
            : `${error.message} The routine ${madeId} was made but did not run, so no session started.`,
        )
      throw error
    }
    // The run's answer may not name the session: look among the routine's.
    const deadline = now() + FIND_SESSION_MS
    for (let tries = 0; sessionId === null; tries++) {
      if (tries > 0) await sleep(FIND_SESSION_POLL_MS)
      try {
        sessionId = (await api.routineSessions(madeId))[0] ?? null
      } catch (error) {
        if (error instanceof SignedOut || error instanceof RenewalError)
          throw error
      }
      if (sessionId !== null || now() >= deadline) break
    }
    made.session = { sessionId }
    // Done: shown as such. Never deleted, which would delete the session.
    try {
      await api.disableRoutine(madeId)
    } catch (error) {
      logger.warn("routine_not_disabled", {
        status: error instanceof ApiError ? error.status : undefined,
      })
    }
    if (listFailed)
      notes.push(
        "The account's connectors could not be listed, so none were named: the server attaches the account's connected connectors itself, if it does.",
      )
    else if (connections.length === 0)
      notes.push(
        "The session will not have PCP or other connectors: the account lists none it can attach.",
      )
    if (sessionId !== null) {
      started?.record({
        routine_id: madeId,
        session_id: sessionId,
        created_at: new Date(now()).toISOString(),
      })
      // claude.ai titles a routine's run "⚡ <routine name>": give it
      // the plain title instead.
      try {
        await api.rename(sessionId, title)
      } catch (error) {
        if (error instanceof SignedOut || error instanceof RenewalError)
          throw error
        notes.push(
          "Its title could not be set, so it shows the routine's name: rename_session can set it.",
        )
      }
    } else
      notes.push(
        `The session was not seen yet: it appears in list_sessions within a minute (routine ${madeId}); its repositories and title could not be checked or set.`,
      )
  }
  const url = sessionId ? (SESSION_URL(sessionId) ?? null) : null
  // The repositories, as the session itself has them (#9).
  let attached: string[] | null = null
  if (sessionId !== null) {
    try {
      attached = sessionRepos(await api.getSession(sessionId))
    } catch (error) {
      if (error instanceof SignedOut || error instanceof RenewalError)
        throw error
      notes.push(
        "Its repositories could not be checked: get_session shows them.",
      )
    }
  }
  if (attached !== null) {
    const have = new Set(attached.map((r) => r.toLowerCase()))
    const missing = repos
      .map((r) => r.repo)
      .filter((r) => !have.has(r.toLowerCase()))
    if (missing.length > 0)
      throw new Refusal(
        `Session ${sessionId} started (${url ?? "no url"}${routineId ? `, routine ${routineId}` : ""}), but ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not attached to it, so it cannot clone or push ${missing.length === 1 ? "it" : "them"}${attached.length ? ` (it has ${attached.join(", ")})` : " (it has no repository)"}. Archive it and start again, or ask the owner to add ${missing.length === 1 ? "it" : "them"} on claude.ai/code. Do not tell the session that it has ${missing.length === 1 ? "this repository" : "these repositories"}.`,
      )
  }
  if (withConnectors)
    notes.push(
      "Started through a routine so it has the connectors: claude.ai does not list it in Recents or on claude.ai/code, so give the owner its url (or start with connectors: false for one listed as the owner's own, without connectors).",
    )
  return {
    sessionId,
    url,
    title,
    environmentId,
    launchId: routineId,
    repos: attached,
    connectors: named.map((c) => c.displayName),
    listed: !withConnectors,
    note: notes.length ? notes.join(" ") : null,
  }
}
