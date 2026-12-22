/* eslint-disable @typescript-eslint/no-explicit-any -- a body read as untrusted JSON, checked by hand */
import { writeFileSync } from "node:fs"
import { join } from "node:path"

import {
  API_BETA,
  API_VERSION,
  MCP_SERVERS_BETA,
  TRIGGERS_BETA,
  USAGE_BETA,
} from "../src/backends/subscription/api.ts"
import { CLIENT_ID } from "../src/credentials.ts"
import type {
  IncomingResponse,
  OutgoingRequest,
  Transport,
} from "../src/egress.ts"

/**
 * An in-process fake of the two hosts the service dials: the sessions API
 * and the sign-in's token address. It checks what they check (the bearer
 * token and its expiry, the version, beta and organization headers, the
 * refresh grant and its client id), rotates the refresh token on every
 * use and, as a real OAuth server does, revokes the whole login when a
 * refresh token is used twice. Sessions answer side questions and
 * interrupts with a control_response a poll or two later.
 */

export const ORG = "3c0f2d4e-1111-4222-8333-944455556666"
export const EMAIL = "owner@example.org"
export const FIRST_ACCESS =
  "sk-ant-oat01-firstaccesstokenAAAAAAAAAAAAAAAAAAAAAAAA"
export const FIRST_REFRESH =
  "sk-ant-ort01-firstrefreshtokenBBBBBBBBBBBBBBBBBBBBBBBB"

export type FakeEvent = Record<string, unknown>

type FakeSession = {
  record: Record<string, unknown>
  events: FakeEvent[]
  deviceBound?: boolean
  /** Polls of the events before a side question is answered. */
  answerAfterPolls: number
  /** Never answer control requests. */
  silent?: boolean
  pending: { requestId: string; due: number; response: unknown }[]
  /** Polls at which a compaction a /compact command started finishes. */
  compactions: number[]
  polls: number
  /** Events the session writes right after it answers (a busy session). */
  noiseAfterAnswer: number
  /**
   * An idle, disconnected worker: control requests wait, taken up only once
   * a user event (a message) wakes it.
   */
  asleep?: boolean
  held: { due: number; requestId: string; response: unknown }[]
}

function json(status: number, body: unknown): IncomingResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }
}

function error(status: number, message: string) {
  return json(status, { type: "error", error: { type: "error", message } })
}

