import type { SessionBackend } from "./backend.ts"
import { Refusal } from "./errors.ts"
import {
  answerOnce,
  permissionView,
  questionAnswers,
  questionView,
} from "./rules.ts"
import type { PendingPrompt, PromptResponse, QuestionAnswer } from "./types.ts"

/**
 * Answering the prompt a session waits on, the same from every door: only
 * the prompt named, only while the session waits on it, only once, an
 * allow only with the whole input as shown, and nothing withheld is ever
 * allowed or answered. Why an answer is refused is a code, which each door
 * words for its own callers.
 */

export type AnswerProblem =
  /** It was answered from here already, or is being answered now. */
  | "answered"
  /** The session no longer waits on it. */
  | "gone"
  /** A permission answer to a question prompt, or the other way round. */
  | "is_question"
  | "is_permission"
  /** The input or the questions are not shown (`detail` says why). */
  | "withheld"
  /** An allow without the input it allows. */
  | "no_expected_input"
  /** An allow of another input. */
  | "input_mismatch"
  /** Answers and a decline at once. */
  | "both"
  | "empty_decline"
  /** The answers do not fit the questions (`detail` says how). */
  | "answers"

export class AnswerRefusal extends Refusal {
  override name = "AnswerRefusal"
  readonly problem: AnswerProblem
  readonly detail: string | undefined
  constructor(problem: AnswerProblem, detail?: string) {
    super(detail ?? problem)
    this.problem = problem
    this.detail = detail
  }
}

export type PermissionAnswer = {
  requestId: string
  decision: "allow" | "deny"
  /** The input as shown: needed to allow. */
  expectedInput?: string
  /** With deny: what to tell the session. */
  message?: string
}

export type QuestionReply = {
  requestId: string
  answers: QuestionAnswer[]
  /** Decline instead of answering, with what to tell the session. */
  decline?: string
}

type Answering = {
  backend: Pick<SessionBackend, "pendingPrompt" | "promptInput" | "respond">
  /** The prompts answered so far, shared by every door and request. */
  answered: Set<string>
}

/** The prompt, claimed, and only while the session still waits on it. */
function claim<T>(
  { backend, answered }: Answering,
  id: string,
  requestId: string,
  answer: (prompt: PendingPrompt) => Promise<T>,
): Promise<T> {
  return answerOnce(
    answered,
    id,
    requestId,
    () => new AnswerRefusal("answered"),
    async () => {
      const prompt = await backend.pendingPrompt(id)
      if (!prompt || prompt.requestId !== requestId)
        throw new AnswerRefusal("gone")
      return answer(prompt)
    },
  )
}

/** Allows once, or denies, a permission prompt. */
export function answerPermission(
  answering: Answering,
  id: string,
  given: PermissionAnswer,
): Promise<{ tool: string }> {
  const { backend } = answering
  return claim(answering, id, given.requestId, async (prompt) => {
    if (prompt.kind === "question") throw new AnswerRefusal("is_question")
    let response: PromptResponse
    if (given.decision === "allow") {
      const input = await backend.promptInput(id, prompt)
      const view = permissionView(prompt, input)
      if (view.input === null || !input)
        throw new AnswerRefusal(
          "withheld",
          view.input_withheld ?? "The input could not be read.",
        )
      if (given.expectedInput === undefined)
        throw new AnswerRefusal("no_expected_input")
      if (given.expectedInput !== view.input)
        throw new AnswerRefusal("input_mismatch")
      response = { kind: "allow", input }
    } else {
      response = {
        kind: "deny",
        message: given.message?.trim() || "The owner denied this.",
      }
    }
    await backend.respond(id, prompt, response)
    return { tool: prompt.tool }
  })
}

/** Answers a question prompt, or declines it. */
export function answerQuestion(
  answering: Answering,
  id: string,
  given: QuestionReply,
): Promise<{ declined: boolean; answers: Record<string, string> }> {
  const { backend } = answering
  return claim(answering, id, given.requestId, async (prompt) => {
    if (prompt.kind !== "question") throw new AnswerRefusal("is_permission")
    const { answers, decline } = given
    let response: PromptResponse
    let sent: Record<string, string> = {}
    if (decline !== undefined) {
      if (answers.length > 0) throw new AnswerRefusal("both")
      if (!decline.trim()) throw new AnswerRefusal("empty_decline")
      response = { kind: "deny", message: decline.trim() }
    } else {
      const input = await backend.promptInput(id, prompt)
      const view = questionView(prompt, input)
      if (view.input_withheld !== null || !input)
        throw new AnswerRefusal(
          "withheld",
          view.input_withheld ?? "The questions could not be read.",
        )
      const built = questionAnswers(view.questions, answers)
      if (!built.ok) throw new AnswerRefusal("answers", built.error)
      sent = built.answers
      response = { kind: "answer", input, answers: sent }
    }
    await backend.respond(id, prompt, response)
    return { declined: decline !== undefined, answers: sent }
  })
}
