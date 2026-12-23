/**
 * What a backend hands to the tools, in words of its own service: no
 * event shapes, id formats or ways of starting a session. The field names
 * of the views are the tools' own, so a view is answered as it is.
 */

/** A session, the fields every list shows. */
export type Session = {
  id: string
  title: string
  /** `archived`, or anything else the backend says for one that is not. */
  status: string
  updated_at: string | null
  /** Its first GitHub repository, as owner/name. */
  repo: string | null
  /** Every GitHub repository attached to it, `repo` first. */
  repos: string[]
}

export type ListedSession = Session & {
  /** What the backend started it through, if it keeps such a thing apart. */
  launch_id: string | null
}

/** One session's record, the fields worth showing. */
export type SessionDetail = Session & {
  worker_status: string | null
  connection_status: string | null
  environment_id: string | null
  environment_kind: string | null
  created_at: string | null
  branch: string | null
  model: string | null
  summary: string | null
  summary_as_of: string | null
  url: string | null
}

export type State =
  | "working"
  | "waiting"
  | "needs_permission"
  | "needs_answer"
  | "stalled"
  | "done"
  | "unknown"

/**
 * One thing worth showing of what happened in a session. Never thinking,
 * tool inputs or tool results.
 *
 * Turns: a `result` item ends one, with its outcome, and `seq` orders the
 * items, so what lies between two results is one turn. A turn has no id
 * of its own.
 */
export type Item = {
  seq?: number
  at?: string
  kind:
    | "assistant"
    | "user"
    | "result"
    | "question"
    | "answer"
    | "permission_request"
    | "permission_decision"
  text?: string
  tools?: string[]
  /**
   * For an assistant item: written by a subagent the session runs (the
   * Agent tool), not by the session itself.
   */
  subagent?: true
  /** For a result: success, error_max_turns, … */
  outcome?: string
  /** For a prompt and its answer: the request id that ties them. */
  request_id?: string
  /** For a prompt or decision: the tool asked about. */
  tool?: string
  /** For a decision or an answer: allow or deny. */
  decision?: "allow" | "deny"
  /** For a question: what it asks. */
  questions?: { question: string; header?: string; options: string[] }[]
  /** For an answer: the answer given to each question. */
  answers?: { question: string; answer: string }[]
}

/** A text message the session itself wrote. */
export type Message = { seq?: number; at?: string; text: string }

/** A prompt a session waits on: a permission to use a tool, or questions. */
export type PendingPrompt = {
  requestId: string
  kind: "permission" | "question"
  /** The tool, as shown. */
  tool: string
  description: string | null
  /** The backend's own record of it, handed back to it as it was. */
  handle: unknown
}

/** What a session waits on: a prompt that can be read, or a note, or neither. */
export type Waiting = { prompt?: PendingPrompt; note: string | null }

/** The answer to a prompt. */
export type PromptResponse =
  /** Run the tool, with exactly this input. */
  | { kind: "allow"; input: Record<string, unknown> }
  /** The questions' input, with the answer to each by its text. */
  | {
      kind: "answer"
      input: Record<string, unknown>
      answers: Record<string, string>
    }
  /** Do not run it (or: the questions are declined), and why. */
  | { kind: "deny"; message: string }

/** A permission prompt as the owner (and an assistant) is shown it. */
export type PermissionView = {
  request_id: string
  tool: string
  description: string | null
  /**
   * The whole tool input, as the JSON text answer_permission sends and
   * takes back as expected_input; null when it is withheld.
   */
  input: string | null
  /** Why the input is not shown (and the prompt cannot be allowed here). */
  input_withheld: string | null
}

export type QuestionView = {
  request_id: string
  /** Every question, as asked; empty when withheld. */
  questions: {
    question: string
    header: string | null
    /**
     * How it is answered: choice (among its options, the default), text
     * or number (words or a number of the owner's, no options).
     */
    kind: QuestionKind
    multi_select: boolean
    options: {
      label: string
      description: string | null
      /** What the option would look like (code, a mock-up), as asked. */
      preview: string | null
    }[]
  }[]
  /** Why the questions are not shown (and cannot be answered here). */
  input_withheld: string | null
}

export type Question = QuestionView["questions"][number]

/** One answer as answer_question takes it. */
export type QuestionAnswer = {
  question: string
  choices?: string[]
  text?: string
}

/** How a question is answered, as the question tool takes `kind`. */
export const QUESTION_KINDS = ["choice", "text", "number"] as const
export type QuestionKind = (typeof QUESTION_KINDS)[number]

export type StatusQuery = {
  /** How many events to read for `recent`. */
  events: number
  /** A `nextCursor` from before, to read older events. */
  cursor?: string
  /** How many of its latest text messages to give. */
  messages: number
}

/** What a session is doing now, and its events read back. */
export type SessionStatus = {
  session: Session
  state: State
  /** The events read, newest first. */
  recent: Item[]
  nextCursor: string | null
  /** Its latest text messages, newest first, and why there are fewer. */
  messages: Message[]
  messagesNote: string | null
  lastEventAt: string | null
  waiting: Waiting
  /** What tells turns apart beyond `recent`, of the same events read. */
  turns?: TurnSignals
}

/**
 * What a turn's end cannot be read from its items: an interrupt, and a
 * result that says it failed while naming itself a success.
 */
export type TurnSignals = {
  /** Other marks that a turn ended, after its result or without one. */
  ends: number[]
  /** Interrupts asked for, by their request. */
  interrupts: { seq: number; requestId: string }[]
  /** The requests the session answered as done; any may be listed. */
  acknowledged: string[]
  /** The sequence numbers of results marked as errors. */
  failed: number[]
}

/** The answer to a side question, or how far it got. */
export type SideAnswer = {
  answered: boolean
  answer?: string
  request_id: string
  waited_seconds: number
  taken_up: boolean
  needs_wake: boolean
  note: string | null
}

/** A session to start, already checked (core/start.ts). */
export type StartSpec = {
  /** The repositories, the main one first, with its branch. */
  repos: { repo: string; branch?: string }[]
  task: string
  title: string
  /** Whether it should have the owner's connectors. */
  connectors: boolean
  environmentId?: string
}

export type Started = {
  sessionId: string | null
  url: string | null
  title: string | null
  environmentId: string
  launchId: string | null
  /** The repositories attached, as the session says; null when unchecked. */
  repos: string[] | null
  /** The connectors attached, by display name. */
  connectors: string[]
  /** Whether it is listed with the owner's sessions. */
  listed: boolean
  note: string | null
}

export type Environment = { id: string; name: string; kind: string }

export type UsageWindow = {
  /** The API's key: `five_hour`, `seven_day`, `seven_day_sonnet`, … */
  key: string
  label: string
  used_percent: number
  resets_at: string | null
}

export type ExtraUsage = {
  enabled: boolean
  used_percent: number | null
  used_credits: number | null
  monthly_limit: number | null
}

export type PlanUsage = {
  five_hour: UsageWindow | null
  weekly: UsageWindow[]
  extra_usage: ExtraUsage | null
}
