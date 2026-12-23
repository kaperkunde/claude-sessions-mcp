import { request } from "node:http"
import type { AddressInfo } from "node:net"

import { afterEach, describe, expect, it } from "vitest"

import { createA2aDoor, type A2aDoor } from "../src/a2a/door.ts"
import { EXTENSION_URI } from "../src/a2a/extension.ts"
import { splitTurns, TurnReader } from "../src/a2a/turns.ts"
import { ConfigError, loadConfig } from "../src/config.ts"
import type { SessionBackend } from "../src/core/backend.ts"
import { markStarted, Refusal, SignedOut } from "../src/core/errors.ts"
import type { Item } from "../src/core/types.ts"
import { subscriptionBackend } from "../src/backends/subscription/backend.ts"
import { createMcpHttpServer } from "../src/http.ts"
import { fakeHarness } from "./contract/fake-backend.ts"
import { capturingLogger, setup, type Setup } from "./helpers.ts"

/* eslint-disable @typescript-eslint/no-explicit-any -- answers read as JSON */

const closers: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const close of closers.splice(0)) await close()
})

const EXT = EXTENSION_URI
let messages = 0

function message(
  parts: unknown,
  more: Record<string, unknown> = {},
  ext?: Record<string, unknown>,
) {
  return {
    messageId: `m-${++messages}`,
    role: "ROLE_USER",
    parts: typeof parts === "string" ? [{ text: parts }] : parts,
    ...(ext ? { metadata: { [EXT]: ext } } : {}),
    ...more,
  }
}

/** A door over `backend`; waiting moves a clock, and can do something. */
function open(backend: SessionBackend, onSleep?: () => void) {
  const { logger, lines } = capturingLogger()
  let ms = Date.UTC(2026, 10, 19, 9, 0, 0)
  const door = createA2aDoor({
    backend,
    answered: new Set(),
    agent: { name: "test", description: "A test agent.", version: "1" },
    logger,
    now: () => ms,
    sleep: async (by) => {
      ms += by
      await new Promise((resolve) => setImmediate(resolve))
      onSleep?.()
    },
  })
  return { door, lines }
}

async function raw(door: A2aDoor, method: string, params: unknown) {
  return door.handle({
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    version: "1.0",
  })
}

async function rpc(door: A2aDoor, method: string, params: unknown = {}) {
  const response = await raw(door, method, params)
  return (await response.json()) as { result?: any; error?: any }
}

async function ok(door: A2aDoor, method: string, params: unknown = {}) {
  const { result, error } = await rpc(door, method, params)
  expect(error, JSON.stringify(error)).toBeUndefined()
  return result
}

const send = async (door: A2aDoor, msg: unknown) =>
  (
    await ok(door, "SendMessage", {
      message: msg,
      configuration: { returnImmediately: true },
    })
  ).task

const promptData = (task: any) => task.status.message.parts[1].data

async function events(response: Response) {
  const text = await response.text()
  return text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice("data: ".length)).result)
}

function harness(onSleep?: () => void) {
  const h = fakeHarness()
  return { h, ...open(h.backend, onSleep) }
}

const start = (door: A2aDoor, text = "Fix the test.") =>
  send(door, message(text, {}, { repo: "kaperkunde/pcp" }))

const work = (text: string) => ({
  thinking: "secret thought",
  input: "cat secret",
  result: "secret result",
  text,
})

