# CliDeck fork maintenance

The maintenance record for the fork: what it changes and why, what to check when
rebasing onto the next upstream release, how to verify, and the deployment
boundary. The fork is `2.7.0-fork.10` on upstream `6bf390a` (CliDeck 2.7.0, tag
`v2.7.0`). The v2 engine and plugin SDK replace v1; Autopilot is retired.

## Rebasing onto a new upstream release

`main` carries the fork commits (`git log v2.7.0..HEAD`). The first was rebuilt
from the `2.4.0-fork.7` package on `70f6b9c`, then rebased onto each release.
Always commit `public/`: a package cannot restore client sources or tests.

1. Rebase the fork commit range onto the new release tag, not `upstream/main`:
   after 2.7.0, upstream moved its test suites out of the public tree
   (`f00ec91`), and the fork's verification depends on them.
2. Bump `version` (`<upstream>-fork.<n>`) and `clideckUpstreamVersion` in
   `package.json`. Update checks compare against `clideckUpstreamVersion` and
   show the full fork version. Keep `clideckUpdatePolicy: local`: it disables
   registry installation (including direct installer calls), and the UI
   explains manual deployment instead.
3. Resolve conflicts with "Rebase hotspots", run every lane in "Verification
   and packaging", then add a release entry here and update the hotspots.

## Releases

### 2.7.0-fork.10

- Rebased onto 2.7.0 (Google Workspace, Monitors, Telegram and WhatsApp, voice
  for Claude and Codex, tab reordering, cache-expiry hint, desktop preview).
  The new plugins ship disabled.
- Browser input and drafts reach `writeInput(..., { fromUser: true })` for
  upstream's "Input changed in CliDeck" tracking; paced attachment frames and
  queued keystrokes replay with `{ replay: true }`.
- The browser drops focus reports (upstream) and terminal query replies (fork);
  `test-ui/user-activity-it.mjs` asserts both. `index.html` is never served
  precompressed (the UI-version meta is injected); other files keep br/gzip.
- Switching sessions lands on the terminal tab (upstream); a reset keeps
  rebuildable tabs such as Files (fork). The agent guide budget is 7 KiB
  (upstream 6 KiB) to fit worker guidance plus plugin help.
- 2.7's `plugin-frame → desktop` import closed a cycle back to
  `plugin-composition`, so `content-dock` now registers `showTerminalTab` with
  it (`registerShowTerminal`). Keep `plugin-composition` a store/util leaf.
- Removed: the fork voice-input plugin (use upstream's smart-dictation, enabled
  in Plugins); `clideck resume` and `GET /api/session/resume`;
  `src/fork/grok-ui-pref.js` and `smol-toml`; the WebSocket `config.recover`
  path; the PWA's server-version reload prompt (upstream's UI-version toast
  covers it); session-stream metrics, `stats()` and batch timer;
  `tools/benchmark-screen.js`.
- Moved out of upstream files: `src/fork/{cli,http-routes,session-methods}.js`
  and `public/js/fork-init.js`.
- All unit tests and fake-DOM UI suites pass. `drop-it` and `paste-it` no longer
  check upstream's upload-and-paste for terminal drops (they go to the tray).

### Earlier

- **2.6.0-fork.9:** rebased onto 2.6.0 (Task Manager, terminal search, typing
  guard, read-aloud). The typing guard covers fork input paths. Ask failures
  `user_typing` and `delivery_interrupted` join `cancelled`, `provider_error`
  and `no_answer` as HTTP 409. Mobile composer typing stays local until commit.
- **2.5.0-fork.8:** trimmed-output header pill; plain shells resume after
  restart; PTYs get the desktop session environment; explicit `CLAUDE_CODE_*`
  variables pass through; resumable Claude launches and status line; Host
  checks on session-data GETs; finished workers free their slot.

## Fork features

**Transport.** Upstream broadcasts every session's output to every client.
Protocol `fork-v6` carries only the selected terminal: hidden tabs unsubscribe;
reconnect uses an acknowledged cursor or a bounded snapshot. Credit 128 KiB,
replay ring 2 MiB, frames 32 KiB, scrollback 5,000 lines, snapshots at most
1,000 lines/1 MiB; dormant history loads on selection. A server-side headless
xterm owns terminal-query replies; browser replies are filtered so a refresh
cannot paste a second reply into the prompt. Upstream's `Screen` stays the
readiness/menu source. Sizes are bounded to 20–500 × 5–300. The engine refuses
clients without `?protocol=fork-v6`, so reload tabs after deployment. xterm core
`6.1.0-beta.304`, headless `6.1.0-beta.303`, serialize `0.15.0-beta.301` and
WebGL `0.20.0-beta.300` come from one xterm commit (`c58ea36`); keep them pinned
together (stable 6.0 failed the mobile touch-drag regression). Files:
`src/fork/`, `public/js/terminal-*.js`, `public/js/connection-status.js`.

