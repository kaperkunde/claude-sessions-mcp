import { z } from "zod"

import { READ, WRITE, type ToolSpec } from "../../core/tool.ts"
import type { Cli } from "../../cli.ts"
import type { Credentials } from "../../credentials.ts"

/**
 * The claude.ai sign-in: this backend's own tools, served after the shared
 * ones. How a backend signs in is its own business (core/backend.ts).
 */

export function signInTools({
  cli,
  credentials,
}: {
  cli: Cli
  credentials: Credentials
}): ToolSpec[] {
  const loginStatus: ToolSpec = {
    name: "login_status",
    title: "Claude sign-in status",
    description:
      "Check whether the service is signed in to claude.ai, and as whom: the account's email and organization, its plan, when the current access lapses (it renews itself), and whether a sign-in is waiting for its code. Never a token.",
    input: z.strictObject({}),
    output: z.object({
      signed_in: z.boolean().describe("Whether a login is on file."),
      email: z.string().nullable().describe("The account's email."),
      organization: z.string().nullable().describe("Its organization's name."),
      organization_uuid: z
        .string()
        .nullable()
        .describe("Its organization's id."),
      plan: z
        .string()
        .nullable()
        .describe("The subscription, as claude.ai says."),
      access_expires_at: z
        .string()
        .nullable()
        .describe(
          "When the current access token lapses; it is renewed before.",
        ),
      renewable: z
        .boolean()
        .describe("Whether the login can renew itself without the owner."),
      login_pending: z
        .boolean()
        .describe(
          "Whether a sign-in started with login_start waits for its code.",
        ),
      login_pending_until: z
        .string()
        .nullable()
        .describe("Until when that sign-in waits."),
    }),
    annotations: { ...READ, openWorldHint: false },
    async run() {
      const tokens = credentials.tokens()
      const account = credentials.account()
      const pending = cli.loginPending()
      return {
        signed_in: tokens !== undefined,
        email: tokens ? (account.email ?? null) : null,
        organization: tokens ? (account.organizationName ?? null) : null,
        organization_uuid: tokens ? (account.organizationUuid ?? null) : null,
        plan: tokens?.subscriptionType ?? null,
        access_expires_at:
          tokens?.expiresAt !== undefined
            ? new Date(tokens.expiresAt).toISOString()
            : null,
        renewable: tokens?.refreshToken !== undefined,
        login_pending: pending !== undefined,
        login_pending_until: pending
          ? new Date(pending.expiresAt).toISOString()
          : null,
      }
    },
  }

  const loginStart: ToolSpec = {
    name: "login_start",
    title: "Start the claude.ai sign-in",
    description:
      "Start the claude.ai sign-in of this service and get the address the owner signs in at. With PCP, PCP's own sign-in page calls it and takes the code; an assistant asks with PCP's connect_account instead. Otherwise hand the address to the owner: after signing in, the page shows a code, which login_finish takes. The sign-in waits 15 minutes; starting again ends a waiting one. It changes nothing until it is finished.",
    input: z.strictObject({}),
    output: z.object({
      url: z.string().describe("The address the owner signs in at."),
      expires_at: z
        .string()
        .describe("Until when the sign-in waits for its code."),
      next: z.string().describe("What happens next."),
    }),
    annotations: WRITE,
    async run() {
      const { url, expiresAt } = await cli.loginStart()
      return {
        url,
        expires_at: new Date(expiresAt).toISOString(),
        next: "Give the owner this address. They sign in with their claude.ai account and get a code, which finishes the sign-in through login_finish: with PCP, typed on PCP's sign-in page, never into a chat.",
      }
    },
  }

  const loginFinish: ToolSpec = {
    name: "login_finish",
    title: "Finish the claude.ai sign-in",
    description:
      "Finish the sign-in login_start began, with the code the sign-in page showed the owner. With PCP, PCP's own sign-in page calls it with the code the owner pastes there, never an assistant, so its level for every token can stay blocked. Replaces any earlier login of the service.",
    input: z.strictObject({
      code: z
        .string()
        .min(1)
        .max(800)
        .describe(
          "The sign-in code, code#state, as the page shows it. With PCP, only from PCP's sign-in page.",
        ),
    }),
    output: z.object({
      signed_in: z.boolean().describe("Whether the service is now signed in."),
      email: z.string().nullable().describe("The account's email."),
      organization: z.string().nullable().describe("Its organization's name."),
    }),
    annotations: WRITE,
    async run(args) {
      await cli.loginFinish(args.code as string)
      const account = credentials.account()
      return {
        signed_in: true,
        email: account.email ?? null,
        organization: account.organizationName ?? null,
      }
    },
  }

  return [loginStatus, loginStart, loginFinish]
}
