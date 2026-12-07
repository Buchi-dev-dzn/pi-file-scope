# pi-file-scope

A [Pi](https://pi.dev) extension that limits **AI tool calls** to files and folders you grant for the current session. Tested with Pi 1.8.0 on macOS.

- **OFF by default.** Every startup, `/reload`, `/new`, `/resume`, `/fork`, and `/clone` starts OFF with no grants. While OFF, the extension returns without inspecting or changing any tool call. Its only visible effect is the `FS OFF` status.
- **ON starts with no grants.** While ON, it allows only Pi's **built-in** `read`, `write`, and `edit` tools, and only on paths the user granted. Every other AI tool call is blocked: `bash`, `powershell`, `ls`, `grep`, `find`, `codemode`, `tool_search`, MCP tools, other extensions' tools, built-in tools that another extension overrides, and unknown tool names.
- **Only user commands can change grants.** The extension registers no tools, so the model cannot edit the allow-list.
- **Grants live in memory only.** Nothing is persisted: no `appendEntry`, files, or settings.

This is a policy on **Pi tool operations**. It is **not an OS sandbox** (see [Guarantee and limits](#guarantee-and-limits)).

## Install

```sh
pi install npm:pi-file-scope          # personal: ~/.pi/agent/settings.json
pi install -l npm:pi-file-scope       # this project only: .pi/settings.json
```

Pin a version for reproducible installs, for example `pi install npm:pi-file-scope@0.1.0`. To try it for one run without changing settings, use `pi -e npm:pi-file-scope`. Remove it with `pi remove npm:pi-file-scope` (add `-l` for a project install).

After installing, start Pi (or run `/reload`). The footer shows `FS OFF`; nothing is enforced until you run `/file-scope on`.

Pi extensions run with your full user permissions. Review the source (`index.ts` and `src/`) before installing.

## Try it in isolation (no install, no global config changes)

Offline trial from a clone of this repository with a scripted test model. It uses no API key, network access, or user settings:

```sh
git clone https://github.com/Buchi-dev-dzn/pi-file-scope.git
REPO="$PWD/pi-file-scope"
mkdir -p /tmp/fs-trial/proj && cd /tmp/fs-trial/proj && echo hello > README.md
PI_CODING_AGENT_DIR=/tmp/fs-trial/agent PI_OFFLINE=1 pi --no-session --offline --no-approve \
  -ne -ns -np -nc --no-themes \
  -e "$REPO/index.ts" \
  -e "$REPO/test/fixtures/faux-provider.ts" \
  --provider faux --model faux-scope
```

Then type `/file-scope on`, `/file-scope ro README.md`, and then this prompt:
`TOOLS [{"name":"read","arguments":{"path":"README.md"}},{"name":"bash","arguments":{"command":"echo hi"}}]`.
The test model emits exactly these tool calls. In this example, `read` succeeds and `bash` is blocked.

To try it with your real model and normal extensions for one run (nothing is installed), run `pi -e "$REPO/index.ts"` or `pi -e npm:pi-file-scope` in a project.

## Commands (user only)

| Command | Effect |
|---|---|
| `/file-scope` or `/file-scope pick` | Opens the keyboard picker. It lists grants, can turn the scope ON or OFF, browse the project, or accept a typed path, then asks for read-only, read/write, or revoke. |
| `/file-scope on` | Turns the scope ON, rooted at the session cwd, with **zero grants**. Running `on` again starts over with no grants. |
| `/file-scope off` | Turns the scope OFF and discards all grants. |
| `/file-scope ro <path>` | Grants read-only access to a file or folder. |
| `/file-scope rw <path>` | Grants read/write access. The path may name a missing file inside the project; that grant covers exactly that file. |
| `/file-scope revoke <path>` | Removes the grant entry for exactly that path. A folder grant above it still applies. |
| `/file-scope status` | Lists the root and the current grants. |

Paths are relative to the project root. Spaces are allowed, and one pair of surrounding quotes is stripped: `/file-scope rw my dir/x y.txt` and `/file-scope rw "my dir"` both work. Grants are refused while the scope is OFF.

**Picker:** The picker uses `ctx.ui.select` and `ctx.ui.input`, so it works with the TUI keyboard (arrows, typing to filter, Enter, Escape) and over RPC. It reads directories lazily, one level when you enter a folder, and shows at most 300 entries. It hides dependency, cache, and VCS folders (`node_modules`, `.venv`, `__pycache__`, `.cache`, `.next`, `.git`, and others), and its title shows how many folders were hidden. Hiding a folder does **not** grant it. Symlinks are shown but cannot be granted. The picker explains folder inheritance before you choose a mode.

**Status:** `ctx.ui.setStatus(" file-scope", …)` shows `FS OFF` or `FS ON ro:N rw:M` on the footer line below the editor. The leading space in the key sorts the badge before letter-keyed statuses.

## Access rules (while ON)

1. The tool must be named `read`, `write`, or `edit`, and the tool registered under that name must have `sourceInfo` `{source:"builtin", path:"builtin:<name>"}` in `pi.getAllTools()`. Calls from other tools (`parentToolCallId`) pass through the same check.
2. The input may contain only the keys of the built-in schema: `read` accepts `{path, offset, limit}`, `write` accepts `{path, content}`, and `edit` accepts `{path, edits}`. Any other shape is blocked.
3. Path text: Pi's single leading `@` is stripped, as Pi does. `~`, `file:` URLs, NUL bytes, and the Unicode space characters that Pi rewrites are rejected as ambiguous. Windows is refused.
4. The lexical path must lie inside the project root, either the cwd or its realpath. `..` escapes and absolute paths elsewhere are rejected even when a symlink there points back into the project.
5. The canonical path, resolved with `realpath(3)` (which also resolves case on macOS), must be inside the canonical root. For a missing `write` target, the nearest existing ancestor must be a real folder. Dangling symlinks are rejected. Only regular files are allowed; folders, FIFOs, and devices are refused.
6. A grant must cover the canonical path. When grants overlap, the **most specific grant wins**, so a read-only file inside a read/write folder stays read-only. Reads need `ro` or `rw`. `write` and `edit` need `rw`. Writes to files with more than one hard link are refused.
7. **Folder inheritance:** A folder grant covers every descendant except paths through `.git`, `.hg`, `.svn`, `.jj`, `.pi`, `.agents`, `.env` / `.env.*`, or dependency/cache folder names. Names are compared case-insensitively. Each excluded path needs its own explicit grant, so granting `.` does not expose `.git/config`, `.env`, `.pi/extensions`, or `node_modules`.
8. Grants must name the real path. If a grant path goes through a symlink, or its case differs from the on-disk name, the grant is refused and the message shows the real path, so a grant never silently names a different location. A symlink inside a granted folder is checked against its real target, so symlink aliases never broaden access.
9. When a call is allowed, `event.input.path` is **rewritten to the checked canonical absolute path**. The tool therefore opens exactly the path that was checked, not one picked by Pi's fallback resolution (macOS screenshot, NFD, or curly-quote variants) or reached through a symlinked component. The TUI row still shows the model's original argument.
10. Any internal error blocks the call (fail closed). If the session cwd changed after the scope was turned ON, calls are blocked too.

## State matrix

| State / event | Tool calls | Grants | Status |
|---|---|---|---|
| Startup, `/reload`, `/new`, `/resume`, `/fork`, `/clone` | Unchanged (OFF) | none | `FS OFF` |
| `/file-scope on` | Only built-in read/write/edit on granted paths; currently none | none | `FS ON ro:0 rw:0` |
| `ro` / `rw` / `revoke` / picker | As granted | updated | counts updated live |
| `ro` / `rw` while OFF | Unchanged | refused with an error | `FS OFF` |
| `/file-scope off` | Unchanged | discarded | `FS OFF` |
| Session replacement while ON | **Protection ends**; the new runtime starts OFF | discarded | `FS OFF` |
| Print/JSON mode (no UI) | Policy still enforced if turned ON | — | no status; the bare command reports status only |

## Guarantee and limits

**Guarantee:** While ON, an AI tool call is allowed only if all the rules above pass and no `tool_call` handler that runs later changes its input. This covers model-issued calls and calls nested through `ctx.executeTool()`. Only Pi's built-in read/write/edit tools are allowed, and only on canonical regular files inside the project that a user grant covers. Allowed calls run with the canonical path that was checked. Everything else is blocked with a `file-scope:` reason.

**Not covered (residual limitations):**

- **No OS isolation.** Pi, every extension, MCP servers, language servers, and their child processes keep your user's full permissions. Processes that were already running before ON, such as background jobs started earlier through `bash`, keep running.
- **Internal Pi actions are not tool calls**, so they are not gated. These include loading AGENTS.md/CLAUDE.md, skills, and prompts; `@file` attachments the user adds to prompts; session files; compaction; and user `!` / `!!` shell commands, which are user actions.
- **Content already loaded** stays in the model context. Turning ON does not remove file contents the model read earlier.
- **Other extensions** can do anything in their own code: event handlers, timers, and direct `fs` access. A `tool_call` handler that another extension registers and that **runs after this one** could change `event.input` after the check. Pi runs handlers in extension load order and gives no hook between the last handler and execution. Overriding built-ins is detected (rule 1), and those tools fail closed.
- **TOCTOU races:** The check and execution are separate steps. Another process (not the AI tools, which cannot create symlinks while ON) could swap a path component for a symlink between the check and the open, especially a missing parent folder that `write` will create. Hard-link detection only covers `nlink > 1` at check time.
- **Grant changes during a run** apply to calls that have not been preflighted yet. Sibling calls are all preflighted before any of them executes.
- **Session switching ends protection:** `/new`, `/resume`, `/fork`, `/clone`, and `/reload` reset the scope to OFF. This is intentional because nothing is persisted, so turn it ON again in the new session.
- **Startup/autoload:** Installing the package only loads the extension; the scope still starts OFF in every session. If it is loaded twice (for example from both personal and project settings with different sources, or once more with `-e`), Pi suffixes the commands (`/file-scope:1`, `/file-scope:2`), and each copy keeps its own state.
- **Case and Unicode:** Comparisons use paths canonicalized by `realpath(3)`. Excluded names are compared case-insensitively. A path whose case or Unicode normalization differs from a grant is blocked, which fails closed.
- **Other permission extensions:** A `tool_call` handler in another extension cannot re-allow a call that file-scope blocks. A block result stops the `tool_call` chain, and an "allow" result does not override a block from another handler. The smoke test checks this with a bash permission extension in both load orders (below). If such an extension runs first in interactive mode, it may still prompt you about a command that file-scope then blocks.
- **Windows:** Not supported. While ON, every call is blocked on Windows (fail closed); OFF behaves as on other platforms. Linux is untested.
- **Not supported while ON:** `ls`, `grep`, `find`, and shell/exec tools are blocked rather than partially supported.

## Validation

Requirements: Node.js 23.6 or later (the tests run TypeScript through Node's type stripping), and `pi` on `PATH` for the smoke test. No `npm install` is needed; the tests use only Node built-ins, and the smoke test runs the installed `pi`.

```sh
git clone https://github.com/Buchi-dev-dzn/pi-file-scope.git
cd pi-file-scope
npm test        # node --test: 26 policy tests + 9 wiring tests (fake ExtensionAPI)
npm run smoke   # real `pi` in RPC mode, isolated temp agent dir + project, offline faux model
npm run check   # both
```

The smoke test never reads or writes your Pi settings; it uses a temporary `PI_CODING_AGENT_DIR`.

The smoke test checks the following:

- the OFF passthrough;
- ON with zero grants blocks read, bash, ls, grep, find, and write, and nothing is written to disk;
- read-only and read/write folder grants, a new file name with spaces, `edit`, and symlink and `..` escapes;
- `.git` is not inherited, and the expected disk state follows each call;
- the picker over RPC and revoke;
- `new_session` resets the scope to OFF;
- `off`;
- optional **coexistence** with a bash-guard extension, only if one exists at `~/.pi/agent/extensions/bash-guard/index.ts` (loaded read-only, before and after this extension; skipped otherwise): bash is still blocked while ON.

These checks were also run manually in an isolated tmux TUI session:

- the `FS OFF` / `FS ON ro:N rw:M` footer status;
- the picker's keyboard navigation and live status updates;
- a blocked bash row;
- `/reload` resetting the status to OFF.

The following were **not** checked:

- TypeScript type checking (no `tsc` is available locally; the code runs under Node type stripping and Pi's jiti);
- Linux (Windows is unsupported);
- runs with a real model provider;
- interaction with other installed packages, apart from the bash-guard coexistence check.

## Files

- `index.ts` – event and command wiring and status.
- `src/policy.ts` – path canonicalization and the grant/decision logic (pure Node).
- `src/picker.ts` – the lazy keyboard picker.
- `test/` – unit tests, wiring tests, the RPC smoke test, and the test-only faux provider (in the repository only, not in the npm package).

## License

[MIT](LICENSE)
