import { z } from "zod"

import { BackendFailure, Refusal, SignedOut } from "../core/errors.ts"
import type { Logger } from "../log.ts"

/** Errors as the JSON-RPC binding answers them (the spec's 5.4 and 9.5). */

const A2A = {
  TASK_NOT_FOUND: [-32001, "Task not found"],
  TASK_NOT_CANCELABLE: [-32002, "Task cannot be canceled"],
  PUSH_NOTIFICATION_NOT_SUPPORTED: [
    -32003,
    "Push notifications are not supported",
  ],
  UNSUPPORTED_OPERATION: [-32004, "This operation is not supported"],
  CONTENT_TYPE_NOT_SUPPORTED: [-32005, "Content type not supported"],
  VERSION_NOT_SUPPORTED: [-32009, "Protocol version not supported"],
} as const

export type A2aReason = keyof typeof A2A

export class RpcError extends Error {
  override name = "RpcError"
  readonly code: number
  readonly data: unknown[] | undefined
  constructor(code: number, message: string, data?: unknown[]) {
    super(message)
    this.code = code
    this.data = data
  }
}

function errorInfo(
  reason: string,
  domain: string,
  metadata?: Record<string, string>,
) {
  return {
    "@type": "type.googleapis.com/google.rpc.ErrorInfo",
    reason,
    domain,
    ...(metadata ? { metadata } : {}),
  }
}

export function a2aError(reason: A2aReason, detail?: string): RpcError {
  const [code, message] = A2A[reason]
  return new RpcError(code, detail ?? message, [
    errorInfo(reason, "a2a-protocol.org"),
  ])
}

export const parseError = () => new RpcError(-32700, "Invalid JSON payload")
export const invalidRequest = () =>
  new RpcError(-32600, "Request payload validation error")
export const methodNotFound = () => new RpcError(-32601, "Method not found")
export const invalidParams = (message: string) => new RpcError(-32602, message)

/** `params` as `schema` has them, or an invalid-parameters error. */
export function parse<T extends z.ZodType>(
  schema: T,
  params: unknown,
): z.infer<T> {
  const result = schema.safeParse(params ?? {})
  if (result.success) return result.data
  const violations = result.error.issues.slice(0, 10).map((issue) => ({
    field: issue.path.join("."),
    description: issue.message,
  }))
  throw new RpcError(
    -32602,
    `Invalid parameters: ${violations
      .map((v) => `${v.field || "params"}: ${v.description}`)
      .join("; ")}`,
    [
      {
        "@type": "type.googleapis.com/google.rpc.BadRequest",
        fieldViolations: violations,
      },
    ],
  )
}

/**
 * What was thrown, as the error to answer. `domain` names whose reason
 * SIGN_IN_REQUIRED is. The text of an unknown failure is not shown.
 */
export function rpcError(
  error: unknown,
  method: string,
  domain: string,
  logger: Logger,
): RpcError {
  if (error instanceof RpcError) return error
  if (error instanceof SignedOut)
    return new RpcError(-32603, signedOutText(error.link), [
      errorInfo(
        "SIGN_IN_REQUIRED",
        domain,
        error.link ? { url: error.link } : undefined,
      ),
    ])
  if (error instanceof Refusal) return invalidParams(error.message)
  if (error instanceof BackendFailure) {
    logger.warn(error.event, {
      method,
      ...(error.status !== undefined ? { status: error.status } : {}),
    })
    return new RpcError(-32603, error.message)
  }
  logger.error("a2a_failed", { method })
  return new RpcError(
    -32603,
    "Something went wrong reaching the coding sessions. Try again in a minute.",
  )
}

export function signedOutText(link: string | undefined): string {
  return link
    ? `The service is signed out. Its owner signs in at ${link}`
    : "The service is signed out. Its owner signs in through the service's own sign-in."
}

/** Whether a failure means there is no such session or task. */
export function isMissing(error: unknown): boolean {
  return (
    error instanceof Refusal ||
    (error instanceof BackendFailure && error.status === 404)
  )
}