describe("the A2A door, a whole conversation", () => {
  it("starts, follows, answers a prompt, takes a second turn and cancels", async () => {
    const { h, door } = harness()
    const first = await start(door)
    const session = first.contextId
    expect(first.id).toBe(`${session}:0`)
    expect(first.status.state).toBe("TASK_STATE_WORKING")

    h.work(session, work("Looking."))
    h.askPermission(session, "req_1", "Bash", { command: "ls" })
    const asked = await ok(door, "GetTask", { id: first.id })
    expect(asked.status.state).toBe("TASK_STATE_INPUT_REQUIRED")
    expect(asked.status.message.parts[0].text).toContain("Bash")
    const prompt = promptData(asked)
    expect(prompt.permission.input).toBe('{"command":"ls"}')

    const answer = (data: unknown) => ({
      message: message([{ data }], { taskId: first.id }),
      configuration: { returnImmediately: true },
    })
    for (const bad of [
      { requestId: "req_1", decision: "allow" },
      { requestId: "req_1", decision: "allow", expectedInput: "{}" },
      { requestId: "req_0", decision: "deny" },
      { requestId: "req_1", answers: [] },
    ])
      expect((await rpc(door, "SendMessage", answer(bad))).error.code).toBe(
        -32602,
      )
    // Text does not answer a prompt.
    const text = await rpc(door, "SendMessage", {
      message: message("yes", { taskId: first.id }),
    })
    expect(text.error.code).toBe(-32602)
    expect(h.answers()).toEqual([])

    const allow = {
      requestId: "req_1",
      decision: "allow",
      expectedInput: prompt.permission.input,
    }
    const allowed = (await ok(door, "SendMessage", answer(allow))).task
    expect(allowed.status.state).toBe("TASK_STATE_WORKING")
    expect(h.answers()).toEqual([
      {
        requestId: "req_1",
        response: { kind: "allow", input: { command: "ls" } },
      },
    ])
    expect((await rpc(door, "SendMessage", answer(allow))).error).toBeDefined()
    expect(h.answers()).toHaveLength(1)

    h.endTurn(session, "Fixed it.")
    const done = await ok(door, "GetTask", { id: first.id })
    expect(done.status.state).toBe("TASK_STATE_COMPLETED")
    expect(done.artifacts[0].parts).toEqual([{ text: "Fixed it." }])
    expect(done.history.map((m: any) => m.role)).toEqual([
      "ROLE_USER",
      "ROLE_AGENT",
    ])
    const late = await rpc(door, "SendMessage", {
      message: message("more", { taskId: first.id }),
    })
    expect(late.error.code).toBe(-32004)
    expect((await rpc(door, "CancelTask", { id: first.id })).error.code).toBe(
      -32002,
    )

    const second = await send(
      door,
      message("And the docs.", { contextId: session }),
    )
    expect(second.contextId).toBe(session)
    expect(second.id).not.toBe(first.id)
    expect(second.status.state).toBe("TASK_STATE_WORKING")

    const canceled = await ok(door, "CancelTask", { id: second.id })
    expect(canceled.status.state).toBe("TASK_STATE_CANCELED")
    expect((await ok(door, "GetTask", { id: second.id })).status.state).toBe(
      "TASK_STATE_CANCELED",
    )
    // The session goes on: a third turn is its own task.
    const third = await send(door, message("Again.", { contextId: session }))
    expect(third.id).not.toBe(second.id)
    expect(third.status.state).toBe("TASK_STATE_WORKING")
    expect((await ok(door, "GetTask", { id: third.id })).id).toBe(third.id)

    const listed = await ok(door, "ListTasks", {
      contextId: session,
      pageSize: 2,
    })
    expect(listed.tasks.map((t: any) => t.id)).toEqual([third.id, second.id])
    expect(listed.totalSize).toBe(3)
    expect(listed.tasks[0]).not.toHaveProperty("artifacts")
    const rest = await ok(door, "ListTasks", {
      contextId: session,
      pageSize: 2,
      pageToken: listed.nextPageToken,
      includeArtifacts: true,
    })
    expect(rest.tasks.map((t: any) => t.id)).toEqual([first.id])
    expect(rest.nextPageToken).toBe("")
    const all = await ok(door, "ListTasks")
    expect(all.tasks.map((t: any) => t.id)).toEqual([third.id])
  })

  it("answers and declines questions", async () => {
    const { h, door } = harness()
    const task = await start(door)
    h.askQuestion(task.contextId, "q_1", {
      questions: [{ question: "Which?", options: [{ label: "A" }] }],
    })
    const asked = await ok(door, "GetTask", { id: task.id })
    expect(asked.status.message.parts[0].text).toContain("Which? (A)")
    await ok(door, "SendMessage", {
      message: message(
        [
          {
            data: {
              requestId: "q_1",
              answers: [{ question: "Which?", choices: ["A"] }],
            },
          },
        ],
        { taskId: task.id },
      ),
      configuration: { returnImmediately: true },
    })
    expect(h.answers()[0]!.response).toMatchObject({
      input: { answers: { "Which?": "A" } },
    })
  })

  it("asks a plain client for the repository, then starts", async () => {
    const { door } = harness()
    const asked = await send(door, message("Fix the test."))
    expect(asked.status.state).toBe("TASK_STATE_INPUT_REQUIRED")
    const reply = (text: string) =>
      send(
        door,
        message(text, { taskId: asked.id, contextId: asked.contextId }),
      )
    expect((await reply("the pcp one")).status.state).toBe(
      "TASK_STATE_INPUT_REQUIRED",
    )
    const started = await reply("kaperkunde/pcp@develop")
    expect(started).toMatchObject({
      id: asked.id,
      contextId: asked.contextId,
      status: { state: "TASK_STATE_WORKING" },
    })
    expect(started.history[0].parts).toEqual([{ text: "Fix the test." }])
    // Its stand-in context goes on naming the session.
    const next = await send(
      door,
      message("And more.", { contextId: asked.contextId }),
    )
    expect(next).toMatchObject({
      contextId: asked.contextId,
      status: { state: "TASK_STATE_WORKING" },
    })
    const { tasks } = await ok(door, "ListTasks", {
      contextId: asked.contextId,
    })
    expect(new Set(tasks.map((t: any) => t.contextId))).toEqual(
      new Set([asked.contextId]),
    )

    const dropped = await send(door, message("Never mind."))
    const canceled = await ok(door, "CancelTask", { id: dropped.id })
    expect(canceled.status.state).toBe("TASK_STATE_CANCELED")
  })

  it("starts one session for a message sent twice", async () => {
    const { h, door } = harness()
    const msg = message("Once.", {}, { repo: "kaperkunde/pcp" })
    const first = await send(door, msg)
    const again = await send(door, msg)
    expect(again.id).toBe(first.id)
    expect((await h.backend.list(10)).sessions).toHaveLength(1)
  })

  it("waits for the turn to end unless told to return at once", async () => {
    let session = ""
    let polls = 0
    const { h, door } = harness(() => {
      if (++polls === 3) h.endTurn(session, "Done.")
    })
    session = h.addSession()
    const { task } = await ok(door, "SendMessage", {
      message: message("Go.", { contextId: session }),
    })
    expect(task.status.state).toBe("TASK_STATE_COMPLETED")
  })

  it("streams a turn: the task, what it says, its result and its end", async () => {
    let session = ""
    let polls = 0
    const { h, door } = harness(() => {
      polls++
      if (polls === 1) h.work(session, work("Half way."))
      if (polls === 2) h.endTurn(session, "Done.")
    })
    session = h.addSession()
    const response = await raw(door, "SendStreamingMessage", {
      message: message("Go.", { contextId: session }),
    })
    expect(response.headers.get("content-type")).toBe("text/event-stream")
    const got = await events(response)
    expect(got[0].task.status.state).toBe("TASK_STATE_WORKING")
    expect(got[1].statusUpdate.status.message.parts).toEqual([
      { text: "Half way." },
    ])
    expect(got[2].artifactUpdate.artifact.parts).toEqual([{ text: "Done." }])
    expect(got[3].statusUpdate.status.state).toBe("TASK_STATE_COMPLETED")
    expect(got).toHaveLength(4)
    const over = await rpc(door, "SubscribeToTask", { id: got[0].task.id })
    expect(over.error.code).toBe(-32004)
  })

  it("closes a message's stream at a prompt", async () => {
    let session = ""
    const { h, door } = harness(() =>
      h.askPermission(session, "req_1", "Bash", { command: "ls" }),
    )
    session = h.addSession()
    const got = await events(
      await raw(door, "SendStreamingMessage", {
        message: message("Go.", { contextId: session }),
      }),
    )
    expect(got.at(-1).statusUpdate.status.state).toBe(
      "TASK_STATE_INPUT_REQUIRED",
    )
  })
})

