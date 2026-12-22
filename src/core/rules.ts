import { holdsSecret } from "../log.ts"
import type { SessionBackend } from "./backend.ts"
import {
  QUESTION_KINDS,
  type PendingPrompt,
  type PermissionView,
  type Question,
  type QuestionAnswer,
  type QuestionKind,
  type QuestionView,
  type Waiting,
} from "./types.ts"

/**
 * The rules every backend and door share: what of a session's words is
 * cut or withheld, how much is read, and that a prompt is answered once.
 */

export const MAX_ITEM_CHARS = 1200
export const MAX_ANSWER_CHARS = 8000
/** The most of one text message session_status's messages shows. */
export const MAX_MESSAGE_CHARS = 4000
/** A page of events while polling forward for an answer. */
export const POLL_PAGE = 100
/** The text messages session_status gives by default, and at most. */
export const DEFAULT_STATUS_MESSAGES = 3
export const MAX_STATUS_MESSAGES = 10
/** Pages of POLL_PAGE events (newest first) read for those, at most. */
export const MESSAGE_SCAN_PAGES = 5
/** The default and the largest wait of ask_session, and of get_answer. */
export const ASK_DEFAULT_SECONDS = 20
export const ASK_MAX_SECONDS = 120
export const GET_ANSWER_DEFAULT_SECONDS = 30
export const GET_ANSWER_MAX_SECONDS = 300
/** How many answered prompts are remembered. */
export const MAX_ANSWERED = 1000

/** Control and format characters: a title is one line that shows. */
const UNSEEN = /[\p{Cc}\p{Cf}]/u

/** Whether a title is one line of visible characters. */
export function isTitle(value: string): boolean {
  return !UNSEEN.test(value) && value.trim().length > 0
}

/**
 * A slash command as run_command takes it: one line, no control or format
 * characters, a name right after the slash.
 */
export const COMMAND_TEXT = /^\/\S[^\p{Cc}\p{Cf}]*$/u

/** Control characters out (but line breaks), cut to `max`. */
export function clean(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const visible = text.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, "")
  return visible.length > max ? `${visible.slice(0, max)}…` : visible
}

