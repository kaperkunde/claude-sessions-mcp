import {
  subscriptionBackend,
  type SubscriptionDeps,
} from "./backends/subscription/backend.ts"
import type { ToolSpec } from "./core/tool.ts"
import { mcpTools } from "./mcp/tools.ts"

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

export type ToolDeps = SubscriptionDeps

/**
 * The tools over one backend. What it remembers (side questions, prompts
 * answered) lives as long as the answer, so a server builds them once.
 */
export function toolSpecs(deps: ToolDeps): ToolSpec[] {
  return mcpTools(subscriptionBackend(deps))
}