export class FakeAnthropic {
  requests: OutgoingRequest[] = []
  posted: { session: string; body: unknown }[] = []
  accessToken = FIRST_ACCESS
  refreshToken = FIRST_REFRESH
  /** Refresh tokens used before; one more use revokes the login. */
  usedRefresh = new Set<string>()
  revoked = false
  renewals = 0
  accessLifetimeMs = 8 * 60 * 60 * 1000
  accessExpiresAt: number
  /** Answer the next N API calls 401 whatever the token. */
  force401 = 0
  /** The record keeps showing an answered prompt, as a lagging worker. */
  lagging = false
  /** Every events page is the first, with a next_cursor (a broken API). */
  stuckCursor = false
  /** Listing sessions answers 403 (a login without the sessions scope). */
  forbidList = false
  /** A renewal answers 200 with this body instead of the tokens. */
  renewalBody: string | undefined
  sessions = new Map<string, FakeSession>()
  /** Creating a routine answers this status and message instead. */
  createFailure: { status: number; message: string } | undefined
  /** What the plan usage endpoint answers (the CLI's /usage reads it). */
  usage: Record<string, unknown> = {
    five_hour: {
      utilization: 42,
      resets_at: "2026-12-18T14:00:00.000000+00:00",
    },
    seven_day: { utilization: 18.4, resets_at: "2026-12-21T09:00:00+00:00" },
    seven_day_opus: null,
    seven_day_sonnet: {
      utilization: 7,
      resets_at: "2026-12-21T09:00:00+00:00",
    },
    extra_usage: {
      is_enabled: false,
      monthly_limit: null,
      used_credits: null,
      utilization: null,
    },
  }
  /** The usage endpoint answers this status and message instead. */
  usageFailure: { status: number; message: string } | undefined
  environments: Record<string, unknown>[] = [
    {
      kind: "anthropic_cloud",
      environment_id: "env_01DefaultCloud",
      name: "Default",
    },
    {
      kind: "anthropic_cloud",
      environment_id: "env_02NodeHeavy",
      name: "Node, more memory",
    },
  ]
  /** The account's connectors, as GET /v1/mcp_servers rows. */
  connectors: Record<string, unknown>[] = [
    {
      id: "mcpsrv_014Fj7srWvLMyCuRCS8J9W3d",
      display_name: "PCP",
      url: "https://pcp.example/mcp",
    },
  ]
  /** Listing the connectors answers this status instead. */
  connectorsFailure: number | undefined
  /** Every body POSTed to /v1/code/triggers that was accepted. */
  routines: Record<string, any>[] = []
  /** Every body POSTed to /v1/code/sessions (a plain start) that was accepted, with its headers. */
  created: { body: Record<string, any>; headers: Record<string, string> }[] = []
  /** A started session gets no sources, whatever was asked (as #9 saw). */
  dropSources = false
  /** Running a routine names the session in its answer. */
  runNamesSession = true
  /** Running a routine answers this status instead (the session still starts). */
  runFailure: number | undefined
  /** Sessions a routine started: the plain list leaves them out, as the API does. */
  hiddenFromList = new Set<string>()
  /** Listing routines answers this status instead. */
  routineListFailure: number | undefined
  /** Routines whose sessions cannot be looked up: status by routine id. */
  routineLookupFailures = new Map<string, number>()
  /** Routines per page of the routine list. */
  routinePageSize = 100
  /** Updating a routine answers this status. */
  updateFailure: number | undefined
  /** Updates a routine received: [id, body]. */
  routineUpdates: [string, unknown][] = []
  /** Polls of the routine's sessions before the session shows. */
  runLagPolls = 0
  /** Polls of the events before a /compact command's compact boundary shows. */
  compactAfterPolls = 1
  private routineRuns = new Map<string, { id: string; polls: number }>()
  private seq = 1000
  private readonly now: () => number

  constructor(now: () => number) {
    this.now = now
    this.accessExpiresAt = now() + this.accessLifetimeMs
  }

  addSession(
    id: string,
    record: Record<string, unknown> = {},
    options: Partial<
      Pick<
        FakeSession,
        | "deviceBound"
        | "answerAfterPolls"
        | "silent"
        | "noiseAfterAnswer"
        | "asleep"
      >
    > = {},
  ) {
    this.sessions.set(id, {
      record: {
        id,
        title: `Session ${id}`,
        status: "active",
        worker_status: "idle",
        environment_id: "env_01DefaultCloud",
        environment_kind: "anthropic_cloud",
        created_at: "2026-11-18T16:00:00Z",
        updated_at: "2026-11-18T17:00:00Z",
        config: {
          sources: [
            {
              type: "git_repository",
              url: "https://github.com/kaperkunde/pcp",
            },
          ],
        },
        ...record,
      },
      events: [],
      answerAfterPolls: options.answerAfterPolls ?? 1,
      deviceBound: options.deviceBound,
      silent: options.silent,
      pending: [],
      compactions: [],
      polls: 0,
      noiseAfterAnswer: options.noiseAfterAnswer ?? 0,
      asleep: options.asleep,
      held: [],
    })
  }

  /** Appends an event as the API stores one: {event_type, payload, …}. */
  addEvent(id: string, payload: Record<string, unknown>) {
    const session = this.sessions.get(id)!
    session.events.push({
      id: `evt_${this.seq}`,
      sequence_num: this.seq++,
      created_at: new Date(this.now()).toISOString(),
      event_type: payload.type,
      payload,
    })
  }

  transport: Transport = async (request) => {
    this.requests.push(request)
    if (request.host === "auth") return this.token(request)
    return this.api(request)
  }

