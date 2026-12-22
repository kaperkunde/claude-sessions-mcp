import {
  TERMINAL,
  type StreamEvent,
  type Task,
  type TaskState,
} from "./wire.ts"

/**
 * Streaming: a task is read every few seconds and what changed goes to
 * everyone who follows it. One reader per task, so every stream of it gets
 * the same events in the same order.
 */

export function changes(before: Task, after: Task): StreamEvent[] {
  const ids = { taskId: after.id, contextId: after.contextId }
  const events: StreamEvent[] = []
  const known = new Set(before.history?.map((m) => m.messageId))
  for (const message of after.history ?? [])
    if (message.role === "ROLE_AGENT" && !known.has(message.messageId))
      events.push({
        statusUpdate: {
          ...ids,
          status: { state: "TASK_STATE_WORKING", message },
        },
      })
  const had = new Set(before.artifacts?.map((a) => a.artifactId))
  for (const artifact of after.artifacts ?? [])
    if (!had.has(artifact.artifactId))
      events.push({ artifactUpdate: { ...ids, artifact, lastChunk: true } })
  const said = (task: Task) =>
    `${task.status.state} ${task.status.message?.messageId ?? ""}`
  if (
    said(before) !== said(after) ||
    // The last message sent said it was working.
    (events.some((e) => "statusUpdate" in e) &&
      after.status.state !== "TASK_STATE_WORKING")
  )
    events.push({ statusUpdate: { ...ids, status: after.status } })
  return events
}

type Follower = (event: StreamEvent | Error | null) => void

type Feed = { latest: Task; followers: Set<Follower> }

/** The client has something to do, so what it asked is over. */
const INTERRUPTED: ReadonlySet<TaskState> = new Set<TaskState>([
  "TASK_STATE_INPUT_REQUIRED",
  "TASK_STATE_AUTH_REQUIRED",
])

export const ends = (state: TaskState) =>
  TERMINAL.has(state) || INTERRUPTED.has(state)

/** Failed readings in a row before the followers are told. */
const MAX_FAILURES = 5

export type FeedsOptions = {
  read(id: string): Promise<Task>
  sleep(ms: number): Promise<void>
  pollMs: number
}

export class Feeds {
  private readonly feeds = new Map<string, Feed>()
  private readonly options: FeedsOptions

  constructor(options: FeedsOptions) {
    this.options = options
  }

  /**
   * Follows a task: `follower` gets it as it is, then what changes, and
   * null when nothing more will. Returns how to stop following.
   */
  follow(task: Task, follower: Follower): () => void {
    let feed = this.feeds.get(task.id)
    const started = feed === undefined
    feed ??= { latest: task, followers: new Set() }
    follower({ task: feed.latest })
    if (TERMINAL.has(feed.latest.status.state)) {
      follower(null)
      return () => {}
    }
    feed.followers.add(follower)
    if (started) {
      this.feeds.set(task.id, feed)
      void this.run(task.id, feed)
    }
    return () => {
      feed.followers.delete(follower)
    }
  }

  private async run(id: string, feed: Feed) {
    const tell = (event: StreamEvent | Error | null) => {
      for (const follower of feed.followers) follower(event)
    }
    let failures = 0
    while (feed.followers.size > 0) {
      await this.options.sleep(this.options.pollMs)
      if (feed.followers.size === 0) break
      let next: Task
      try {
        next = await this.options.read(id)
        failures = 0
      } catch (error) {
        if (++failures < MAX_FAILURES) continue
        tell(error instanceof Error ? error : new Error("failed"))
        break
      }
      for (const event of changes(feed.latest, next)) tell(event)
      feed.latest = next
      if (TERMINAL.has(next.status.state)) break
    }
    tell(null)
    feed.followers.clear()
    if (this.feeds.get(id) === feed) this.feeds.delete(id)
  }
}
