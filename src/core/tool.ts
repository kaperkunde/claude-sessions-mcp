import type { z } from "zod"

/**
 * A tool as the MCP door serves it: the shared ones (src/mcp/tools.ts),
 * and any a backend has of its own (SessionBackend.tools).
 */

export type Annotations = {
  readOnlyHint: boolean
  destructiveHint: boolean
  idempotentHint: boolean
  openWorldHint: boolean
}

export type ToolSpec = {
  name: string
  title: string
  description: string
  input: z.ZodObject
  output: z.ZodObject
  annotations: Annotations
  run(args: Record<string, unknown>): Promise<Record<string, unknown>>
  /** The answer's text, where it is not the JSON itself (a line to read aloud). */
  text?(value: Record<string, unknown>): string
}

export const READ: Annotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
}

export const WRITE: Annotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
}