function obj(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/**
 * Answers the prompt (session, request id) once: it is claimed in
 * `answered` before anything is awaited, so a second call, at once or
 * later, gets `refusal`, and given back when `answer` throws (a refusal,
 * or an answer that did not go in), so it can be answered again. Bounded:
 * the oldest claims are forgotten first.
 */
export async function answerOnce<T>(
  answered: Set<string>,
  id: string,
  requestId: string,
  refusal: () => Error,
  answer: () => Promise<T>,
): Promise<T> {
  const key = `${id}\n${requestId}`
  if (answered.has(key)) throw refusal()
  answered.add(key)
  while (answered.size > MAX_ANSWERED) {
    const oldest = answered.values().next().value
    if (oldest === undefined) break
    answered.delete(oldest)
  }
  try {
    return await answer()
  } catch (error) {
    answered.delete(key)
    throw error
  }
}

/**
 * The prompt a session waits on, as it is shown: a permission prompt with
 * the input an allow sends, or a question prompt with its questions;
 * never both.
 */
export async function promptViews(
  backend: Pick<SessionBackend, "promptInput">,
  id: string,
  waiting: Waiting,
): Promise<{
  pending_permission: PermissionView | null
  pending_question: QuestionView | null
  pending_note: string | null
}> {
  const { prompt, note } = waiting
  if (!prompt)
    return {
      pending_permission: null,
      pending_question: null,
      pending_note: note,
    }
  const input = await backend.promptInput(id, prompt)
  return prompt.kind === "question"
    ? {
        pending_permission: null,
        pending_question: questionView(prompt, input),
        pending_note: null,
      }
    : {
        pending_permission: permissionView(prompt, input),
        pending_question: null,
        pending_note: null,
      }
}

/** The most of an input shown, and so allowed, whole. */
export const MAX_SHOWN_INPUT_CHARS = 4000

/** Format characters (bidi, zero-width): text that shows otherwise than it is. */
const FORMAT = /\p{Cf}/u

/**
 * The prompt as shown: the exact input that an allow would send, as JSON
 * text, whole or not at all. Withheld (and so never allowed from here)
 * when it is missing, longer than MAX_SHOWN_INPUT_CHARS, holds something
 * that looks like a secret, or has characters that do not show as they
 * are.
 */
export function permissionView(
  prompt: PendingPrompt,
  input: Record<string, unknown> | undefined,
): PermissionView {
  const base = {
    request_id: prompt.requestId,
    tool: prompt.tool,
    description: prompt.description,
  }
  const withheld = (reason: string): PermissionView => ({
    ...base,
    input: null,
    input_withheld: reason,
  })
  if (!input) return withheld("The prompt's input could not be read.")
  const reason = withheldReason(input)
  if (reason) return withheld(reason)
  return { ...base, input: JSON.stringify(input), input_withheld: null }
}

/**
 * Why an input is not shown whole, or undefined when it is: longer than
 * MAX_SHOWN_INPUT_CHARS as JSON text, something that looks like a secret,
 * or characters that do not show as they are.
 */
function withheldReason(input: Record<string, unknown>): string | undefined {
  const text = JSON.stringify(input)
  if (text.length > MAX_SHOWN_INPUT_CHARS)
    return `The input is too long to show whole (${text.length} characters; at most ${MAX_SHOWN_INPUT_CHARS}).`
  if (holdsSecret(text))
    return "The input looks like it holds a secret, so it is not shown."
  if (FORMAT.test(text))
    return "The input has characters that do not show as they are (bidi or zero-width)."
  return undefined
}

function isKind(value: unknown): value is QuestionKind {
  return (QUESTION_KINDS as readonly unknown[]).includes(value)
}

/** The most questions one prompt asks, as the question tool takes them. */
export const MAX_QUESTIONS = 4
/** The most an answer may hold in all, as the question tool's check takes it. */
export const MAX_ANSWER_TOTAL_CHARS = 32768

/** Control characters but a line break: text that shows otherwise. */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/
/** As CONTROL, but a preview (often code) may hold tabs and CRLF line ends. */
// eslint-disable-next-line no-control-regex
const PREVIEW_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/

/** A question's own text, exactly as asked; undefined if it is not one. */
function exact(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined
}

/**
 * The questions in a question prompt's input ({questions: [{question,
 * header, kind, options: [{label, description, preview}], multiSelect}]}),
 * exactly as asked, or why they cannot be shown. A text or number
 * question has no options and is not multiSelect, as the question tool
 * takes it; a kind it does not know cannot be read.
 */
function readQuestions(
  input: Record<string, unknown>,
): { questions: Question[] } | { reason: string } {
  const unreadable = { reason: "The questions could not be read." }
  const raw = input.questions
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_QUESTIONS)
    return unreadable
  const questions: Question[] = []
  for (const item of raw) {
    const q = obj(item)
    const question = exact(q?.question)
    if (!q || !question) return unreadable
    if (q.header !== undefined && typeof q.header !== "string")
      return unreadable
    if (q.multiSelect !== undefined && typeof q.multiSelect !== "boolean")
      return unreadable
    const kind = q.kind ?? "choice"
    if (!isKind(kind)) return unreadable
    const rawOptions = q.options ?? (kind === "choice" ? undefined : [])
    if (!Array.isArray(rawOptions)) return unreadable
    if (kind !== "choice" && (rawOptions.length > 0 || q.multiSelect === true))
      return unreadable
    const options: Question["options"] = []
    for (const o of rawOptions.map(obj)) {
      const label = exact(o?.label)
      if (!o || !label) return unreadable
      if (o.description !== undefined && typeof o.description !== "string")
        return unreadable
      if (o.preview !== undefined && typeof o.preview !== "string")
        return unreadable
      options.push({
        label,
        description: (o.description as string | undefined) ?? null,
        preview: (o.preview as string | undefined) ?? null,
      })
    }
    if (new Set(options.map((o) => o.label)).size !== options.length)
      return { reason: "Two options of a question have the same label." }
    questions.push({
      question,
      header: (q.header as string | undefined) ?? null,
      kind,
      multi_select: q.multiSelect === true,
      options,
    })
  }
  if (new Set(questions.map((q) => q.question)).size !== questions.length)
    return { reason: "Two of its questions have the same text." }
  const shownText = questions.flatMap((q) => [
    q.question,
    q.header ?? "",
    ...q.options.flatMap((o) => [o.label, o.description ?? ""]),
  ])
  const previews = questions.flatMap((q) =>
    q.options.map((o) => o.preview ?? ""),
  )
  if (
    shownText.some((text) => CONTROL.test(text)) ||
    previews.some((text) => PREVIEW_CONTROL.test(text))
  )
    return {
      reason:
        "The questions have characters that do not show as they are (control characters).",
    }
  return { questions }
}