  private token(request: OutgoingRequest): IncomingResponse {
    if (request.method !== "POST" || request.path !== "/v1/oauth/token")
      return error(404, "not found")
    const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>
    if (body.grant_type !== "refresh_token" || body.client_id !== CLIENT_ID)
      return error(400, "invalid_request")
    const given = body.refresh_token as string
    if (this.usedRefresh.has(given)) {
      // Reuse: the whole login is revoked.
      this.revoked = true
      return error(400, "invalid_grant: refresh token reused")
    }
    if (this.revoked || given !== this.refreshToken)
      return error(400, "invalid_grant")
    this.usedRefresh.add(given)
    this.renewals++
    if (this.renewalBody !== undefined)
      return { status: 200, headers: {}, body: this.renewalBody }
    this.accessToken = `sk-ant-oat01-renewed${this.renewals}accesstokenCCCCCCCCCCCCCCCCCCCC`
    this.refreshToken = `sk-ant-ort01-renewed${this.renewals}refreshtokenDDDDDDDDDDDDDDDDDDDD`
    this.accessExpiresAt = this.now() + this.accessLifetimeMs
    return json(200, {
      token_type: "Bearer",
      access_token: this.accessToken,
      refresh_token: this.refreshToken,
      expires_in: this.accessLifetimeMs / 1000,
      scope: body.scope,
    })
  }