**Workers.** `clideck spawn --project … --wait` starts a dedicated worker,
returns its first answer and closes it. At most three active; workers cannot
spawn workers; `--worktree` keeps a Git worktree for review. `--command-id`
picks an enabled CLI Agents command, `--preset` a stock provider; with neither
the worker inherits the parent's launcher. A timeout stops waiting but keeps the
worker and its ask reservation and prints its ID; continue with
`clideck worker status|wait|cancel <id>` from the live parent, or `worker list`.
Pending results live in engine memory and are lost on restart. An uncollected
finished worker closes after 30 minutes. Asking an existing user conversation
needs `--interrupt-existing`. Files: `src/fork-workers.js`, `src/fork/cli.js`.

**Files workspace.** A per-session tab starting at the session cwd, with
absolute-path navigation (engine user's permissions). Lists cap at 5,000
entries. Upload, rename, Move, delete (exact name; recursive needs a second
confirmation; no trash), new file, preview, Insert path, and download
(`GET /api/files/download`, regular files, no Range). Text editing takes UTF-8
files up to 1 MiB, keeps CRLF, mode and ownership, rejects stale saves by
content revision and writes by temp-file replacement. Dirty edits survive
reconnect. Files: `src/files.js`, `public/js/ui/files.js`.

**Attachments and clipboard.** Attach, terminal drops and file-only pastes share
a per-session draft tray (any file type). Two uploads run and eight wait; 32
attachments per draft; 25 MiB per image, 100 MiB per other file; PNG/JPEG/WebP
shrink to 2048 px when that saves bytes. Send and Paste wait for every
attachment and the server's acceptance. Codex, Claude Code and Grok get one
bracketed paste per image, 1700 ms apart (native decoding is asynchronous).
Enter is always written separately (Codex can swallow one sent with a paste);
Escape/Ctrl-C cancels pending frames. Clipboard images go to a private 256 MiB
store with 30-day retention. Trim & Copy is on F8. Files:
`src/fork/session-methods.js`, `src/fork/clipboard-image*.js`,
`public/js/ui/{attachments,terminal-draft}.js`.

**Mobile and PWA.** A composer that follows the visual viewport, touch
selection, control keys, Direct mode, and touch scrolling that sends bounded SGR
wheel reports to mouse-tracking apps (Grok `--minimal` uses native scrollback).
The read-only Git workspace (`plugins/git-diff`) embeds its theme/diff CSS: run
`node tools/sync-git-styles.js` after changing those rules (`build:client`
rejects stale styles). Installable PWA with an offline page and a service-worker
update banner. Files: `public/js/{fork-mobile,mobile-*,touch-ui,pwa}.js`.

**Shell resume and history.** Plain shells running when the engine stops restart
in their last folder (`/proc/<pid>/cwd`) with old output above a dimmed marker;
`resumeShellsOnStart: false` turns this off. Providers that can resume refuse to
launch without a saved native handle, Restart included, so a fresh process never
attaches to an old row (`src/resume-diagnostics.js`). Stored output is capped at
2 MiB; trimming sets `historyTruncated` and shows a header pill. A failed
history read keeps the file and buffers new output. PTYs fill missing `DISPLAY`,
`WAYLAND_DISPLAY`, `SSH_AUTH_SOCK` and related variables from
`systemctl --user show-environment` (`CLIDECK_NO_DESKTOP_ENV=1` opts out).

**Settings recovery.** A `config.json` that is malformed, fails validation, is
over 256 KiB or is not a file is never overwritten, and writes are blocked.
`clideck config recover` (`POST /api/config/recover`) archives it as
`config.json.rejected-<time>` and writes a default; the UI only shows a toast.

**Claude launch and status line.** Fresh launches pass `--session-id` with a
CliDeck UUID, saved as the resume handle. The status line shows
`model · N% context`, or runs the user's own `statusLine` (local, project, then
user settings; `src/claude-statusline.js`). `permission_prompt` and
`elicitation_dialog` notifications trigger menu detection.

**Grok.** A native provider (`src/fork/grok-{provider,hooks,context}.js`):
lifecycle hooks, transcript replies, resume, preserved launcher flags, custom
`--rules` merged once with the agent guide, `--minimal` for touch launches, and
context from Grok's own metadata. Hook install and removal touch only CliDeck's
entries in `hooks/clideck.json` under the Grok config root and reject malformed
settings. `complete()` requires every event (including StopFailure,
StopCancelled and the `idle_prompt` Notification) but not the port. The Stop
helper must exit 0. Stale prompt IDs and subagent events are ignored. Set
`[ui] page_flip_on_send = false` in Grok's `config.toml` by hand.