describe("the extension's methods", () => {
  it("serve what MCP's tools do", async () => {
    const { door } = harness()
    const { contextId: sessionId } = await start(door)
    const call = (method: string, params: object = {}) =>
      ok(door, method, { sessionId, ...params })
    expect((await ok(door, "sessions/list")).sessions[0]).toMatchObject({
      id: sessionId,
      launchId: null,
    })
    expect((await call("sessions/get")).session.pendingPermission).toBeNull()
    expect((await call("sessions/status")).state).toBe("working")
    expect((await call("sessions/interrupt")).acknowledged).toBe(true)
    expect((await call("sessions/rename", { title: "New" })).title).toBe("New")
    expect((await call("sessions/askSide", { question: "?" })).requestId).toBe(
      "fake_question_1",
    )
    await call("sessions/sideAnswer", { requestId: "fake_question_1" })
    expect((await call("sessions/compact")).compacted).toBe(true)
    await call("sessions/command", { command: "/model opus" })
    await call("sessions/addRepos", { repos: ["kaperkunde/common-public"] })
    expect((await ok(door, "environments/list")).environments[0].id).toBe(
      "env_fake",
    )
    expect((await ok(door, "usage/get")).fiveHour.usedPercent).toBe(1)
    expect((await call("sessions/archive")).archived).toBe(true)
    await call("sessions/unarchive")
  })

  it("leaves out what the backend cannot do", async () => {
    const h = fakeHarness()
    const {
      sideQuestions: _a,
      compaction: _b,
      commands: _c,
      repos: _d,
      environments: _e,
      usage: _f,
      tools: _g,
      ...bare
    } = h.backend
    const { door } = open(bare)
    const methods = door.card("http://localhost/a2a", true).capabilities
      .extensions[0]!.params.methods
    expect(methods).toEqual([
      "sessions/list",
      "sessions/get",
      "sessions/status",
      "sessions/interrupt",
      "sessions/archive",
      "sessions/unarchive",
      "sessions/rename",
    ])
    for (const method of [
      "sessions/askSide",
      "sessions/sideAnswer",
      "sessions/compact",
      "sessions/command",
      "sessions/addRepos",
      "environments/list",
      "usage/get",
    ])
      expect((await rpc(door, method)).error.code).toBe(-32601)
    expect((await start(door)).status.state).toBe("TASK_STATE_WORKING")
  })
})

describe("signed out", () => {
  const link = "http://service.example/sign-in"
  function signedOut() {
    const h = fakeHarness()
    const out = { now: true }
    const check = () => {
      if (out.now) throw new SignedOut("Not signed in.", link)
    }
    const backend: SessionBackend = {
      ...h.backend,
      start: async (spec) => (check(), h.backend.start(spec)),
      send: async (id, text) => (check(), h.backend.send(id, text)),
      status: async (id, query) => (check(), h.backend.status(id, query)),
      list: async (limit) => (check(), h.backend.list(limit)),
    }
    return { h, out, ...open(backend) }
  }

  it("answers auth-required with the link, and goes on once signed in", async () => {
    const { out, door } = signedOut()
    const task = await start(door)
    expect(task.status.state).toBe("TASK_STATE_AUTH_REQUIRED")
    expect(task.status.message.parts[0].text).toContain(link)
    expect((await ok(door, "GetTask", { id: task.id })).status.state).toBe(
      "TASK_STATE_AUTH_REQUIRED",
    )
    const retry = () => send(door, message("Now.", { taskId: task.id }))
    expect((await retry()).status.state).toBe("TASK_STATE_AUTH_REQUIRED")
    out.now = false
    const started = await retry()
    expect(started).toMatchObject({
      id: task.id,
      status: { state: "TASK_STATE_WORKING" },
    })
  })

  it("holds a message into a session the same way", async () => {
    const { h, out, door } = signedOut()
    const session = h.addSession()
    const task = await send(door, message("Go.", { contextId: session }))
    expect(task).toMatchObject({
      contextId: session,
      status: { state: "TASK_STATE_AUTH_REQUIRED" },
    })
    out.now = false
    const sent = await send(door, message("Go on.", { taskId: task.id }))
    expect(sent.status.state).toBe("TASK_STATE_WORKING")
  })

  it("keeps a finished task finished, and says why it cannot list", async () => {
    const { h, out, door } = signedOut()
    out.now = false
    const task = await start(door)
    h.endTurn(task.contextId, "Done.")
    await ok(door, "GetTask", { id: task.id })
    out.now = true
    expect((await ok(door, "GetTask", { id: task.id })).status.state).toBe(
      "TASK_STATE_COMPLETED",
    )
    const { error } = await rpc(door, "sessions/list")
    expect(error.data[0]).toMatchObject({
      reason: "SIGN_IN_REQUIRED",
      metadata: { url: link },
    })
  })

  it("says nothing of it in the card", () => {
    const { door } = signedOut()
    const card = JSON.stringify(door.card("http://localhost/a2a", true))
    expect(card).not.toContain(link)
    expect(card).not.toMatch(/sign|account|plan/i)
  })
})

