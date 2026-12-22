import type { McpServer } from "@modelcontextprotocol/server"

import {
  subscriptionBackend,
  type SubscriptionDeps,
} from "./backends/subscription/backend.ts"
import type { ToolSpec } from "./core/tool.ts"
import { mcpTools, registerTools as register } from "./mcp/tools.ts"

/** This service's tools: the MCP tools over the subscription backend. */

export {
  COMPACT_ACK_MS,
  DISPATCHED_COMMANDS,
} from "./backends/subscription/backend.ts"
export {
  MAX_READ_PAGES,
  WAKE_AFTER_MS,
} from "./backends/subscription/side-questions.ts"
export { defaultEnvironment, timeOf } from "./backends/subscription/views.ts"
export { MESSAGE_SCAN_PAGES, POLL_PAGE } from "./core/rules.ts"
export { runTool } from "./mcp/tools.ts"

export type ToolDeps = SubscriptionDeps & {
  /**
   * The prompts answered so far, shared by every MCP request (each makes
   * its own tool set): main.ts and http.ts hand in one Set.
   */
  answered?: Set<string>
}

export function toolSpecs(deps: ToolDeps): ToolSpec[] {
  return mcpTools(subscriptionBackend(deps), deps.answered)
}

export function registerTools(server: McpServer, deps: ToolDeps) {
  register(server, toolSpecs(deps), deps.logger)
}