**Security.** Session backup/restore, Files download, content and the Ask agent
listing check Host against DNS rebinding (`allowLocalHost`). Claude, Codex and
Grok hooks must carry the session's launch token (`X-Clideck-Launch`), so hooks
from an older process are ignored. `CLIDECK_ALLOWED_ORIGINS` lists a reverse
proxy's exact public origins (comma-separated); Host must still match Origin.

## Offline mode (`CLIDECK_OFFLINE`)

With `CLIDECK_OFFLINE=1` CliDeck itself has no network access; agent sessions
keep theirs. It is read once at start from the environment only; nothing in the
UI, settings or plugins can turn it off. `0`, `false`, `off`, `no` or empty mean
off; any other value means on (fail closed, with a warning). Enforcement is
`src/network-guard.js`, required first by `bin/clideck.js` and `src/server.js`:

- **Sockets:** TCP and UDP connects and sends are refused unless the final IP is
  loopback. This sits below `net`, `tls`, `http2`, `fetch`/undici and `ws`, so
  custom `lookup` functions cannot route around it. Unix sockets are untouched.
- **DNS:** c-ares queries are refused; `getaddrinfo`/`getnameinfo` are refused
  unless the name is exactly `localhost` or an IP literal. Subdomains of
  `.localhost` are refused: without systemd-resolved they can reach a resolver.
- **Plugin workers:** every `worker_threads.Worker` starts with the guard
  preloaded, whatever its `env`; if inherited flags make the given `execArgv`
  invalid, it starts with the preload alone. `module.register()` loader hooks
  are refused (they run on an unguarded thread).
- **Helper processes:** every `child_process` child runs in an empty network
  namespace (`unshare --user --map-current-user --net`). A missing binary still
  raises `ENOENT`; `util.promisify` shapes are kept. `fork()` children get the
  preload instead; `fork()` with a foreign `execPath` is refused. A call site
  exempts a child only with `[Symbol.for('clideck.networkExempt')]: '<reason>'`:
  the smart-dictation speech server (loopback) and the desktop folder hand-off.
- **Monitors** run without network unless `CLIDECK_OFFLINE_ALLOW_MONITORS=1`.
- **Browser:** pages, plugin assets and previews get a `Content-Security-Policy`
  limiting connections, scripts, images and frames to the engine's origin. The
  browser enforces it; previews that load a CDN stop working.
- **Updates** report `offline` and never contact the registry.
- **Agent sessions:** node-pty starts agents through its native addon, not
  `child_process`; `src/pty.js` strips `CLIDECK_OFFLINE*` from their env. The
  guard never uses `NODE_OPTIONS`.

At start, self-tests check each layer (a TCP connect to a TEST-NET address is
refused, the wrappers are active, `unshare` works); if any fails, the engine
refuses to start, so offline mode needs Linux with unprivileged user
namespaces. Not covered: native addons, code that digs out raw handles
(`process.binding('process_wrap')`), exempt helpers, inbound listeners and the
Electron desktop shell. Supertonic voice downloads are blocked while offline.
Tests: `test/fork/network-guard.test.js` (no internet needed). Run
process-spawning suites under `ulimit -u` (current threads plus a margin): an
earlier wrapper bug re-ran `node -e` scripts in every forked child.

## Claude Code compatibility

Verified against Claude Code 2.1.333 (previously 2.1.295) with
`"tui": "fullscreen"`. The 2.1.296–2.1.333 changelogs show no change to the
flags, hooks, statusline input or resume behaviour CliDeck uses. Two terminal
changes kept fresh sessions from ever reporting `idle` (upstream 2.7.0 too):