describe("bad input", () => {
  it("is refused with the protocol's codes", async () => {
    const { h, door } = harness()
    const session = h.addSession()
    const code = async (method: string, params: unknown) =>
      (await rpc(door, method, params)).error?.code
    const sent = (parts: unknown, more = {}, ext?: Record<string, unknown>) =>
      code("SendMessage", { message: message(parts, more, ext) })
    expect(await code("Nope", {})).toBe(-32601)
    expect(await code("SendMessage", {})).toBe(-32602)
    expect(await code("GetTask", { id: "nothing" })).toBe(-32001)
    expect(await code("GetTask", { id: "fake-99:0" })).toBe(-32001)
    expect(await code("GetTask", { id: `${session}:7` })).toBe(-32001)
    expect(await sent("x", { contextId: "nope" })).toBe(-32602)
    expect(await sent("x", { contextId: "fake-99" })).toBe(-32602)
    expect(await sent("x", { taskId: "fake-99:0" })).toBe(-32001)
    expect(await sent([{ url: "http://x.invalid/a" }])).toBe(-32005)
    expect(await sent("  ")).toBe(-32602)
    expect(await sent("x", {}, { repo: "not a repo" })).toBe(-32602)
    expect(await sent("x", {}, { repo: "a/b", connector: true })).toBe(-32602)
    expect(await sent([{ data: {} }])).toBe(-32602)
    expect(await code("CreateTaskPushNotificationConfig", {})).toBe(-32003)
    expect(await code("GetExtendedAgentCard", {})).toBe(-32004)

    const body = async (body: string, version?: string) =>
      (
        (await (await door.handle({ body, version })).json()) as {
          error: { code: number }
        }
      ).error.code
    expect(await body("{", "1.0")).toBe(-32700)
    expect(await body('{"method":"GetTask"}', "1.0")).toBe(-32600)
    const get = '{"jsonrpc":"2.0","id":1,"method":"GetTask"}'
    expect(await body(get)).toBe(-32009)
    expect(await body(get, "0.3")).toBe(-32009)
  })

  it("does not show an unknown failure's words", async () => {
    const h = fakeHarness()
    const { door, lines } = open({
      ...h.backend,
      list: async () => {
        throw new Error("sk-ant-oat01-hush")
      },
    })
    const { error } = await rpc(door, "sessions/list")
    expect(error.code).toBe(-32603)
    expect(JSON.stringify([error, lines])).not.toContain("hush")
  })
})

describe("a withheld prompt", () => {
  it("is shown without its input, and cannot be allowed", async () => {
    const { h, door } = harness()
    const task = await start(door)
    const id = task.contextId
    const key = `sk-ant-api03-${"x".repeat(40)}`
    h.askPermission(id, "req_1", "Bash", { command: `export K=${key}` })
    const asked = await ok(door, "GetTask", { id: task.id })
    const prompt = promptData(asked).permission
    expect(prompt.input).toBeNull()
    expect(prompt.inputWithheld).toEqual(expect.any(String))
    const got = JSON.stringify([
      asked,
      await ok(door, "sessions/get", { sessionId: id }),
      await ok(door, "sessions/status", { sessionId: id }),
      await ok(door, "ListTasks", { contextId: id, includeArtifacts: true }),
    ])
    expect(got).not.toContain(key)
    const allow = await rpc(door, "SendMessage", {
      message: message([{ data: { requestId: "req_1", decision: "allow" } }], {
        taskId: task.id,
      }),
    })
    expect(allow.error.code).toBe(-32602)
    expect(h.answers()).toEqual([])
  })
})

describe("turns", () => {
  const items = (list: [number, Item["kind"], string?][]) =>
    new Map(
      list.map(([seq, kind, outcome]) => [
        seq,
        { seq, kind, ...(outcome ? { outcome } : {}) } as Item,
      ]),
    )
  const known = {
    ends: new Set<number>(),
    interrupts: new Map<number, string>(),
    acknowledged: new Set<string>(),
    failed: new Set<number>(),
  }

  it("end with a result, one for all the messages before it", () => {
    const { ended, open } = splitTurns(
      {
        ...known,
        items: items([
          [1, "user"],
          [2, "user"],
          [3, "result", "success"],
          [4, "user"],
          [5, "result", "error_max_turns"],
        ]),
      },
      true,
    )
    expect(ended.map((t) => [t.start, t.end!.failed])).toEqual([
      [0, false],
      [3, true],
    ])
    expect(open).toEqual({ start: 5, items: [] })
  })

  it("end at an answered interrupt, and take its late result", () => {
    const all = items([
      [1, "user"],
      [3, "assistant"],
      [4, "result", "error_during_execution"],
      [5, "user"],
    ])
    const interrupts = new Map([[2, "int_1"]])
    const unanswered = splitTurns({ ...known, items: all, interrupts }, true)
    expect(unanswered.ended[0]!.end!.interrupted).toBe(false)
    const { ended, open } = splitTurns(
      { ...known, items: all, interrupts, acknowledged: new Set(["int_1"]) },
      true,
    )
    expect(ended).toHaveLength(1)
    expect(ended[0]!.end!.interrupted).toBe(true)
    expect(ended[0]!.items.map((i) => i.seq)).toEqual([1, 3])
    expect(open).toMatchObject({ start: 2, items: [{ seq: 5 }] })
  })

  it("leave out a turn whose start was not read", () => {
    const { ended, open } = splitTurns(
      { ...known, items: items([[9, "assistant"]]) },
      false,
    )
    expect([ended, open]).toEqual([[], undefined])
  })
})

