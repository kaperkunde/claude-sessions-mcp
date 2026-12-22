import { z } from "zod"

/**
 * A2A 1.0 as this door speaks it: the JSON form of the protocol's messages
 * (camelCase fields, enum names as they are), and what a request may hold.
 * Fields a request has beyond these are ignored, as the spec asks.
 */

export const PROTOCOL_VERSION = "1.0"

export type TaskState =
  | "TASK_STATE_UNSPECIFIED"
  | "TASK_STATE_SUBMITTED"
  | "TASK_STATE_WORKING"
  | "TASK_STATE_COMPLETED"
  | "TASK_STATE_FAILED"
  | "TASK_STATE_CANCELED"
  | "TASK_STATE_INPUT_REQUIRED"
  | "TASK_STATE_REJECTED"
  | "TASK_STATE_AUTH_REQUIRED"

export const TASK_STATES = [
  "TASK_STATE_UNSPECIFIED",
  "TASK_STATE_SUBMITTED",
  "TASK_STATE_WORKING",
  "TASK_STATE_COMPLETED",
  "TASK_STATE_FAILED",
  "TASK_STATE_CANCELED",
  "TASK_STATE_INPUT_REQUIRED",
  "TASK_STATE_REJECTED",
  "TASK_STATE_AUTH_REQUIRED",
] as const satisfies readonly TaskState[]

/** A task in one of these takes no more messages and will not change. */
export const TERMINAL: ReadonlySet<TaskState> = new Set<TaskState>([
  "TASK_STATE_COMPLETED",
  "TASK_STATE_FAILED",
  "TASK_STATE_CANCELED",
  "TASK_STATE_REJECTED",
])

export type Part = {
  text?: string
  data?: unknown
  mediaType?: string
  metadata?: Record<string, unknown>
}

export type Message = {
  messageId: string
  role: "ROLE_USER" | "ROLE_AGENT"
  parts: Part[]
  contextId?: string
  taskId?: string
  metadata?: Record<string, unknown>
  extensions?: string[]
}

export type TaskStatus = {
  state: TaskState
  message?: Message
  timestamp?: string
}

export type Artifact = { artifactId: string; name: string; parts: Part[] }

export type Task = {
  id: string
  contextId: string
  status: TaskStatus
  history?: Message[]
  artifacts?: Artifact[]
  metadata?: Record<string, unknown>
}

export type StreamEvent =
  | { task: Task }
  | { message: Message }
  | {
      statusUpdate: { taskId: string; contextId: string; status: TaskStatus }
    }
  | {
      artifactUpdate: {
        taskId: string
        contextId: string
        artifact: Artifact
        lastChunk: boolean
      }
    }

const id = z.string().min(1).max(512)
const historyLength = z.number().int().min(0).optional()
const metadata = z.record(z.string(), z.unknown()).optional()

export const RpcRequest = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]),
  method: z.string().min(1).max(100),
  params: z.record(z.string(), z.unknown()).optional(),
})

export const SendParams = z.object({
  message: z.object({
    messageId: id,
    role: z.literal("ROLE_USER"),
    parts: z
      .array(
        z.object({
          text: z.string().optional(),
          data: z.unknown().optional(),
          raw: z.string().optional(),
          url: z.string().optional(),
          mediaType: z.string().optional(),
        }),
      )
      .min(1)
      .max(20),
    contextId: id.optional(),
    taskId: id.optional(),
    metadata,
  }),
  configuration: z
    .object({
      returnImmediately: z.boolean().optional(),
      historyLength,
      taskPushNotificationConfig: z.unknown().optional(),
    })
    .optional(),
  metadata,
})

export type SendParams = z.infer<typeof SendParams>

export const GetTaskParams = z.object({ id, historyLength })

export const TaskIdParams = z.object({ id })

export const ListTasksParams = z.object({
  contextId: id.optional(),
  status: z.enum(TASK_STATES).optional(),
  pageSize: z.number().int().min(1).max(100).optional(),
  pageToken: z.string().max(512).optional(),
  historyLength,
  statusTimestampAfter: z.iso.datetime({ offset: true }).optional(),
  includeArtifacts: z.boolean().optional(),
})