/**
 * A question prompt as shown: its questions exactly as asked, whole or
 * not at all, withheld as a permission prompt's input is (and then never
 * answered from here).
 */
export function questionView(
  prompt: PendingPrompt,
  input: Record<string, unknown> | undefined,
): QuestionView {
  const withheld = (reason: string): QuestionView => ({
    request_id: prompt.requestId,
    questions: [],
    input_withheld: reason,
  })
  if (!input) return withheld("The prompt's input could not be read.")
  const reason = withheldReason(input)
  if (reason) return withheld(reason)
  const read = readQuestions(input)
  if ("reason" in read) return withheld(read.reason)
  return {
    request_id: prompt.requestId,
    questions: read.questions,
    input_withheld: null,
  }
}

/**
 * Several choices as one answer, as the question tool joins them: ", " between,
 * and a choice that holds ", " or a double quote as a JSON string.
 */
export function joinChoices(choices: string[]): string {
  return choices
    .map((c) => (c.includes(", ") || c.includes('"') ? JSON.stringify(c) : c))
    .join(", ")
}

/**
 * The answers to send ({question text: answer}) for the questions shown,
 * or why they cannot be sent: every question answered once, by its exact
 * text; a choice question with choices among its labels (one unless it
 * is multi_select) or a free text (the "Other" answer), the text alone
 * unless it is multi_select, where it joins the choices as one more item
 * (the tool takes up to its options and one); a text or number question
 * with text only; within the tool's length.
 */
export function questionAnswers(
  questions: Question[],
  answers: QuestionAnswer[],
):
  { ok: true; answers: Record<string, string> } | { ok: false; error: string } {
  const fail = (error: string) => ({ ok: false as const, error })
  const quote = (text: string) => `"${clean(text, 200)}"`
  const out: Record<string, string> = {}
  for (const given of answers) {
    const question = questions.find((q) => q.question === given.question)
    if (!question)
      return fail(
        `${quote(given.question)} is not one of its questions: give each question's text exactly as pending_question shows it.`,
      )
    if (Object.hasOwn(out, question.question))
      return fail(
        `${quote(question.question)} is answered more than once: answer each question once.`,
      )
    const choices = given.choices ?? []
    const text = given.text
    if (question.kind !== "choice" && choices.length > 0)
      return fail(
        `${quote(question.question)} is a ${question.kind} question with no options: answer it with text only.`,
      )
    if (text !== undefined && choices.length > 0 && !question.multi_select)
      return fail(
        `text is the free answer and goes alone: answer ${quote(question.question)} with choices or text, not both (both only on a multi_select question).`,
      )
    if (text !== undefined) {
      if (!text.trim())
        return fail(
          question.kind === "choice"
            ? `Answer ${quote(question.question)} with choices or text.`
            : `Answer ${quote(question.question)} with text.`,
        )
      if (CONTROL.test(text) || FORMAT.test(text))
        return fail(
          `The answer to ${quote(question.question)} has characters that do not show as they are (control, bidi or zero-width).`,
        )
      if (choices.length === 0) {
        out[question.question] = text
        continue
      }
    }
    if (choices.length === 0)
      return fail(
        question.kind === "choice"
          ? `Answer ${quote(question.question)} with choices or text.`
          : `Answer ${quote(question.question)} with text.`,
      )
    const labels = question.options.map((o) => o.label)
    const unknown = choices.find((c) => !labels.includes(c))
    if (unknown !== undefined)
      return fail(
        `${quote(unknown)} is not one of the labels of ${quote(question.question)}: choose labels exactly as shown, or answer with text.`,
      )
    if (new Set(choices).size !== choices.length)
      return fail(`A choice is given twice for ${quote(question.question)}.`)
    if (!question.multi_select && choices.length > 1)
      return fail(
        `${quote(question.question)} takes one choice (it is not multi_select).`,
      )
    out[question.question] = question.multi_select
      ? joinChoices(text === undefined ? choices : [...choices, text])
      : choices[0]!
  }
  const missing = questions.find((q) => !Object.hasOwn(out, q.question))
  if (missing)
    return fail(
      `Answer every question it asks, each once: ${quote(missing.question)} has no answer.`,
    )
  const total = Object.values(out).reduce((sum, a) => sum + a.length, 0)
  if (total > MAX_ANSWER_TOTAL_CHARS)
    return fail(
      `The answers are longer than the session takes (${total} characters; at most ${MAX_ANSWER_TOTAL_CHARS} in all).`,
    )
  return { ok: true, answers: out }
}