const TOKEN = "a-long-enough-token-123"

async function serve(
  options: { signedIn?: boolean } = {},
  deps: (given: Setup["deps"]) => Setup["deps"] = (given) => given,
) {
  const s = setup(options)
  const server = createMcpHttpServer(
    { path: "/mcp", authToken: TOKEN, allowedHosts: [] },
    deps(s.deps),
    s.logger,
  )
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  closers.push(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  )
  const { port } = server.address() as AddressInfo
  const base = `http://127.0.0.1:${port}`
  const post = (body: string, headers: Record<string, string> = {}) =>
    fetch(`${base}/a2a`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "A2A-Version": "1.0",
        Authorization: `Bearer ${TOKEN}`,
        ...headers,
      },
      body,
    })
  const call = async (method: string, params: unknown = {}) =>
    (await (
      await post(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }))
    ).json()) as { result?: any; error?: any }
  const task = async (msg: unknown) => {
    const { result, error } = await call("SendMessage", {
      message: msg,
      configuration: { returnImmediately: true },
    })
    expect(error, JSON.stringify(error)).toBeUndefined()
    return result.task
  }
  return { ...s, base, port, post, call, task }
}

describe("over HTTP, with the subscription backend", () => {
  it("takes the token and the checks of /mcp, but not for the card", async () => {
    const { base, post, fake } = await serve()
    const card = await fetch(`${base}/.well-known/agent-card.json`)
    expect(card.status).toBe(200)
    const body = (await card.json()) as any
    expect(body.supportedInterfaces).toEqual([
      {
        url: `${base}/a2a`,
        protocolBinding: "JSONRPC",
        protocolVersion: "1.0",
      },
    ])
    expect(body.securityRequirements).toEqual([
      { schemes: { bearer: { list: [] } } },
    ])
    const bare = await serve({ signedIn: false })
    const other = await (
      await fetch(`${bare.base}/.well-known/agent-card.json`)
    ).json()
    expect({ ...(other as object), supportedInterfaces: [] }).toEqual({
      ...body,
      supportedInterfaces: [],
    })
    for (const headers of [
      { Authorization: "" },
      { Authorization: "Bearer wrong" },
    ])
      expect((await post("{}", headers)).status).toBe(401)
    expect((await post("{}", { Origin: "http://evil.example" })).status).toBe(
      403,
    )
    expect((await post("{}", { "Content-Type": "text/plain" })).status).toBe(
      415,
    )
    expect((await post("x".repeat(1024 * 1024 + 1))).status).toBe(413)
    expect((await fetch(`${base}/a2a`)).status).toBe(401)
    expect(fake.requests).toHaveLength(0)
  })

  it("answers signed out with auth-required", async () => {
    const { task } = await serve({ signedIn: false })
    const held = await task(
      message("Go.", {}, { repo: "kaperkunde/pcp", connectors: false }),
    )
    expect(held.status.state).toBe("TASK_STATE_AUTH_REQUIRED")
  })

  it("starts, follows, answers, takes a second turn and cancels", async () => {
    const { task, call, fake, clock, deps } = await serve()
    const first = await task(
      message("Go.", {}, { repo: "kaperkunde/pcp", connectors: false }),
    )
    expect(first.status.state).toBe("TASK_STATE_WORKING")
    const id = first.contextId
    const get = async (taskId: string) =>
      (await call("GetTask", { id: taskId })).result

    fake.addEvent(id, {
      type: "assistant",
      message: { content: [{ type: "text", text: "Looking." }] },
    })
    fake.askPermission(id, {
      requestId: "req_1",
      toolName: "Bash",
      description: "Run it",
      input: { command: "ls" },
    })
    const asked = await get(first.id)
    expect(asked.status.state).toBe("TASK_STATE_INPUT_REQUIRED")
    const allowed = await task(
      message(
        [
          {
            data: {
              requestId: "req_1",
              decision: "allow",
              expectedInput: promptData(asked).permission.input,
            },
          },
        ],
        { taskId: first.id },
      ),
    )
    expect(allowed.status.state).toBe("TASK_STATE_WORKING")

    clock.advance(1000)
    fake.addEvent(id, { type: "result", subtype: "success", result: "Done." })
    fake.addEvent(id, { type: "prompt_suggestion", suggestion: "More?" })
    const done = await get(first.id)
    expect(done.status.state).toBe("TASK_STATE_COMPLETED")
    expect(done.artifacts[0].parts).toEqual([{ text: "Done." }])

    const second = await task(message("And then.", { contextId: id }))
    expect(second.id).not.toBe(first.id)
    expect(second.status.state).toBe("TASK_STATE_WORKING")
    const canceled = await call("CancelTask", { id: second.id })
    expect(canceled.result.status.state).toBe("TASK_STATE_CANCELED")

    // Read by a door that has seen none of it, as after a restart.
    const { door } = open(subscriptionBackend(deps))
    const listed = await ok(door, "ListTasks", { contextId: id })
    expect(listed.tasks.map((t: any) => [t.id, t.status.state])).toEqual([
      [second.id, "TASK_STATE_CANCELED"],
      [first.id, "TASK_STATE_COMPLETED"],
    ])
  })
})

