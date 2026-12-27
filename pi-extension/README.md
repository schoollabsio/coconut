# pi-extension/coconut.ts

The Coconut desktop app runs the real [`pi` coding agent](https://github.com/earendil-works/pi-mono)
as an RPC sidecar. `coconut.ts` is the agent-side enforcement + tooling layer
loaded into that pi process. It is the TypeScript **entry point**: the
registration/wiring layer that pulls together the per-concern modules described
below. pi loads it via
[jiti](https://github.com/unjs/jiti), so there is no build step and no
`node_modules/` in this directory. External runtime imports are limited to
`node:fs`, `node:path`, `typebox`, and `@earendil-works/pi-coding-agent` (all
provided by the host pi installation); `coconut.ts` is the only file that
imports the latter two. Every other module imports only `node:` built-ins and
local modules, which pi's loader resolves relative to this file.

## How the app launches pi

```bash
PI_CODING_AGENT_DIR=<coconut's isolated agent dir> \
pi --mode rpc --no-extensions \
   -e pi-extension/coconut.ts \
   --tools read,run,grep,find,ls,propose_edit,show_content,set_agent_env
```

- `--mode rpc`: the Go backend drives pi over JSONL on stdin/stdout.
- `--no-extensions`: no user/global/project extensions are auto-discovered;
  only this file (via `-e`) is loaded.
- `--tools ...`: built-in `edit` and `write` are deliberately absent, so
  `propose_edit` is the agent's only file-modification channel.
- `PI_CODING_AGENT_DIR`: isolates pi's state (sessions, settings, auth) inside
  the app's own directory instead of `~/.pi`.

## What each piece does

The extension is split into flat, sibling per-concern modules, all living beside
`coconut.ts` (no subdirectories: the sidecar bundler, `scripts/build-sidecar.sh`,
copies only top-level `pi-extension/*.ts` files, and pi's loader resolves local
imports relative to the entry). Each policy module is directly unit-testable —
direct import, no mocks, no boot harness (`<module>.unit.test.ts` suites) — and
imports only `node:` built-ins and other local modules, never `typebox` or
`@earendil-works/pi-coding-agent`.

| Module | Concern |
| --- | --- |
| `coconut.ts` | Entry point, and the registration/wiring layer: the tool schemas, the 8 `pi.registerTool` calls, the 3 `pi.on` hooks, and the system-prompt assembly. Sole importer of `@earendil-works/pi-coding-agent` and `typebox`. |
| `proposal-edit.ts` | The edit-application logic behind `propose_edit`: `applyProposalEdits` and the hashline/legacy anchor logic, alongside the string helpers (`cleanPath`, `toAbsolute`, `countOccurrences`, `replaceFirst`, `preview`, `annotateReadResult`). |
| `run-exec.ts` | Command execution behind the `run` tool: the 60s default timeout, the background detach, and the log files under `.coconut/logs/`. |
| `agent-env.ts` | The agent env file (issue #213): path resolution, the session-approved state (factory-owned per instance, one `createAgentEnv()` per session), and the approval-gated writer (mode 0600, 64 KiB cap, fail-closed). |
| `hashline.ts` | Hashline addressing — the hash column `read` shows and the anchors `propose_edit` uses, shared with the Go backend through `testdata/hashline_golden.json`. |
| `workspace-path.ts` | Canonicalization and workspace containment (issue #151). |
| `bash-gating.ts` | The fail-closed whitelist behind the `run` tool's approval gate (#149, #150). |

The numbered sections below describe the tool and policy behavior in detail.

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

### 3. Bash gating (`run` tool approval gate)

Every `run` command first goes through a fail-closed whitelist check
(`bash-gating.ts`). Only commands that pass the full check run silently;
everything else opens the `coconut://run` approval dialog. Because whitelisted
commands skip the dialog entirely, the whitelist is deliberately conservative:
it gates false positives and never silently runs a command that could smuggle
in a second one.

- **Metacharacter gate (fail closed):** a command containing a bare `&` (a
  `&` outside `&&`), command substitution (`$(...)` or backticks),
  redirection/heredocs (`<` or `>`, including `2>/dev/null` and `<<`), or a
  newline is **never** whitelisted — in any segment, regardless of
  `COCONUT_BASH_WHITELIST`. The scan ignores shell quoting on purpose: a
  quoted `>` like `2>/dev/null` on an otherwise read-only command also gates —
  a conservative false positive we accept instead of parsing shells.
- **Exact-argv allowlist:** the command is split into segments on `&&`, `||`,
  `;`, `|`, and newlines — quote- and escape-aware (including ANSI-C `$'...'`
  strings, whose backslash escapes are live, so `echo $'foo\''; touch x`
  splits on the real `;`), so an escaped `\;` or a
  separator inside quotes is a literal argument, not a segment boundary (an
  escaped `\;` used to masquerade as a separator and hide `-exec`/`-delete`
  behind an inert-looking segment) — each segment is tokenized, and every
  segment's argv must match the allowlist (argv matching, not string-prefix
  matching, so lookalike commands and extra tokens cannot slip through):
  - inert read-only commands (harmless with any arguments): `ls`, `grep`,
    `cat`, `head`, `tail`, `pwd`, `wc`, `file`, `stat`, `which`, `echo`;
  - `find` and the git read-only subcommands (`git status`, `git diff`,
    `git log`, `git show`, `git branch`) are matched **option-aware** against
    per-command curated safe-flag sets (#150). Any option outside the curated
    set gates for approval — including every write/exec-capable option: `find`
    with `-exec`/`-execdir`/`-ok`/`-okdir`/`-delete`/`-fls`/`-fprint`/`-fprint0`/`-fprintf`,
    `git diff --output=<file>` (and `--ext-diff`/`--textconv`, which run
    external tools), and every `git branch` mutating flag (`-d`/`--delete`,
    `-D`, `-m`/`--move`, `-M`, `-c`/`--copy`, `-C`, `-f`/`--force`, `--track`,
    `-u`/`--set-upstream-to`, `--unset-upstream`, `--edit-description`,
    `--create-reflog`). Curation runs on the **de-quoted/de-escaped** argv —
    quotes and backslashes the shell would strip are removed from every token
    first, so `find . "-exec" touch x \;` and `find . \-delete` gate exactly
    like their unquoted forms, and on the **basename** of the leading token,
    so path-qualified spellings (`/usr/bin/find . -delete`,
    `/usr/bin/git branch -D victim`) gate exactly like their bare forms.
    Git **global options** that are config/repository-independent
    (`--no-pager`, `--paginate`, `--no-optional-locks`, …, plus
    `--namespace=<name>` and `--super-prefix=<path>`) are skipped before the
    subcommand is resolved, so `git --no-pager diff --output=<file>` gates
    exactly like `git diff --output=<file>`; an unrecognized leading git
    option gates instead of falling through to extras.

    Global options that inject config, or that relocate the repository /
    working tree, are **always gated**: like an unrecognized leading option,
    they never skip the approval dialog.

    - `-c <k=v>` / `--config-env` inject config that can make a "read-only"
      subcommand execute an external program (`core.fsmonitor`,
      `diff.external`, `core.pager`), so every use of them takes the
      approval dialog (conservative false positive for
      `git -c core.pager=cat diff --stat`).
    - `-C <dir>`, `--git-dir=<dir>`, and `--work-tree=<dir>` are
      repository/config-relocating: `-C <dir>` runs as if git started in
      `<dir>`, and `--git-dir=<dir>` / `--work-tree=<dir>` point git at a
      repository/working tree — git then reads that directory's `config`,
      whose `core.fsmonitor` / `diff.external` keys likewise execute an
      external program. A repo can ship a differently-named copy of a real
      `.git` (e.g. `fixture-git/`) as tracked files, so
      `git --git-dir=fixture-git status` would run attacker config under a
      benign whitelisted command (#214); every use of these options reaches
      the approval dialog instead.

    `git show`/`git log` additionally accept HEAD-relative refs
    (`HEAD`, `HEAD~1`, …); `git status HEAD` / `git diff HEAD~1` still gate
    (conservative false positives).

    Tokens carrying **shell expansion** syntax
    (`$VAR`, `${...}`, `{a,b}`) in curated `find` or `git` arguments —
    including `--flag=value` value parts and git global-option values — are
    never treated as inert operands and gate for approval: the shell
    field-splits or expands them before the command runs, so `find . $IFS-delete`
    and `find . {,-}delete` become `find . -delete`, and
    `git diff --unified=$IFS--output=<file>` becomes
    `git diff --unified= --output=<file>`, at execution time (tilde
    expansion is the one exception — `find ~ -name '*.md'` stays silent because
    `~` can only produce a path, never an option; git's own parenthesised
    format syntax like `--format=%(refname)` is NOT expansion and stays
    silent).

    Legitimate forms stay silent:
    `find . -name '*.ts'`, `git diff --stat`, `git log --oneline`,
    `git show HEAD`, `git status`, `ls -la`.
- **`COCONUT_BASH_WHITELIST`**: comma-separated extra argv prefixes (e.g.
  `COCONUT_BASH_WHITELIST="go test,make,npm run"`). An entry matches only when
  the argv starts with those exact tokens; the metacharacter gate above still
  applies, and the option-aware curation is checked *before* extras and the
  `*` fast path — so extra prefixes (even `find`, `git`, or `*` itself) cannot
  re-open the silent-run hole for write/exec-capable invocations of
  default-allowlisted commands, whether plain (`find . -exec …`),
  quoted/escaped (`find . "-exec" …`), path-qualified
  (`/usr/bin/git branch -D victim`), or preceded by git global options
  (`git --no-pager diff --output=<file>`; the relocating `-C`/`--git-dir`/
  `--work-tree` forms gate outright as always-gated options).
  **Known exec wrappers are never whitelisted at all** — not even under `*`: shells (`sh`/`bash`/`zsh`/`dash`/
  `ksh`/`fish`/… including `-c` strings), interpreters (`python3 -c`,
  `perl -e`, `awk`, `node -e`, `ruby -e`, …), command runners (`exec`,
  `command`, `env`, `nohup`, `xargs`, `parallel`, `timeout`, `time`, `watch`,
  `ssh`), and priority/session wrappers (`nice`, `setsid`, `stdbuf`, …) always
  take the approval dialog, because the gate cannot see the inner command they
  run (checked by basename, so `/usr/bin/env …` hits too). This denylist is
  **best-effort, not exhaustive** — an unlisted program that can run code is
  not caught, which is part of why `*` remains an explicit operator trust
  decision (see Limitations). The entry `*` allows everything *not
  dangerous* for other commands — again subject to the metacharacter gate.
- **Always gated** (never whitelisted): segments starting with `rm`, `rmdir`,
  `unlink`, `sudo`, `mv`, `chmod`, `chown`, `dd`, `mkfs` (path-qualified
  spellings included, by basename).

Fully whitelisted commands run silently; anything else asks the user, and a
decline blocks the call with `The user dismissed this command without
approving it...`. This is covered by tests (`bash-gating.test.ts`,
`run-gate.test.ts`, `coconut-run.test.ts`); the payloads there are
classified/blocked, never executed.

Limitations (documented in code too): this is an approval heuristic, not a
sandbox — tokenization does not join quoted spaces (a quoted space
over-splits a token, which only ever means more gating, and a space-separated
flag value like `git branch --sort -committerdate` gates as a false
positive), `COCONUT_BASH_WHITELIST` extras and the `*` entry are an explicit
operator opt-in for other commands, and `$VAR` indirection is not resolved
for inert commands (in curated `find`/`git` arguments, expansion-carrying
tokens gate instead of being resolved). The gate's
guarantee is that everything outside the curated allowlist — and anything
containing shell metacharacters or a write/exec-capable option of a
default-allowlisted command — reaches the human approver; the silent-run path
fails closed.

### 4. Agent env persistence (`set_agent_env` tool, issue #213)

Agents persist environment setup (PATH additions, exported variables) in a
**per-agent env file that lives in the app config directory** —
`COCONUT_AGENT_ENV`, set by the backend at launch and keyed by workspace +
agent slug (`<config dir>/agents/<workspace-key>/<slug>/env`). The file is
**never inside the workspace**: a repository could otherwise commit one
(force-added past the generated `.gitignore`) and every whitelisted command —
which run without any approval dialog — would execute it as the user.

Flow:

1. The agent calls the `set_agent_env` tool with the **complete** new file
   content. `propose_edit` cannot reach the file (it is containment-bound to
   the workspace); this tool is the only writer.
2. The tool refuses fail-closed if `COCONUT_AGENT_ENV` is unset, relative, or
   resolves inside the (untrusted) workspace — including through symlinks.
3. The user sees the exact content change in a `coconut://set_agent_env`
   approval dialog (rendered as an edit card with a diff); nothing is written
   or applied until they approve.
4. On approval the extension writes the file (mode 0600) and records the
   content as the session-approved env.
5. Every `run` command (foreground or background, whitelisted or approved)
   applies the env file **only when** it resolves outside the workspace and
   its current content still matches what the user approved in this session
   (or, on first use, the persisted content that was approval-gated when it
   was written). Content that changed out-of-band, a missing/unreadable
   file, or any resolution problem means the command simply runs **without**
   the persisted env — never an error, never unseen content.

Env content is no longer "sourced blindly before every run command": the
approval gate covers the env content itself, so no path — including the
silent whitelisted path — can execute env code the user never saw.

### 5. System-prompt guidance (`before_agent_start`)

Appends a concise **Coconut environment** section to the system prompt on
every run: file modifications MUST go through `propose_edit` (built-in
edit/write don't exist), `propose_edit` blocks on user approval so the agent
should gather context with read/grep first, propose complete well-formed edits
with clear `what`/`why`, never assume approval, use `show_content` for
deliverables the user should read, persist env setup only through the
approval-gated `set_agent_env` tool (the env file is app-managed outside the
workspace and only approved content is applied to `run` commands), and stop
(rather than retry) after a dismissed proposal.

Before that guidance, the hook inserts the agent's **custom system prompt**:
a `system-prompt.md` in the agent's directory, pointed at by
`COCONUT_SYSTEM_PROMPT_FILE` (set by the backend at launch). The hook fires
per user prompt and re-reads the file each time, so edits made in the Agents
& sessions dialog apply to the next message with no sidecar restart. Files
over 64 KB are ignored defensively; a missing file is a no-op.

### 6. Project trust (`project_trust`)

Always returns `{ trusted: "no" }`: the app isolates the agent from
project-local pi settings, extensions, and skills (`.pi/`, `.agents/`) so
untrusted repo content cannot weaken the approval gates.

## Approval wire contract

`ctx.ui.confirm(title, message)` in RPC mode surfaces as an
`extension_ui_request` on stdout; the backend answers with an
`extension_ui_response` on stdin. Coconut encodes approvals as:

| Gate          | `title`                 | `message` (stringified JSON)                                          |
| ------------- | ----------------------- | --------------------------------------------------------------------- |
| propose_edit  | `coconut://propose_edit` | `{ "toolCallId", "path", "what", "why", "steps", "edits": [{hash?,endHash?,insert?,oldText?,newText}] }` |
| run           | `coconut://run`         | `{ "toolCallId", "command", "what", "why", "steps" }`                  |
| set_agent_env | `coconut://set_agent_env` | `{ "toolCallId", "path", "content", "what", "why", "steps" }`         |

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

The `*.test.ts` suites boot the whole extension into a fake pi and mock the
pi host packages (`agent-env.test.ts`, `coconut-run.test.ts`, `run-gate.test.ts`).
The `*.unit.test.ts` suites (`proposal-edit.unit.test.ts`, `run-exec.unit.test.ts`,
`agent-env.unit.test.ts`) instead import their module directly — no mocks, no
boot harness — the pattern `hashline.test.ts` and `workspace-path.test.ts`
already follow.
