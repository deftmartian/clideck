# CliDeck fork maintenance

The maintenance record for the fork: what it changes and why, what to check when
rebasing onto the next upstream release, how to verify, and the deployment
boundary. The fork is `2.10.0-fork.21` on upstream tag `v2.10.0`. The v2 engine and plugin SDK replace v1; Autopilot is retired.

Order: rebase procedure, rebase hotspots, verification, deployment, the fork's
features, then the release notes (newest first, "Unreleased" on top).

## What the fork is

A local fork of CliDeck, not published to npm. `npm install -g clideck`
installs upstream and replaces the fork, so deploy from a checkout or a tarball
(`npm ci`, `npm run build:client`, then `npm start`, or `npm pack` and install the
tarball in a prefix; see "Verification and packaging" and "Deployment boundary").
`clideckUpdatePolicy: local` disables registry installation: the Update button
and the registry check only announce an upstream release, and updating is a
manual deployment. The client is bundled by a build step (`npm run build:client`;
the browser lanes and `/vendor/*` need it), where upstream ships `public/`
sources. Differences a user sees: native Grok and Antigravity providers
(Grok is the fork's), `clideck prompt`, the Files dock, Changes view, code
view and tab groups, side shells (plain shells beside an agent; left out of
the archive, backups and `clideck agents`), transport slots, one-shot workers,
a Trim & Copy and key-binding layer, and the offline mode. Everything else follows
upstream; see "Fork features" for each and "Rebase hotspots" for where the code
differs.

## Rebasing onto a new upstream release

`main` carries the fork commits. The first was rebuilt from the `2.4.0-fork.7`
package on `70f6b9c`, then rebased onto each release. Each upstream move puts the
whole fork in one commit, `CliDeck <version>`, directly on the release tag, and
each later fork release adds one commit. The previous `main` is kept as the tag
`archive/<version>`. `main` is protected, so replacing it means removing the rule
for the push and restoring it.
Always commit `public/`: a package cannot restore client sources or tests.

1. On a branch from `main`, `git merge --no-commit <new tag>` (not `upstream/main`),
   so conflicts are resolved once. When every lane passes, commit that tree with
   the tag as its only parent (`git commit-tree <tree> -p <new tag>`).
   The fork owns its test suites (`test/`, `test-ui/`, `desktop/test/`,
   `test-support/`, `smoke-shell.js`, the fork's `.gitignore`): upstream
   removed them from its public tree in `f00ec91`. A merge deletes the ones the
   fork never modified **without a conflict**: restore them from the fork's parent. Resolve them as "keep
   ours". The keep-list cut (D-12) deleted upstream tests the fork chose not to
   maintain; a conflict on one of those stays deleted. Then check that `git diff
   <old-tag>..HEAD --stat -- test test-ui desktop/test test-support` lists no
   deleted file you meant to keep (`test-ui/fakedom.mjs` is used by 32 suites)
   and that `.gitignore` still tracks new test files
   (`test/fork/repo-hygiene.test.js`). Run `npm test`, not plain `node --test`:
   the script loads `test-support/hermetic.js`.
2. Bump `version` (`<upstream>-fork.<n>`) and `clideckUpstreamVersion` in
   `package.json`, and `version` in `desktop/package.json` and
   `desktop/package-lock.json` (`desktop/test/menu.test.cjs` fails otherwise). Update checks compare against `clideckUpstreamVersion` and
   show the full fork version. Keep `clideckUpdatePolicy: local`: it disables
   registry installation (including direct installer calls), and the UI
   explains manual deployment instead.
3. A clean auto-merge can still drop code the fork needs because upstream deleted
   it (`parsePromptRequest` in 2.10). For every file the fork changed, list the
   fork-added lines missing from the result, and the functions missing against
   the fork's parent, and account for each. Do the same for upstream's lines.
   Never run `npm pack` while a browser lane runs: its prepack rebuilds `dist`.
4. Resolve conflicts with "Rebase hotspots", run every lane in "Verification
   and packaging", then add a release entry here and update the hotspots.

## Rebase hotspots

Which upstream files the fork edited, and how heavily, is a command, not a
table: `node tools/fork-diff.js --modified` lists every upstream file with its
hunk count and lines added and removed against the upstream tag in
`clideckUpstreamVersion` (`--added` lists fork-only files, `--min-hunks 5`
narrows to the likely conflicts, `-- <path>...` limits it). The table below keeps
only the by-hand column: what the fork lines in the busiest files do, so a
conflict can be resolved without reading the diff. Fork-only files do not
conflict but must follow upstream API changes.

| File | Fork content |
| --- | --- |
| `src/server.js` | side shells: `session.create` with `sideOf`, close cascade (live and dormant parent), `sideOf`/`resumable` on the dormant snapshot, name checks/`/ask` skip them, project moves sync them, `/show` from a side shell goes to its parent; `split` on the live `content.show` from `/show` and from a path `content.open` (`publishContent`'s `live` argument); guard install first; transport and protocol gate; one `http-routes.handle()` call; `guardHttpRequest`, `guardHookPeer` and `verifyHookCaller` (`src/fork/request-guard.js`); `attachClipboardImages` (`src/fork/clipboard-image-http.js`); `installForkSignalHandlers` (`src/fork/lifecycle.js`); resume refusal; shell-resume delegation (`src/fork/shells.js`); `allowLocalHost` |
| `src/session.js` | `session-methods` mixin (`clearPendingInput`); worker metadata (incl. `sideOf` on both `session.created` paths); desktop env; faint view; `fromUser`/`replay`; separate Enter and queued input; `activityTimer` & post-close output guards |
| `src/persistence.js`, `config-store.js` | worker fields; `historyTruncated`; read-failure buffering; `lastActive`; invalid-config hold and `recover()` |
| `src/screen.js`, `claude-screen.js` | string sequences, faint tracking, line cache |
| `src/control.js` | transport messages; 500×300 bounds; attachment `frames`/`paths`; `content.open` accepts boolean `split` on a path open |
| `src/cli.js`, `ask.js` | usage (incl. the `clideck changes` line); `--interrupt-existing`; `show --split`; one-line dispatch to `src/fork/cli.js` (`spawn`, `worker`, `config`, `changes`); cancelled/failed turns end the ask; a caller's bare name stays in its own project; `--session`/`--message` aliases removed |
| `src/claude-{provider,settings,hook}.js` | `--session-id`, hook token, extra hooks, status line |
| `src/pty.js`, `static.js`, `updates.js`, `update-install.js`, `content-store.js` | env stripping; `dist/public` and br/gzip; local update policy; offline state and CSP; `content-store.js` unknown-extension text fallback (`sniffText`); `static.js` immutable `vendor/code/chunk-*` |
| `src/context-usage.js`, `agent-session-guide.js`, `security.js` | Codex model from transcript metadata; worker guidance and 7 KiB; `--split` sentence; the `clideck changes` sentence (the portable base stays under 6,000 bytes and is nearly there, so a new sentence must pay for itself); allowed origins |
| `public/js/ws.js` | `fork-v6`, connection status, attachment input, offline queue (`enqueue` reports queued/dropped, `submit`); the inventory event goes to `resumeTerminal` (slot features) and is ignored without `ids`; `setEventInterceptor` hook (side shells); `dropSocket`/`socketClosed` end a socket at once; `report()` hands the stale state to the engine banner; `isTouchUiEnabled()` for the launch `touchUi` flag; `uploadFile` through `xhr-upload.js` |
| `public/js/store.js` | `emit` isolates each subscriber; `applySnapshot` (one place for the snapshot fields, wake settings included); row times are upstream's `lastActive`/`rowTimeOf`; streamed output keeps the 32 KB search tail; `setStale` disarms the create one-shot; `session:output` has no `parsed` argument; `reset()` and the `reset` event are gone (a reconnect keeps sessions and the inventory closes what the engine lacks), so upstream's `store.on("reset")` listeners in `title.js`, `ui/{read-aloud,plugin-composition,plugin-realtime,prompt,paths,terminal,terminal-search,sidebar,desktop,history,content-dock}.js` are removed too; `content-dock.js` also flushes a waiting render failure when an existing tab is replayed; one `case "changes.open"` re-emits `changes:open` for `fork-changes-view.js` (`clideck changes`) |
| `src/prompt-coordinator.js`, `public/js/ui/prompt.js` | `clideck prompt`, which upstream removed in 2.8: both files are the fork's whole version (upstream's client cancels every plain question). Its route and CLI command are marked in `src/server.js` and `src/cli.js`; the `.pcard` styles are in `fork.css` |
| `src/fork/worker-metadata.js` | a leaf file because `persistence.js` loads it and upstream's Antigravity provider loads `persistence.js` |
| `public/css/fork.css` | the global `[hidden]` guard exempts `#pane-body > *`, where upstream parks other sessions' documents |
| `public/js/ui/paths.js` | the pending probes are cleared when the connection drops |
| `public/js/ui/{terminal,drop}.js` | renderer, stream, fit before subscribe (reports an unmeasurable pane and forgets its last size); `drop.js` is upstream's, byte for byte (v2.7.0). The tray's drop handling is in `attachments.js`: a capture-phase `drop` takes a terminal drop's files into the draft and hands upstream an empty drop (a mixed folder+file drop: only the folders, with a uri list cut to match, which works around upstream's `uris[i]` index mismatch that pasted a file's path for a folder); bubble-phase `dragenter`/`dragover` repaint upstream's veil text ("Drop to attach to…", no reject state, since the tray takes any type). Upstream's veil is untouched over the tab strip; the index bug is still upstream's for a drop that reaches `drop.js` whole |
| `src/backup.js` | side shells left out of backups and restores; `FLAG_PREFS` (incl. `clideck.changesFileTree`) |
| `public/js/ui/content-dock.js` | Files click-to-edit: `onPresent` hook (called in `presentInDock`), `dockItems`/`closeDocument` exports, the `preview` tab class and tab double-click pin, colophon wording for file-backed Markdown (`// fork`), `export { markdownShell }`; code view: `documentIndex` reads `node._readText`, `codeReadAlong`; `node._viewerTools` in the toolbar, `node._beforeClose` in `closeItem`/`reloadPreview`, the tab's unsaved dot, `repaintDock()`; reset keeps Files (per-group `pruneEntry`); tab groups: `import * as groups from "../fork-groups.js"`, `renderDock` loops groups, `newEntry()` with `activeId` accessor, `placeTab` in `presentInDock`, `visibleItem` for read-along and viewer text, per-strip toolbars and reveal, group menu rows and group-scoped close, neighbour per group in `dropLocally`, drop over several strips (`armDropStrips`/`hitDropStrip`), `#pane-tabs` reorder routed through `groups.reorder` with `escape: escapeTabDrag`; `openWorkspaceTab` honours `background` (placed on arrival), `focus: false` (shown without focusing its group: an agent's `clideck changes`) and `beforeClose`, `dropWorkspaceTab`, the side-shell and pinned-changes icons, `afterRender` |
| `src/session-agents.js` | side shells left out of `clideck agents` |
| `public/js/ui/tab-drag.js` | ~90 changed lines vs upstream: `escape` callback (24 px side/up, 8 px down on downward pulls, 24 px during horizontal reorders), vertical start for mouse/pen only (never touch), lone-tab start for mouse/pen, window-level pointer/blur + `lostpointercapture` cleanup and detached-tab `edgeScroll` guard |
| `public/js/ui/plugin-composition.js` | `registerShowTerminal` |
| `public/js/app.js` | `initFork()` only |
| `src/files.js`, `src/fork/http-routes.js`, `src/content-store.js` | code view: `saveText`/`Files.save`/`serialise` split out of `Files.mutate`; the `content-edit` route call; `ContentStore.servable()`; Files search: the `/api/files/search` dispatch to `src/fork/file-search.js`; git context: the `POST /api/files/git` dispatch to `src/fork/git-context.js` (`src/files.js` itself is untouched by both) |
| `public/js/ui/files.js` | reduced to `recoverEditor` (exported, with an inline close question) and the `el` helper; the pane, the textarea editor and every `prompt()`/`confirm()` are gone (the tree is `fork-files-dock.js`) |
| `public/js/ui/content-viewer.js` | `onOpenFailed` skips a quiet single-click open (`isQuietOpen`) |
| `tools/build-client.js`, `public/index.html`, `public/js/fork-init.js` | code view: the second (code-split) esbuild bundle into `vendor/code/`; the `fork-code-view.css` link; `initCodeView()`, `initMarkdownEdit()`, `initDocTabs()`, `initGitTabs()`. Files dock: the `#th-files` header button deleted, the `fork-files-dock.css` link, `initFilesDock()` in place of `initFiles()` |
| `public/js/ui/action-registry.js`, `public/js/fork-mobile.js`, `public/js/ui/content-renderers.js` | Changes view: `setActionFilter` hides the plugin's header action; the phone Git button finds `fork-changes/open`; `renderDiff` parses through `fork-diff-ui.js` |
| `plugins/git-diff/git.js`, `src/fork/http-routes.js`, `tools/build-client.js` | Changes view: allowlisted git environment, `--ignore-submodules=dirty`, extra exports; the `changes` route call (now also `/api/changes/repos`); `merge` as a second entry of the code-split build |
| `tools/build-client.js`, `src/static.js`, `desktop/main.cjs` | mermaid as an esbuild bundle (no `node_modules` fallback); tracked-only copy and screenshot filter; lazy xterm resolution; the desktop menu moved to `desktop/lib/menu.cjs`, load, shortcut, notification and throttle fixes |
| `tools/code-editor-entry.js` | `openView` `plain` option (no language) |
| `public/js/notify.js`, `ui/session-menu.js` | `canAlertSession()` suppresses idle sound/browser alerts (and hides Mute) for plain shells and non-agent custom commands |
| `public/js/ui/settings.js` | the "Agent previews" row (`placementSettingRow` from `fork-groups.js`); the Trim & Copy shortcut row; the recorder refuses Super off a Mac |
| `public/js/ui/hotkeys.js` | marked fork lines: Meta folds into Ctrl on a Mac only; `dispatch` guards (repeat, composition, AltGr); `inTerminal` and `firesFromTextField` (in `fork-keys.js`) in the global listener; copy via `handleCopyKey`; Shift+Enter composition guard; clear by `e.code` |
| `public/js/ui/terminal-search.js` | `mountTerminalSearch` (also used by side shells), second Ctrl+F, `e.code` match, tooltip |
| `public/js/ui/{menu,backup-restore}.js` | `menu.js` row `title`; `backup-restore.js` carries `clideck.trimCopyShortcut` and `clideck.changesFileTree` |
| `src/plugin-manager.js` | `start()` calls `migrateShortcutDefaults` (`src/fork/plugin-shortcut-migration.js`) |
| `public/js/{connection-status,pwa}.js`, `ui/{ui-version,backup-restore}.js` | `reloadApp()` (from `fork-reload.js`) in place of `location.reload()` / `assign`, so the unload prompt skips the app's own reloads |
| `plugins/{smart-dictation,supertonic}` | default shortcut `Ctrl+Alt+M` / `Ctrl+Alt+R` (manifest, client fallback, README) |
| `src/{claude-provider,claude-settings,claude-hook,custom-command,gemini-settings,providers,antigravity-provider,monitor-runner,monitors}.js` | fork.16 review fixes: restart before the first prompt reclaims the id; `prepareHook` and the provider tag; shell quoting; malformed Gemini settings; NaN schedule; status-line children |
| `src/{transcript-store,transcript-file,session-archive,agent-errors,agent-error-http,user-notifications,plugin-http,task-manager,server-lock,startup,prompt-coordinator,project-open}.js` | fork.16 review fixes: bounded and per-page transcript reads, the request guard, argument hiding (`/api/tasks/command`), lock owner ticks, v1 import removed |
| `public/js/ui/{sidebar,history,folder-picker,prompt,prompts,task-manager,plugin-host,theme-picker,app-menu,desktop,monitors,read-aloud}.js`, `public/js/{util,theme,terminal-themes,providers-ui}.js` | fork.16 client fixes: keyboard activation and dialogs, stuck menus and exports, picker keys, Task Manager arguments toggle, one-line colour and hotkey fixes |
| `desktop/{builder.cjs,lib/engine.cjs,scripts/smoke-packaged.cjs}` | desktop fixes (menu in `lib/menu.cjs`, lock holds, packaged smoke protocol) |

## Verification and packaging

Run tests with the `CLIDECK_*` variables unset and not from inside a CliDeck
terminal: a CliDeck terminal exports the live engine's address and some tests
would reach it. A scrubbed shell is
`env -u CLIDECK_URL -u CLIDECK_PORT -u CLIDECK_SESSION_ID -u CLIDECK_NEXT_SESSION_ID -u CLIDECK_HOOK_TOKEN HOME="$(mktemp -d)" <cmd>`.
With a temporary `HOME`, the browser lanes cannot find browsers installed in
`~/.cache/ms-playwright`; set `PLAYWRIGHT_BROWSERS_PATH` to that directory.

```sh
npm ci
npm run build:client
npm run check:client
npm test                     # hermetic: loads test-support/hermetic.js
npm run test:ui              # fake-DOM suites, a parallel pool of scrubbed processes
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

`npm test` is the entry point: it runs `node --require ./test-support/hermetic.js
--test`, which gives every test process a temporary `HOME` and scrubbed
environment, drops the `CLIDECK_*` variables (pointing `CLIDECK_URL` at a closed
port), pins git's config and refuses non-loopback connections. Plain `node --test <file>` is
not hermetic, and the checks in `test/fork/hermetic.test.js` fail fast without the
preload. `test-support/` also holds `wait.js` (polling) and `run-cli.js`.
`desktop/` has its own tests (`desktop/test/`, run with `node --test` inside
`desktop/`; Electron is not needed for them).

The browser lane list is the `test:browser:fork` script in `package.json`
(terminal replies and scroll, fork integration, code view, Changes view, side
shells, Markdown XSS, key bindings, CSS overrides, Files edit, Files dock, dock
scale and focus, Mermaid); `test:browser:mobile` is the restoration lane. The
lanes share `test-ui/browser-harness.mjs` (engine, browser and cleanup) and the
fake-DOM suites `test-ui/it-harness.mjs`; both wait on conditions, not fixed
pauses. The
engine-level gaps the lanes cannot cover: desktop under Electron, a real phone
(keyboard, dictation, safe areas, microphone prompts), the Supertonic model with
WebGPU, and a live reverse proxy.

Build before browser lanes: the static server prefers `dist/public`, and the
lanes test whatever it holds. Tests use temporary directories and port 0; never
point them at live data, an installed service or real hook config.
`CLIDECK_WEBKIT_EXECUTABLE` selects a WebKit binary. Emulation does not replace
a physical-phone check.

Real-model checks (credentials and a trusted cwd): `node tools/smoke-grok.js`
(needs Grok hooks);
`SMOKE_PROVIDER=codex|grok node tools/smoke-native-mobile-input.js` (Codex reads
`SMOKE_CODEX_MODEL`)
(`SMOKE_COMBINED_WRITE=1` is the negative control for the Codex Enter split).
`node smoke-shell.js` (`npm run smoke:shell`) checks plain shells.

## Deployment boundary

Deployment status belongs in the operator's runbook, not here. Keep the
installed package, its data and the provider hook configuration for rollback:
engine start rewrites an older fork's Grok hook entries and removes its
Antigravity one
(`src/fork/hook-repair.js`), so keep a copy of those hook files to roll back
with the old package. Trial a tarball on a spare port with a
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

## Fork features

**Transport.** Upstream broadcasts every session's output to every client.
Protocol `fork-v6` carries only the selected terminal: hidden tabs unsubscribe;
reconnect uses an acknowledged cursor or a bounded snapshot. Credit 128 KiB of terminal data (UTF-8 bytes; JSON escaping can make wire frames
larger, and the backlog check counts wire bytes),
replay ring 2 MiB, frames 32 KiB, scrollback 5,000 lines, snapshots at most
1,000 lines/1 MiB; dormant history loads on selection. A server-side headless
xterm owns terminal-query replies; the browser xterm registers parser handlers
that consume every query (`silenceTerminalReplies` in `terminal-shared.js`), so a
refresh cannot paste a second reply into the prompt and Shift/Ctrl+F3
(`ESC [ 1 ; n R`) is input, not a cursor report. Upstream's `Screen` stays the
readiness/menu source. Sizes are bounded to 20–500 × 5–300. The engine that
`clideck` starts refuses clients without `?protocol=fork-v6` (`requireProtocol`),
so reload tabs after deployment; a `HeadlessServer` built in code (the tests)
still accepts slot-less legacy sockets, and those branches in `transport.js` and
`server.js` exist only for upstream's tests. Terminal output is batched at 16 ms
(`OUTPUT_BATCH_MS`, upstream 100 ms) while screen parsing and provider analysis
run at most every 100 ms (`SCREEN_BATCH_MS`). The WebSocket negotiates
`permessage-deflate` for messages over 16 KiB, without context takeover.
`GET /api/health` answers `{ok, version, protocol}` (no store, no secrets): the
connection banner probes it, and a redirect, 401/403 or non-JSON reply (a proxy
whose login session expired) shows "Sign in again", a different protocol shows
"Reload". Control messages have their own 32 MiB backlog limit; terminal data
uses the 1 MiB high-water mark. xterm core
`6.1.0-beta.304`, headless `6.1.0-beta.303`, serialize `0.15.0-beta.301` and
WebGL `0.20.0-beta.300` come from one xterm commit (`c58ea36`); keep them pinned
together (stable 6.0 failed the mobile touch-drag regression). Files:
`src/fork/`, `public/js/terminal-*.js`, `public/js/connection-status.js`.

**Transport slots** (split-pane step 3; side shells use them). One socket can stream four
terminals: `main` (the selected session; the only slot an older client uses,
with exactly the old frames) plus `side1`–`side3`. Each slot has its own
subscription, cursor, snapshot, acknowledgements and credit (main 128 KiB,
side 64 KiB, so at most 320 KiB of terminal data in flight; the shared
1 MiB high-water mark counts wire bytes). Side-slot frames, acks and resync requests carry `slot`; a slot-less
message means main, so `fork-v6` is unchanged and a slot-less unsubscribe
still releases main. An unknown slot is refused (`invalid-slot`); a side slot
cannot take a session another slot holds, and main takes one back
(`slot-conflict`). Socket backpressure resynchronizes every subscribed slot;
an ACK stall only its own slot. Side slots are freed on unsubscribe, session
removal and socket close. `sessions.inventory` carries `features:["slots"]`;
the browser (`public/js/terminal-slots.js`, `subscribe(sessionId, slot,
sink)`) uses side slots only after seeing it, because an older engine would
treat a side subscribe as main. Every subscribe fits its own pane first; a pane
that cannot be measured (hidden behind a tab) subscribes with
`claimResize:false` (only on an engine that advertises slots; an older one is
claimed as before), and its first real resize claims the PTY when no other
client owns its size.

**Workers.** `clideck spawn --project … --wait` starts a dedicated worker,
returns its first answer and closes it. At most three active; workers cannot
spawn workers; `--worktree` keeps a Git worktree for review. `--command-id`
picks an enabled CLI Agents command, `--preset` a stock provider; with neither
the worker inherits the parent's launcher. A timeout stops waiting but keeps the
worker and its ask reservation and prints its ID; continue with
`clideck worker status|wait|cancel <id>` from the live parent, or `worker list`.
Pending results live in engine memory and are lost on restart. An uncollected
finished worker's answer is dropped after 30 minutes. Every worker is one-shot:
its pane closes at its first answer (with or without `--wait`) and only the
answer stays in engine memory; a worker cannot take a follow-up. `--worktree`
keeps its checkout for review after success; `worker cancel` removes it, an
uncollected result that expires removes it unless the worker succeeded and
changed something. `clideck worker worktrees` lists the rest with the reason each
could or could not be removed; `--prune` removes only the caller's own worktrees
whose worker finished, that are clean, outside every session's cwd, and whose
branch commits all sit on another ref (`--all` widens it to other parents). Each
worktree has a `<id>.json` sidecar naming its parent; ones without it are never
touched. `MAX_WORKERS` (3) is one global cap, not per parent. Asking an
existing user conversation needs `--interrupt-existing`. Files:
`src/fork/workers.js`, `src/fork/cli.js`.

**Files dock.** A column on the right of `.main` (`public/js/fork-files-dock.js`,
`public/css/fork-files-dock.css`), for the focused session; see the Unreleased
release notes for the controls. The tree starts at the session cwd (no
navigation above it; the engine user's permissions apply). Lists cap at 5,000
entries. Upload, rename, Move, delete (exact name; recursive needs a second
confirmation; no trash), new file and folder, Insert path, and download
(`GET /api/files/download`, regular files, no Range). The dock edits nothing
itself: opening a file is editing it, in a document tab. **Click model** (like
VS Code's preview tab, `public/js/fork-doc-tabs.js`): a single click selects
the file and, for a regular non-symlink file up to 5 MiB, opens it in the
session's one reusable italic preview tab; the next single click replaces it.
Double-click, Enter, a double-click on the tab, or any edit pins it (Enter and
double-click also open binaries, large files and symlinks through the existing
viewers; a symlink is keyed by its target's name, which the listing reports as
`target`). A folder click toggles it open or closed. Documents open beside the
terminal (`content.open` carries `split:true`, live only, placement only), so
the dock stays on screen. Text and code files open already editable in the code
view without taking the keyboard from the tree; Markdown opens in Preview with
Edit one click away (see "Code view and editing"). The preview choice is a
client-side intent matched when the file's `content.show` arrives (the engine
keys a document by file name); after a reload every tab is pinned. A single
click the engine refuses (a small binary) reports in the dock's status line, not
a toast. Delete asks for the exact name in the inline form and a non-empty
folder asks a second inline question; the recovery window confirms inside itself
(no `prompt()` or `confirm()`). Rename, move and delete refuse while a tab holds
unsaved text for the file or folder and close clean tabs afterwards. Saves keep
CRLF, mode and ownership, reject stale revisions and write by temp-file
replacement (see "Code view and editing"). **Rendering and refresh.** The tree is windowed: only the rows in view (plus a
30-row margin) exist as elements, at a fixed height (26 px, 44 px on a phone)
inside a sizer as tall as the whole list, so a folder of any size costs the same
to show. Row elements are keyed by path and patched in place when a listing
changes; names are set as text, tooltips are built on hover or focus, icons are
cloned from templates and one delegated handler serves click, double-click and
context menu. Measured with 4,000 entries and 40 renamed: worst frame gap about
1,400 ms (Chromium) and 520 ms (Firefox) before, 33 ms and 25 ms after
(`files-dock-scale-browser.mjs`). A symlink that resolves to a folder already
open above it (or nesting past 32 levels) stays closed with a note. Polls cover
the open folders on screen (12 per cycle); a forced refresh after an action
waits for a poll in flight and then runs, so it never shows pre-action
listings. An open phone drawer is a modal dialog (`inert` on the page behind,
focus returns to the opener on Escape); the sessions drawer is upstream's.
Files dropped on the collapsed strip are refused with a toast. The Layout
override (Auto, Phone, Desktop) is no longer a select floating in the window's
corner: on desktop it is in Settings > Appearance, and the phone header menu
keeps its select. In a window of 700 px or less with the Desktop layout forced
(no phone menu), the select returns to the corner, offset by
`--files-dock-clear` so it never covers the dock.
State is per session and in memory
(expanded folders, selection, scroll); the open state and width are in
localStorage. The header's Attach button (and the phone composer's) behaves as before the
dock, open or collapsed (D-26): images go to the image store, other files upload
into the session's working folder, and the folder selected in the tree has no
say (the dock only refreshes afterwards). Uploads started inside the dock (its
toolbar, context menu, drops on a folder) go to the dock's selected folder. Files: `src/files.js`, `public/js/fork-files-dock.js`,
`public/js/ui/files.js` (only `recoverEditor` is left), `public/js/fork-doc-tabs.js`.
Tests: `test-ui/files-dock-it.mjs`, `files-edit-it.mjs`, and the browser lanes
`files-dock-browser.mjs` and `files-edit-browser.mjs` (the phone drawer is in
`mobile-restoration-browser.mjs`).

*File search* (fork.19). A field between the toolbars and the tree
(`public/js/files-dock/search.js`); `/` or `Ctrl+F` in the tree, or
`Ctrl+Alt+P` anywhere, focuses it. Results replace the tree; Escape clears the
query and returns to the tree. Click previews, Enter or double-click pins (the
same `openFile` path as the tree), a directory result reveals itself in the
tree. The scope chip offers this view's folder (the default, so Up and Session
folder move the search too), the selected folder, the session folder, the parent
and "Choose folder…"; a folder's context menu has "Search in this folder".
`state.search` is per session, and the dock's poll pauses while a query is
active. Server: `GET /api/files/search?sessionId=&root=&q=&hidden=&all=&limit=`
in `src/fork/file-search.js` (dispatched from `src/fork/http-routes.js`, not
`src/files.js`): `requireLocal`, a known session, `root` through `pathValue()`
and realpath and a directory, `q` up to 200 characters, strict `limit`
(1–200)/`hidden`/`all`, no-store. `root` is not confined to the session folder,
like `list`. Names only, built on `src/fork/tree-walk.js` (bounded BFS, one fs
call at a time, each raced against the deadline so a hung NFS/sshfs call is
abandoned and the build ends; other mounts, read once from
`/proc/self/mountinfo`, are never entered, so an autofs trigger is not touched). An index per (root, hidden, all): 150,000 entries or 16 MiB of
path text (`truncated`), depth 24, a 20 s walk; two builds at once (a third
answers 503 `busy` with `retry`), three kept, each dropped 30 s after it
completes. A request waits up to 1.2 s and then answers `complete: false`; the
client asks again every 600 ms. `.git` is always skipped; `node_modules`,
`.terraform`, `__pycache__`, `.venv`, `venv`, `.tox`, `.mypy_cache`,
`.pytest_cache`, `.ruff_cache`, `.cache`, `.gradle`, `.next` are skipped unless
`all=1` (the answer names what was skipped, the UI offers "Include"); dot names
unless `hidden=1`. No `.gitignore`. Symlinks are listed as links and never
descended (the tree expands them); a link's `target` is its realpath's
basename. Ranking: all terms required, smart case per term, a term with `/`
matches the path; tiers exact basename, prefix, word start (camel humps
included), basename substring, path substring, basename subsequence; ties go to
the shallower, then shorter path. Measured 2026-12-10 on `~/Repos`: 11,782
entries in 64 ms with the defaults; with `hidden=1&all=1` it hits the 150,000
cap in 623 ms. Tests: `test/fork/file-search.test.js`,
`test/fork/tree-walk.test.js`, `test-ui/files-search-it.mjs`, and the
search steps in `files-dock-browser.mjs`, `files-dock-scale-browser.mjs` (typing
over 4,000 entries) and `mobile-restoration-browser.mjs` (16 px field, 44 px rows).

**Attachments and clipboard.** Attach, terminal drops and file-only pastes share
a per-session draft tray (any file type). Two uploads run and eight wait; 32
attachments per draft; 25 MiB per image, 100 MiB per other file; PNG/JPEG/WebP
shrink to 2048 px when that saves bytes. Send and Paste wait for every
attachment and the server's acceptance. Codex, Claude Code and Grok get one
bracketed paste per image, 1700 ms apart (native decoding is asynchronous).
Enter is always written separately (Codex can swallow one sent with a paste);
Escape/Ctrl-C cancels pending frames. Clipboard images go to a private 256 MiB
store with 30-day retention. A draft is stored only while it is non-empty; a draft whose session is gone is
swept after 14 days (`ORPHAN_DRAFT_MS` in `terminal-draft.js`; records without
a `savedAt` stamp get one at the first sweep), and there is no recovery list or
legacy-draft migration. A snapshot-transport session keeps a 32 KB output tail
for search. Trim & Copy defaults to `Ctrl+Alt+X` (remappable, see Shortcuts). Files:
`src/fork/session-methods.js`, `src/fork/clipboard-image*.js`,
`public/js/ui/{attachments,terminal-draft}.js`.

**Mobile and PWA.** A composer that follows the visual viewport, touch
selection, control keys, Direct mode, and touch scrolling that sends bounded SGR
wheel reports to mouse-tracking apps (Grok `--minimal` uses native scrollback).
The read-only Git workspace (`plugins/git-diff`) embeds its theme/diff CSS: run
`node tools/sync-git-styles.js` after changing those rules (`build:client`
rejects stale styles). Installable PWA with an offline page and a service-worker
update banner. Files: `public/js/{fork-mobile,mobile-*,touch-ui,pwa}.js`.

**Tab groups.** A session's pane holds 1–3 groups in one row, each with its own
strip and active tab, sized by dividers; one group is focused (accent edge).
Any tab, the agent terminal included, moves by dragging it (pointer events with
capture; a drag leaves its strip 24 px to the sides or above, or 8 px down onto
the pane: onto another strip at a position, another group's body or its outer
quarter for a new group, or a half of the tab's own pane to split it on that
side (the first 44 px under its own strip stay a reorder, never a split); a tab
pulled straight down starts a drag too; nothing moves until the drop, which is
one `moveTab`;
off on phones, narrow panes and touch, where the menu remains), by its tab menu
("Move to new group", "Move to group N", "Merge all groups"; also on a strip's
empty area) or
`Ctrl+Alt+\` (focused tab to a new group on the right; with the terminal
focused, the latest document beside it). `Ctrl+Alt+.` focuses the next group.
Tab bodies are never re-parented: `#pane-body` becomes a grid and a body only
gets a `grid-column`, so previews do not reload and xterm does not remount. The
terminal refits and takes focus on render only when its group is focused.
Read-along and `getActiveViewerText(id)` follow any visible document; Cmd+W and
the no-id snapshot follow the focused group. New content opens beside the
terminal without taking focus; a file dropped on a strip opens in that group.
An agent's live show (`reportErrors`) follows the per-browser Settings choice
"Agent previews" (`localStorage["clideck.previewPlacement"]`): `agent`
(default; one group opens a second group beside the terminal only for
`--split`), `beside` (every agent show acts as `--split`) or `tab` (always the
terminal's group; `--split` ignored). That second group is the agent's only
layout effect: never from a replay, never past one group, never when the pane
cannot show two, and it never takes focus. A covering preview re-shown with
`--split` (same name, replaced in place) moves out beside the terminal. "Agent
show" means the engine marked it `reportErrors`, which plugin payloads also
carry (`server.js` `addPluginPayload` path), so under `beside` a plugin's
content splits a one-group pane too.
Each group needs 320 px: narrower panes and the mobile UI merge groups for
display only. Layouts of two or more groups persist per browser and session in
`localStorage["clideck.groups.v1:<sessionId>"]` (tab keys are content ids,
workspace ids and `terminal`); replayed tabs return to their group, order and
active state without moving focus, for 10 s after a page load (a reconnect keeps the
store, and replayed duplicates are ignored). One
group stores nothing and renders upstream's DOM exactly. Files:
`public/js/fork-groups.js`, `public/css/fork-groups.css`; tests
`test-ui/groups-it.mjs`.

**Side shells** (split-pane step 4). A plain shell owned by an agent session
(`sideOf`), opened from the session header's shell button, the sidebar session
menu, any tab menu ("Open a side shell") or `Ctrl+Alt+``. The header button and
the session-menu row exist because a session with nothing open beside its
terminal has no tab strip; the row is a host action (`clideck-fork`) in the
`session.menu` placement, so `session-menu.js` stays upstream. Every entry
point uses the same gate: a live parent, a connection, slots, under the cap.
The engine (`src/fork/side-shells.js`) starts it in the parent's current
folder and project (refused if that folder is gone), at most four per parent;
it rides worker metadata into persistence and both `session.created`
snapshots. A side shell that closes for any reason but an engine stop (exit,
its tab, the parent exiting or being removed, the plugin API's `closeSession`)
leaves no record or transcript. At start, side shells whose parent is gone, or
that will not resume, are removed before shells resume; the rest resume with
the plain-shell rule. They are left out of `clideck agents`, name checks,
backups (both kinds, and on restore), the session archive and the plugin API's
`getSessions`; the task manager lists their processes as "Agent › Shell 1".
`clideck show` typed in one opens in the parent's tabs as a user show (its
render failures are not the agent's). No CLI or agent-guide path creates one. In the browser
(`public/js/fork-side-terminal.js`) a side shell's events are taken before the
store (`ws.js` interceptor hook), so it never gets a sidebar row or selection;
it is a client-built tab (`workspace:$core/shell:<id>`) beside the terminal
when the pane has room, else a tab. Its body is its own xterm on a transport
side slot, held while the tab is visible and released when hidden. Its keys go
only to the shell and stop at its host, so the agent's hotkeys, draft tray,
attachments, Trim & Copy and mobile composer never see them. Two things are
shared on purpose: Ctrl+F search (its own `mountTerminalSearch` bar over the
shell's scrollback) and Ctrl/Ctrl+Shift+C copy; no plugin hotkey fires there
(dictation targets the agent's draft; its chord is swallowed with a hint). Closing a
busy one asks first. A file dropped on a side shell is not attached anywhere
(a guard in `attachments.js`). An engine stop keeps its tab (`resumable` on the dormant
snapshot); an exit removes it. A dormant side shell otherwise has no tab yet
(Reopen is a later step). Client-built tabs (the Changes view) reopen into their
saved group on load through the same saved-key placement (`registerRestorer`).

**Shell resume and history.** Plain shells running when the engine stops restart
in their last folder (`/proc/<pid>/cwd`) with old output above a dimmed marker;
`resumeShellsOnStart: false` turns this off. Providers that can resume refuse to
launch without a saved native handle, Restart included, so a fresh process never
attaches to an old row (`src/resume-diagnostics.js`). Stored output is capped at
2 MiB; trimming sets `historyTruncated` and shows a header pill. A failed
history read keeps the file and buffers new output behind the saved tail, so a
transient read error (a locked or unreadable tail) never replaces history with
the output that arrived meanwhile; the next flush retries. PTYs fill missing `DISPLAY`,
`WAYLAND_DISPLAY`, `SSH_AUTH_SOCK` and related variables from
`systemctl --user show-environment` (`CLIDECK_NO_DESKTOP_ENV=1` opts out).

**Settings recovery.** A `config.json` that is malformed, fails validation, is
over 256 KiB or is not a file is never overwritten, and writes are blocked.
`clideck config recover` (`POST /api/config/recover`) archives it as
`config.json.rejected-<time>` and writes a default; the UI only shows a toast.

**Session and engine lifecycle** (`src/fork/lifecycle.js`, `lock-owner.js`,
`prompt-text.js`). A session that ignores SIGHUP gets SIGKILL for its whole
process group after a 3 s grace plus 2 s to reap; shutdown waits at most 10 s.
`server.lock` records the owner's start ticks and boot id and compares those,
not wall-clock time (the desktop launcher shares the rule; without `/proc` the
wall-clock rule remains). The engine ignores SIGHUP when no standard stream is
a terminal and saves and stops otherwise. Unhandled rejections are logged and
the engine stays up. Prompt text from a paste is stripped of terminal escapes.

**Claude launch and status line.** Fresh launches pass `--session-id` with a
CliDeck UUID, saved as the resume handle. The status line shows
`model · N% context`, or runs the user's own `statusLine` asynchronously from
user settings (`$CLAUDE_CONFIG_DIR/settings.json`; `src/claude-statusline.js`,
project-level `.claude/settings*.json` commands are ignored). `permission_prompt`
and `elicitation_dialog` notifications trigger menu detection.

**Grok.** A native provider (`src/fork/grok-{provider,hooks,context}.js`):
lifecycle hooks, transcript replies, resume, preserved launcher flags, custom
`--rules` merged once with the agent guide, `--minimal` for touch launches, and
context from Grok's own metadata. Hooks run the shared `src/codex-hook.js`
against the generic `/hooks/:id/:route` (the provider's `prepareHook()` drops
subagent and stale-conversation hooks and adds the transcript reply); there is
no Grok-specific helper, route or env var, and nothing uninstalls the hooks.
Install touches only CliDeck's entries in `hooks/clideck.json` under the Grok
config root, rejects malformed settings, and runs only for a launch that has a
hook token. `complete()` requires every event (including StopFailure,
StopCancelled and the `idle_prompt` Notification). An older fork's
`grok-hook.js` entries are rewritten (and its global Antigravity `clideck` entry
removed) at engine start by `src/fork/hook-repair.js`, only
where CliDeck's own entry already exists. The Stop helper must exit 0. Stale prompt IDs and subagent events are ignored. Set
`[ui] page_flip_on_send = false` in Grok's `config.toml` by hand.

**Code view and editing.** Previews of source files are syntax-highlighted
with CodeMirror 6 (line numbers, active line, find, an optional line-wrap
toggle remembered in `localStorage` `clideck.codeWrap`; read-only until Edit is
turned on). Files: `public/js/fork-code-view.js` (the viewer and its
fallbacks), `tools/code-editor-entry.js` (the bundle entry),
`tools/code-highlight.js` (the tag -> variable mapping and the editor theme),
`tools/code-languages.js` (language table: GFM Markdown with highlighted
fences, per-language tag patches for Go, JS/TS, Python, Rust, CSS and YAML, SQL
builtin functions, a diff warning fix; checked against the real parsers in
`test/fork/code-languages.test.js`), `tools/code-dockerfile.js` (our own
Dockerfile tokenizer), `tools/code-shell.js` (our own sh/bash tokenizer, replacing the
legacy mode), `tools/code-hcl.js` (our own HCL/Terraform tokenizer: comments,
`${}`/`%{}` interpolation with a depth cap, heredocs, block types, attribute
keys, functions, `var.`/`local.`/`module.`… roots), `tools/code-yaml.js` (YAML true/null/number colouring),
`tools/code-search-ui.js` (find-panel labels and the match counter), `public/css/fork-code-view.css` (the
`--code-*` colours for dark and light; the editor's own chrome reads the app's CSS variables, so a theme switch
repaints with no re-render). `tools/build-client.js` builds the entry as a
second, code-split esbuild bundle into `dist/public/vendor/code/` (`core.js`
plus one hashed `chunk-*.js` per language pack, fetched only when a file of
that language is shown; chunks are served `immutable`). The packages are
`devDependencies`, bundled at build, so the package carries no `node_modules`
for them, and `check:client` stays deterministic. Nothing under `public/js`
imports them, so the fake-DOM tests run without the bundle; the viewer imports
`/vendor/code/core.js` by URL, with a test seam (`__setCodeBundleLoader`).
- *Which files.* `fork-code-view.js` re-registers the core `text` viewer
  (`registerCoreViewer` replaces a kind). A name ending `.txt` or `.log`, and
  every other kind (JSON, CSV, diff), keeps its existing viewer; markdown keeps
  its rendered viewer but gains an Edit control (below), and a file opened from
  Files for editing (`item.edit`) uses the code view even for `.txt`/`.log`. Any
  other name loads the bundle and uses the code view when
  `LanguageDescription.matchFilename` knows it, so `--stdin --kind text --name
  foo.py` highlights too.
- *Language resolution* (fork.19). Every caller goes through
  `resolveLanguage(name, { path, text })` in `tools/code-languages.js` (cheap,
  synchronous; `matchLanguage(name, hints)` keeps its one-argument form, so the
  fake-DOM stubs still work). `X.j2`, `.jinja` and `.jinja2` give Jinja over the
  language of `X` (`@codemirror/lang-jinja`, pinned in `devDependencies` and
  imported dynamically) and over an inert base when `X` is unknown, never HTML;
  the label reads `Jinja (YAML)` and so on. Terraform (`tf`, `tfvars`, `hcl`,
  `tofu`; fence aliases `hcl`, `tf`, `terraform`, `tofu`); `*.tfstate` and
  `*.tfstate.backup` are JSON, `.tf.json` stays JSON. `cfg` moved from TTCN-CFG
  to "Properties files", which also takes systemd and NetworkManager names
  (`service timer socket mount target path nmconnection link network netdev
  repo`). Extensionless files under a `group_vars` or `host_vars` segment, or
  whose first line is `---`, are YAML; a first line starting `$ANSIBLE_VAULT;`
  means no language. Files passes `item.sourcePath` and the text; Changes hunks
  pass only the name and path (`highlightSnippets` has no first line).
  Re-check the three remapped stock entries when `@codemirror/language-data` is
  bumped, and bump `lang-jinja` with it.
- *Server.* `clideck show foo.py` no longer needs `--kind text`: an agent-shown
  file with an unknown extension is shown as `text` when it passes the UTF-8
  sniff `addOpenFile` already used (`sniffText` in `src/content-store.js`);
  binary content is still refused (415) and over 1 MiB too (413). An explicit
  `--kind` is never second-guessed, and the session-cwd confinement is
  unchanged.
- *Fallbacks* to the core `renderText` (exactly the old view): the bundle or a
  language chunk fails to load (offline, a 404, an engine without
  `dist/public`), no language matches, any line is over 10,000 characters, or
  the text is over 5 Mi characters (`text.length` against `LIMITS.chars` in
  `fork-code-view.js`; a file of multi-byte text is over 5 MiB in bytes).
- *Read-along and "read this tab".* CodeMirror renders only the visible lines,
  so the viewer exposes the whole text as `node._readText`; `content-dock.js`
  `documentIndex` uses it (no DOM walk), and `codeReadAlong` marks the cue with
  a CodeMirror decoration and scrolls to it instead of a DOM range.
- *Shortcuts.* `Ctrl+F` find, `Ctrl+H` find and replace (while editing),
  `Ctrl/Cmd+S` save (anywhere in the viewer or its toolbar while editing),
  `Tab` indents (editing), `Ctrl+Z` / `Ctrl+Shift+Z` undo and redo, `Esc`
  closes the find panel. The wrap toggle is remembered per browser.
- *Keys.* The editor stays `contenteditable` (read-only through
  `EditorState.readOnly`), so the global hotkey handler treats it as a text
  field (modifier chords and function keys only, never the editing chords) and
  the terminal search only acts inside the terminal; `Ctrl+F` opens the
  editor's own search.
- *Plain text.* `openView({ plain: true })` opens a file with no recognised
  language as an unhighlighted editor; it is used only for `item.edit` (files
  opened from Files), so agent-shown unknown files still use the plain view.
- *Markdown Edit and Preview.* `public/js/fork-markdown-edit.js` replaces the
  `markdown` viewer: the rendered shell plus an Edit button in the tab toolbar
  that builds the code view (`buildCode`, edit on, once, kept hidden) in the same
  tab. Preview re-renders from the editor's unsaved text; the dirty mark, undo
  history, banner, Ctrl+S and recovery stay. Ctrl+S in Preview saves a dirty
  buffer and never reaches the browser. File-backed only: `show --stdin` stays
  read-only (Edit disabled), and the server accepts `text` and `markdown`.
- *Guards.* The source read returns `links`; a hard-linked file is refused for
  editing up front and again before every save (the engine also refuses the
  write), and mixed line endings are refused the same way.
- *Editing.* Read-only unless opened from Files (it then starts editing, via
  `item.edit`) or turned on; the Edit toggle in the tab toolbar reads the
  file through `GET /api/content/<id>/source?sessionId=` and turns on
  editing (history, Tab indents, `Ctrl+S` saves, `Ctrl+F` find, `Ctrl+H`
  find and replace with Replace All). Replace is only offered while editing.
  Inline (stdin) previews, files over 1 MiB, non-UTF-8 files and files that
  mix line endings stay read-only with a note; a single line-ending style
  (CRLF included) is kept on save, as in Files. The tab shows an unsaved dot;
  closing it or the Reload button asks first, `beforeunload` warns, and a tab
  dropped any other way (an agent re-shows the file, the session ends) offers
  the text back in Files' recovery window.
- *Save route.* `src/fork/content-edit.js`: `POST /api/content/<id>/save
  {sessionId, text, revision}` plus the read above. The server takes the path
  from the content entry (never the client), refuses entries that are not
  file-backed `text` or `markdown` (stdin payloads, CSV, ...), re-resolves through
  `ContentStore.servable()` (the `getServable` confinement, throwing the reason:
  agent-shown files stay inside the session cwd, user-opened files keep their
  rules) and refuses a path that now resolves somewhere other than the file
  that was shown (a link swapped in). The write is `saveText` in
  `src/files.js`, also reached by `POST /api/files`: SHA-256 revision check
  (again before the rename), `O_NOFOLLOW`, hard-link refusal, atomic
  temp-and-rename keeping mode and owner, one mutation at a time (`Files.save`
  queues behind the other mutations), UTF-8 up to 1 MiB. Requests need a
  loopback peer, a same-origin `Origin`, no cross-site or same-site
  `Sec-Fetch-Site`, a loopback `Host` and a known session that owns the content.
- *Conflicts.* The page re-reads the revision on window or tab focus and before
  every save. A clean buffer reloads silently; a dirty one shows a
  "Reload / Keep mine" banner (Keep mine makes the next Save overwrite the
  file). A server `conflict` shows the same banner.
- *No write token (follow-up).* The save route uses the same request checks as
  `/api/files` and adds no secret. A token on file routes alone would add
  nothing, because the terminal WebSocket is itself unauthenticated: its
  upgrade check (`verifyClient`, `src/security.js`) looks only at `Origin`, and
  a request with no `Origin` passes. The real fix is authentication for the
  whole client (a credential on the WebSocket upgrade and on `/api`,
  `/content`, `/upload`, `/clipboard-image`, `/show` and the agents routes,
  with a CLI and hook credential). That is a separate change for the maintainer to
  decide on, not part of the code view.
- *Offline CSP.* Same-origin scripts only; the browser lane replays the
  `CLIDECK_OFFLINE` CSP over the page to prove nothing is blocked.

**Changes view.** `public/js/fork-changes-view.js` (the workspace tab, polling,
navigation, `show --kind diff` viewer), `public/js/fork-diff-ui.js` (patch parser,
fixed patch renderer, file cards; plain DOM, no npm imports),
`public/css/fork-changes.css`, `tools/code-merge-entry.js` (the lazy
`@codemirror/merge` entry, `vendor/code/merge.js`, a second entry of the code
view's code-split build so language chunks are shared), `src/fork/changes.js`
(routes). `@codemirror/merge` is pinned in `devDependencies` like the other
CodeMirror packages. Opened from the terminal header ("Git changes", also the
phone button); `action-registry.js` has a `setActionFilter` hook that hides the
plugin's own header action. The plugin stays installed as a fallback.
- *Routes* (the browser's routes are GET, same loopback / same-origin / Host
  checks as the code view's save route, no token): `/api/changes/info`
  (worktrees, base candidates, default scope), `/summary` (the complete file list
  with counts and a revision), `/file` (one file's two sides, or its patch, or a
  card). The browser sends only the session id, a worktree id taken from the
  server's `git worktree list`, a base name that must be one of the repository's
  own branches (resolved to a merge-base commit id), a path that must equal a
  path in the server's changed-file list for that scope, and (pinned only) two
  full hex object ids. Nothing else reaches git or the filesystem. The one
  write-shaped route, `POST /api/changes/open`, is the CLI's (below).
- *Pinned commits and ranges* (fork.20). `scope=pinned&from=<oid>&to=<oid>`, never
  in `SCOPES`: both ids must match `^[0-9a-f]{40}$|^[0-9a-f]{64}$` (same length,
  no `base`) and are re-verified with `rev-parse --verify --quiet <id>^{commit}`;
  `from` may instead be the empty tree of the repository's hash (SHA-1
  `4b825dc6…`, SHA-256 `6ef19b41…5321`), a root commit's parent. The worktree
  predicates are a positive `WORKTREE_SCOPES` set (`uncommitted`, `unstaged`,
  `branch`), so pinned never runs `git status` or reads a worktree file: both
  sides come from `cat-file` by id. In a blobless (partial) clone `--numstat` and
  rename detection need blobs that `GIT_NO_LAZY_FETCH=1` will not fetch: the list
  falls back to `--no-renames` and `countsUnknown` (a notice says so); a range
  past git's timeout (`GIT_TIMEOUT`, 15 s, formatted from it) is a 504 with a
  plain "try a smaller range" message; a `--numstat` that alone times out keeps
  the list and says counting took too long (`countsReason: 'timeout'`), not
  "partial clone".
  `from`/`to` are in every cache key (`listKey`, `run()`, `revision`, the patch
  spec); a pinned listing is reused for 5 minutes (the ids cannot change).
- *`clideck changes`* (fork.20). `POST /api/changes/open` (in `src/fork/changes.js`,
  through the existing `/api/changes/*` dispatch; any other method or route falls
  through). CLI only: `requireLocal`, then 403 `cli_only` for any request with an
  `Origin` or `Sec-Fetch-Site` header (a same-origin page passes `requireLocal`),
  415 without `Content-Type: application/json`, 413 past 4 KiB, 400 for an
  unknown key (`sessionId, cwd, repo, scope, base, commit, range, file, split`).
  The caller is `resolveLiveCaller` then `showOwner` (a side shell opens in its
  parent). The repository is `discover()` from `--repo` or the caller's cwd
  (nearest ancestor, `.git` symlink refused) under the discovery ceiling,
  registered with `rememberRepos`, then `anchor()` + the filter-driver probe
  inside `run()`. This is the only place a symbolic revision is resolved: at most
  200 characters, no leading `-`, no `:`, `^{/`, `@{`, `..` (inside one side),
  whitespace or control characters. `--range a..b` is from=a; `a...b` is
  from=`merge-base` (400 `no_merge_base` without one). `--commit` uses
  `rev-list --parents -n 1`: no parent compares with the empty tree, a merge with
  its first parent (`mergeFirstParent`). With no parent listed, `cat-file commit`
  tells a root (`(root)`) from a shallow clone's boundary, whose object still has
  a `parent` header (`(shallow clone: parent not fetched)`). `--base` must be one
  of `bases()`; `--file` is made relative to the repository root (outside it:
  400); a relative `--file` that names nothing from the CLI's folder is tried
  from the repository root (`sub/x.txt` typed in `sub/`), still confined to it,
  every filesystem call under one discovery ceiling. The answer
  broadcasts `{type:'changes.open', sessionId: owner, request}` and returns
  `{ok, delivered, sessionId, request}`; the CLI (`src/fork/cli.js`, 60 s request
  timeout; a value-taking option refuses a following `--option` as its value,
  `--opt=value` passes one) exits 1 when `delivered` is 0 (no browser
  connected). Trade-off: like `/show` and `spawn`, the caller is named by
  `CLIDECK_SESSION_ID` with no hook token (shells and side shells have none).
  `--repo` (or the cwd) is any absolute path, not confined to the session
  folder: it is accepted only if repository discovery classifies it as a
  repository (a `.git` folder or `gitdir:` file; bare repositories and a
  symlinked `.git` are refused), bounded by the discovery time ceiling, and the
  route then opens only a read-only view of it.
- *Tabs* (fork.20). `store.js` re-emits `changes.open`; `fork-changes-view.js`
  keeps the request per `${sessionId}:${kind}` (`live` | `pinned`) until that tab's
  view is built (a session switch fronts the terminal, so a background session's
  request waits for its tab to be opened; closing an unbuilt tab or clicking
  "Git changes" manually clears any stale pending request), and a mounted view
  takes it at once (`_changes.apply`). It opens with `focus: false`
  (`openWorkspaceTab` shows a `$core` workspace tab without focusing its group;
  the view does not take the keyboard). `--split` places a new `$core` workspace
  tab beside the terminal (`splitRequested` in `groups/placement.js`, which still
  honours "As a tab over the terminal" and needs room for two groups); a tab that
  already has a group stays there. The pinned tab
  (`workspace:$core/changes-pinned`) has no restorer, never polls, hides the
  repository, worktree, scope, base and refresh controls behind a pill
  (repository, label capped at 80, ids in the tooltip), maps `bad_repo` on info,
  summary and per-file loads to an expired-diff message without a dead Retry, and
  a second pinned open replaces its content. An agent's repository, scope and
  base are used for that start only: `persistPick` and the base key are never
  written for them, and the user's own next choice is remembered again. `--file`
  jumps once the view is actually visible (re-checked after refresh, on
  `ResizeObserver` layout and on window focus). The live toolbar shows the
  checked-out branch (dim, inside `repoButton` when a repository has fewer than
  two worktrees, and in `treeSelect` when it has two or more — never duplicated),
  and `revision` hashes `branch` and `head` so a clean-tree branch switch
  repaints both the toolbar and the footer.
- *List / Tree* (fork.20, `public/js/changes/tree.js`). Persisted as
  `clideck.changesFileTree` (`"1"`/`"0"`, List by default; carried by backups).
  A node keeps its sub-folders (`dirs` map) and its files (list) apart, so `D foo`
  and `A foo/bar` coexist. Folders sort before files, by name (code units);
  a chain of single-folder folders is one row (`src/fork`) keyed by its deepest
  real path, so a closed folder stays closed when a new file splits the chain.
  One display order drives the list, the sections, the first-twelve-open rule and
  `Alt+ArrowUp/Down` (the tree order of a subset is a subsequence of the full
  one, so a filtered list agrees). Rows stay flat children of `role="list"`:
  `.chg-dir-row[data-dir]` holding an `aria-expanded` button, `.chg-row[data-path]`
  naming the file only (full path in `title`); depth is `--chg-depth`, capped at
  6. Closed folders reset on a repository or scope switch; a filter shows every
  folder open (folder toggles are disabled and ignored while filtering); focus
  returns to the toggled folder's button; a file being read inside a closed
  folder marks that folder (`paintActiveRows`). 44 px rows and List/Tree buttons
  in the narrow drawer, which is clipped by `.chg-main` so a closed drawer never
  paints over a split neighbour.
- *Repositories* (fork.19). `/api/changes/repos?sessionId=&from=&fresh=` lists
  repositories as a flat list with opaque ids (`src/fork/repo-discovery.js`);
  `info`, `summary` and `file` take an optional `repo=<id>`, and without it
  behave exactly as before (the session folder's repository). Sources,
  de-duplicated by realpath: the session folder's repository, the live folder's
  (`/proc/<pid>/cwd`, else `shellCwd`), repositories below the scan root,
  siblings (only when scanning from the session folder) and the repository
  above `from`. Discovery runs no git: it reads only the type of `.git`, the
  first 4 KiB of a `.git` file (`O_NOFOLLOW`; `/worktrees/` = linked worktree,
  `/modules/` = submodule) and the first 512 bytes of HEAD (branch name, display
  only). A `.git` symlink is ignored; bare repositories are neither listed nor
  descended. Limits: depth 4, 4,000 directories, 2.5 s, 200 listed, 500
  siblings; any limit sets `partial`, except a depth cut inside a found
  repository's own tree. Cached 30 s per session, cwd and `from`; `fresh=1`
  rescans; `/repos` is never polled and shares the 6-request busy cap. Other
  mounts are never entered (the walk and the sibling pass skip mount points, and
  root symlinks check their lexical `readlink()` target against
  `/proc/self/mountinfo` before `realpath()` or `stat()` touch another mount,
  with a second check after `realpath()` for chained symlinks; any skipped mount
  also sets `partial`),
  and every filesystem call of the route, the folder check included, runs under
  one ceiling (the 2.5 s budget plus 2 s): past it the answer is `slow_disk`
  (503) and the slot is free again. A `bad_repo` recovery rescans quietly from
  the picked repository's own path (stored with the pick as `path`), not from a
  folder browsed since.
  `from` is the only free path in the API: `pathValue()`, realpath, must be a
  directory, and is only listed (`bad_from`, 400). Ids are `sha1('repo',
  realpath)` cut to 16 hex and valid only if this session's own `/repos`
  answer listed them (400 per session, oldest evicted; 64 sessions); a miss is
  `bad_repo` (400). Before git runs, `<anchor>/.git` is lstat'ed again (gone or a
  symlink: `not_a_repo`, 409). Context and `run()` cache keys include the
  anchor; the filter-driver probe, `makeGit` and the worktree `commonOf` check
  are unchanged, so a worktree id from one repository fails under another
  (`bad_worktree`). Client (`public/js/changes/repos.js`): a repository button in
  the bar opens a filterable list (popover; a full-width sheet with 44 px rows on
  a phone, bar and main `inert`); a session folder that is not a repository shows
  the list in place of the old dead end. The pick is
  `localStorage["clideck.changesRepo:<sessionId>"] = {id, from, path}`; `bad_repo`
  refetches `/repos` once and retries, then drops the pick. Measured 2026-12-10:
  `~/Repos` lists 37 (31 repositories, 6 worktrees) in about 40 ms; `~` lists 44
  in about 100 ms, partial on the depth cap.
- *Git.* Every call goes through the plugin's `makeGit` (allowlisted environment,
  `BASE_ARGS`, the folder's filter drivers switched off by name, a config the probe
  cannot read refuses the repository) with `--ignore-submodules=dirty`. Lists come
  from `status --porcelain=v2 -z`, `diff --raw -z` and `diff --numstat -z`; old
  contents from `cat-file --batch` by object id; the worktree side from `lstat` +
  `O_NOFOLLOW` after checking the parent directory still resolves inside the
  worktree. A symlink shows its target path, never what it points to. Scopes:
  Uncommitted = HEAD vs worktree, Staged = HEAD vs index, Unstaged = index vs
  worktree, Branch vs base = merge-base vs worktree; untracked files are in every
  scope except Staged. A repository with no commits compares with the empty tree.
- *Limits.* Either side over 5 MiB, or a binary file: a card, and the list and
  counts stay complete (numstat). Over 1 MiB or a line over 10,000 characters (the
  code view's `heavyReason` numbers; a test keeps them equal): git's patch in the
  fixed renderer. Line endings are compared as LF with a note. A submodule shows a
  pointer card (its new commit is not read: that would run git inside it).
- *Conflicts and floods.* A conflicted path is one row with badge `U` (git's
  letter; an untracked file is `?`): our side (stage 2, HEAD) against the worktree
  with its markers, a "Merge conflict" note, and in Staged a card saying the file
  is unmerged. Untracked files are capped at 2,000 (the plugin's number) with an
  honest "N more" notice; if `status --untracked-files=all` overflows git's output
  buffer the list falls back to one note per untracked directory, then to none, so
  the tracked changes always open. A hand-edited `.git/worktrees/*/gitdir` is
  ignored unless the worktree's common git dir is the session repository's.
- *Concurrency.* The client queues file requests three at a time and retries the
  server's `busy` (503, `retry: true`) with a short back-off; the server shares one
  listing between simultaneous requests for the same scope. A scope or worktree
  switch drops the older poll's answer.
- *Split alignment.* `@codemirror/merge` drops a height change that arrives while its
  own measure is queued, which left the two panes' spacers sized from stale heights
  (panes 13-44 px apart on some loads). `openDiff` asks the merge view to measure
  again after every height or viewport change (`MergeView.measure()` is not in the library's typings: it exists in the pinned 6.13.0, the call is guarded, and an upgrade must re-run the split-alignment browser test). Both editors are `readOnly` and
  `editable:false` (no keyboard on phones).
- *Refresh.* While the tab is visible the view polls `/summary` every 3 s; an
  unchanged `revision` repaints nothing. Only open files whose signature changed
  are refetched, updated in place (no rebuild), and marked "Updated". The scroll
  position follows the file being read through any content growth above it.
- *Keys.* `]` / `[` next / previous change, `Alt+ArrowDown` / `Alt+ArrowUp` next /
  previous file, only while focus is inside the view and never in a form field;
  nothing is registered globally (another branch reworks global hotkeys).
- *Read-only.* No stage, unstage or revert: the whole-client authentication gap
  (see "No write token" under the code view) makes diff writes a separate decision.
  Anything that can read a session's repository through these routes could already
  do so through the plugin.
- *Tests.* `test/fork/changes.test.js` (real temporary repositories: parsers,
  scopes, renames, binary, mode, untracked, symlinks, empty repo, worktree
  confinement, refused paths, hostile config, submodule; pinned and `/open`),
  `test/fork/changes-cli.test.js` (the real CLI against a real engine),
  `test-ui/changes-view-it.mjs` (fake DOM with a stand-in bundle,
  `__setMergeBundleLoader`; tree and pinned), `test-ui/changes-open-it.mjs`
  (`changes.open` through the real dock and groups),
  `test-ui/changes-view-browser.mjs` (Chromium / Firefox, desktop and phone;
  in `test:browser:fork`), `test-ui/changes-gallery.mjs` (screenshots, review only).
- *Rebase friction.* `plugins/git-diff/git.js` is upstream's: the fork changes there
  are `buildGitEnv`/`GIT_ENV_ALLOW`, `SUBMODULE_ARG` in `diffArgs`/`numstatArgs`, and
  the exports `gitPrefix`, `GIT_ENV`, `GIT_TIMEOUT`.

**Security.** One guard, `src/fork/request-guard.js` (`requireLocal`), covers
the engine's local HTTP routes (every `/api` route on a loopback bind, uploads,
content edit, changes (including `/api/changes/repos`), file search, clipboard images, `/ask`, `/show`): the peer must be loopback, any `Origin`
must be the engine's own or listed in `CLIDECK_ALLOWED_ORIGINS`, and
`Sec-Fetch-Site` must be absent (CLI, curl), `same-origin` or `none`; a missing
`Origin` passes, so the guard stops browsers and not another local process.
Refusals answer 403 `local_only`. `/content` skips only the `Sec-Fetch-Site`
rule, because its sandboxed previews load sub-resources from an opaque origin.
`handleHttp` applies the Host gate to every route first (DNS rebinding): the
Host must be loopback or an allowed origin. Hook posts need a loopback peer, no
`Origin` and the right launch token. Every response sends
`frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN`; responses with their
own CSP (`/content`, offline mode) repeat the directive. `/content` adds
`sandbox allow-scripts` for every type outside the inert allowlist (PDFs keep
`object-src 'self'` offline so the viewer works). Claude, Codex, Grok and
Antigravity hooks must carry the session's launch token (`X-Clideck-Launch`),
so hooks from an older process are ignored; Gemini, OpenCode and Pi carry none
(D-04), because a browser cannot reach the hook route. The provider tag
(`X-Clideck-Provider`) drops a hook posted by another provider's process.
`CLIDECK_ALLOWED_ORIGINS` lists a reverse proxy's exact public origins
(comma-separated); Host must still match Origin, and the list adds no
authentication. Plugin approval gates (Google, Telegram, Voice Agent) are
advisory: no confirmations, no core token (D-02). Session-folder confinement of
Files and content is a convenience, not a boundary: a hard link inside the
folder reads through, and files the Files pane creates follow the umask (D-07).
Not shipped: a script CSP (D-01). HTML previews render as `srcdoc`, which
inherits the page's policy, so a nonce and `strict-dynamic` policy blocks the
agent's own scripts; it needs previews served by URL with the bridge injected
by the server first. The WebSocket upgrade still checks only `Origin`
(`src/security.js`), and an absent `Origin` passes.

**Bind model.** The engine binds `127.0.0.1` (`--host` takes another loopback host) and the
default port is 4000. A reverse proxy in front adds the public address; the
proxy owns authentication. Behind one that redirects unauthenticated requests
(a single sign-on gateway), an expired session makes `/api/health` answer a
redirect or non-JSON page, which the client reads as "Sign in again"
(`public/js/connection-status.js`); that state is kept. Not verified against a
live proxy for this release.

## Shortcuts

One place for every binding the fork knows. `Ctrl` is Cmd on a Mac. Chords are
matched on the physical key (`e.code`), never with AltGr, and never while an
IME is composing. Source: `public/js/ui/hotkeys.js` (registry, terminal key
pipeline), `public/js/fork-keys.js` (chords, copy helper, labels).

| Binding | Action | Scope |
| --- | --- | --- |
| `Ctrl+C` | Copy the selection, then clear it; with none, `^C` | agent terminal, side shell |
| `Ctrl+Shift+C` | Copy the selection (kept); always cancelled | agent terminal, side shell |
| `Ctrl+V` | Paste, opt-in (Settings > Behavior) | agent terminal |
| `Ctrl+Shift+V` / middle-click | Browser paste | terminals |
| `Shift+Enter` | Newline (CSI-u) for Claude Code and Antigravity | agent terminal |
| `Ctrl+Shift+K` (`Cmd+K` on a Mac) | Clear scrollback | agent terminal |
| `Ctrl+K` | Passed to the shell as `^K` | agent terminal |
| `Ctrl+F` | Search scrollback; a second press in the field closes it and sends `^F` | agent terminal, side shell (own bar) |
| `Enter` / `Shift+Enter` / `Esc` | Next / previous match / close, in the search field | search bar |
| `Ctrl+Alt+X` | Trim & Copy the terminal selection; remappable, default only | page, agent terminal |
| `Ctrl+Alt+M` | Dictation toggle (plugin setting, default only); types into the agent terminal's draft | page, code editor, composer, search field, agent terminal; swallowed with a hint in side shells |
| `Ctrl+Alt+R` | Read selection aloud (plugin setting, default only) | page, code editor, composer, search field, agent terminal |
| any plugin shortcut | Plugin action (e.g. emoji picker, unset by default) | page, text fields (modifier chords and function keys only), agent terminal |
| `Ctrl+Alt+E` | Show or hide the Files dock; focuses its tree when it opens | page, text fields, agent terminal (not side shells) |
| `Ctrl+Alt+P` | Open the Files dock and focus its search field (`FIXED_CHORDS.fileSearch`) | page, text fields, agent terminal (not side shells) |
| `/`, `Ctrl+F` | Focus the Files search field | Files tree |
| `Ctrl+Alt+\` | Move the focused tab to a new group | whole window |
| `Ctrl+Alt+.` | Focus the next group | whole window |
| ``Ctrl+Alt+` `` | Open a side shell | whole window |
| `//`, `@@` (double tap) | Prompt / agent-mention picker | agent terminal |
| `Ctrl+S`, `Ctrl+H`, `Ctrl+F`, `Ctrl+Z`... | The code editor's own keys | code editor |
| `Ctrl+Enter` | Save a prompt | prompt editor |
| Middle-click on a tab | Close the tab | document, group, side shell and app tabs |
| `Alt` + drag | Select text under a mouse-tracking program | agent terminal, side shell |
| Right-click / `Shift`+right-click | CliDeck menu / the browser's | terminals |
| `Ctrl+W` | Browser-reserved; the page asks before unloading while a session is live (not for the app's own reloads) | whole window |

Remapping: plugin shortcuts in the plugin's settings; Trim & Copy in Settings >
Behavior (`clideck.trimCopyShortcut`; absent means the default, empty means
unbound). The recorder accepts a modifier chord or an F1-F24 key, refuses Super
on Linux and chords another binding holds. The Electron shell has its own
accelerators (`desktop/lib/menu.cjs`; off macOS only Settings and next/previous
session keep one) and is not covered here.

From a text field only a chord with Ctrl, Alt or Meta, or a function key,
fires a registered hotkey; Ctrl+A/C/V/X/Z/Y/S/F/H/G/D (plus Shift) are never
taken from a field.

Tests: `test-ui/key-bindings-it.mjs`, `trim-copy-setting-it.mjs`,
`side-shells-it.mjs`, `test/fork/key-defaults.test.js`, and the browser lane
`test-ui/key-bindings-browser.mjs` (in `test:browser:fork`).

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
  preload instead; `fork()` with a foreign `execPath` is refused and
  `NODE_OPTIONS` is stripped. A call site exempts a child with the private
  `NETWORK_EXEMPT` symbol exported by `src/network-guard.js` (closing forged
  `Symbol.for` lookups, though modules able to `require` `network-guard.js`
  can still read it): the smart-dictation speech server (loopback) and the
  desktop folder hand-off.
- **Monitors** run without network unless `CLIDECK_OFFLINE_ALLOW_MONITORS` is
  `1`, `true`, `on` or `yes`; any other value, set or not, keeps them offline.
- **Browser:** pages, plugin assets and previews get a `Content-Security-Policy`
  limiting connections, scripts, images and frames to the engine's origin. The
  browser enforces it; previews that load a CDN stop working.
- **DNS prefetch** is a known limit: a Content-Security-Policy does not stop
  the browser resolving a hostname named in a `dns-prefetch` hint, so a preview
  could leak a lookup. Not mitigated; the engine's own DNS stays refused.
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
  and a new ESC starts a new sequence. Kitty graphics probes get no reply from the browser.
- **Faint placeholder:** Claude draws `Try "…"` faint in an empty prompt. The
  screen tracks SGR faint (`linesWithoutFaint()`); Claude's prompt checks use
  that view, busy markers the full screen. Other providers ignore it.

Known, unchanged: an untrusted folder shows Claude's trust dialog in the
terminal; built-in commands such as `/context` send no hooks, so the turn stays
open until `idle_prompt` about 60 s later; the screen ignores alternate screen,
scroll regions and insert/delete-line.

## Antigravity resume

Since 2.10 `src/antigravity-provider.js` is upstream's: each launch gets its own
directory with the guide and hooks (`--add-dir`) and a status line (`--settings`),
and `src/antigravity-hook.js` posts them with the launch token. The fork adds two
checks: a conversation id must match `[A-Za-z0-9-]{8,128}` before it is saved, and
a launcher that picks its own conversation (`-c`, `-r`, `--continue`,
`--conversation`, `--resume`) keeps it. The handle stays optional in
`resume-diagnostics.js`: without one, agy starts fresh.

Up to fork.20 the fork used one global hook, the `clideck` key in
`~/.gemini/config/hooks.json`. Engine start removes that key
(`src/fork/antigravity-hooks.js`), only when it is the entry CliDeck wrote;
fork.20 writes it again at its next Antigravity launch, so a rollback needs nothing.

Known limits: an `agy` started inside an Antigravity session inherits its
session ID and token.

Fork-only files added with 2.7.0-fork.12: `src/fork/antigravity-hooks.js`.

Fork-only files added with 2.7.0-fork.11 (no upstream conflicts, but they follow
`content-dock.js`, the stream protocol and session events):
`public/js/fork-groups.js`, `public/js/groups/{model,placement,storage,drag,divider}.js`,
`public/css/fork-groups.css`, `public/js/terminal-channel.js`,
`public/js/terminal-shared.js`, `public/js/terminal-slots.js`,
`public/js/fork-side-terminal.js`, `src/fork/side-shells.js`, `src/fork/shells.js`;
fork files extended: `src/fork/session-stream.js`, `src/fork/transport.js`,
`src/fork/http-routes.js`, `src/fork/workers.js`, `public/js/terminal-stream.js`,
`public/js/ui/files.js`, `public/js/fork-init.js`.

A few lines each: the remaining `src/` and `public/js/` files in the diffstat,
`bin/clideck.js`, `public/index.html`, `plugins/git-diff/public/index.html`,
`plugins/smart-dictation/speech-runtime.js`,
`desktop/test/desktop.test.cjs` (fork protocol), and upstream tests adjusted to
fork behaviour (`drop-it`, `paste-it`, `user-activity-it`, `ws-scheme-it`).

## Releases

### 2.10.0-fork.21

- **Upstream 2.8 to 2.10.** Provider install from New Session, Project Pulse, per-session settings and models, saved prompts, automatic clears (off by default), Restart/Clear all active, late ask replies, conversation history in backups, and native Antigravity support with context usage.
- **`clideck prompt` stays**, although upstream removed it.
- **Antigravity.** Upstream's per-launch hooks replace the fork's global hook, which engine start removes. See "Antigravity resume".
- **`clideck show`** now opens files outside the session folder as a copy (upstream). The fork's text fallback for unknown extensions works for those too.
- **Monitors** retry a failed check five times, a minute apart, before the creator hears about it (upstream), with a one-line notice; `clideck errors` has the details.
- **Resume.** A session cleared or switched to another agent and never used starts fresh, as upstream does; every other resume keeps the fork's checks. Claude still claims its unwritten conversation id again.
- Not carried over: Grok sessions have no automatic clear or "Clear all", because the engine knows no reset command for Grok.

### 2.7.0-fork.20

- **Changes view: List / Tree.** A toggle in the file sidebar shows the changed files as a folder tree (compacted single-folder chains, folders first, a file count per folder, keyboard-operable folder buttons). The tree order is the order of the sections and of `Alt+ArrowUp/Down`. Remembered as `clideck.changesFileTree`, carried by backups.
- **Pinned commits and ranges.** `scope=pinned&from=&to=` diffs two commit ids without touching the worktree, in its own "Pinned changes" tab that never polls. An agent's open (live or pinned) never overwrites the saved repository pick or base; the user's own Mode / Wrap / List-Tree toggles still save their browser preferences in either tab, and the tab group layout persists as for any tab. Partial clones get a no-rename, no-count fallback; a range past the git timeout says so, and counts that time out are not blamed on a partial clone. A shallow clone's boundary commit is labelled as such, not `(root)`. A pinned tab whose repository id has expired (engine restart) says to run `clideck changes` again.
- **`clideck changes`.** `clideck changes [--scope <scope> | --base <ref> | --commit <rev> | --range <a>..<b>] [--repo <path>] [--file <path>] [--split]` opens the live or pinned Changes tab in the caller's session (a side shell's parent) through the CLI-only `POST /api/changes/open`, without taking the keyboard from the terminal; it fails when no browser is connected. The agent guide tells agents to use it instead of piping `git diff` into `clideck show` (portable base 5,944 bytes).
- **Git branch and worktree context across the UI.** Hang-isolated `POST /api/files/git` (`src/fork/git-context.js`, one sequential call at a time under a 250 ms ceiling, mount-safe ancestor climb and child probing, cross-mount `gitdir:` guard, one run per session) powers: a 22 px sticky context strip in the Files dock tracking the first visible row across expanded repos (reserved height, click-to-reveal) plus quiet repo-root row markers (kept out of `list` signatures; collapsed to a glyph below 240 px); open file tab context (`public/js/fork-git-tabs.js`) in code-view `cv-meta`, tab tooltips and tab context menus keyed on `sourcePath` and refreshed on focus/visibility/status; and the checked-out branch in the Changes toolbar (`repoButton` for single-worktree repos, `treeSelect` for multi-worktree repos) with `branch`/`head` hashed into `revision` so clean-tree branch switches repaint immediately.
- **Fixes on the way.** The narrow-layout rule that hid the scope buttons also hid any other segmented control; a narrow Changes view's closed file drawer painted over whatever sat to its left (a split group, the sidebar).
- Deferred to fork.21: `clideck show --kind diff` through the pinned machinery (`buildDiffKind` is unchanged).
- New fork-only files: `src/fork/git-context.js`, `public/js/changes/tree.js`, `public/js/files-dock/git.js`, `public/js/fork-git-tabs.js`, `test/fork/{changes-cli,git-context}.test.js`, `test-ui/{changes-open-it,files-git-context-it}.mjs`, `test-ui/files-dock-git-browser.mjs`.

### 2.7.0-fork.19

- **Changes view: move between repositories.** A repository picker lists the session's repository, the one the session is working in now, repositories and worktrees below the session folder (including `.claude/worktrees`), submodules and siblings, with a filter, Browse… (scan from another folder) and Rescan. A session folder that is not a repository shows the picker instead of a dead end; the pick is remembered per session. The browser still never names a folder git runs in: `/repos` is the only route that takes a path, and it runs no git. Also fixes the Retry after a failed first load, which did nothing.
- **Terraform and Ansible highlighting.** Our own HCL tokenizer for `.tf`, `.tfvars`, `.hcl`, `.tofu`; `.tfstate` as JSON; Jinja templates (`*.j2`) highlight over their inner language instead of HTML; `ansible.cfg` and systemd/NetworkManager units read as INI; `group_vars`/`host_vars` and `---` files as YAML. Behaviour change: `.cfg` is INI, no longer TTCN-CFG.
- **Files dock: file search.** Ranked name search with a movable scope, `/`, `Ctrl+F` and `Ctrl+Alt+P`, skip list with "Include", partial answers while the index builds.
- **Shared bounded walker** `src/fork/tree-walk.js` for both.
- New fork-only files: `src/fork/{tree-walk,repo-discovery,file-search}.js`, `public/js/changes/repos.js`, `public/js/files-dock/search.js`, `tools/code-hcl.js`, `test/fork/{tree-walk,file-search}.test.js`, `test-ui/files-search-it.mjs`.

### 2.7.0-fork.18

Maintainability cleanup pass focused on keeping upstream rebase hunks small and decomposing the largest fork modules, plus one narrow-viewport bugfix:

- **Phone desktop-mode return control:** `layout-select-crowded` now hides the floating Layout select only when an open Files dock crowds it; with the dock collapsed, a phone switched into explicit desktop mode keeps its return control (fixes Firefox `mobile-restoration-browser.mjs`).
- **`src/server.js` seam reduction:** moved the per-request HTTP/Host/loopback gate and hook peer/provider/token checks into `src/fork/request-guard.js` (`guardHttpRequest`, `guardHookPeer`, `verifyHookCaller`, `tokensMatch`), `detachedFromTerminal` and SIGHUP/crash wiring into `src/fork/lifecycle.js` (`installForkSignalHandlers`), and clipboard-image handler wiring into `src/fork/clipboard-image-http.js` (`attachClipboardImages`), removing ~50 inline fork lines from `src/server.js`.
- **Shared browser fork helpers (`public/js/fork-util.js`):** consolidated duplicated `localStorage` wrappers, memoized lazy bundle loading, structured JSON fetch, and SVG icon markup used across the fork UI modules.
- **Changes view decomposition (`public/js/changes/{chrome,navigation}.js`):** split the 507-line `buildChanges()` function into DOM/presentation helpers (`chrome.js`), scroll-anchor/hunk/file navigation (`navigation.js`), and the coordinator (`public/js/fork-changes-view.js`).
- **Files dock decomposition (`public/js/files-dock/{icons,forms,tree}.js`):** split `public/js/fork-files-dock.js` (969 lines) into icon/format/path utilities, inline forms and context menu, virtualised tree rendering and keyboard navigation, and the coordinator.
- **Code view and stream cleanup:** broke out disk-read, conflict/gone banner, and toolbar helpers from `attachEditing()` in `public/js/fork-code-view.js`, and hoisted stateless slot/socket/credit helpers out of `createSessionStream()` in `src/fork/session-stream.js`.

### 2.7.0-fork.17

A small follow-up to fork.16: the Files dock can leave the session's working folder.

- Files dock: navigate above the session's working folder. An Up button in the dock header (Alt+ArrowUp, or Backspace in the tree) moves
  the dock's root to its parent, keeping the folder you came from open and selected; a Session folder button
  returns. The root is kept per session in memory and a reload starts back at the working folder. Header Attach
  still uploads to the working folder.

### 2.7.0-fork.16

The Files dock, a security and robustness pass over the engine, transport and
plugins from a full review of the fork, a leaner production install, and a
test suite that no longer touches a live engine. Expect these behaviour
changes:

- **Files moved into a collapsible right sidebar** (`Ctrl+Alt+E`). The header
  Files icon is gone. On a window under 1100 px a dock saved as open shows as
  the strip until you open it.
- **The Layout select hides when it has no room**; Layout is always available
  in Settings > Appearance.
- **SIGHUP:** with no terminal on any standard stream (`nohup clideck &`,
  `clideck > log &`, a service) the engine ignores SIGHUP and keeps running;
  with a terminal, a hangup still saves and stops.
- **Removed:** the `parity/` directory, the provider smoke scripts, the
  chat-apps prototype and `store.reset()`. Mermaid and xterm are now
  devDependencies bundled at build time; a production install has 6 dependency
  packages.
- **Security:** every response refuses framing, one request guard covers the
  local routes, `/content` active files are sandboxed, and the Supertonic
  runtime and models are pinned by hash.

Files dock (`feat/files-dock`).

- A collapsible explorer docked on the right for the focused session: a tree
  (folders expand in place and load lazily) with the click model of fork.15,
  a toolbar and right-click menu (new, upload, refresh, download, insert path,
  rename, move, delete), and keyboard navigation (`role="tree"`).
  `Ctrl+Alt+E` toggles it from text fields and the agent terminal, and takes
  `ESC Ctrl+E` from the agent terminal; a side shell still gets the key.
- Collapsed it is a 34 px strip; width is dragged or set with arrow keys
  (200 px to the smaller of 560 px and half the window) and persists per
  browser. It starts collapsed on windows under 1100 px when nothing is saved,
  and a dock saved as open shows as the strip there without overwriting the
  saved choice. On a phone layout it is a drawer from the right, opened from
  the header's action menu or the shortcut.
- The engine has no file watcher, so an open, visible dock re-lists its
  expanded folders every 3 s, backing off to 15 s while nothing changes.
  Nothing is polled while collapsed, closed or hidden.
- On a 1500 px window an open dock lets two tab groups fit where three did;
  collapse it to get the width back.
- Header **Attach** always uploads into the session's working folder (images
  go to the image store), whether the dock is open or collapsed; only the
  dock's own upload actions use the selected folder.
- The unsaved-text guard covers every session, and Save on a vanished file
  offers Recreate or Download. The recovery window traps Tab and returns focus.
  Focus stays in the dock when the tab strip redraws.

Server and HTTP (`cleanup/server-http-hardening`).

- **Security: framing.** Every response sends `frame-ancestors 'self'` and
  `X-Frame-Options: SAMEORIGIN`, so another origin cannot frame the app.
- **Security: one request guard** (`src/fork/request-guard.js`) for the local
  routes: loopback peer, any `Origin` the engine's own or an allowed proxy
  origin, and `Sec-Fetch-Site` absent, `same-origin` or `none`. Refusals answer
  `local_only`. The Host gate is server-wide. A new test table sends five
  hostile request shapes to every route (41 routes).
- **Security: `/content`** sends `sandbox allow-scripts` for every type
  outside a small inert allowlist; hook posts must not carry an `Origin`.
- Offline CSP adds `base-uri`, `object-src` and `webrtc 'block'`;
  `CLIDECK_OFFLINE_ALLOW_MONITORS` needs an explicit true value. The legacy GET
  session-backup route is gone (POST only).
- Saves write through one `open('wx')` descriptor before the atomic rename.
  Uploads answer 413 with the real limit and drain a failed body; static and
  content streams use `pipeline`. Files-created files follow the umask.
- Script CSP (D-01) is not shipped: HTML previews render as `srcdoc`, which
  inherits the parent's policy. It needs previews served by URL first.
- Session-folder confinement is a convenience, not a boundary (a hard link
  reads through).

Engine, CLI and providers (`cleanup/workers-cli-providers`).

- **SIGHUP** as above. Node resets an inherited ignored SIGHUP at startup, so
  the engine decides from the standard streams, not the signal mask.
- **Hooks.** CliDeck repairs the Grok hooks file and the Antigravity `clideck`
  entry it wrote itself (fork.15 and earlier) at engine start; nothing is
  created and other entries are untouched. Grok now uses the generic hook
  route and `src/codex-hook.js`; hooks name their provider after the route and
  the server drops a hook whose provider differs from the session's, so a
  nested `grok` cannot drive its parent. Gemini, OpenCode and Pi hooks carry no
  launch token by decision (D-04): browsers are stopped by the Origin and
  loopback checks.
- **Workers** are one-shot (the guide and docs now say so); `spawn --wait`
  reports the worktree. Cancel always removes a `--worktree` checkout; an
  expired uncollected result keeps it only if the worker succeeded and changed
  something. `clideck worker worktrees` lists them and `--prune` removes only
  what is provably safe. `ask --session` and `--message` (never documented)
  are removed; a caller's bare name stays in its own project.
- **Config store.** Recovering an unreadable `config.json` copies (or links)
  it to `config.json.rejected-<time>` before replacing it, never renames it
  away, and raises a notice naming the kept copy. A symlinked config is kept
  (saving writes beside the link's target, so a link into a read-only folder
  can no longer be saved); the file is synced before rename.
- **Server lock** compares the owner's start ticks and boot id, so a clock
  step no longer makes a live engine's lock look stale (desktop launcher too).
- A Claude session restarted before its first prompt reclaims its id. Hook and
  monitor fixes: shell quoting, malformed Gemini settings, status-line
  children, a NaN schedule.
- **Task Manager** shows each process as its program and an argument count; the
  full line appears only when its "..." button is pressed.
- **v1 is gone** (D-15): no v1 import or hook cleanup; a start on a fresh
  default data directory prints a notice when `~/.clideck` holds v1 data
  (`UPGRADING.md` says how to migrate). The registry check remains as an
  "upstream released X" notice; upstream bug and issue links are removed.
- Transcript reads no longer rescan the whole buffer per page, and a partial
  line is not joined page by page. Shutdown flushes before its bounded wait,
  and an unreadable history tail is kept and retried.

Client, terminal and transport (`cleanup/client-terminal-transport`,
`cleanup/client-ui-fixes`).

- **Ctrl+C copy** in the main terminal falls back to `execCommand` on plain
  HTTP; the selection clears only after a copy works, and a failed copy shows
  a toast and keeps the selection.
- Resync back-off now reaches its ceiling, a completed sync cancels a waiting
  retry, and a session switch cancels a pending resync retry and touch flick.
- **Drafts** are stored only when non-empty; the orphan-draft sweep waits 14
  days (fork.15 records are stamped at the first sweep and kept). The legacy
  draft migration and the recovery list are gone. `store.reset()` and its 17
  listeners are removed; the dock survives a reconnect.
- Terminal-query replies are consumed by xterm's own parser handlers (the
  hand-written reply filter is gone); one terminal attachment on the
  phone layout, Enter as a line break there. A dropped folder pastes its path
  again (upstream behaviour) and files go to the attachment tray; a stray
  dropped file no longer leaves CliDeck. `public/js/ui/drop.js` is upstream's.
- **Layout** override moved to Settings > Appearance (Auto/Phone/Desktop) and
  stays in the phone header menu. The chosen layout also drives Grok's minimal
  mode and terminal auto-focus.
- Keyboard and dialog access: roving tab stops on the dock strips, keyboard
  activation on sidebar rows, group headers and agent options, and real
  dialogs (focus trap and return) for Settings, Prompts, the theme picker and
  the folder picker. Escape in a picker over Settings closes only the picker.
- Backups keep the Trim & Copy shortcut. The Changes list shrinks only the
  directory part of a deep path; its file requests reuse the summary's listing
  and its change signature includes ctime. Markdown, JSON, chart and theme
  colour fixes; export, menu and prompt-toast stuck states settled.

Code view.

- Shell tokenizer: heredoc tags with dashes, `<<\EOF`, `<(cmd)` and `arr[i]=x`.
  Status notes: no stuck "Saving" behind the conflict banner, no "Saved" over
  text typed during a save.

Plugins (`cleanup/plugins-supply-chain`).

- **Security: Supertonic** loads onnxruntime-web 1.22.0 from the plugin (vendored
  with recorded hashes, never a CDN) and checks every model file against a
  pinned SHA-256 before and after caching. Model load memory dropped from about
  1 GB transient to about two copies. Text normalizer fixes (12 AM/PM, "may",
  "march", spaced "m").
- **Dictation.** The listener check fails closed before the key is sent; the
  speech binary gets a minimal environment; downloads have exact sizes, an idle
  timeout and resume from a kept `.part` file; a stray 200 or a 416 on resume
  can no longer corrupt a partial file; the runtime archive and model are pinned
  by hash and a size+mtime marker skips re-hashing. Linux archives now unpack
  to the path the binary is looked up at (it was never found before). A
  microphone lost mid-dictation keeps the draft.
- **Plugin host:** failed or edited plugins retry on refresh, command timeouts
  are validated, state writes reach disk before memory changes, `assetPath` is
  safe and `readJson` is bounded.
- **Google** is read-only by default for new sign-ins and uses only the pinned
  `gog` v0.48.0 (a `gog` on PATH is ignored; a custom one is refused if the
  version differs). **Telegram:** no no-op topic rename on first Phone on;
  Auto away works on Linux. **Voice Agent** uses the root `ws`; finished calls
  leave live state so history can prune them, and
  `voice-agent/stop <id> --acknowledge` clears an uncertain call with no
  provider id. `CLIDECK_SUPERTONIC_CLAIM_MS` shortens the claim window.
- The Google, Telegram and Voice Agent READMEs say the approval gates are
  advisory (no confirmations, no core token); Voice Agent discloses that
  session text goes to OpenAI and that keys and transcripts are stored in
  plain text. The chat-apps (WhatsApp) prototype is deleted.

Build, desktop and repository (`cleanup/build-and-repo-pruning`).

- **Mermaid is built through esbuild**, so the lockfile's DOMPurify (3.5.1) is
  the one browsers run (fixes the fork.14 known issue). There is no
  `node_modules` fallback: without `npm run build:client`, `/vendor/mermaid.js`
  is a 404 and diagrams show their source. `mermaid`, `@xterm/xterm`,
  `@xterm/addon-webgl` and `@xterm/addon-unicode11` are devDependencies; a
  production install has 6 dependency packages (121 before; `@xterm/xterm`
  still arrives as a peer of `@xterm/addon-serialize`) and
  `npm audit --omit=dev` is clean. `style-mod` is declared.
- The build copies git-tracked files under `public/` only and skips the README
  screenshots; `check:client` builds under `dist/` (`CLIDECK_CHECK_TMP`
  overrides). Mermaid keeps its third-party licence banners.
- **Removed (D-13):** `parity/`, the provider smokes and
  `smoke-codex-hook-trust.js`; `smoke-shell.js` stays.
- **Desktop** (not run under Electron here): off macOS the menu
  (`desktop/lib/menu.cjs`) registers no Ctrl chord a terminal needs; window loads
  are caught; notifications are held until closed (newest 50); Electron fuses
  turn off `runAsNode`, `NODE_OPTIONS` and `--inspect`; a lock whose engine
  answers is held whatever the clock says.

Tests.

- The keep-list cut (D-12) went from 1,041 to 848 node tests and from 106 to 37
  UI suites. `npm test` is hermetic through a preload (`test-support/`); plain
  `node --test` is not. A new table sends hostile-Origin requests to every
  route.
- The UI harness is shared, scrubbed and parallel (`test:ui` 36 s to 9 s), and
  waits on conditions instead of sleeps. The `fork-integration` flake had two
  causes (the welcome tour covering Send, and Chromium's emulated zoom after a
  phone-to-desktop resize); it passed 20 of 20 under load, and its headline
  check now fails when a terminal reply leaks.

### 2.7.0-fork.15

The Changes view, click-to-edit in Files, the keyboard rework, and the first
cleanup wave from a full review of the fork. Upgrade when convenient. Expect
these behaviour changes: Trim & Copy, dictation and read-aloud default to
Ctrl+Alt chords (see below), Ctrl+W asks before closing the tab while
sessions are live, and a single click in Files opens the file.

Files (`feat/files-edit`).

- **Click to edit.** A single click on a file opens it in one reusable preview
  tab (italic title) that the next click replaces; a double-click, Enter or
  any edit pins it. Text and code open in the editable code view; Markdown
  opens rendered, with Edit / Preview in the same tab (unsaved text, undo and
  the dirty mark survive the toggle, and Ctrl+S saves from either). A single
  click previews only a regular, non-symlink file up to 5 MiB; anything else
  just selects. Documents open beside Files (`content.open` `split`).
- **The textarea editor is gone** (review decision D-19). The recovery window
  stays. Delete asks inline for the exact name; `prompt()` and `confirm()` are
  no longer used in Files. Rename, move and delete refuse while a tab holds
  unsaved text for that file. Hard-linked files and mixed line endings are
  refused before editing starts, and again before each save.

Engine lifecycle and transport (`cleanup/server-lifecycle`).

- Stuck sessions escalate to SIGKILL of the whole process group, and shutdown
  is bounded. Crash handlers log unhandled rejections and keep the engine up:
  it hosts live sessions.
- **Security: resume handles.** A handle that starts with `-` or holds control
  characters is refused at capture, launch, resume and backup restore, so a
  captured handle can no longer become a CLI option.
- A `server.lock` whose pid was reused is treated as stale (engine and desktop
  launcher). Autosave writes only changed history. Transcript reads are
  bounded. Resume-handle scans cover the whole output (chunk plus overlap).
- Large control messages have their own backlog limit and no longer close the
  socket; a client that could not measure its pane no longer sets the PTY
  size. The unused
  `session.subscribed` message is no longer sent.
- Prompt text from a paste is stripped of terminal escapes, so a pasted
  `ESC[201~` cannot end bracketed paste early.
- `test/fork/pack.test.js` packs the package and starts the engine from the
  tarball, so a server require of a file the package does not ship fails the
  suite.

Code view (`cleanup/codeview-and-tokenizers`).

- Shell and Dockerfile highlighting fixes (assignments, `+=` arrays,
  indented and continued instructions), with nesting and lookahead bounded so a
  hostile file cannot exhaust memory or stall on a long line.
- Lifecycle fixes: dirty baseline after save, late awaits after close, wrap,
  focus and reload; the find counter no longer rescans on scroll.
- `@codemirror/lang-sql` is declared; unused `lang-go`, `lang-javascript` and
  `@lezer/common` are dropped.

CSS (`cleanup/css-fork-overrides`).

- `public/css/app.css` is byte-identical to upstream again. Every fork style
  fix lives in `public/css/fork.css`, loaded last.
- Fixes: menu, picker and toast stacking; `--faint` text readable (4.5:1);
  solid danger fills; keyboard reveal for hover-only controls; reduced motion;
  engine and update banners no longer overlap (a body class set from the
  engine banner, not `:has()`, which stalled Firefox on large DOM changes).

Changes view (`feat/changes-view`).

- **Changes view.** A read-only git view per session replaces the Git Changes
  plugin's header button: every changed file with status, +/- counts and
  staged / unstaged / untracked markers, highlighted unified or side-by-side
  diffs, scopes Uncommitted / Staged / Unstaged / Branch vs base (the default
  for `spawn --worktree` workers), live refresh, hunk and file navigation. See
  "Changes view".
- **`clideck show --kind diff`** draws per-file sections with highlighting; a
  removed `-- comment` line is no longer dropped and binary, rename, mode and
  `\ No newline` lines no longer shift the numbers.
- **Security: the Git Changes plugin's git environment is an allowlist**
  (previously the service environment minus six variables), and git no longer
  runs inside submodules (`--ignore-submodules=dirty`), whose filter drivers the
  folder probe never read. Ships on its own in the first commit of the branch.

Keyboard and mouse handling (`fix/key-bindings`). All of it stays in the fork;
no upstream PRs. The binding table is in "Fork features" > Shortcuts.

- **Ctrl+Shift+C copies** the terminal selection (main terminal and side
  shells) and cancels the key; the browser's default was the DevTools picker.
  It keeps the selection. **Ctrl+C** with a selection copies and now clears it,
  so a second Ctrl+C sends `^C` (the side shell already did this).
- **Hotkey dispatcher.** A held key no longer re-fires (it is swallowed, so a
  held F5 cannot reload); IME composition (`isComposing`, keyCode 229) and
  AltGr are ignored; Meta counts as Ctrl on a Mac only (on Linux Super+Q no
  longer triggers a "Ctrl+Q" binding). Shift+Enter and Ctrl+C-copy have the
  same composition guard. Ctrl+Shift+K and Ctrl+F match the physical key.
- **Hotkeys fire from text fields.** The code editor, the mobile composer and
  the search bar no longer swallow registered hotkeys, so dictation works
  everywhere. Only a chord with Ctrl, Alt or Meta, or a function key, fires
  from a field; plain typing keys never do, and neither do the editing chords
  Ctrl+A/C/V/X/Z/Y/S/F/H/G/D. The shortcut recorder stays exempt.
- **Side shells** gain Ctrl+F search over their own scrollback and
  `mouseEventsRequireAlt`, like the main terminal. They do **not** get the
  dictation key. Dictation commits into the agent session's draft and its
  listening composer is anchored to the agent terminal (`plugin-composition.js`,
  `terminal-draft.js`, the plugin host's active-session call), so routing it into
  a shell needs a second composer surface and several upstream files. Rather
  than let the text land in the wrong place, no plugin hotkey fires from a
  side shell (nor from its search field). The dictation chord is swallowed
  there, not sent to the shell, with a short toast ("Dictation works in the
  agent terminal."); every other key goes to the shell. Dictate from the
  agent terminal or the code editor.
- **Ctrl+F** still opens search, but a second Ctrl+F while the search field has
  focus closes it and sends `^F` to the program (readline forward-char, vim
  page-down, fzf). A held Ctrl+F opens the bar once and does nothing more.
- **Ctrl+W** is reserved by the browser and cannot be intercepted. The page now
  asks before it unloads while any session is live (`beforeunload`;
  `fork-unload-guard.js`). Sessions keep running either way. Not applied in
  the desktop shell, which owns its close handling. The app's own reloads (the
  stale-UI Refresh, a finished restore, the phone reload button and PWA
  update, the connection banner) skip it through `reloadApp()` in
  `fork-reload.js`, a one-shot flag. The code view's unsaved edits guard is
  separate and unchanged.
- **Defaults moved off bare function keys.** Trim & Copy (was F8) is now
  remappable (Settings > Behavior, stored per browser as
  `clideck.trimCopyShortcut`, part of a browser backup) and defaults to
  `Ctrl+Alt+X`. Dictation (was F4) defaults to `Ctrl+Alt+M`; read selection
  (was F5) to `Ctrl+Alt+R`. The plugin manager saves a plugin's whole settings
  on any change, so an install that ever changed another setting of either
  plugin has the old default stored as if chosen. A one-time migration
  (`src/fork/plugin-shortcut-migration.js`, run at plugin-manager start,
  marker file `.fork-shortcut-defaults-v1` in the data directory, not a config key, so a restore cannot clear it and the broadcast config stays unchanged) replaces a
  stored value that is exactly F4 (dictation) or F5 (read aloud) with the new
  default; any other stored value, including a cleared one, stays, and it
  runs once. A deliberate F4 or F5 is reset by this and can be re-recorded
  in the plugin's settings (it then sticks). Trim & Copy had no saved value,
  so its old F8 needs re-recording once (or set it to F8 in Settings); a
  stored Trim & Copy chord that is not a function key or a Ctrl/Alt chord is
  ignored in favour of the default. Why these chords: they sit on the Ctrl+Alt layer the
  fork already uses; none is bound by GNOME (checked in the `wm`, `shell`,
  `media-keys` and `mutter` keybinding schemas: only the arrows, Tab, Esc and
  Delete are taken with Ctrl+Alt), by Firefox or Chromium on Linux, or by
  CliDeck; Ctrl+Alt+F-keys were avoided because Linux uses them to switch
  virtual terminals, and Ctrl+Alt+T because many desktops open a terminal
  there. X, M and R read as scissors, mic and read. Terminal programs rarely
  bind them, but not never: readline's emacs keymap has `M-C-r` (revert-line),
  and Emacs uses C-M-r for regexp search and C-M-x for eval-defun; those are
  lost in the agent terminal while the default stands (Ctrl+Alt+M reaches a
  shell as ESC CR and bash only rings the bell). Firefox's Reader View on Linux is Ctrl+Alt+R; the page
  cancels it first.
- **Middle-click closes a document tab** (dock tabs and group tabs, including
  side shells and the app workspace tab). The Terminal tab and the terminal
  itself are untouched, so Linux middle-click paste still works.
- **Tooltips** name the binding, generated from it: Trim & Copy follows a
  remap; the search field, "Move to new group", "Open a side shell" and a new
  "Focus next group" tab-menu row show theirs.
- Behaviour changes to expect: dictation does nothing from a side shell; F8, F4 and F5 stop being claimed from terminal
  programs unless re-recorded; Ctrl+C after a copy is `^C`; a held hotkey acts
  once; Ctrl+W asks before closing the tab.
- Not in this change: a central keymap registry, a help overlay, session
  navigation keys in the browser, phone key-row additions.

### 2.7.0-fork.14

A security release. No features; upgrade when convenient.

- **Markdown preview XSS.** `esc` now escapes quotes, and the inline renderer
  turns code spans, images and links into placeholders before its emphasis and
  autolink passes, so generated markup can no longer land inside an attribute
  (a quote, backticks, `*` or a URL in an image alt or link href could add
  event handlers). Alt text and captions are no longer escaped twice, and a
  code span holding `*` renders as code. Covered by a fake-DOM suite and a
  Chromium/Firefox lane (`test-ui/markdown-xss-browser.mjs`, part of
  `test:browser:fork`).
- **Folder picker.** The list error quotes the requested path and was written
  with `innerHTML`; a directory named like an HTML tag ran script. It is set
  as text now.
- **Engine crash.** A WebSocket upgrade with request line `GET //` made
  `new URL()` throw outside any catch and stopped the engine. The protocol is
  read through a helper that tolerates a bad target.
- **DNS rebinding.** `/api/tasks`, `/api/monitors` and `/api/notifications`
  answered any `Host`. `handleHttp` now refuses every route whose Host is not
  loopback or listed in `CLIDECK_ALLOWED_ORIGINS` with 403 `host_forbidden`.
  Deployments behind a proxy must list the proxy origin there.
- **Known issue (fixed in fork.16).** The served mermaid bundle still embedded
  DOMPurify 3.4.12 (see the fork.13 note). From fork.16 mermaid is bundled
  through esbuild, so the lockfile's DOMPurify ships.

### 2.7.0-fork.13

- **Code view: syntax-highlighted previews and in-place editing.** Previews of
  source files (`clideck show foo.py`, files opened from Files) render with
  CodeMirror 6 and a designed palette that follows the app theme through CSS
  variables. Languages come from `@codemirror/language-data` with tag patches
  (Go, JS/TS/TSX, Python, Rust, CSS, YAML, SQL) and our own tokenizers for
  Dockerfile and shell (`tools/code-dockerfile.js`, `tools/code-shell.js`).
  Edit turns on editing with `Ctrl+S` save, find (`Ctrl+F`) and find and
  replace (`Ctrl+H`, Replace All) with a "3 of 7" counter, and a line-wrap
  toggle. Saves go through `POST /api/content/<id>/save` with a SHA-256
  revision check: an outside change shows a Reload / Keep mine banner, a
  dirty tab asks before closing, and unsaved text is offered back in Files'
  recovery window. Mixed line endings, non-UTF-8, over 1 MiB and inline
  previews stay read-only. A toolbar click returns focus to the editor, and
  `Ctrl/Cmd+S` saves from the toolbar too. See "Code view and editing".
- **Bundle.** CodeMirror is a separate lazily loaded, code-split bundle
  (`dist/public/vendor/code/`): `core.js` 80,562 B and 125 hashed language
  chunks of 1.57 MB together at fork.13, fetched only when a file of that
  language is shown. Fallbacks are listed under "Code view and editing".
- **Unknown-extension text files** shown by an agent (`clideck show tool.py`
  without `--kind text`) now preview as text when they pass the UTF-8 sniff.
- **DOMPurify lockfile bump (node_modules only).** `npm audit --omit=dev`
  flagged high-severity IN_PLACE advisories in mermaid's transitive dompurify
  3.4.15 (also in fork.12). The lockfile now pins 3.5.1, inside mermaid's
  range, which clears the audit. The served `vendor/mermaid.js` is mermaid's
  prebuilt `dist/mermaid.min.js`, which embeds its own DOMPurify 3.4.12, so
  this bump did not change what the browser runs. See the fork.14 known
  issue. KaTeX's low-severity advisory needs mermaid 12 (semver major) and is
  left for its own change.
- **Open risks.** The save routes' same-origin and loopback checks do not stop
  another local process (see "No write token" under "Code view and editing"),
  and a time-of-check/time-of-use window exists on directory components during
  a save.

### 2.7.0-fork.12

- **Side shells you can find.** A session with nothing open beside its
  terminal has no tab strip, so the tab menu's "Open a side shell" was
  unreachable and `Ctrl+Alt+`` was the only, undocumented, way in. Added a
  shell button in the session header (beside the Files entry, shortcut in its tooltip)
  and an "Open a side shell" row in the sidebar session menu. All entry points
  share one gate; the button is hidden for a dormant session or an engine
  without slots, and `aria-disabled` with the reason at the cap or offline.
  See "Side shells".
- **Attach no longer overlaps Trim & Copy.** The header's text button took the
  30px icon-button width; it now sizes to its label. The side-shell browser
  lane checks that no header button overlaps another or spills past its width.
- **Antigravity sessions resume.** agy (1.5.22+) has no flag to pick a
  conversation id up front, so its `SessionStart` hook reports `conversationId`
  and `transcriptPath`, and a restart relaunches `agy --conversation <id>`.
  See "Antigravity resume".

### 2.7.0-fork.11

- **Tab groups.** A session's pane holds up to three groups of tabs in one row,
  each with its own strip, active tab and divider-set width; any tab, the agent
  terminal included, moves by tab menu or `Ctrl+Alt+\`, `Ctrl+Alt+.` cycles
  focus. Tab bodies are never re-parented, so previews do not reload and xterm
  does not remount. One group renders upstream's DOM exactly and stores
  nothing. Layouts persist per browser and session; narrow panes and phones
  merge groups for display only. Tabs also drag with the mouse: onto another
  strip at a position, onto another group's body (its outer quarter makes a new
  group on that side), or onto either half of the tab's own pane to split it
  there, so one group splits by dragging a tab down and to a side. See "Tab
  groups".
- **`clideck show --split`** and the per-browser "Agent previews" setting
  (`agent`, `beside`, `tab`). `split` rides the live `content.show` only, so
  replay never repeats it; older engines and browsers ignore it. The agent
  guide gains one sentence (5,760 → 5,950 of 7,168 bytes at fork.11; 5,982 bytes at fork.16).
- **Transport slots.** One socket streams `main` plus `side1`–`side3`, each with
  its own cursor, snapshot and credit; `fork-v6` and slot-less clients are
  unchanged, and `sessions.inventory` advertises `features:["slots"]`. A pane
  that cannot be measured no longer claims the default 120×34. See "Transport
  slots".
- **Side shells.** Plain shells owned by an agent session, beside its terminal
  on their own slots; capped at four, closed with the parent, resumed after an
  engine restart, never sidebar sessions, left out of backups, the archive and
  `clideck agents`. See "Side shells". Client-built tabs also reopen into their saved group.
- **Browser lanes repaired** (base of this release): browser-test `handleHttp`
  wrappers return the promise, phone layouts wait for their connection signal,
  draft uploads are expected in the attachment tray, and the terminal is fitted
  before a subscribe claims the PTY size (the source of an old cursor
  flake). `test:browser:fork` gained a side-shells lane (and a groups lane that
  the fork.16 keep-list cut later removed).
- **Transport, side-shell & drag hardening:** fixed false-positive `ack-stall`
  resyncs after 30 s idle, snapshot sequence mismatch storms, duplicate
  `transcript.cache` sends on connect, active-session resubscribe on
  resume/restart, blank side shells on reload before `sessions.inventory`,
  orphaned background side shells on tab close, stale reply injection during
  shell history seed, xterm 6 query reply filters, and side-shell project
  sync / `/ask` exclusion; an oversized live capture was bounded rather than
  resync-looping (the capture now trims itself to 1 MiB, so the later
  fork.16 cleanup deleted that fallback). Unified `terminal-stream.js` + `terminal-slots.js` onto
  `public/js/terminal-channel.js`, fixed stuck tab/divider/Terminal drags,
  `Ctrl+Alt+.` into side shells and iframes, merged-column focus, reconnect
  reset, idle `blurPoll`, polished drag visuals/markers, and decomposed
  `fork-groups.js` under `public/js/groups/`.
- **Audit & security hardening:**
  - Plain shells and non-agent custom commands no longer trigger idle sound or
    browser alerts (and hide Mute in the session menu); `session.close()`
    clears `activityTimer`.
  - Offline mode (`CLIDECK_OFFLINE`) closes DNS zone/bracket/dot bypasses,
    `Worker`/`fork()` preload bypasses (`--`, `NODE_OPTIONS`), UDP multicast
    joins, and forged global `Symbol.for('clideck.networkExempt')` calls
    (replaced with a private exported `NETWORK_EXEMPT` symbol; code that can
    `require('./network-guard')`, such as shipped plugins, can still read it).
  - `claude-statusline.js` now reads user settings (`$CLAUDE_CONFIG_DIR/settings.json`)
    only and runs asynchronously — project-level `.claude/settings*.json`
    `statusLine` commands no longer run.
  - Clipboard-image uploads (`/api/session/:id/clipboard-image`) and hook posts
    (`/hooks/:id/:route`) now require a loopback caller (matching
    `/upload`, `/api/files`, and `/ask`), plus strict `Host` normalization and
    `timingSafeEqual` hook tokens (fork.16 replaced the per-route checks with
    `src/fork/request-guard.js`; see "Security").
    Same-machine proxies and tunnels are unaffected; a remote proxy connecting
    directly to a non-loopback engine would be refused.
  - CLI `--help` no longer runs destructive `config recover`/`worker cancel`;
    shell-resume helpers moved to `src/fork/shells.js`; worker worktree/transcript
    cleanup, Codex 4 MiB re-scan & async desktop env fixes; Files/drafts/mobile/
    PWA/git-diff fixes; `test:backend` now runs `test/fork/*.test.js`; mobile
    browser tests no longer write to `/tmp` by default.
- ws 8.21.1 → 8.23.0 (GHSA-37g9-w4hg-h9qr)

### 2.7.0-fork.10

- Rebased onto 2.7.0 (Google Workspace, Monitors, Telegram and WhatsApp, voice
  for Claude and Codex, tab reordering, cache-expiry hint, desktop preview).
  The new plugins ship disabled (the WhatsApp prototype was deleted in fork.16).
- Browser input and drafts reach `writeInput(..., { fromUser: true })` for
  upstream's "Input changed in CliDeck" tracking; paced attachment frames and
  queued keystrokes replay with `{ replay: true }`.
- The browser drops focus reports (upstream) and the colour-scheme notification xterm raises itself
  (`isDroppedInput`); it answers no terminal query at all (`silenceTerminalReplies`, see below).
  `test-ui/user-activity-it.mjs` asserts the dropped reports. `index.html` is never served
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
