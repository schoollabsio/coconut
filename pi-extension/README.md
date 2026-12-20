# pi-extension/coconut.ts

The Coconut desktop app runs the real [`pi` coding agent](https://github.com/earendil-works/pi-mono)
as an RPC sidecar. `coconut.ts` is the agent-side enforcement + tooling layer
loaded into that pi process. It is a single TypeScript entry point — pi loads it via
[jiti](https://github.com/unjs/jiti), so there is no build step and no
`node_modules/` in this directory. External runtime imports are limited to
`node:fs`, `node:path`, `typebox`, and `@earendil-works/pi-coding-agent` (all
provided by the host pi installation), plus local modules (`hashline.ts`,
`bash-gating.ts`) that pi's loader resolves relative to this file.

## How the app launches pi

```bash
PI_CODING_AGENT_DIR=<coconut's isolated agent dir> \
pi --mode rpc --no-extensions \
   -e pi-extension/coconut.ts \
   --tools read,bash,grep,find,ls,propose_edit,show_content
```

- `--mode rpc`: the Go backend drives pi over JSONL on stdin/stdout.
- `--no-extensions`: no user/global/project extensions are auto-discovered;
  only this file (via `-e`) is loaded.
- `--tools ...`: built-in `edit` and `write` are deliberately absent, so
  `propose_edit` is the agent's only file-modification channel.
- `PI_CODING_AGENT_DIR`: isolates pi's state (sessions, settings, auth) inside
  the app's own directory instead of `~/.pi`.

## What each piece does

### 1. `propose_edit` tool (approval-gated file modification)

Parameters: `path`, `what` (short summary), `why` (rationale), and sequential
`edits[]`. Edits address lines by **hash**: `read` prints a short digest in front
of every line (`a3kf | text`), and an edit is one of

| Edit | Effect |
| --- | --- |
| `{ hash, newText }` | replace that line |
| `{ hash, endHash, newText }` | replace the inclusive range (endHash resolves at or after hash) |
| `{ hash, insert: "before" \| "after", newText }` | insert beside the anchor, leaving it intact |
| `{ hash, newText: "" }` | delete the line(s), newline included |
| `{ oldText, newText }` | legacy: replace the first exact occurrence |

A hash is a digest of the line's own text, so it keeps pointing at the same line
when an earlier edit in the same batch shifts line numbers, and the hash of a
line that has since changed is simply gone. Hashes are 4–12 characters (Crockford
base32) and match by prefix, so a longer hash narrows an ambiguous match. An
unknown or ambiguous hash **fails with an error** — it never edits a guessed line.
A single legacy edit with `oldText: ""` means create/overwrite the whole file with
`newText`.

Hashing and resolution live in `hashline.ts`, mirrored in Go by
`internal/core/hashline.go`; `testdata/hashline_golden.json` pins both halves to
the same digests, so the diff the user approves is the content that gets written.
`read` adds the hash column by default (`hashes: false` returns raw content).

Flow:

1. Read the target file (if it exists). For an existing file, apply the whole
   batch to an in-memory copy: every hash must resolve to exactly one line, and
   legacy `oldText` must occur in the current content. On failure the tool
   **throws before touching `ctx.ui`** — pi turns thrown errors into
   `isError: true` tool results, and the agent is told to re-read the file.
2. Ask the user via the approval wire contract (below).
3. On approval: apply the edits and write. A legacy `oldText` occurring multiple
   times replaces only the first occurrence, noted in the result. The tool
   creates parent directories, writes the file, and returns
   `Applied N edit(s) to <path>`.
4. On dismissal: return a non-error result telling the agent not to retry and
   to wait for the user's chat follow-up.

The whole read → confirm → apply → write window runs inside pi's
`withFileMutationQueue` so parallel tool calls cannot interleave writes to the
same file.

### 2. `show_content` tool (content panel channel)

Parameters: `path` + `content` (composed document) or `file` (an existing
file read directly from disk). Displays a document in the app's fenced
content panel. **Not** approval-gated — it only displays and writes nothing
itself: the backend renders the document from the tool call *arguments*
(`path`/`content`/`file` on `tool_execution_start`) and persists it into the
agent's content library (`<workspace>/.coconut/agents/<slug>/content/`), so
every session of the agent can re-open it from the panel's dropdown (newest
first). File-mode entries are snapshot copies; the doc records its
`sourcePath`. The tool result is intentionally tiny.

### 3. Bash gating (`run` tool)

The `run` tool classifies every command before it runs
(`pi-extension/bash-gating.ts`). A command executes silently **only** when it
passes the full classification; everything else opens the `coconut://run`
approval dialog. Because a whitelisted command skips the dialog entirely,
nothing may reach that fast path without passing every stage below.

The classification is **fail closed**, in two stages:

1. **Whole-command metacharacter scan.** A command containing any of `$(`,
   backticks, `<`, `>`, a bare `&`, or a newline is never whitelisted — no
   matter which segment carries the character, whether it sits inside quotes,
   or which whitelist entries apply (including `COCONUT_BASH_WHITELIST`
   extras and the `*` entry). These are the shell constructs that can hide
   command substitution, redirection, backgrounding, or extra commands, so
   they are rejected outright instead of parsed. The scan is a conservative
   regex, not a shell parse: false positives (e.g. a quoted `>`) gate for
   approval — they never silently run.
2. **Segment whitelist.** The command is split on `&&`, `||`, `;`, `|`, and
   newlines (a bare `&` is *not* a separator — stage 1 rejects any command
   containing one). Every non-empty segment must match the whitelist and must
   not start with a dangerous command word:

- Default read-only prefixes: `ls`, `grep`, `find`, `cat`, `head`, `tail`,
  `pwd`, `wc`, `file`, `stat`, `which`, `echo`, `git status`, `git diff`,
  `git log`, `git show`, `git branch`. A segment matches when it starts with a
  prefix followed by end-of-segment or whitespace.
- **Always gated** (never whitelisted): segments starting with `rm`, `rmdir`,
  `unlink`, `sudo`, `mv`, `chmod`, `chown`, `dd`, `mkfs`.
- **`COCONUT_BASH_WHITELIST`**: comma-separated extra prefixes merged into the
  whitelist (e.g. `COCONUT_BASH_WHITELIST="go test,make,npm run"`). Extra
  prefixes only widen stage 2 — they go through the same fail-closed
  classification, so e.g. `COCONUT_BASH_WHITELIST="cat"` does **not** make
  `cat x $(rm -rf ~)` run silently. The `*` entry allows any command that
  passes stage 1; it never re-enables the rejected metacharacters.

So `ls`, `ls -la`, `echo hello`, `git status`, `git diff --stat`, and
un-dangerous compounds like `ls && git status` run silently, while
`ls & rm -rf ~`, `echo $(…)`, `` echo `…` ``, `ls < /dev/null`, `ls << EOF`,
and any `>` redirect all require approval. This is covered by tests
(`bash-gating.test.ts`, `coconut-run.test.ts`); the payloads there are
classified/blocked, never executed.

Fully whitelisted commands run silently; anything else asks the user via
`ctx.ui.confirm`, and a decline blocks the call with a "do not retry" result.

This is an approval heuristic, not a sandbox: it cannot stop a whitelisted
*program* from doing side effects (e.g. `find … -exec …`, `git branch -D`) —
tightening the curated list itself is tracked separately in issue #150.

### 4. System-prompt guidance (`before_agent_start`)

Appends a concise **Coconut environment** section to the system prompt on
every run: file modifications MUST go through `propose_edit` (built-in
edit/write don't exist), `propose_edit` blocks on user approval so the agent
should gather context with read/grep first, propose complete well-formed edits
with clear `what`/`why`, never assume approval, use `show_content` for
deliverables the user should read, and stop (rather than retry) after a
dismissed proposal.

Before that guidance, the hook inserts the agent's **custom system prompt**:
a `system-prompt.md` in the agent's directory, pointed at by
`COCONUT_SYSTEM_PROMPT_FILE` (set by the backend at launch). The hook fires
per user prompt and re-reads the file each time, so edits made in the Agents
& sessions dialog apply to the next message with no sidecar restart. Files
over 64 KB are ignored defensively; a missing file is a no-op.

### 5. Project trust (`project_trust`)

Always returns `{ trusted: "no" }`: the app isolates the agent from
project-local pi settings, extensions, and skills (`.pi/`, `.agents/`) so
untrusted repo content cannot weaken the approval gates.

## Approval wire contract

`ctx.ui.confirm(title, message)` in RPC mode surfaces as an
`extension_ui_request` on stdout; the backend answers with an
`extension_ui_response` on stdin. Coconut encodes approvals as:

| Gate          | `title`                 | `message` (stringified JSON)                                          |
| ------------- | ----------------------- | --------------------------------------------------------------------- |
| propose_edit  | `coconut://propose_edit` | `{ "toolCallId", "path", "what", "why", "edits": [{hash?,endHash?,insert?,oldText?,newText}] }` |
| bash          | `coconut://bash`         | `{ "toolCallId", "command" }`                                          |

Request on stdout (from pi):

```json
{
  "type": "extension_ui_request",
  "id": "uuid-1",
  "method": "confirm",
  "title": "coconut://propose_edit",
  "message": "{\"toolCallId\":\"call_abc\",\"path\":\"src/app.go\",\"what\":\"...\",\"why\":\"...\",\"edits\":[{\"hash\":\"k7qm\",\"newText\":\"...\"}]}"
}
```

Response on stdin (from the backend) — approve:

```json
{ "type": "extension_ui_response", "id": "uuid-1", "confirmed": true }
```

Dismiss / decline (both reach the extension as `false`):

```json
{ "type": "extension_ui_response", "id": "uuid-1", "confirmed": false }
{ "type": "extension_ui_response", "id": "uuid-1", "cancelled": true }
```

There is no timeout: the request stays open until the user decides.
`confirmed: true` applies the edit / runs the command; anything else leaves
the filesystem untouched and returns a "dismissed, do not retry" tool result
(for `propose_edit`) or blocks the call (for `bash`).

The `toolCallId` correlates the approval with the `tool_execution_start` /
`tool_execution_end` events the backend already renders in its tool-call list.

## Development

Syntax-check after editing (no typecheck/build step required by pi):

```bash
bun build pi-extension/coconut.ts --no-bundle --outfile /dev/null
```

Run the test suite (CI runs this in `pi-extension/`):

```bash
bun test
```
