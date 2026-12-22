import type { ToolSpec } from "./tool.ts"
import type {
  Environment,
  ListedSession,
  PendingPrompt,
  PlanUsage,
  PromptResponse,
  SessionDetail,
  SessionStatus,
  SideAnswer,
  Started,
  StartSpec,
  StatusQuery,
  Waiting,
} from "./types.ts"

/**
 * Where the sessions are. The tools (src/mcp/) reach them only through
 * this. A backend throws Refusal or BackendFailure (errors.ts) for what
 * the caller can act on. What it answers is already picked and cut as
 * rules.ts has it: never thinking, tool inputs or tool results, but for
 * the input of a prompt, which only promptInput gives and which is shown
 * through rules.ts's views.
 *
 * An optional member is a capability: a backend without it has no such
 * tool.
 */
export interface SessionBackend {
  /** The session id in what a caller gives; a Refusal when there is none. */
  sessionId(value: string): string
  /**
   * The newest `limit` sessions, archived ones too, and any the backend
   * must look up besides, newest first; `note` says what may be missing.
   */
  list(
    limit: number,
  ): Promise<{ sessions: ListedSession[]; note: string | null }>
  get(id: string): Promise<{ session: SessionDetail; waiting: Waiting }>
  status(id: string, query: StatusQuery): Promise<SessionStatus>
  send(
    id: string,
    message: string,
    priority?: "now" | "next" | "later",
  ): Promise<void>
  /** Stops the current turn; whether the session acknowledged it. */
  interrupt(id: string): Promise<boolean>
  /**
   * What it throws once a session may exist is marked (errors.ts
   * markStarted); anything unmarked says that nothing was started.
   */
  start(spec: StartSpec): Promise<Started>
  /** The prompt the session waits on now, if one can be read. */
  pendingPrompt(id: string): Promise<PendingPrompt | undefined>
  /** The tool input of a prompt, if it can be read. */
  promptInput(
    id: string,
    prompt: PendingPrompt,
  ): Promise<Record<string, unknown> | undefined>
  /** Sends the answer to a prompt. Whether it may be is the caller's rule. */
  respond(
    id: string,
    prompt: PendingPrompt,
    response: PromptResponse,
  ): Promise<void>
  /** Archives it: true, or false when it already was. */
  archive(id: string): Promise<boolean>
  unarchive(id: string): Promise<void>
  rename(id: string, title: string): Promise<void>

  /** A question answered from the session's context, beside its work. */
  sideQuestions?: {
    ask(id: string, question: string, waitMs: number): Promise<SideAnswer>
    answer(id: string, requestId: string, waitMs: number): Promise<SideAnswer>
  }
  compaction?: {
    compact(
      id: string,
      instructions: string,
    ): Promise<{ command: string; compacted: boolean }>
  }
  /** Slash commands: the built-in ones a session runs, and running one. */
  commands?: {
    known: readonly string[]
    run(id: string, command: string): Promise<{ compacted: boolean | null }>
  }
  repos?: {
    add(
      id: string,
      repos: string[],
    ): Promise<{
      requested: string[]
      already_attached: string[]
      note: string
    }>
  }
  environments?: {
    list(limit: number): Promise<Environment[]>
  }
  usage?: {
    plan(): Promise<PlanUsage>
  }
  /** Tools of the backend's own, served after the shared ones. */
  tools?: ToolSpec[]
}
