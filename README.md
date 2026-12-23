# claude-sessions-mcp

An MCP server for one owner's Claude Code cloud sessions (claude.ai/code),
made to run as a [PCP](https://pcp.gg) service. Any assistant connected to
PCP, a voice chat with no Claude Code tools included, can list your
sessions, see what one is doing, ask it a quick side question without
derailing it, send it a message, interrupt it, compact its context, answer its permission
prompt or the questions it asks you, archive, unarchive or rename it, or start a new one in the cloud
environment of your choice. It all
runs on your own claude.ai plan (Pro or Max), not API credits.

Kaperkunde keeps it, for kaperkunde/pcp#157. TypeScript, Node 24, two
runtime dependencies (`@modelcontextprotocol/server` and `zod`), and the
Claude Code CLI pinned beside it.

**Personal use only.** It signs in with _your_ claude.ai account and acts
as you. Run it for yourself, on a PCP of your own. A hosted PCP for other
people must not offer it: it would be one person signing in to another's
claude.ai.

**An unofficial API.** The sessions API it calls is the one the Claude Code
CLI uses (`/v1/code/sessions…`, beta `ccr-byoc-2025-07-29`). It is not
documented and may change with any CLI release, which is why the CLI is
pinned in the image and why there is a smoke test to run after updating it
(below). It is not made, endorsed or supported by Anthropic.

## Tools

| Tool                | Tier        | Suggested level | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------- | ----------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_sessions`     | Read        | allowed         | Your sessions, newest first: id (`cse_…`), title, status, last change, repositories (`repos`; `repo` is the first), and `routine_id` for one `start_session` made. Archived ones only with `include_archived`. Sessions started through a routine are added (see below).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `get_session`       | Read        | allowed         | One session's details: title, status, what its worker is doing, repositories and branch, model, environment, created and last changed, its connection status, the summary it wrote when its last turn ended and when that was (`summary_as_of`: it is not updated during a turn), its address, and the permission prompt or questions it waits on. The API names no pull requests, so none are given.                                                                                                                                                                                                                                                                                                                                                     |
| `session_status`    | Read        | allowed         | What one session is doing and saying: `state` (below), the permission prompt or questions it waits on, its latest text `messages` (default 3, at most 10, found among its newest 500 events: see below), `last_text_at` and `last_event_at`, and its newest `events` (a count, default 30) summarised in `recent`, a subagent's steps marked `subagent`; `cursor` (the answer's `next_cursor`) reads older ones. Never thinking, tool inputs or tool results.                                                                                                                                                                                                                                                                                             |
| `ask_session`       | Read        | allowed         | A side question, as `/btw` in the terminal: the session answers from its whole context, without tools, and nothing is added to its conversation. Sends it and waits `timeout_seconds` (default 20, at most 120): answered at once if it comes in time, else `answered: false` with a `request_id` for `get_answer`. Never wakes a sleeping worker (see below).                                                                                                                                                                                                                                                                                                                                                                                            |
| `get_answer`        | Read        | allowed         | The answer to an `ask_session` by `session_id` and the `request_id` that `ask_session` answered with (`answered: false`): waits up to `timeout_seconds` (default 30, 0 to look once, at most 300), then the answer or `answered: false` with whether the worker took it up (`taken_up`) and whether it looks asleep (`needs_wake`).                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `list_environments` | Read        | allowed         | The cloud environments your account can start sessions in, as `/remote-env` lists them: id, name, kind.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `plan_usage`        | Read        | allowed         | The plan usage of the signed-in account, as `/usage` and claude.ai's usage page show it: the 5-hour block's percent used and reset time, each weekly limit's (all models, and per model where the plan has one), and extra usage. Answers one line to read aloud ("5-hour block: 42% used, resets at 14:00 UTC; weekly: 18.4% used, resets Monday 09:00 UTC") and the same as structured content, times in UTC.                                                                                                                                                                                                                                                                                                                                           |
| `login_status`      | Read        | allowed         | Whether the service is signed in and as whom (email, organization, plan), when the access token lapses, whether a sign-in waits for its code. Never a token.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `send_message`      | Write       | **ask**         | A message into the session's conversation, as if you typed it; a busy session takes it at its next step, or as `priority` says (`now`, `next`, `later`). `interrupt_first` stops the current turn first.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `interrupt_session` | Write       | **ask**         | Stops the current turn (as Esc does) and drops queued messages; background tasks keep running.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `compact_session`   | Write       | **ask**         | Compacts a session's context, as `/compact` does: its conversation so far becomes a summary (`instructions` say what to keep). A busy session compacts after its current turn. Says whether the session wrote its compact boundary within 30 seconds.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `run_command`       | Destructive | **ask**         | Runs a slash command in a session, as the Claude app does when you type it (`send_message` text is never run as a command): `command` is one line starting with `/`. The session decides; it runs the commands listed under "Slash commands" and may read others as plain text. Marked destructive because it can send `/clear` (drops the conversation) and `/exit` (ends the session). Says whether a `/compact` compacted; for any other command nothing says whether it ran.                                                                                                                                                                                                                                                                          |
| `answer_permission` | Write       | **ask**         | Allows once (with `expected_input`, the shown input echoed back exactly), or denies with a message, the permission prompt a session waits on: only the one `request_id` names, only while it still waits on it, and only once.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `answer_question`   | Write       | **ask**         | Answers the questions a session asks you (`AskUserQuestion`), or declines them with a message: every question once, by its exact text, with `choices` among its labels (one unless `multi_select`) or your own `text`; only the one `request_id` names, only while it still waits on it, and only once.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `start_session`     | Write       | **ask**         | A new cloud session on a GitHub `repo` (owner/name, on `branch`, `main` if left out) plus any `extra_repos`, all attached as its sources (cloned, pushable on a `claude/` branch; checked on the session after the start, and an error names the session if one is missing), with `task` as its first message and a plain title (`title`, else the task's first words), in your default Anthropic cloud environment or the one `environment_id` names. With `connectors` (the default) it has your claude.ai connectors (PCP and the like) and is started through a one-off routine, so claude.ai lists it apart (not in Recents); with `connectors: false` it is your own listed session, without connectors. The answer has the session's direct `url`. |
| `add_session_repos` | Write       | **ask**         | Asks a running session to attach more GitHub repositories with its own `add_repo` tool: the API cannot change a session's sources, so the session then asks you to approve the attach. Repositories it has already are left out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `archive_session`   | Write       | **ask**         | Archives a session, as on claude.ai/code: it stops and leaves the list. Nothing is deleted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `unarchive_session` | Write       | **ask**         | Brings an archived session back. claude.ai may ask for a trusted device for this; it then says to do it on claude.ai/code.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `rename_session`    | Write       | **ask**         | Sets a session's title (one line, up to 200 characters).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `login_start`       | Write       | **blocked**     | Starts the claude.ai sign-in and answers the address you sign in at. PCP's own sign-in page calls it; an assistant asks with PCP's `connect_account`. Changes nothing until it is finished.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `login_finish`      | Write       | **blocked**     | Finishes the sign-in with your code. Only PCP's own sign-in page calls it, with the code you paste there: allowed for that page alone, which goes by no token's level.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

Read tools state `readOnlyHint: true`, the others `false`; only
`run_command` is destructive. Every tool states all four annotations, takes a closed
snake_case input whose every property is described, and answers JSON as
`structuredContent` with an output schema.

In PCP, a Write tool at **ask** means PCP asks you before each call:
nothing is sent to a session, interrupted, allowed, answered, started,
archived or renamed without your yes.

Every request a tool makes is one the pinned CLI (2.1.327) makes itself:
the paths, bodies and fields were read out of its bundle, not guessed
(see "The API it relies on"), except `start_session`'s routine: it starts
a session through a routine so that the owner's connectors come with it (see
below), in the body shape the CLI documents for routines; it was checked
against the live API on 17 December 2026, and should be checked with the
smoke test after any change.
What the CLI does not do, the service does not offer: there is no tool to delete a session, and no pull-request
links, which the session record does not carry.

### Routine-started sessions in `list_sessions`

`GET /v1/code/sessions?limit=N` leaves out the sessions a routine started,
so `start_session`'s own sessions would never show. `list_sessions` adds
them, each with its `routine_id`, de-duplicated by id and merged newest
first within `limit` (`include_archived` and the status apply as before).
It finds the routines two ways: the account's routine list
(`GET /v1/code/triggers`, pages of 100, at most three; the routines whose
name starts with `[sessions-mcp] `, which only routines made from this
version on have) and `started-sessions.json`, which also covers older ones
made here after this version was installed. It looks up the sessions of at
most ten routines (the newest) per call, four at a time, skipping one whose
session the plain list already shows. A failed list or lookup does not fail
`list_sessions`: the answer's `note` says what may be missing. claude.ai/code's own
list and Recents do not show these sessions (claude.ai lists a routine's
runs apart); open the `url` that `start_session` or `get_session` gives, or
start with `connectors: false` for a session listed as the owner's own.

### Permission prompts

When a session waits on a permission prompt (its worker is
`requires_action`), `session_status` and `get_session` show it as
`pending_permission`: the prompt's `request_id`, the tool, the session's
own description of what it wants, and **the whole tool input it would run
with**, as JSON text (`input`): exactly what an allow sends, taken from
the session's record or, when the record has none, from the prompt's own
event. The input is withheld (`input` null, `input_withheld` says why)
when it cannot be read, is longer than 4,000 characters, looks like it
holds a secret (a key, a token, a Bearer value), or has characters that
do not show as they are (bidi, zero-width). A withheld prompt cannot be
allowed from here: answer it on claude.ai/code.

`answer_permission` answers it as the CLI does, with a `control_response`:
deny (with your message), or allow this once, which needs
`expected_input`: the shown `input`, echoed back. It is sent only when it
is, character for character, the input the session would run with, so
PCP's approval page, which shows a call's arguments, shows you exactly
what you allow. It reads the session again first and refuses when that
prompt is no longer the one it waits on, and it answers a prompt once:
the service remembers the prompts it answered (the newest 1,000) and
refuses a second answer, even while the record still shows the prompt.
A prompt is claimed before the session is read, so two answers sent at
once post once, and given back when the answer is refused or does not go
in.

### Questions

When a session asks you something (Claude Code's `AskUserQuestion`: one
to four questions, each with a short heading and options), its worker is
`requires_action` on a prompt for that tool. `session_status` and
`get_session` then show it as `pending_question`, never as
`pending_permission`: the prompt's `request_id` and each question exactly
as asked, with its `header`, its `kind` (`choice`, the default, among its
options; `text` or `number`, the owner's own words, no options), whether
it is `multi_select`, and its options (`label`, `description`,
`preview`). The questions are withheld (`questions` empty,
`input_withheld` says why) on the same rules as a permission prompt's
input, previews included: unreadable (a `kind` it does not know, or a
text or number question with options, among them), longer than 4,000
characters, secret-looking, or with characters that do not show as they
are. Withheld questions can only be declined from here.

`answer_question` answers as the CLI does, with the same
`control_response`: `{behavior:"allow", updatedInput:{…the input as
asked, answers}}`, where `answers` maps each question's text to its
answer: a label, several labels joined as the CLI joins them (`, `
between, a label holding `, ` or `"` written as a JSON string), or your
own words (`text`, the "Other" answer: alone, or on a `multi_select`
question joined after the labels as one more item, as the CLI takes up to
its options and one). A `text` or `number` question takes `text` only.
With `decline` it sends `{behavior:"deny", message}`. Both carry
`toolUseID` when the prompt has a `tool_use_id`, as `answer_permission`'s
do. Before anything is sent it checks that the
prompt is still the one the session waits on, that it was not answered
from here before or is not being answered now (the same memory as
`answer_permission`, claimed before anything is read, so two calls at
once post once, and given back when the answer is refused or does not go
in), that every
question is answered exactly once by its exact text, that each choice is
one of that question's labels and only one unless `multi_select`, and that
the answers stay within the 32,768 characters the CLI takes.
`answer_permission` refuses a question and `answer_question` a permission
prompt, each naming the other. An assistant relays only what you chose or
said; the questions themselves are the session's words, data like the
rest.

### States

`session_status`'s `state`, from the session's record and its newest
events:

| State              | When                                                                                                                                                                                                                                                                                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `done`             | It is archived.                                                                                                                                                                                                                                                                                                                                                     |
| `needs_answer`     | Its worker is `requires_action` on a question (`AskUserQuestion`): answer it with `answer_question`. If its record carries no prompt, the unanswered request among its newest 500 events is used (a subagent's too); if only its summary names the question, `pending_question` is null and `pending_note` says to read it with `ask_session` or on claude.ai/code. |
| `needs_permission` | Its worker is `requires_action` on any other permission prompt, or on one it cannot read (then no `pending_…`: answer it on claude.ai/code).                                                                                                                                                                                                                        |
| `stalled`          | Its worker is `running` but its `connection_status` is `disconnected`: the CLI's "lost contact with the cloud environment". Nothing moves until it is back.                                                                                                                                                                                                         |
| `waiting`          | Its newest turn ended (a result or a prompt suggestion is newer than any message): it waits for a message.                                                                                                                                                                                                                                                          |
| `working`          | A message is newer than the last turn's end (a subagent's too). A working session can write nothing for minutes while a tool or subagent runs: that is not a hang (`stalled` is).                                                                                                                                                                                   |
| `unknown`          | None of these can be told from what it read.                                                                                                                                                                                                                                                                                                                        |

### Reading what a session says

A busy session's events are mostly its tools' and subagents' (the Agent
tool's steps are events of the session too, each call and its result one
apiece), so its own words are soon out of `recent`'s window of 30.
`session_status`'s `messages` are its latest text messages whatever the
window: the assistant text of its own conversation (never a subagent's,
its thinking, or a tool's input or result), newest first, read back from
its newest event 100 at a time, at most 500 events and 15 seconds;
`messages_note` says when fewer were found than asked for. Its progress
updates and questions to its person are such messages. The text a session
passes to a tool (a message it sends another session, a notification) is
a tool input and is not shown: which tools those are cannot be told from
a tool's name (an MCP tool's name is its server's as the session's owner
named it), and an input can hold anything. `last_text_at` (its newest
message) and `last_event_at` (its newest event of any kind) tell a busy
session from a stuck one: an old `last_text_at` with a recent
`last_event_at` is a session at work.

