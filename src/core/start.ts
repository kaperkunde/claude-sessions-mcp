import { Refusal } from "./errors.ts"
import type { StartSpec } from "./types.ts"

/** What start_session checks before anything is sent. */

/** A failure the assistant can act on: answered as a tool error. */
export class StartRefusal extends Refusal {
  override name = "StartRefusal"
}

/** owner/name on GitHub. */
export const GITHUB_REPO =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/
/** A cloud environment's (or a self-hosted pool's) id, as list_environments answers them. */
export const ENVIRONMENT_ID = /^[A-Za-z][A-Za-z0-9_-]{2,127}$/
/** A branch name, conservatively. */
export const BRANCH = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/

/**
 * A repository, a branch and a task that is not blank. The task is a JSON
 * message, so a leading / or ! is nothing special.
 */
export function checkStart(repo: string, task: string, branch: string): void {
  if (task.trim() === "")
    throw new StartRefusal("task is the first message: say what to do.")
  if (!GITHUB_REPO.test(repo))
    throw new StartRefusal("repo is a GitHub repository, as owner/name.")
  if (!BRANCH.test(branch))
    throw new StartRefusal("branch is a branch name, like main.")
}

/** The most extra repositories a session starts with. */
export const MAX_EXTRA_REPOS = 10

/**
 * The repositories a session starts with: the main one first, on its
 * branch, then each extra one on its default branch, without repeats
 * (GitHub names are compared without case).
 */
export function startRepos(
  repo: string,
  branch: string,
  extra: string[],
): { repo: string; branch?: string }[] {
  if (extra.length > MAX_EXTRA_REPOS)
    throw new StartRefusal(
      `extra_repos takes at most ${MAX_EXTRA_REPOS} repositories.`,
    )
  const seen = new Set([repo.toLowerCase()])
  const repos: { repo: string; branch?: string }[] = [{ repo, branch }]
  for (const r of extra) {
    if (!GITHUB_REPO.test(r))
      throw new StartRefusal(
        `extra_repos holds GitHub repositories as owner/name: ${JSON.stringify(r).slice(0, 80)} is not one.`,
      )
    if (seen.has(r.toLowerCase())) continue
    seen.add(r.toLowerCase())
    repos.push({ repo: r })
  }
  return repos
}

/** A title from the task: its first words on one line. */
export function taskTitle(task: string): string {
  return task.replace(/\s+/g, " ").trim().slice(0, 75)
}

/** A start as a caller asks for it, checked and made ready to send. */
export function startSpec(asked: {
  repo: string
  task: string
  branch?: string
  extraRepos?: string[]
  title?: string
  connectors?: boolean
  environmentId?: string
}): StartSpec {
  const task = asked.task.trim()
  const branch = asked.branch ?? "main"
  checkStart(asked.repo, task, branch)
  const repos = startRepos(asked.repo, branch, asked.extraRepos ?? [])
  const { environmentId } = asked
  if (environmentId !== undefined && !ENVIRONMENT_ID.test(environmentId))
    throw new StartRefusal("environment_id is an id from list_environments.")
  return {
    repos,
    task,
    title: asked.title?.trim() || taskTitle(task),
    connectors: asked.connectors !== false,
    environmentId,
  }
}

/** Refuses anything that is not a GitHub repository. */
export function checkRepos(repos: string[]): void {
  for (const r of repos)
    if (!GITHUB_REPO.test(r))
      throw new StartRefusal(
        `repos holds GitHub repositories as owner/name: ${JSON.stringify(r).slice(0, 80)} is not one.`,
      )
}
