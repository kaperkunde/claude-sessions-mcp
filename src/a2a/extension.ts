import { z } from "zod"

import type { SessionBackend } from "../core/backend.ts"
import { listSessions } from "../core/list.ts"
import {
  ASK_DEFAULT_SECONDS,
  ASK_MAX_SECONDS,
  COMMAND_TEXT,
  DEFAULT_STATUS_MESSAGES,
  GET_ANSWER_DEFAULT_SECONDS,
  GET_ANSWER_MAX_SECONDS,
  isTitle,
  MAX_STATUS_MESSAGES,
  promptViews,
} from "../core/rules.ts"
import { checkRepos } from "../core/start.ts"
import { parse } from "./errors.ts"

/**
 * The extension: what a coding session has that A2A has no words for. It is
 * optional: a client that knows nothing of it still starts a session, talks
 * to it, follows it and cancels. Documented in docs/a2a-coding-sessions-v1.md,
 * which its URI names. A breaking change takes a new URI.
 */
export const EXTENSION_URI =
  "https://github.com/kaperkunde/claude-sessions-mcp/blob/main/docs/a2a-coding-sessions-v1.md"

/** What a message may carry under the extension's URI in its metadata. */
export const MessageParams = z.strictObject({
  repo: z.string().max(140).optional(),
  branch: z.string().max(200).optional(),
  extraRepos: z.array(z.string().max(140)).max(10).optional(),
  environmentId: z.string().max(128).optional(),
  title: z
    .string()
    .max(200)
    .refine(isTitle, "One line of visible characters.")
    .optional(),
  connectors: z.boolean().optional(),
  priority: z.enum(["now", "next", "later"]).optional(),
  interruptFirst: z.boolean().optional(),
})

export type MessageParams = z.infer<typeof MessageParams>

/** The answer to a prompt, as a data part of a message to its task. */
export const PermissionAnswerData = z.strictObject({
  requestId: z.string().min(1).max(256),
  decision: z.enum(["allow", "deny"]),
  expectedInput: z.string().max(20000).optional(),
  message: z.string().max(2000).optional(),
})

export const QuestionAnswerData = z.strictObject({
  requestId: z.string().min(1).max(256),
  answers: z
    .array(
      z.strictObject({
        question: z.string().min(1).max(4000),
        choices: z.array(z.string().min(1).max(4000)).max(20).optional(),
        text: z.string().max(32768).optional(),
      }),
    )
    .max(20)
    .default([]),
  decline: z.string().min(1).max(2000).optional(),
})

/** Keys in the protocol's camelCase. Values are left as they are. */
export function camel(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camel)
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [
      key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()),
      camel(inner),
    ]),
  )
}

const sessionId = z.string().min(1).max(200)
const session = z.strictObject({ sessionId })
const seconds = (min: number, max: number, or: number) =>
  z.number().int().min(min).max(max).default(or)

export type Method = (params: unknown) => Promise<unknown>

/** The extension's methods, each only when the backend has what it needs. */
export function extensionMethods(backend: SessionBackend): Map<string, Method> {
  const methods = new Map<string, Method>()
  function method<T extends z.ZodType>(
    name: string,
    schema: T,
    run: (params: z.infer<T>) => Promise<unknown>,
  ) {
    methods.set(name, async (raw) => camel(await run(parse(schema, raw))))
  }
  const of = (value: string) => backend.sessionId(value)

  method(
    "sessions/list",
    z.strictObject({
      limit: z.number().int().min(1).max(100).default(20),
      includeArchived: z.boolean().default(false),
    }),
    (p) => listSessions(backend, p.limit, p.includeArchived),
  )
  method("sessions/get", session, async (p) => {
    const id = of(p.sessionId)
    const { session, waiting } = await backend.get(id)
    return {
      session: { ...session, ...(await promptViews(backend, id, waiting)) },
    }
  })
  method(
    "sessions/status",
    z.strictObject({
      sessionId,
      events: z.number().int().min(1).max(100).default(30),
      cursor: z.string().max(512).optional(),
      messages: z
        .number()
        .int()
        .min(0)
        .max(MAX_STATUS_MESSAGES)
        .default(DEFAULT_STATUS_MESSAGES),
    }),
    async (p) => {
      const id = of(p.sessionId)
      const status = await backend.status(id, {
        events: p.events,
        cursor: p.cursor,
        messages: p.messages,
      })
      const { waiting, turns: _turns, ...shown } = status
      return {
        ...shown,
        lastTextAt: status.messages[0]?.at ?? null,
        ...(await promptViews(backend, id, waiting)),
      }
    },
  )
  method("sessions/interrupt", session, async (p) => ({
    sent: true,
    acknowledged: await backend.interrupt(of(p.sessionId)),
  }))
  method("sessions/archive", session, async (p) => ({
    archived: true,
    already: !(await backend.archive(of(p.sessionId))),
  }))
  method("sessions/unarchive", session, async (p) => {
    await backend.unarchive(of(p.sessionId))
    return { unarchived: true }
  })
  method(
    "sessions/rename",
    z.strictObject({
      sessionId,
      title: z
        .string()
        .min(1)
        .max(200)
        .refine(isTitle, "One line of visible characters."),
    }),
    async (p) => {
      const title = p.title.trim()
      await backend.rename(of(p.sessionId), title)
      return { title }
    },
  )

  const { sideQuestions, compaction, commands, repos, environments, usage } =
    backend
  if (sideQuestions) {
    method(
      "sessions/askSide",
      z.strictObject({
        sessionId,
        question: z.string().min(1).max(2000),
        timeoutSeconds: seconds(5, ASK_MAX_SECONDS, ASK_DEFAULT_SECONDS),
      }),
      (p) =>
        sideQuestions.ask(of(p.sessionId), p.question, p.timeoutSeconds * 1000),
    )
    method(
      "sessions/sideAnswer",
      z.strictObject({
        sessionId,
        requestId: z.string().regex(/^[A-Za-z0-9_-]{8,100}$/),
        timeoutSeconds: seconds(
          0,
          GET_ANSWER_MAX_SECONDS,
          GET_ANSWER_DEFAULT_SECONDS,
        ),
      }),
      (p) =>
        sideQuestions.answer(
          of(p.sessionId),
          p.requestId,
          p.timeoutSeconds * 1000,
        ),
    )
  }
  if (compaction)
    method(
      "sessions/compact",
      z.strictObject({
        sessionId,
        instructions: z.string().max(2000).optional(),
      }),
      async (p) => ({
        sent: true,
        ...(await compaction.compact(
          of(p.sessionId),
          p.instructions?.trim() ?? "",
        )),
      }),
    )
  if (commands)
    method(
      "sessions/command",
      z.strictObject({
        sessionId,
        command: z.string().min(2).max(2000).regex(COMMAND_TEXT),
      }),
      async (p) => {
        const command = p.command.trim()
        const ran = await commands.run(of(p.sessionId), command)
        return { sent: true, command, ...ran }
      },
    )
  if (repos)
    method(
      "sessions/addRepos",
      z.strictObject({
        sessionId,
        repos: z.array(z.string().min(3).max(140)).min(1).max(10),
      }),
      (p) => {
        const id = of(p.sessionId)
        checkRepos(p.repos)
        return repos.add(id, p.repos)
      },
    )
  if (environments)
    method(
      "environments/list",
      z.strictObject({ limit: z.number().int().min(1).max(100).default(50) }),
      async (p) => ({ environments: await environments.list(p.limit) }),
    )
  if (usage) method("usage/get", z.strictObject({}), () => usage.plan())
  return methods
}
