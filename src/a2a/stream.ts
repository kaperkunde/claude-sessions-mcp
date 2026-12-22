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

type Send = (event: StreamEvent | Error | null) => void

type Follower = {
  send: Send
  /** Called after every reading, changed or not. */
  look: ((task: Task) => void) | undefined
}

type Feed = {
  latest: Task
  followers: Set<Follower>
  /** Waiting for a reading of their own before they follow. */
  joining: Set<Follower>
  wake: () => void
}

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
   * Follows a task: `send` gets it as it is, then what changes, and null
   * when nothing more will. One who joins a task already followed gets it
   * as the next reading has it, read at once. Returns how to stop.
   */
  follow(task: Task, send: Send, look?: (task: Task) => void): () => void {
    const follower = { send, look }
    let feed = this.feeds.get(task.id)
    if (feed) {
      feed.joining.add(follower)
      feed.wake()
    } else {
      if (TERMINAL.has(task.status.state)) {
        send({ task })
        send(null)
        return () => {}
      }
      feed = {
        latest: task,
        followers: new Set([follower]),
        joining: new Set(),
        wake: () => {},
      }
      this.feeds.set(task.id, feed)
      send({ task })
      void this.run(task.id, feed)
    }
    const { followers, joining } = feed
    return () => {
      followers.delete(follower)
      joining.delete(follower)
    }
  }

  private async run(id: string, feed: Feed) {
    const everyone = () => [...feed.followers, ...feed.joining]
    let failures = 0
    let failed: Error | undefined
    while (feed.followers.size + feed.joining.size > 0) {
      if (feed.joining.size === 0 || failures > 0)
        await Promise.race([
          this.options.sleep(this.options.pollMs),
          new Promise<void>((resolve) => (feed.wake = resolve)),
        ])
      if (feed.followers.size + feed.joining.size === 0) break
      // Those who join while this reads wait for the one after.
      const joining = [...feed.joining]
      let next: Task
      try {
        next = await this.options.read(id)
        failures = 0
      } catch (error) {
        if (++failures < MAX_FAILURES) {
          for (const f of feed.followers) f.look?.(feed.latest)
          continue
        }
        failed = error instanceof Error ? error : new Error("failed")
        break
      }
      const events = changes(feed.latest, next)
      feed.latest = next
      for (const f of feed.followers) for (const event of events) f.send(event)
      for (const f of joining)
        if (feed.joining.delete(f)) {
          feed.followers.add(f)
          f.send({ task: next })
        }
      for (const f of feed.followers) f.look?.(next)
      if (TERMINAL.has(next.status.state)) break
    }
    if (this.feeds.get(id) === feed) this.feeds.delete(id)
    for (const f of everyone()) {
      if (failed) f.send(failed)
      else if (feed.joining.has(f)) f.send({ task: feed.latest })
      f.send(null)
    }
    feed.followers.clear()
    feed.joining.clear()
  }
}