describe("A2A_URL", () => {
  const load = (env: Record<string, string>) =>
    loadConfig({ MCP_AUTH: "off", ...env })

  it("is an address of the A2A door, which MCP_PATH leaves free", () => {
    expect(load({ A2A_URL: "https://x.example/a2a" }).a2aUrl).toBe(
      "https://x.example/a2a",
    )
    const refused: Record<string, string>[] = [
      { A2A_URL: "https://x.example/mcp" },
      { A2A_URL: "ftp://x.example/a2a" },
      { A2A_URL: "https://user:pw@x.example/a2a" },
      { MCP_PATH: "/a2a" },
    ]
    for (const env of refused) expect(() => load(env)).toThrow(ConfigError)
  })
})

/** A door whose polls happen only when the test says. */
function stepped(backend: SessionBackend) {
  const { logger } = capturingLogger()
  let sleepers: (() => void)[] = []
  const door = createA2aDoor({
    backend,
    answered: new Set(),
    agent: { name: "test", description: "A test agent.", version: "1" },
    logger,
    sleep: () => new Promise<void>((resolve) => sleepers.push(resolve)),
  })
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
  const tick = async () => {
    const woken = sleepers
    sleepers = []
    for (const wake of woken) wake()
    await settle()
  }
  return { door, settle, tick }
}

describe("cancel", () => {
  it("is refused while the task is being started, and nothing turns canceled", async () => {
    const h = fakeHarness()
    let go = () => {}
    const gate = new Promise<void>((resolve) => (go = resolve))
    const { door } = open({
      ...h.backend,
      start: async (spec) => (await gate, h.backend.start(spec)),
    })
    const asked = await send(door, message("Go."))
    const starting = send(door, message("a/b", { taskId: asked.id }))
    await new Promise((resolve) => setImmediate(resolve))
    const { error } = await rpc(door, "CancelTask", { id: asked.id })
    expect(error.code).toBe(-32002)
    go()
    expect((await starting).status.state).toBe("TASK_STATE_WORKING")
    const canceled = await ok(door, "CancelTask", { id: asked.id })
    expect(canceled.status.state).toBe("TASK_STATE_CANCELED")
  })
})

describe("signed out, with a taskId", () => {
  async function running() {
    const h = fakeHarness()
    const out = { now: false }
    const check = () => {
      if (out.now) throw new SignedOut("Not signed in.")
    }
    const { door } = open({
      ...h.backend,
      send: async (id, text) => (check(), h.backend.send(id, text)),
      status: async (id, query) => (check(), h.backend.status(id, query)),
    })
    const task = await start(door)
    return { h, out, door, task }
  }
  const deny = [{ data: { requestId: "r1", decision: "deny" } }]

  it("holds no answer: the same one works once signed in", async () => {
    const { h, out, door, task } = await running()
    h.askPermission(task.contextId, "r1", "Bash", { command: "ls" })
    out.now = true
    const refused = await send(door, message(deny, { taskId: task.id }))
    expect(refused).toMatchObject({
      id: task.id,
      status: { state: "TASK_STATE_AUTH_REQUIRED" },
    })
    out.now = false
    expect((await ok(door, "ListTasks", {})).totalSize).toBe(1)
    const answered = await send(door, message(deny, { taskId: refused.id }))
    expect(answered.status.state).toBe("TASK_STATE_WORKING")
    expect(h.answers()).toHaveLength(1)
  })

  it("still refuses a finished task and another session's contextId", async () => {
    const { h, out, door, task } = await running()
    const other = h.addSession()
    out.now = true
    const sent = (more: Record<string, unknown>) =>
      rpc(door, "SendMessage", {
        message: message("late", { taskId: task.id, ...more }),
      })
    expect((await sent({ contextId: other })).error.code).toBe(-32602)
    out.now = false
    h.endTurn(task.contextId, "done")
    await ok(door, "GetTask", { id: task.id })
    out.now = true
    expect((await sent({})).error.code).toBe(-32004)
  })
})

describe("a stream joining another", () => {
  it("starts from the task as it is, not as the other last saw it", async () => {
    let session = ""
    let after = 0
    const { h, door } = harness(() => {
      if (h.answers().length && ++after === 3) h.endTurn(session, "Done.")
    })
    const task = await start(door)
    session = task.contextId
    h.askPermission(session, "r1", "Bash", { command: "ls" })
    const first = await raw(door, "SubscribeToTask", { id: task.id })
    const got = await events(
      await raw(door, "SendStreamingMessage", {
        message: message([{ data: { requestId: "r1", decision: "deny" } }], {
          taskId: task.id,
        }),
      }),
    )
    expect(got[0].task.status.state).toBe("TASK_STATE_WORKING")
    expect(got.at(-1).statusUpdate.status.state).toBe("TASK_STATE_COMPLETED")
    await first.body!.cancel()
  })
})

describe("waiting on a turn", () => {
  it("reads the session once a poll, however many wait", async () => {
    const h = fakeHarness()
    let reads = 0
    const { door, settle, tick } = stepped({
      ...h.backend,
      status: async (id, query) => (reads++, h.backend.status(id, query)),
    })
    const session = h.addSession()
    const waiting = [1, 2, 3, 4, 5].map((n) =>
      ok(door, "SendMessage", {
        message: message(`Go ${n}.`, { contextId: session }),
      }),
    )
    await settle()
    await tick()
    reads = 0
    await tick()
    expect(reads).toBe(1)
    h.endTurn(session, "Done.")
    await tick()
    for (const { task } of await Promise.all(waiting))
      expect(task.status.state).toBe("TASK_STATE_COMPLETED")
  })

  it("keeps the newest of a session too long to keep whole", async () => {
    // One ended turn, then one of 250 items, read a page at a time.
    const items: Item[] = Array.from({ length: 260 }, (_, i) => ({
      seq: i + 1,
      kind: i === 9 ? "result" : "assistant",
    }))
    let reads = 0
    const reader = new TurnReader(
      {
        status: async (_id, { events: limit, cursor }) => {
          reads++
          const older = items.filter((i) => i.seq! < Number(cursor ?? 1e9))
          const recent = older.slice(-limit).reverse()
          return {
            session: {
              id: "s",
              title: "",
              status: "active",
              updated_at: null,
              repo: null,
              repos: [],
            },
            state: "working",
            recent,
            nextCursor:
              older.length > limit ? String(recent.at(-1)!.seq) : null,
            messages: [],
            messagesNote: null,
            lastEventAt: null,
            waiting: { prompt: undefined, note: null },
          }
        },
      },
      { maxItems: 120 },
    )
    expect((await reader.read("s", 10)).open!.start).toBe(10)
    reads = 0
    expect((await reader.read("s", 10)).open!.start).toBe(10)
    expect(reads).toBe(1)
    // What was dropped is read again when asked for.
    expect((await reader.read("s", 0)).ended.map((t) => t.start)).toEqual([0])
  })
})