  private api(request: OutgoingRequest): IncomingResponse {
    const h = request.headers
    if (this.force401 > 0) {
      this.force401--
      return error(401, "invalid token")
    }
    if (
      this.revoked ||
      h.Authorization !== `Bearer ${this.accessToken}` ||
      this.now() >= this.accessExpiresAt
    )
      return error(401, "OAuth token has expired")
    if (h["anthropic-version"] !== API_VERSION) return error(400, "version")
    const url = new URL(request.path, "https://api.invalid")
    // As the live API: a beta the path does not take is answered 404.
    const wantBeta =
      url.pathname === "/api/oauth/usage"
        ? USAGE_BETA
        : url.pathname === "/v1/mcp_servers"
          ? MCP_SERVERS_BETA
          : url.pathname.startsWith("/v1/code/triggers") ||
              (url.pathname === "/v1/code/sessions" &&
                url.searchParams.has("trigger_id"))
            ? TRIGGERS_BETA
            : API_BETA
    if (h["anthropic-beta"] !== wantBeta) return error(404, "not found")
    if (h["x-organization-uuid"] !== ORG) return error(403, "organization")
    if (url.pathname === "/api/oauth/usage") {
      if (request.method !== "GET") return error(405, "method")
      if (this.usageFailure)
        return error(this.usageFailure.status, this.usageFailure.message)
      return json(200, this.usage)
    }
    if (url.pathname === "/v1/mcp_servers") {
      if (request.method !== "GET") return error(405, "method")
      if (this.connectorsFailure)
        return error(this.connectorsFailure, "connectors")
      const page = Number(url.searchParams.get("page") ?? "0")
      const size = 2
      const rows = this.connectors.slice(page * size, page * size + size)
      return json(200, {
        data: rows,
        next_page:
          (page + 1) * size < this.connectors.length ? String(page + 1) : null,
      })
    }
    if (url.pathname.startsWith("/v1/code/triggers"))
      return this.triggers(request, url)
    if (url.pathname === "/v1/environment_providers") {
      if (request.method !== "GET") return error(405, "method")
      const limit = Number(url.searchParams.get("limit") ?? "20")
      const idOf = (e: Record<string, unknown>) =>
        (e.environment_id ?? e.pool_id) as string
      const after = url.searchParams.get("after_id")
      const start =
        after === null
          ? 0
          : this.environments.findIndex((e) => idOf(e) === after) + 1
      const page = this.environments.slice(start, start + limit)
      return json(200, {
        environments: page,
        has_more: start + limit < this.environments.length,
        last_id: page.length ? idOf(page.at(-1)!) : null,
      })
    }
    const parts = url.pathname.split("/").filter(Boolean) // v1 code sessions [id] [events|archive|unarchive]
    if (parts.length === 3 && request.method === "POST")
      return this.createSession(request)
    if (parts.length === 3 && request.method === "GET") {
      if (this.forbidList) return error(403, "missing scope")
      const trigger = url.searchParams.get("trigger_id")
      if (trigger !== null) {
        const failure = this.routineLookupFailures.get(trigger)
        if (failure) return error(failure, "lookup")
        const run = this.routineRuns.get(trigger)
        if (!run || ++run.polls <= this.runLagPolls)
          return json(200, { data: [], has_more: false })
        return json(200, {
          data: [this.sessions.get(run.id)?.record ?? { id: run.id }],
          has_more: false,
        })
      }
      const limit = Number(url.searchParams.get("limit") ?? "20")
      const data = [...this.sessions.values()]
        .map((s) => s.record)
        .filter((r) => !this.hiddenFromList.has(r.id as string))
        .slice(0, limit)
      return json(200, { data, has_more: false })
    }
    const id = parts[3]!
    const session = this.sessions.get(id)
    if (!session) return error(404, "session not found")
    // The real API wraps one session's record (seen live, 2026-11-20):
    // { response_shape: { id, title, status, … } }; the list gives them bare.
    if (parts.length === 4 && request.method === "GET")
      return json(200, { response_shape: session.record })
    if (parts.length === 4 && request.method === "PUT") {
      const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>
      if (
        Object.keys(body).join() !== "title" ||
        typeof body.title !== "string"
      )
        return error(400, "only title")
      session.record.title = body.title
      return json(200, session.record)
    }
    if (parts[4] === "archive" && request.method === "POST") {
      if (session.record.status === "archived")
        return error(409, "already archived")
      session.record.status = "archived"
      return json(200, {})
    }
    if (parts[4] === "unarchive" && request.method === "POST") {
      if (session.deviceBound)
        return error(403, "untrusted device: elevated auth required")
      session.record.status = "active"
      return json(200, {})
    }
    if (parts[4] !== "events") return error(404, "not found")
    if (request.method === "GET") {
      session.polls++
      for (const p of session.pending.filter((p) => p.due <= session.polls)) {
        this.addEvent(id, {
          type: "control_response",
          response: p.response,
        })
        for (let i = 0; i < session.noiseAfterAnswer; i++)
          this.addEvent(id, {
            type: "assistant",
            message: { content: [{ type: "text", text: `noise ${i}` }] },
          })
      }
      session.pending = session.pending.filter((p) => p.due > session.polls)
      for (const due of session.compactions)
        if (due <= session.polls)
          this.addEvent(id, {
            type: "system",
            subtype: "compact_boundary",
            compact_metadata: { trigger: "manual", pre_tokens: 90000 },
          })
      session.compactions = session.compactions.filter(
        (due) => due > session.polls,
      )
      const limit = Number(url.searchParams.get("limit") ?? "100")
      const desc = url.searchParams.get("sort_order") === "desc"
      const cursor = url.searchParams.get("cursor")
      const at = cursor === null ? undefined : Number(cursor)
      const all = desc
        ? [...session.events]
            .reverse()
            .filter((e) => at === undefined || (e.sequence_num as number) < at)
        : session.events.filter(
            (e) => at === undefined || (e.sequence_num as number) > at,
          )
      if (this.stuckCursor)
        return json(200, {
          data: session.events.slice(0, 1).map((e) => {
            const { sequence_num: _seq, ...rest } = e
            return rest
          }),
          next_cursor: "1",
        })
      const page = all.slice(0, limit)
      const more = all.length > page.length
      return json(200, {
        data: page,
        next_cursor: more ? String(page.at(-1)!.sequence_num) : null,
      })
    }
    // POST events
    const body = JSON.parse(request.body ?? "{}") as {
      events?: { event_type?: string; payload?: Record<string, unknown> }[]
    }
    if (!Array.isArray(body.events) || body.events.length === 0)
      return error(400, "events is required")
    for (const [i, e] of body.events.entries())
      if (!e.event_type)
        return error(400, `events[${i}]: event_type is required`)
    if (session.deviceBound)
      return error(403, "This session requires a device signature")
    this.posted.push({ session: id, body })
    for (const e of body.events) {
      const payload = e.payload ?? {}
      if (e.event_type === "user") {
        if (session.asleep) {
          session.asleep = false
          for (const h of session.held)
            session.pending.push({ ...h, due: session.polls + h.due })
          session.held = []
        }
        // As CCR ingress stamps it from the request header.
        const platform = request.headers["anthropic-client-platform"]
        this.addEvent(
          id,
          platform === undefined
            ? payload
            : { ...payload, client_platform: platform },
        )
        // As the CLI does: a user event with no client platform is taken as
        // a peer's message, which is text; with the CLI's own, a slash
        // command runs.
        const text = (payload.message as { content?: unknown } | undefined)
          ?.content
        if (
          platform === "claude_code_cli" &&
          typeof text === "string" &&
          /^\/compact(?:\s|$)/.test(text)
        )
          session.compactions.push(session.polls + this.compactAfterPolls)
        continue
      }
      if (e.event_type === "control_response") {
        const response = payload.response as Record<string, unknown>
        const pending = (
          session.record.external_metadata as
            { pending_action?: { request_id?: string } } | undefined
        )?.pending_action
        if (
          !this.lagging &&
          pending &&
          response.request_id === pending.request_id
        ) {
          session.record.worker_status = "running"
          delete (session.record.external_metadata as Record<string, unknown>)
            .pending_action
        }
        this.addEvent(id, payload)
        continue
      }
      if (e.event_type !== "control_request") continue
      // The API keeps the request as an event, as it keeps the answer.
      this.addEvent(id, payload)
      if (session.silent) continue
      const req = payload.request as Record<string, unknown>
      const requestId = payload.request_id as string
      if (req.subtype === "side_question") {
        const question = req.question as string
        // A sleeping worker's request waits (its due is counted from waking).
        ;(session.asleep ? session.held : session.pending).push({
          requestId,
          due: session.asleep
            ? session.answerAfterPolls
            : session.polls + session.answerAfterPolls,
          response:
            question === "fail"
              ? { subtype: "error", request_id: requestId, error: "No context" }
              : {
                  subtype: "success",
                  request_id: requestId,
                  response: { answer: `Answer to: ${question}` },
                },
        })
      } else if (req.subtype === "interrupt") {
        session.pending.push({
          requestId,
          due: session.polls + 1,
          response: { subtype: "success", request_id: requestId },
        })
      }
    }
    return json(200, {})
  }