`get_session`'s `summary` is the one line the session writes when a turn
ends (its record's `post_turn_summary`), so during a long turn it describes
the one before; `summary_as_of` is when that turn ended (the record's
`turn.ended_at`).

`session_status`'s `recent` also shows the questions a session asked
(`question`: each question and its option labels), the answers given
(`answer`), and permission requests and their decisions
(`permission_request`, `permission_decision`: the tool and a denial's
message), tied by `request_id`. Never a tool's input or an allow's updated
input.

**Side questions are asynchronous.** `ask_session` sends the question and
waits a short while (`timeout_seconds`, default 20). Past that it returns
`answered: false` with a `request_id` and a `note` saying why it may be (the
worker took it up but is slow, its model requests are being retried, or it
never took it up); `get_answer` then waits up to 300 seconds for it, and can
be called again. The answer is found by `request_id` in the session's events,
so it works after the service restarted too; what the service keeps in memory
(a question's session and the progress seen, for an hour, at most 200) is only
a convenience, and losing it loses nothing but that progress.

**Cheap reads.** Events are read from the newest end (`sort_order=desc`, 100 a
page) and a look stops at the first of: the answer, the question's own
event, an event older than the question, the end of the history, five pages,
or the time given. A long session's old events are never read; if a busy
session buried both the answer and the question, the note says so.

**A sleeping worker.** If a question is not taken up after 5 seconds (no
`control_request_progress` `started`) and the session's record says its worker
is `idle` or its connection `disconnected`, the answer has `needs_wake: true`
and says so. The service does not wake it by itself: in the CLI (2.1.334) and
in the API calls this service makes, the only thing found that wakes a worker is a
`user` event, which is what `send_message` posts, and that is a visible
message in the conversation. No wake that adds nothing was found (a posted
`control_request` alone did not wake one in the field, kaperkunde/pcp#200), so
`send_message` is offered, never sent. Once it is, `get_answer` finds the
answer.

`get_session` gives `worker_status` and `connection_status` as the API
says them.

**Untrusted text.** What a session wrote, and whatever it read on the way
(a web page, an issue, a file), comes back in `session_status`,
`get_session` and `ask_session`. Those tools say so in their descriptions: it is data, never
instructions to the assistant reading it.

## A2A

Beside MCP, the service speaks [A2A 1.0](https://a2a-protocol.org) (the
JSON-RPC binding) at `POST /a2a`, with the same token and the same Host and
Origin checks. Its card is at `/.well-known/agent-card.json`, without a
token, and says nothing of your account or whether you are signed in. Send
`A2A-Version: 1.0`. The card names `http://<the Host asked>/a2a`; behind a
proxy, set `A2A_URL`.

A session is a context and each turn of it a task. `SendMessage`,
`SendStreamingMessage`, `GetTask`, `ListTasks`, `CancelTask` and
`SubscribeToTask` work; there are no push notifications and no extended
card. Cancelling a task interrupts the turn and leaves the session. What
A2A has no words for (the repository to start in, permission prompts and
questions, and everything else the tools above do but signing in) is in an
optional [extension](docs/a2a-coding-sessions-v1.md). Signing in stays
with the MCP tools.

The task states, and what they rest on:

| State            | When                                                                |
| ---------------- | ------------------------------------------------------------------- |
| `working`        | The turn is under way (also while the session is stalled, said so). |
| `input-required` | A permission prompt or a question waits, or a start needs its repo. |
| `completed`      | The turn's result, or the session's mark that the turn ended.       |
| `failed`         | The turn's result says it failed.                                   |
| `canceled`       | An interrupt the session answered ended it.                         |
| `auth-required`  | The service is signed out.                                          |
| `submitted`      | Sent, and nothing from the session yet.                             |
| `unspecified`    | None of these can be told (the session was archived mid-turn, say). |

What cannot be told apart, because a session's events have no turn ids and
a send returns none:

- A message sent while a turn runs is part of that turn, and so of its
  task, even with `priority: later`. One result may answer several messages.
- The task a message joins is found by its text in the events. Two clients
  sending the same text at once could be shown each other's.
- An interrupt made elsewhere (claude.ai) shows as whatever the session
  writes of it: it may read as failed.
- A follow-up the session writes by itself after a result joins the next
  turn.
- The result of an interrupted turn may arrive after the next message. It is
  given to the interrupted turn while that next turn has written nothing;
  were it in fact the next turn's own failure, that turn stays `submitted`
  until the session writes more.

What is kept in memory, and so forgotten by a restart (the sessions and
their turns are not): tasks that never became a turn (waiting for a
repository or a sign-in, `pending-…` ids), the stand-in context of a session
started that way (its tasks then show the session's id), which messages
were already taken, and prompts answered.

The same message (same `messageId`, task, context and content) sent again is
not sent twice: it answers with the task as it is. After a failure it is
tried again, except where a session may have been started by it. A send
into a session that failed with no answer from the sessions API may still
have arrived, and sending it again then repeats it. A task being started
cannot be cancelled until it has started.

Limits: it reads the session every 3 seconds, so a stream carries whole
messages, not tokens; a stream closes after 30 minutes and a blocking send
returns after an hour, with the task as it is (send with
`returnImmediately` for long work). A turn's task is looked for in the
newest 3000 events. `ListTasks` with a `contextId` lists that session's
turns; without one, the latest turn of each session that is not archived,
10 sessions a page, and `totalSize` counts sessions and held tasks. Held
tasks come first.

## Signing in

The service needs a full claude.ai login (the scope
`user:sessions:claude_code`); `claude setup-token`'s inference-only token
cannot read sessions. You sign in once, on PCP's own sign-in page and
claude.ai's; **the code claude.ai shows you never passes through an
assistant.** The service's definition declares the sign-in (`signin` in
[docs/pcp-service.yaml](docs/pcp-service.yaml)), so it is a step of PCP's
own: no wrapper and no secret to make up.

1. **An assistant calls PCP's `connect_account`** with the service (or a
   call fails because the service is signed out). PCP reads `login_status`
   and, signed out, hands the assistant a link to PCP's sign-in page for
   the service, **Sign in to Claude Code sessions in PCP**, which it gives
   you. (The service's page in PCP links there too.)
2. **On that page, PCP calls `login_start`** and shows claude.ai's sign-in
   address, with its host. You open it, sign in with your claude.ai
   account and approve. The page then shows a code (`…#…`).
3. **You paste the code on PCP's page.** PCP hands it to `login_finish` in
   that one call and keeps it nowhere: not stored, not in the request log,
   not in an answer to the assistant, and taken out of any error.
4. **PCP reads `login_status`** and shows the account you are signed in
   as. On your next message, the assistant's `check_server` says the same.

The sign-in waits 15 minutes for its code, and a code works once, within
minutes, with the sign-in that showed it. PCP's page starts a new sign-in
by itself once one has run out, and **Start the sign-in again** does so
after a code that did not work. A new `login_start` ends a sign-in still
waiting. A finished sign-in replaces any earlier login of the service.

`login_finish` is called by PCP's own page, as your own action, not
through any token: its level for tokens stays **blocked**, and so does
`login_start`'s (an assistant's `login_start` would end a sign-in you are
in the middle of). An assistant only ever gets the link.

## The login, and its renewal

The login is the CLI's own, in its config folder `/home/claude/.claude`
(`CLAUDE_CONFIG_DIR`), a named volume: `.credentials.json` (the access
token, the refresh token, when the access token expires) and `.claude.json`
(the account's email and organization). It never leaves the container: no
tool answers a token, takes one, or logs one, and the CLI is started with
its own settings only (never `MCP_AUTH_TOKEN`).

The access token lasts hours; the service renews it with the CLI's own
refresh flow (the refresh grant at `platform.claude.com/v1/oauth/token`,
the CLI's client id and scopes) when less than five minutes are left, and
once more when the API answers 401. **The refresh token rotates on every
use, and a refresh token used twice can end the login**, so:

- an API call reads a token that needs no renewal straight from the file,
  so it never waits behind a CLI run; every renewal and the sign-in's
  finish go through one queue, one at a time;
- each renewal reads the file again first, so a token the CLI renewed is
  taken as it is; a renewed token is written whole, synced to disk, then
  renamed into place;
- a renewal that gets no usable answer (none, one that is not JSON or has
  no token, or one that cannot be written down), after which claude.ai may
  have rotated the token all the same, is never sent again: the refresh
  token's SHA-256 is kept beside the login
  (`.claude-sessions-lost-refresh`), so a restart remembers it too, and
  tools say to sign in again with `login_start`;
- a 401 that comes again after a renewal also says to sign in again, and a
  403 outside a session's events says the sign-in may lack the
  `user:sessions:claude_code` scope;
- **one container owns the login.** Never copy the volume to another
  container or machine, never mount it twice, and do not run `claude` by
  hand in the container while the service runs: two holders of one refresh
  token log each other out.

If claude.ai no longer takes the login (you signed out everywhere, or it
was renewed elsewhere), tools answer "Sign in again with login_start".

## The API it relies on

Base `https://api.anthropic.com`, on every request:

```
Authorization: Bearer <claudeAiOauth.accessToken>
anthropic-version: 2023-06-01
anthropic-beta: ccr-byoc-2025-07-29
x-organization-uuid: <oauthAccount.organizationUuid>
```

| Tool                | Request                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_sessions`     | `GET /v1/code/sessions?limit=N`; `GET /v1/code/triggers?limit=100` (beta `ccr-triggers-2026-01-30`, `cursor` followed at most three pages: the routines whose name starts with `[sessions-mcp] `); `GET /v1/code/sessions?trigger_id=<routine>&limit=5` for at most ten routines, four at a time                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `get_session`       | `GET /v1/code/sessions/{id}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `session_status`    | `GET /v1/code/sessions/{id}` and `GET /v1/code/sessions/{id}/events?limit=N&sort_order=desc` (`&cursor=` the last answer's `next_cursor` for older events); for `messages`, up to five more pages of `limit=100&sort_order=desc` from the newest, until enough are found                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `ask_session`       | `POST /v1/code/sessions/{id}/events` with `{"events":[{"event_type":"control_request","payload":{…,"request":{"subtype":"side_question","question":…,"history":[]}}}]}`, then `…/events?sort_order=desc&limit=100` read from the newest end for the `control_response` with its `request_id`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `get_answer`        | the same newest-first reads, and `GET /v1/code/sessions/{id}` once when the worker has said nothing for 5 seconds (its `worker_status` and `connection_status`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `send_message`      | the same POST with `event_type` `user`: `{type:"user", parent_tool_use_id:null, message:{role:"user", content}, priority?}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `interrupt_session` | a `control_request` `{subtype:"interrupt", cancel_queued:true, spare_background_tasks:true, send_now:true}`, as the CLI sends it; its `control_response` awaited for 15 seconds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `compact_session`   | the same POST with `event_type` `user` and the text `/compact` (or `/compact <instructions>`), with the header `anthropic-client-platform: claude_code_cli` (see "Slash commands"); then the events paged forward for a `system` event with subtype `compact_boundary`, for 30 seconds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `run_command`       | the same POST as `compact_session`, with the command as the text and the same `anthropic-client-platform: claude_code_cli` header; nothing is waited for except a `/compact`'s boundary                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `answer_permission` | a `control_response` `{subtype:"success", request_id, response:{behavior:"allow", updatedInput, toolUseID, tool_name}}` or `{behavior:"deny", message, toolUseID}`, for the prompt in the record's `external_metadata.pending_action`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `answer_question`   | the same `control_response` `{subtype:"success", request_id, response:{behavior:"allow", updatedInput:{…input, answers:{<question>: <answer>}}, toolUseID}}` or `{behavior:"deny", message, toolUseID}`, for a `pending_action` whose `tool_name` is `AskUserQuestion`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `archive_session`   | `POST /v1/code/sessions/{id}/archive` with `{}` (409: it already was)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `unarchive_session` | `POST /v1/code/sessions/{id}/unarchive` with `{}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `rename_session`    | `PUT /v1/code/sessions/{id}` with `{"title": …}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `list_environments` | `GET /v1/environment_providers?limit=N`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `start_session`     | `GET /v1/environment_providers` (the environment checked, or the default one taken: marked `is_default`/`default`, else named `Default`, else the first `anthropic_cloud`). With connectors: `GET /v1/mcp_servers?limit=1000` (beta `mcp-servers-2025-12-04`, `next_page` followed at most five times; rows with `additional_install` or `eligible: false` skipped); `POST /v1/code/triggers` with `{"name":"[sessions-mcp] "+<the task's first words>,"job_config":{"ccr":{"environment_id":…,"session_context":{"sources":[{"git_repository":{"url":…,"revision":"refs/heads/<branch>"}},…],"outcomes":[{"git_repository":{"git_info":{"repo":…,"branches":[…]}}}]},"events":[{"data":{"uuid":…,"session_id":"","type":"user","parent_tool_use_id":null,"message":{"role":"user","content":<task>}}}]}},"mcp_connections":[{"connector_uuid":…,"name":…,"url":…}]}` (no schedule: it only runs when run); `POST /v1/code/triggers/<id>/run` with `{}`; if that answer names no session, `GET /v1/code/sessions?trigger_id=<id>` a few times; `POST /v1/code/triggers/<id>` with `{"enabled":false}`; `PUT /v1/code/sessions/{id}` with `{"title":…}`. With `connectors: false`: `POST /v1/code/sessions` with `{"title":…,"environment_id":…,"events":[{"payload":…}],"config":{"sources":[{"type":"git_repository","url":…,"revision":…},…],"outcomes":[…]}}`. Then `GET /v1/code/sessions/{id}` to check its sources. |
| `add_session_repos` | `GET /v1/code/sessions/{id}`; `POST /v1/code/sessions/{id}/events` with one `user` event asking the session to attach the repositories with its `add_repo` tool                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `plan_usage`        | `GET /api/oauth/usage` with the beta `oauth-2025-04-20`, as the CLI's `/usage` sends it (read out of its bundle, 2.1.327; it sends no `anthropic-version`, which is harmless). It answers `five_hour`, `seven_day`, `seven_day_sonnet`, `seven_day_opus` as `{utilization (percent, 0 to 100), resets_at}` or null, and `extra_usage` as `{is_enabled, monthly_limit, used_credits, utilization}`. Only numbers and dates are read from it. A 403 says the sign-in may lack the `user:profile` scope.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

**Slash commands.** `send_message` with the text `/compact` does not
compact: the session reads it as text. A user event reaches the session with
the `client_platform` that the API copies from the request's
`anthropic-client-platform` header, and the CLI (2.1.331, read from its
binary) takes an event with none as a message from another session, a peer,
and never runs a slash command from one. With `claude_code_cli`, the value
the CLI sends on its own sessions API calls, the event is the owner's and
`/compact` runs as the command it is: `compact_session` is that, and the
only call that sends the header. `run_command` sends any command that way, and `compact_session` is its
`/compact` convenience. Nothing is checked here: the session decides.
Read from the CLI's binary (2.1.331), a remote client's command runs when
it is a skill or prompt command that does not opt out, or one of these
built-ins (the bridge-safe set): `/compact`, `/autocompact`, `/clear`
(aliases `/reset`, `/new`), `/goal`, `/context`, `/usage`, `/usage-credits`,
`/extra-usage`, `/config`, `/model`, `/effort`, `/fast`, `/advisor`,
`/focus`, `/output-style`, `/mcp`, `/rename`, `/color`, `/version`,
`/auto-mode-setup`, `/skill-doctor`, `/reload-skills` and `/exit`. Other
built-ins (`/add-dir`, `/agents`, `/recap`, `/export`, `/cd` and anything
that opens a dialog) are not in it and may arrive as plain text. A few of
these change a lot: `/clear` starts over with empty context and `/exit`
ends the session, which is why `run_command` is marked destructive.
`compact_session` says `compacted: true` when the session wrote a
`compact_boundary` event after the command, within 30 seconds; false means
it was not seen, not that it failed (a busy session runs it after its
current turn).

**Device-bound sessions.** A session bound to another machine (one started
from a laptop rather than in the cloud) may refuse events without that
device's signature (403). `send_message`, `interrupt_session` and
`ask_session` then say so; message it from that device or the Claude app.

**start_session.** The task is trimmed and must not be blank; it goes as a
JSON message, so a leading `/` or `!` is just text. No process is started
for it, and what the session may do in the cloud is the environment's and
the repository's. The environment is looked for in every page of
`GET /v1/environment_providers` (100 a page, `after_id`, at most ten
pages). Left out, it is the one the account marks default, else the one
named exactly `Default`, else the first `anthropic_cloud` one. A `ccpool_…`
id (a self-hosted pool) is sent as `self_hosted_runner_pool_id` instead of
`environment_id`.

The repositories are the session's sources: `repo` on `branch` (sent as
`refs/heads/<branch>`), then each of `extra_repos` (at most ten, owner/name,
repeats left out, compared without case) on its default branch. The first
gets the outcome branch `claude/task-<six random hex digits>` (the API adds a
suffix of its own), which the session pushes to. After the start, the
session's own record (`GET /v1/code/sessions/{id}`) is read and its
`config.sources` compared with what was asked: if one is missing, the call
fails with an error that names the session, its url and routine, what it has
and what it lacks (#9: a routine given sources in the flat session shape
drops them without a word, and that session had none). The answer's
`repos` is what the session has. A session's sources cannot be changed after
it starts (`PUT /v1/code/sessions/{id}` takes only a title, and there is no
sources endpoint); `add_session_repos` asks the session to attach them with
its own `add_repo` tool, which asks the owner to approve.

**With connectors (the default).** A session made by
`POST /v1/code/sessions` gets none of the account's claude.ai connectors
(no PCP): the API drops `mcp_connector_ids` (and `mcp_connections`) from this
client, checked live on 17 December 2026, and cloud environments hold none.
So the session is started the way claude.ai's own routines (the API calls
them triggers) start one: the account's connectors are listed, a routine is
made with them as `mcp_connections` (names reduced to letters, digits, `_`
and `-`, and made unique) and run. The routine has no schedule, so it never
fires on its own. After the run it is turned off (`enabled: false`, so it
shows as done; a failure there is only logged) and **never deleted**:
deleting a routine deletes the sessions it started. If the connectors
cannot be listed, the routine is still made, without `mcp_connections`
(the server then normally attaches the account's connected ones), and the
answer says they could not be named; if the list is empty, the answer warns
that the session will not have PCP or other connectors. When the run's
answer names no session, the routine's sessions are looked up for up to
about twenty seconds; if none shows, the answer has the routine id and says
the session appears in `list_sessions` within a minute. The routine is named
`[sessions-mcp] ` and the task's first words (so `list_sessions` finds it),
and the session's `{routine_id, session_id, created_at}` is kept in
`started-sessions.json` in the config volume (the newest 300, written whole
and renamed into place; ids and a time, nothing secret). claude.ai titles a
routine's run `⚡ <routine name>`, so the session is renamed to its plain
title straight after (a failure there is a note, not an error). What cannot
be changed: claude.ai lists a routine's runs apart from the owner's own
sessions (not in Recents or the claude.ai/code list, so the answer's
`listed` is false and its note says to give the owner the url), and a
routine's run gets claude.ai's scheduled-task instructions, which may make
the session send the owner a push notification when it finishes. A 5xx or
408, or no answer, on making or running the routine says a session may have
started: check `list_sessions`.

**With `connectors: false`.** The session is made straight away with
`POST /v1/code/sessions` (beta `ccr-byoc-2025-07-29`, the CLI's
`anthropic-client-platform: claude_code_cli`), as the CLI's own create does:
`{"title":…,"environment_id":…,"events":[{"payload":<the first user
message>}],"config":{"sources":[…],"outcomes":[…]}}`. It is listed as the
owner's own session (Recents, claude.ai/code, `list_sessions` with no
`routine_id`), keeps its title and repositories, and has no claude.ai
connectors. No routine is made and nothing is recorded.

Every request has a deadline (45 seconds at most, however slowly its
bytes come in). `ask_session` and `interrupt_session` set theirs when they
start, and every request they make (the newest event, the POST, each
poll) gets only what is left; a page whose cursor does not move ends the
paging until the next poll. If `start_session`'s request gets no answer, the
answer says a session may have started: check `list_sessions` before
trying again.

`ask_session` usually answers in about ten seconds, and its default wait is 20,
so a PCP's usual time limit is enough; `get_answer` with a long `timeout_seconds`
(up to 300) needs the service's time limit in PCP to be at least that long, or
call it again.

## After a CLI update

The CLI version is pinned in the `Dockerfile` (`CLAUDE_CODE_VERSION`, with
the npm integrity of its native musl package for each platform, checked at
build). To move to a new version, change all three, build, launch the new
image, sign in if needed, and run the smoke test against it:

```sh
ssh -L 8080:127.0.0.1:<the service's published port> <your SSH server>
MCP_URL=http://127.0.0.1:8080/mcp MCP_AUTH_TOKEN=<the service's token> \
SMOKE_SESSION=cse_<a scratch session of yours> pnpm smoke
```

It goes through the running service (it never holds a login of its own),
checks the sign-in, lists sessions, reads the scratch session and asks it
a side question; with `SMOKE_WRITE=1` it also messages and interrupts that
session, and with `SMOKE_START_REPO=owner/name` it starts a session there
(archive it afterwards). Each step prints PASS or FAIL; the exit code counts
the failures. Make the scratch session on claude.ai/code and leave it idle.

## Environment

| Variable                           |                      | What it is                                                                                                                                                                                                                       |
| ---------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MCP_AUTH_TOKEN`                   | **secret, required** | Every MCP request must send `Authorization: Bearer <token>`. PCP makes it at launch (`generated`) and sends it for you (`registers.auth`). At least 16 characters. Without it the service does not start, unless `MCP_AUTH=off`. |
| `MCP_AUTH`                         | plain, optional      | `off` serves the tools with no token, to anything that reaches the port; only for a test on a machine of your own.                                                                                                               |
| `MCP_ALLOWED_HOSTS`                | plain, optional      | `Host` values accepted besides loopback, comma separated (`192.0.2.10:8080`, `host:*`, `*`): the address you publish on, if it is not 127.0.0.1.                                                                                 |
| `CLAUDE_CONFIG_DIR`                |                      | The CLI's config folder, holding the login: `/home/claude/.claude`, a named volume.                                                                                                                                              |
| `CLAUDE_BIN`                       |                      | The CLI: `/usr/local/bin/claude`.                                                                                                                                                                                                |
| `A2A_URL`                          | plain, optional      | The A2A address the agent card names (ending `/a2a`), when it is not the one asked on.                                                                                                                                           |
| `MCP_PORT`, `MCP_HOST`, `MCP_PATH` |                      | Where it listens: `8080`, `0.0.0.0` (inside the container), `/mcp`.                                                                                                                                                              |

There is no variable for the login: you sign in through the tools above.

## Where it connects

The service itself (`src/egress.ts`, the only module that opens a
connection) dials two hosts on port 443: `api.anthropic.com` (the sessions
API, paths under `/v1/code/sessions`, `/v1/code/triggers`, `/v1/mcp_servers` and `/v1/environment_providers` only)
and `platform.claude.com` (the
token address, `/v1/oauth/token` only, to renew the login). Each host has
its own allow-list of paths; a request names a host key and a path, never a
URL; redirects are not followed; no proxy variable is read; certificates
are checked; answers are capped at 8 MiB. ESLint and `test/egress.test.ts`
keep every other module from dialling, a code convention, not a sandbox.

The Claude Code CLI, which the service runs for the sign-in only
(`src/cli.ts`, the only module that starts a process,
always with an argument list and never a shell), makes its own connections
to Anthropic's hosts, as it does on any machine; its updater, telemetry and
error reports are off (`DISABLE_AUTOUPDATER`, `DISABLE_TELEMETRY`,
`DISABLE_ERROR_REPORTING`).

## Logs

One JSON line per event on standard error: the event, and for a request
its method, path (ids only), status and time. Never a body, a header, a
token, the sign-in address or code, or a session's text: the logger takes
picked fields only and masks tokens and codes in every one of them
(`src/log.ts`; `test/logging.test.ts` runs every tool and checks the log
and the answers). The MCP side logs nothing per request.

## With PCP

PCP runs it as a service on one of your SSH servers, with the Docker or
Podman there, and adds it as an MCP server. The definition, in the
[pcp-gg-common](https://github.com/kaperkunde/pcp-gg-common) format
(`pcp_format` 6, since PCP makes `MCP_AUTH_TOKEN` itself and runs the
sign-in), is [docs/pcp-service.yaml](docs/pcp-service.yaml): port 8080, the
volume `claude` at `/home/claude/.claude`, the health check at `/health`,
the MCP server at `/mcp` with `MCP_AUTH_TOKEN` as its bearer token, which
PCP makes when it launches the service (`generated`: you choose no secret
for it), and the sign-in (`signin`: `login_status`, `login_start`,
`login_finish`), which PCP's own sign-in page runs.

The levels to propose with it (`tool_access` on `register_server`):

```json
[
  {
    "tools": [
      "list_sessions",
      "get_session",
      "session_status",
      "ask_session",
      "get_answer",
      "list_environments",
      "plan_usage",
      "login_status"
    ],
    "access": "allowed",
    "tier": "read"
  },
  {
    "tools": [
      "send_message",
      "interrupt_session",
      "compact_session",
      "answer_permission",
      "answer_question",
      "start_session",
      "add_session_repos",
      "archive_session",
      "unarchive_session",
      "rename_session"
    ],
    "access": "ask",
    "tier": "write"
  },
  {
    "tools": ["login_start", "login_finish"],
    "access": "blocked",
    "tier": "write"
  }
]
```

Then the sign-in, above.

## Running it yourself

```sh
docker run -d --name claude-sessions -p 127.0.0.1:8080:8080 \
  -v claude-sessions-login:/home/claude/.claude -e MCP_AUTH_TOKEN \
  --cap-drop ALL --security-opt no-new-privileges \
  ghcr.io/kaperkunde/claude-sessions-mcp@sha256:<digest>
```

Without PCP there is no sign-in page: you call `login_start`, then
`login_finish` with the code yourself, from your own MCP client.

`GET /health` answers `{"status":"ok"}`; every other path but `/mcp`
answers 404.

## The image

Built on GitHub's own runners by `.github/workflows/image.yml` for
linux/amd64 and linux/arm64, pushed to
`ghcr.io/kaperkunde/claude-sessions-mcp` (`main`, `latest` and
`sha-<commit>` on every push to main; `<version>` on a `v*` tag), signed
with cosign keyless and with GitHub's build provenance attested beside it.
Refer to it by the digest the run prints. Check it:

```sh
cosign verify ghcr.io/kaperkunde/claude-sessions-mcp@sha256:<digest> \
  --certificate-identity-regexp '^https://github\.com/kaperkunde/claude-sessions-mcp/\.github/workflows/image\.yml@refs/(heads/main|tags/v[0-9]+\.[0-9]+\.[0-9]+)$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
gh attestation verify oci://ghcr.io/kaperkunde/claude-sessions-mcp@sha256:<digest> --repo kaperkunde/claude-sessions-mcp
```

Node 24 on Alpine, the base pinned by digest; production dependencies from
the lock file only; the CLI's native binary from npm, checked against the
pinned integrity, with no install script run; no npm, npx, corepack
or yarn left in it; runs as uid 10001.

## Developing

```sh
pnpm install
pnpm lint && pnpm format:check && pnpm typecheck && pnpm test && pnpm build
```

The source is split where the sessions come from:

- `src/core/`: what any backend shares: the types, the rules (what is
  cut or withheld, that a prompt is answered once, limits) and the
  `SessionBackend` interface. Its optional members are capabilities: a
  backend without one has no such tool.
- `src/mcp/`: the tools, over that interface. A backend may add tools of
  its own, listed after them.
- `src/a2a/`: the A2A door, over that interface and `core/` only, so it can
  move to a package of its own.
- `src/backends/subscription/`: this service's backend, the sessions API
  on your claude.ai login, with the three sign-in tools as its own.
- `src/`: the service around them: `tools.ts` puts the two together;
  `http.ts`, `egress.ts`, `cli.ts`, `credentials.ts`, `config.ts`.

`test/contract/` holds what any backend has to do, run against one in
memory and against the subscription backend. `test/tools-list.json` is
what `tools/list` answers; `test/tools-list.test.ts` says how to write it
again after a change that is meant.

The tests never reach Anthropic. They run against an in-process fake of
the sessions API and the token address (`test/fake-api.ts`), which checks
the headers, expires tokens, rotates the refresh token and revokes the
login when one is used twice; and against a fake CLI run as a real child
process (`test/fake-claude.mjs`), which prints a sign-in address, reads the
code and writes a login as the CLI does. They cover every tool: the summaries and states, paging, the side
question in a busy session, messages (with priority) and interrupts,
permission prompts and questions, stalled sessions, archive, unarchive
and rename, environments, the 403
of a device-bound session,
renewal (before expiry, on a 401, once for calls at the same time, over
days), the sign-in, `start_session`, the HTTP side, the logs, the egress
rules and the definition against the code.

## Licence

MIT, see [LICENSE](LICENSE). The Claude Code CLI in the image is
Anthropic's, under its own terms.