describe("listing with held tasks", () => {
  async function pages(door: A2aDoor, params: Record<string, unknown>) {
    const seen: string[] = []
    let pageToken = ""
    for (let n = 0; n < 10; n++) {
      const page = await ok(door, "ListTasks", { ...params, pageToken })
      expect(page.tasks.length).toBeLessThanOrEqual(page.pageSize)
      seen.push(...page.tasks.map((t: any) => t.id))
      pageToken = page.nextPageToken
      if (!pageToken) return seen
    }
    throw new Error("the pages do not end")
  }

  it("pages through them and the sessions", async () => {
    const { door } = harness()
    const made = [
      (await send(door, message("one"))).id,
      (await send(door, message("two"))).id,
      (await start(door)).id,
    ]
    for (const pageSize of [1, 2, 3])
      expect((await pages(door, { pageSize })).sort()).toEqual([...made].sort())
  })

  it("pages through a context's too", async () => {
    const h = fakeHarness()
    const out = { now: false }
    const { door } = open({
      ...h.backend,
      status: async (id, query) => {
        if (out.now) throw new SignedOut("Not signed in.")
        return h.backend.status(id, query)
      },
    })
    const task = await start(door)
    out.now = true
    const contextId = task.contextId
    const held = [
      (await send(door, message("one", { contextId }))).id,
      (await send(door, message("two", { contextId }))).id,
    ]
    out.now = false
    for (const pageSize of [1, 2, 3])
      expect(await pages(door, { contextId, pageSize })).toEqual([
        ...held,
        task.id,
      ])
  })
})

describe("an interrupted turn's late result", () => {
  it("is not the next message's", () => {
    const items = new Map<number, Item>(
      (
        [
          [1, "user"],
          [2, "assistant"],
          [4, "assistant"],
          [5, "user"],
          [6, "result", "error_during_execution"],
          [7, "assistant"],
          [8, "result", "success"],
        ] as [number, Item["kind"], string?][]
      ).map(([seq, kind, outcome]) => [
        seq,
        { seq, kind, ...(outcome ? { outcome } : {}) },
      ]),
    )
    const { ended } = splitTurns(
      {
        items,
        ends: new Set(),
        interrupts: new Map([[3, "i"]]),
        acknowledged: new Set(["i"]),
        failed: new Set(),
      },
      true,
    )
    expect(
      ended.map((t) => [t.start, t.items.map((i) => i.seq), t.end!.failed]),
    ).toEqual([
      [0, [1, 2, 4], true],
      [3, [5, 7], false],
    ])
    expect(ended.map((t) => t.end!.interrupted)).toEqual([true, false])
  })
})

describe("a message sent again", () => {
  it("is sent into a session once", async () => {
    const { h, door } = harness()
    const session = h.addSession()
    const msg = message("Once.", { contextId: session })
    const first = await send(door, msg)
    expect((await send(door, msg)).id).toBe(first.id)
    const { recent } = await h.backend.status(session, {
      events: 10,
      messages: 0,
    })
    expect(recent).toHaveLength(1)
  })

  it("starts no second session when the first start failed after it", async () => {
    const h = fakeHarness()
    const { door } = open({
      ...h.backend,
      start: async (spec) => {
        const made = await h.backend.start(spec)
        throw markStarted(new Refusal("Not attached."), made.sessionId)
      },
    })
    const msg = message("Once.", {}, { repo: "a/b" })
    for (const _ of [1, 2])
      expect(
        (await rpc(door, "SendMessage", { message: msg })).error.message,
      ).toBe("Not attached.")
    expect((await h.backend.list(10)).sessions).toHaveLength(1)
  })

  it("starts again when nothing was started", async () => {
    const h = fakeHarness()
    let tries = 0
    const { door } = open({
      ...h.backend,
      start: async (spec) => {
        if (++tries === 1) throw new Refusal("Not now.")
        return h.backend.start(spec)
      },
    })
    const msg = message("Once.", {}, { repo: "a/b" })
    expect(
      (await rpc(door, "SendMessage", { message: msg })).error,
    ).toBeDefined()
    expect((await send(door, msg)).status.state).toBe("TASK_STATE_WORKING")
  })

  it("starts no second session, with the subscription backend", async () => {
    for (const fail of [
      (s: Pick<Setup, "fake">) => (s.fake.dropSources = true),
      (s: Pick<Setup, "fake">) =>
        (s.fake.createFailure = { status: 500, message: "no" }),
    ])
      for (const connectors of [false, true]) {
        const s = await serve()
        fail(s)
        if (connectors && s.fake.createFailure) s.fake.runFailure = 500
        if (connectors) s.fake.createFailure = undefined
        const msg = message("Go.", {}, { repo: "a/b", connectors })
        const params = {
          message: msg,
          configuration: { returnImmediately: true },
        }
        await s.call("SendMessage", params)
        await s.call("SendMessage", params)
        const starts = s.fake.requests.filter(
          (r) =>
            r.method === "POST" &&
            /^\/v1\/code\/(sessions|triggers\/[^/]+\/run)$/.test(r.path),
        )
        expect(starts).toHaveLength(1)
      }
  })

  it("resumes a start that was waiting for the sign-in", async () => {
    const h = fakeHarness()
    const out = { now: true }
    const { door } = open({
      ...h.backend,
      start: async (spec) => {
        if (out.now) throw new SignedOut("Not signed in.")
        return h.backend.start(spec)
      },
    })
    const msg = message("Go.", {}, { repo: "a/b" })
    const held = await send(door, msg)
    out.now = false
    expect(await send(door, msg)).toMatchObject({
      id: held.id,
      status: { state: "TASK_STATE_WORKING" },
    })
  })
})

