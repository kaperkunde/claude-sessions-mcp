# A2A extension: coding sessions, version 1

URI: `https://github.com/kaperkunde/claude-sessions-mcp/blob/main/docs/a2a-coding-sessions-v1.md`

What a coding session has that [A2A 1.0](https://a2a-protocol.org) has no
words for. The extension is optional (`required: false` in the agent card):
a client that ignores it starts a session, talks to it, follows it and
cancels with A2A alone. A breaking change takes a new URI.

A client that knows it may name the URI in `A2A-Extensions`; nothing here
depends on that header.

## Contexts and tasks

A context is a session: `contextId` is the session's id. A task is one turn
of it, with the id `<sessionId>:<n>`, where `n` is the sequence number of
what ended the turn before (0 for the first).

## Parameters on a message

In `message.metadata["<URI>"]` (or the request's `metadata`):

| Field            | For       | Meaning                                                            |
| ---------------- | --------- | ------------------------------------------------------------------ |
| `repo`           | a new one | GitHub repository, `owner/name`.                                   |
| `branch`         | a new one | Branch to start from. Default `main`.                              |
| `extraRepos`     | a new one | More repositories, `owner/name`.                                   |
| `environmentId`  | a new one | From `environments/list`.                                          |
| `title`          | a new one | One line. Default: the task's first words.                         |
| `connectors`     | a new one | Default `true`: with the owner's connectors, where there are such. |
| `priority`       | into one  | `now`, `next` or `later`, for a busy session.                      |
| `interruptFirst` | into one  | Stop the current turn first. Not with a `taskId`.                  |

Unknown fields are refused, so that a misspelled one is not lost.

A new message with no `repo` starts nothing yet: the task answers
`TASK_STATE_INPUT_REQUIRED` and asks for the repository. Reply to that task
with `owner/name` or `owner/name@branch`.

A started task's `metadata["<URI>"].start` holds what was started:
`sessionId`, `url`, `title`, `environmentId`, `launchId`, `repos`,
`connectors`, `listed`, `note`.

The same message sent again (same `messageId`, task, context and content)
starts no second session and sends nothing twice, as long as the service has
not restarted. A start that may have made a session is not tried again: the
answer says to look in `sessions/list`.

## Prompts

When a session waits on its person, its task is
`TASK_STATE_INPUT_REQUIRED`. The status message holds a sentence and a data
part:

```json
{
  "kind": "permission",
  "requestId": "…",
  "permission": {
    "requestId": "…",
    "tool": "Bash",
    "description": "…",
    "input": "{…}",
    "inputWithheld": null
  }
}
```

```json
{
  "kind": "question",
  "requestId": "…",
  "question": { "requestId": "…", "questions": [], "inputWithheld": null }
}
```

Answer with a message to that task holding one data part:

```json
{ "requestId": "…", "decision": "allow", "expectedInput": "<input, exactly>" }
{ "requestId": "…", "decision": "deny", "message": "why" }
{ "requestId": "…", "answers": [{ "question": "…", "choices": ["…"] }] }
{ "requestId": "…", "decline": "why" }
```

The rules are those of the MCP tools, from the same code: a prompt is
answered once, only while the session waits on it, an allow only with the
whole input as shown, and input that is withheld (too long, holds a secret,
has invisible characters, cannot be read) is never allowed or answered. A
person is meant to see what they allow.

## Methods

JSON-RPC methods on the same address, with the same headers. Which are
served is in the card, at the extension's `params.methods`: those that need
a capability the service lacks are absent. Results are the fields of the
MCP tool of the same job, in camelCase.

| Method                | Params                                         |
| --------------------- | ---------------------------------------------- |
| `sessions/list`       | `limit?`, `includeArchived?`                   |
| `sessions/get`        | `sessionId`                                    |
| `sessions/status`     | `sessionId`, `events?`, `cursor?`, `messages?` |
| `sessions/interrupt`  | `sessionId`                                    |
| `sessions/archive`    | `sessionId`                                    |
| `sessions/unarchive`  | `sessionId`                                    |
| `sessions/rename`     | `sessionId`, `title`                           |
| `sessions/askSide`    | `sessionId`, `question`, `timeoutSeconds?`     |
| `sessions/sideAnswer` | `sessionId`, `requestId`, `timeoutSeconds?`    |
| `sessions/compact`    | `sessionId`, `instructions?`                   |
| `sessions/command`    | `sessionId`, `command` (starts with `/`)       |
| `sessions/addRepos`   | `sessionId`, `repos`                           |
| `environments/list`   | `limit?`                                       |
| `usage/get`           | none                                           |

## Signed out

When the service is signed out, a message that would start or continue work
answers a task in `TASK_STATE_AUTH_REQUIRED`, whose status message says so
and, when the service has one, gives the address of its sign-in page. Once
signed in, send any message to that task (its text, or new text), or the
same message again, and it goes on. Nothing is sent by itself.

That holds for a start and for a message with a `contextId`. A message with
the `taskId` of a turn, an answer to a prompt included, is not kept: the
task answers `TASK_STATE_AUTH_REQUIRED` and the message is sent again once
signed in, when it is checked like any other.

An extension method, or a read with no task to answer, returns error
`-32603` with `data[0]`: `reason` `SIGN_IN_REQUIRED`, `domain` this URI,
`metadata.url` when there is an address. The agent card never says whether
the service is signed in.