- **Kitty graphics query:** an APC probe (`ESC _ G … ESC \`) was printed onto
  the prompt line. `src/screen.js` now consumes DCS/SOS/PM/APC strings and
  charset designations; like xterm, ST or BEL ends a string, CAN/SUB abort it,
  and a new ESC starts a new sequence. Kitty replies join the reply filters.
- **Faint placeholder:** Claude draws `Try "…"` faint in an empty prompt. The
  screen tracks SGR faint (`linesWithoutFaint()`); Claude's prompt checks use
  that view, busy markers the full screen. Other providers ignore it.

`smoke-ask.js` accepts `user_typing` as well as `busy` for the busy-ask refusal.
Known, unchanged: an untrusted folder shows Claude's trust dialog in the
terminal; built-in commands such as `/context` send no hooks, so the turn stays
open until `idle_prompt` about 60 s later; the screen ignores alternate screen,
scroll regions and insert/delete-line.

## Rebase hotspots

Upstream files that still carry fork lines (`git diff --stat v2.7.0..HEAD --
src public/js`, limited to files present at the tag). Fork-only files do not
conflict but must follow upstream API changes.

| File | Fork content |
| --- | --- |
| `src/server.js` | guard install first; transport and protocol gate; one `http-routes.handle()` call; resume refusal; shell resume; `allowLocalHost`; Claude launch-token check; `/api/health` |
| `src/session.js` | `session-methods` mixin; worker metadata; desktop env; faint view; `fromUser`/`replay`; separate Enter and queued input |
| `src/persistence.js`, `config-store.js` | worker fields; `historyTruncated`; read-failure buffering; `lastActive`; invalid-config hold and `recover()` |
| `src/screen.js`, `claude-screen.js` | string sequences, faint tracking, line cache |
| `src/control.js` | transport messages; 500×300 bounds; attachment `frames`/`paths` |
| `src/cli.js`, `ask.js` | usage; `--interrupt-existing`; one-line dispatch to `src/fork/cli.js`; cancelled/failed turns end the ask |
| `src/claude-{provider,settings,hook}.js` | `--session-id`, hook token, extra hooks, status line |
| `src/pty.js`, `static.js`, `updates.js`, `update-install.js`, `content-store.js` | env stripping; `dist/public` and br/gzip; local update policy; offline state and CSP |
| `src/context-usage.js`, `agent-session-guide.js`, `security.js` | Codex model from transcript metadata; worker guidance and 7 KiB; allowed origins |
| `public/js/ws.js` | `fork-v6`, connection status, attachment input, offline queue |
| `public/js/ui/{terminal,drop}.js` | renderer, stream, reply filter; drops to the tray |
| `public/js/ui/{content-dock,plugin-composition}.js` | reset keeps Files; `registerShowTerminal` |
| `public/js/app.js` | `initFork()` only |

A few lines each: the remaining `src/` and `public/js/` files in the diffstat,
`bin/clideck.js`, `public/index.html`, `plugins/git-diff/public/index.html`,
`plugins/smart-dictation/speech-runtime.js`, `smoke-ask.js`,
`desktop/test/desktop.test.cjs` (fork protocol), and upstream tests adjusted to
fork behaviour (`drop-it`, `paste-it`, `user-activity-it`, `ws-scheme-it`).

## Verification and packaging

```sh
npm ci
npm run build:client
npm run check:client
npm test                     # upstream and test/fork/ unit suites
npm run test:ui              # fake-DOM suites, one process each
npx playwright-core install chromium firefox
npm run test:browser:fork
BROWSER=firefox npm run test:browser:fork
npm run test:browser:mobile
BROWSER=firefox npm run test:browser:mobile
BROWSER=webkit npm run test:browser:mobile   # needs WebKit platform libraries
npm audit --omit=dev --audit-level=high
npm pack --pack-destination <dir>
# After installing the tarball into a throwaway prefix:
CLIDECK_PACKAGE_ROOT=<prefix>/node_modules/clideck node test-ui/fork-integration-browser.mjs
```

Build before browser lanes: the static server prefers `dist/public`. Tests use
temporary directories and port 0; never point them at live data, an installed
service or real hook config. `CLIDECK_WEBKIT_EXECUTABLE` selects a WebKit
binary. Emulation does not replace a physical-phone check (keyboard, dictation,
safe areas, microphone prompts).

Real-model checks (credentials and a trusted cwd): `npm run smoke` and the other
`smoke:*` scripts; `node tools/smoke-grok-v2.js` (needs Grok hooks);
`SMOKE_PROVIDER=codex|grok node tools/smoke-native-mobile-input.js`
(`SMOKE_COMBINED_WRITE=1` is the negative control for the Codex Enter split).

## Deployment boundary

Deployment status belongs in the operator's runbook, not here. Keep the
installed package, its data and the provider hook configuration for rollback:
the first Grok launch upgrades its hook events and helper path, so restore the
saved hooks with the old package. Trial a tarball on a spare port with a
throwaway `--data-dir`, never live data. The engine defaults to loopback; a
reverse proxy with a non-loopback public Host needs `CLIDECK_ALLOWED_ORIGINS`,
which adds no authentication, so keep the gateway and firewall boundaries.

Do not overwrite the live package while it serves pages. Install and restart as
one coordinated operation from outside CliDeck; never restart from inside it. A
narrow plugin HTML/CSS fix may ship as one verified atomic file replacement
without restarting agents: keep the original and both hashes, record the hotfix
commit with the installed version, and include it in the next package.

Before stopping, record live session IDs and check saved resume handles against
actual transcripts. After restart, resume those sessions and check provider
readiness without injecting prompts. Keep existing proxy-origin settings.