describe("a held message that went in without a task to follow", () => {
  it("is not held for the sign-in any more", async () => {
    const h = fakeHarness()
    let mode: "out" | "in" | "unreadable" = "out"
    let sent = 0
    const { door } = open({
      ...h.backend,
      status: async (id, query) => {
        if (mode === "out") throw new SignedOut("Not signed in.")
        if (mode === "unreadable" && sent) throw new Error("no")
        return h.backend.status(id, query)
      },
      send: async (id, text) => (sent++, h.backend.send(id, text)),
    })
    const session = h.addSession()
    const held = await send(door, message("Go.", { contextId: session }))
    mode = "unreadable"
    const next = () => ({ message: message("On.", { taskId: held.id }) })
    expect((await ok(door, "SendMessage", next())).message).toBeDefined()
    expect((await ok(door, "GetTask", { id: held.id })).status.state).toBe(
      "TASK_STATE_SUBMITTED",
    )
    expect((await rpc(door, "SendMessage", next())).error.code).toBe(-32004)
    expect(sent).toBe(1)
  })
})

describe("over HTTP", () => {
  const go = () =>
    message("Go.", {}, { repo: "kaperkunde/pcp", connectors: false })

  it("stops polling for a client that left before its stream began", async () => {
    let calls = 0
    let delay = 0
    const s = await serve({}, (deps) => ({
      ...deps,
      api: new Proxy(deps.api, {
        get(target, key) {
          const value = Reflect.get(target, key) as unknown
          if (typeof value !== "function") return value
          return async (...args: unknown[]) => {
            calls++
            if (delay) await new Promise((r) => setTimeout(r, delay))
            return value.apply(target, args) as unknown
          }
        },
      }),
      sleep: () => new Promise<void>((r) => setTimeout(r, 10)),
    }))
    const task = await s.task(go())
    delay = 100
    const leaving = request({
      host: "127.0.0.1",
      port: s.port,
      method: "POST",
      path: "/a2a",
      headers: {
        "Content-Type": "application/json",
        "A2A-Version": "1.0",
        Authorization: "Bearer a-long-enough-token-123",
      },
    })
    leaving.on("error", () => {})
    leaving.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "SubscribeToTask",
        params: { id: task.id },
      }),
    )
    await new Promise((r) => setTimeout(r, 40))
    leaving.destroy()
    delay = 0
    await new Promise((r) => setTimeout(r, 400))
    calls = 0
    await new Promise((r) => setTimeout(r, 200))
    expect(calls).toBe(0)
  })

  it("refuses a Host it does not answer to, the card's too", async () => {
    const s = await serve()
    const status = (path: string, method: string) =>
      new Promise<number>((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port: s.port,
            path,
            method,
            headers: {
              Host: "evil.example",
              Authorization: "Bearer a-long-enough-token-123",
              "Content-Type": "application/json",
            },
          },
          (res) => {
            res.resume()
            resolve(res.statusCode!)
          },
        )
        req.on("error", reject)
        req.end()
      })
    expect(await status("/a2a", "POST")).toBe(403)
    expect(await status("/.well-known/agent-card.json", "GET")).toBe(403)
  })

  it("shows no thinking, tool input or tool result of a session", async () => {
    const s = await serve()
    const task = await s.task(go())
    const id = task.contextId
    s.fake.addEvent(id, {
      type: "assistant",
      message: {
        content: [
          { type: "thinking", thinking: "hidden-thought" },
          { type: "text", text: "Looking." },
          {
            type: "tool_use",
            id: "t1",
            name: "Bash",
            input: { command: "hidden-input" },
          },
        ],
      },
    })
    s.fake.addEvent(id, {
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "t1", content: "hidden-result" },
        ],
      },
      tool_use_result: { stdout: "hidden-stdout" },
    })
    s.fake.addEvent(id, {
      type: "assistant",
      parent_tool_use_id: "t2",
      message: { content: [{ type: "text", text: "hidden-subagent" }] },
    })
    const answers = [
      await s.call("GetTask", { id: task.id }),
      await s.call("ListTasks", { contextId: id, includeArtifacts: true }),
      await s.call("sessions/status", { sessionId: id }),
      await s.call("sessions/get", { sessionId: id }),
    ]
    const got = JSON.stringify(answers)
    expect(got).toContain("Looking.")
    // A subagent's words show in sessions/status, marked, as in MCP.
    expect(JSON.stringify(answers.slice(0, 2))).not.toContain("hidden-subagent")
    for (const hidden of ["thought", "input", "result", "stdout"])
      expect(got).not.toContain(`hidden-${hidden}`)
  })
})