  /**
   * Routines (the API's triggers), as claude.ai's own are made: POST
   * /v1/code/triggers { name, job_config: { ccr: { environment_id,
   * session_context, events: [{ data }] } }, mcp_connections? }, run by
   * POST /v1/code/triggers/{id}/run and turned off by POST /{id}.
   */
  private triggers(request: OutgoingRequest, url: URL): IncomingResponse {
    const parts = url.pathname.split("/").filter(Boolean) // v1 code triggers [id] [run]
    const body = JSON.parse(request.body ?? "{}") as Record<string, any>
    if (parts.length === 3 && request.method === "GET") {
      if (this.routineListFailure)
        return error(this.routineListFailure, "routines")
      const size = Math.min(
        Number(url.searchParams.get("limit") ?? "20"),
        this.routinePageSize,
      )
      const start = Number(url.searchParams.get("cursor") ?? "0")
      const rows = this.routines.slice(start, start + size).map((r) => ({
        id: r.id,
        name: r.name,
        enabled: r.enabled ?? true,
        created_at: r.created_at,
      }))
      const more = start + size < this.routines.length
      return json(200, {
        data: rows,
        has_more: more,
        next_cursor: more ? String(start + size) : null,
      })
    }
    if (parts.length === 3) {
      if (request.method !== "POST") return error(405, "method")
      if (this.createFailure)
        return error(this.createFailure.status, this.createFailure.message)
      for (const key of Object.keys(body))
        if (!["name", "job_config", "mcp_connections"].includes(key))
          return error(400, `unknown field ${key}`)
      const ccr = body.job_config?.ccr as Record<string, any> | undefined
      const event = ccr?.events?.[0]?.data
      const wanted = ccr?.self_hosted_runner_pool_id ?? ccr?.environment_id
      if (
        typeof body.name !== "string" ||
        !ccr ||
        "cron_expression" in body ||
        "run_once_at" in body ||
        !this.environments.some(
          (e) => (e.environment_id ?? e.pool_id) === wanted,
        ) ||
        !Array.isArray(ccr.session_context?.sources) ||
        !Array.isArray(ccr.session_context?.outcomes) ||
        Object.keys(ccr.events?.[0] ?? {}).join() !== "data" ||
        event?.type !== "user" ||
        event.session_id !== "" ||
        event.parent_tool_use_id !== null ||
        typeof event.message?.content !== "string"
      )
        return error(400, "job_config.ccr is not a routine")
      for (const c of body.mcp_connections ?? [])
        if (
          !/^[A-Za-z0-9_-]+$/.test(c.name) ||
          typeof c.connector_uuid !== "string" ||
          // As the live API: a connector_uuid that is not a UUID is refused.
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
            c.connector_uuid,
          ) ||
          typeof c.url !== "string"
        )
          return error(400, "mcp_connections")
      const id = `trig_${String(this.seq++).padStart(6, "0")}`
      this.routines.push({
        ...body,
        id,
        enabled: true,
        created_at: new Date(this.now()).toISOString(),
      })
      return json(200, { id, name: body.name, enabled: true })
    }
    const id = parts[3]!
    const routine = this.routines.find((r) => r.id === id)
    if (!routine) return error(404, "routine not found")
    if (parts[4] === "run" && request.method === "POST") {
      if (this.runFailure && this.runFailure >= 500) {
        this.startRoutineSession(routine)
        return error(this.runFailure, "upstream")
      }
      if (this.runFailure) return error(this.runFailure, "refused")
      const sessionId = this.startRoutineSession(routine)
      return json(200, this.runNamesSession ? { session_id: sessionId } : {})
    }
    if (parts.length === 4 && request.method === "POST") {
      this.routineUpdates.push([id, body])
      if (!this.updateFailure) routine.enabled = body.enabled
      if (this.updateFailure) return error(this.updateFailure, "update")
      return json(200, { id, enabled: body.enabled })
    }
    return error(404, "not found")
  }

  private startRoutineSession(routine: Record<string, any>): string {
    const ccr = routine.job_config.ccr
    const id = `cse_run${String(this.seq++).padStart(8, "0")}`
    const event = ccr.events[0].data
    this.hiddenFromList.add(id)
    // As the live API: a routine keeps only sources in the shape the CLI
    // documents ({git_repository: {url, revision}}), and drops flat ones.
    const sources = (ccr.session_context.sources as Record<string, any>[])
      .filter((s) => s && typeof s.git_repository?.url === "string")
      .map((s) => ({
        type: "git_repository",
        url: s.git_repository.url,
        ...(s.git_repository.revision
          ? { revision: s.git_repository.revision }
          : {}),
      }))
    this.addSession(id, {
      title: `⚡ ${routine.name}`,
      created_at: new Date(this.now()).toISOString(),
      updated_at: new Date(this.now()).toISOString(),
      environment_id: ccr.environment_id ?? ccr.self_hosted_runner_pool_id,
      config: { sources: this.dropSources ? [] : sources },
    })
    this.addEvent(id, event)
    this.routineRuns.set(routine.id, { id, polls: 0 })
    return id
  }

  /**
   * A plain start, as the CLI's own create: POST /v1/code/sessions
   * { title, environment_id, events: [{ payload }], config: { sources,
   * outcomes } }, answered { session: { id, … } }.
   */
  private createSession(request: OutgoingRequest): IncomingResponse {
    if (this.createFailure)
      return error(this.createFailure.status, this.createFailure.message)
    const body = JSON.parse(request.body ?? "{}") as Record<string, any>
    for (const key of Object.keys(body))
      if (
        ![
          "title",
          "environment_id",
          "self_hosted_runner_pool_id",
          "events",
          "config",
        ].includes(key)
      )
        return error(400, `unknown field ${key}`)
    const wanted = body.self_hosted_runner_pool_id ?? body.environment_id
    const event = body.events?.[0]?.payload
    if (
      typeof body.title !== "string" ||
      !this.environments.some(
        (e) => (e.environment_id ?? e.pool_id) === wanted,
      ) ||
      !Array.isArray(body.config?.sources) ||
      !Array.isArray(body.config?.outcomes) ||
      body.events.length !== 1 ||
      Object.keys(body.events[0]).join() !== "payload" ||
      event?.type !== "user" ||
      event.session_id !== "" ||
      event.parent_tool_use_id !== null ||
      typeof event.message?.content !== "string"
    )
      return error(400, "not a session")
    this.created.push({ body, headers: request.headers })
    const id = `cse_new${String(this.seq++).padStart(8, "0")}`
    this.addSession(id, {
      title: body.title,
      created_at: new Date(this.now()).toISOString(),
      updated_at: new Date(this.now()).toISOString(),
      environment_id: wanted,
      config: {
        sources: this.dropSources
          ? []
          : (body.config.sources as Record<string, any>[]).filter(
              (s) => s.type === "git_repository" && typeof s.url === "string",
            ),
        outcomes: body.config.outcomes,
      },
    })
    this.addEvent(id, event)
    return json(200, {
      deduplicated: false,
      session: this.sessions.get(id)!.record,
    })
  }

  /** Puts a permission prompt on a session, as a worker waiting on one. */
  askPermission(
    id: string,
    prompt: {
      requestId: string
      toolName: string
      description: string
      input: Record<string, unknown>
    },
  ) {
    const session = this.sessions.get(id)!
    session.record.worker_status = "requires_action"
    session.record.external_metadata = {
      ...(session.record.external_metadata as object | undefined),
      pending_action: {
        request_id: prompt.requestId,
        tool_use_id: `toolu_${prompt.requestId}`,
        tool_name: prompt.toolName,
        display_tool_name: prompt.toolName,
        action_description: prompt.description,
        input: prompt.input,
      },
    }
    this.addEvent(id, {
      type: "control_request",
      request_id: prompt.requestId,
      request: {
        subtype: "can_use_tool",
        tool_name: prompt.toolName,
        tool_use_id: `toolu_${prompt.requestId}`,
        input: prompt.input,
      },
    })
  }

  /**
   * Puts a question on a session, as a worker waiting on AskUserQuestion:
   * the same record and control_request as a permission prompt, with the
   * question tool's name and its input ({questions: […]}).
   */
  askQuestion(
    id: string,
    prompt: { requestId: string; input: Record<string, unknown> },
  ) {
    this.askPermission(id, {
      requestId: prompt.requestId,
      toolName: "AskUserQuestion",
      description: "Asks the user a question",
      input: prompt.input,
    })
  }
}

/** Writes a login into a CLI config folder, as the CLI keeps it. */
export function writeLogin(
  dir: string,
  login: {
    accessToken?: string
    refreshToken?: string
    expiresAt?: number
    org?: string | null
  } = {},
) {
  writeFileSync(
    join(dir, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: login.accessToken ?? FIRST_ACCESS,
        refreshToken: login.refreshToken ?? FIRST_REFRESH,
        expiresAt: login.expiresAt ?? Date.now() + 8 * 60 * 60 * 1000,
        scopes: ["user:inference", "user:profile", "user:sessions:claude_code"],
        subscriptionType: "max",
        rateLimitTier: "default_claude_max_20x",
      },
    }),
    { mode: 0o600 },
  )
  writeFileSync(
    join(dir, ".claude.json"),
    JSON.stringify({
      numStartups: 3,
      oauthAccount:
        login.org === null
          ? undefined
          : {
              accountUuid: "acc-1",
              emailAddress: EMAIL,
              organizationUuid: login.org ?? ORG,
              organizationName: "Owner's Organization",
            },
    }),
    { mode: 0o600 },
  )
}
