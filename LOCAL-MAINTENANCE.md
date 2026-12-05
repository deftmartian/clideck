# CliDeck fork maintenance

The maintenance record for the fork: what it changes and why, what to check when
rebasing onto the next upstream release, how to verify, and the deployment
boundary. The fork is `2.7.0-fork.15` on upstream `6bf390a` (CliDeck 2.7.0, tag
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
- **Known issue.** The served mermaid bundle still embeds DOMPurify 3.4.12
  (see the fork.13 note). To be fixed in a later release by bundling mermaid
  through esbuild so the lockfile's DOMPurify is the one that ships.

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
  (`dist/public/vendor/code/`): `core.js` 80,562 B, 125 hashed language chunks
  of 1.57 MB together (largest 330 KB, median about 4 KB), fetched only when a
  file of that language is shown. The main app bundle is unchanged apart from
  the small viewer module. Fallbacks to the old plain text view: the bundle
  fails to load, no language matches, a line over 10,000 characters, or over
  5 MiB.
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
- **Open risks.** The terminal WebSocket is unauthenticated, so the save
  routes' same-origin and loopback checks do not stop another local process;
  The maintainer decided to skip whole-client auth because CliDeck runs on localhost
  only. The save routes carry no write token for the same reason. A
  time-of-check/time-of-use window exists on directory components during a
  save. The fixed "Auto layout" select overlaps the editor's bottom-right
  corner (the editor pads 56px; moving the control is a follow-up). Phones
  are untested.

### 2.7.0-fork.12

- **Side shells you can find.** A session with nothing open beside its
  terminal has no tab strip, so the tab menu's "Open a side shell" was
  unreachable and `Ctrl+Alt+`` was the only, undocumented, way in. Added a
  shell button in the session header (beside Files, shortcut in its tooltip)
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
  guide gains one sentence (5,760 → 5,950 of 7,168 bytes).
- **Transport slots.** One socket streams `main` plus `side1`–`side3`, each with
  its own cursor, snapshot and credit; `fork-v6` and slot-less clients are
  unchanged, and `sessions.inventory` advertises `features:["slots"]`. A pane
  that cannot be measured no longer claims the default 120×34. See "Transport
  slots".
- **Side shells.** Plain shells owned by an agent session, beside its terminal
  on their own slots; capped at four, closed with the parent, resumed after an
  engine restart, never sidebar sessions, left out of backups, the archive and
  `clideck agents`. See "Side shells". Files also reopens into its saved group.
- **Browser lanes repaired** (base of this release): browser-test `handleHttp`
  wrappers return the promise, phone layouts wait for their connection signal,
  draft uploads are expected in the attachment tray, and the terminal is fitted
  before a subscribe claims the PTY size (the source of the `terminal-cursor`
  flake). `test:browser:fork` gains `groups-browser` and
  `side-shells-browser`.
- **Transport, side-shell & drag hardening:** fixed false-positive `ack-stall`
  resyncs after 30 s idle, snapshot sequence mismatch storms, duplicate
  `transcript.cache` sends on connect, active-session resubscribe on
  resume/restart, blank side shells on reload before `sessions.inventory`,
  orphaned background side shells on tab close, stale reply injection during
  shell history seed, xterm 6 query reply filters, and side-shell project
  sync / `/ask` exclusion; oversized (>1 MiB) live captures fall back to a
  bounded notice rather than resync-looping (clearing that viewport until new
  output arrives). Unified `terminal-stream.js` + `terminal-slots.js` onto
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
    (`/hooks/:id/:route`, `/hook/grok/*`) now require a loopback caller (matching
    `/upload`, `/api/files`, and `/ask`), plus uniform `allowLocalApi`/`allowLocalHost`
    checks, strict `Host` normalization, and `timingSafeEqual` hook tokens.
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

**Transport slots** (split-pane step 3; side shells use them). One socket can stream four
terminals: `main` (the selected session; the only slot an older client uses,
with exactly the old frames) plus `side1`–`side3`. Each slot has its own
subscription, cursor, snapshot, acknowledgements and credit (main 128 KiB,
side 64 KiB, so at most 320 KiB in flight under the shared 1 MiB high-water
mark). Side-slot frames, acks and resync requests carry `slot`; a slot-less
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
finished worker closes after 30 minutes. Asking an existing user conversation
needs `--interrupt-existing`. Files: `src/fork-workers.js`, `src/fork/cli.js`.

**Files workspace.** A per-session tab starting at the session cwd, with
absolute-path navigation (engine user's permissions). Lists cap at 5,000
entries. Upload, rename, Move, delete (exact name; recursive needs a second
confirmation; no trash), new file, Insert path, and download
(`GET /api/files/download`, regular files, no Range). Files edits nothing
itself: opening a file is editing it, in a document tab. **Click model** (like
VS Code's preview tab, `public/js/fork-doc-tabs.js`): a single click selects
the file and, for a regular non-symlink file up to 5 MiB, opens it in the
session's one reusable italic preview tab; the next single click replaces it.
Double-click, Enter, Open, a double-click on the tab, or any edit pins it
(Enter, Open and double-click also open binaries, large files and symlinks
through the existing viewers; a symlink is keyed by its target's name, which the
listing reports as `target`). A folder click selects; double-click or Enter
navigates. Documents open beside Files (`content.open` carries `split:true`,
live only, placement only). Text and code files open already editable in the
code view without taking the keyboard from Files; Markdown opens in Preview
with Edit one click away (see "Code view and editing"). The preview choice is
a client-side intent matched when the file's `content.show` arrives (the engine
keys a document by file name); after a reload every tab is pinned. A single
click the engine refuses (a small binary) reports in Files' status line, not a
toast. Delete asks for the exact name in the inline form and a non-empty folder
asks a second inline question; the recovery window confirms inside itself (no
`prompt()` or `confirm()` in Files). Rename, move and delete refuse while a tab
holds unsaved text for the file or folder and close clean tabs afterwards. Saves
keep CRLF, mode and ownership, reject stale revisions and write by temp-file
replacement (see "Code view and editing"). Files: `src/files.js`,
`public/js/ui/files.js`, `public/js/fork-doc-tabs.js`.

**Attachments and clipboard.** Attach, terminal drops and file-only pastes share
a per-session draft tray (any file type). Two uploads run and eight wait; 32
attachments per draft; 25 MiB per image, 100 MiB per other file; PNG/JPEG/WebP
shrink to 2048 px when that saves bytes. Send and Paste wait for every
attachment and the server's acceptance. Codex, Claude Code and Grok get one
bracketed paste per image, 1700 ms apart (native decoding is asynchronous).
Enter is always written separately (Codex can swallow one sent with a paste);
Escape/Ctrl-C cancels pending frames. Clipboard images go to a private 256 MiB
store with 30-day retention. Trim & Copy defaults to `Ctrl+Alt+X` (remappable, see Shortcuts). Files:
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
`test-ui/groups-it.mjs`, `test-ui/groups-browser.mjs`.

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
(`drop.js`, one guard). An engine stop keeps its tab (`resumable` on the dormant
snapshot); an exit removes it. A dormant side shell otherwise has no tab yet
(Reopen is a later step). Files reopens into its saved group on load through
the same saved-key placement (`registerRestorer`).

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
`model · N% context`, or runs the user's own `statusLine` asynchronously from
user settings (`$CLAUDE_CONFIG_DIR/settings.json`; `src/claude-statusline.js`,
project-level `.claude/settings*.json` commands are ignored). `permission_prompt`
and `elicitation_dialog` notifications trigger menu detection.

**Grok.** A native provider (`src/fork/grok-{provider,hooks,context}.js`):
lifecycle hooks, transcript replies, resume, preserved launcher flags, custom
`--rules` merged once with the agent guide, `--minimal` for touch launches, and
context from Grok's own metadata. Hook install and removal touch only CliDeck's
entries in `hooks/clideck.json` under the Grok config root and reject malformed
settings. `complete()` requires every event (including StopFailure,
StopCancelled and the `idle_prompt` Notification) but not the port. The Stop
helper must exit 0. Stale prompt IDs and subagent events are ignored. Set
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
legacy mode), `tools/code-yaml.js` (YAML true/null/number colouring),
`tools/code-search-ui.js` (find-panel labels and the match counter), `public/css/fork-code-view.css` (the
`--code-*` colours for dark and light; the editor's own chrome reads the app's CSS variables, so a theme switch
repaints with no re-render). Follow-up: the pre-existing "Auto layout" select
(`public/css/fork-mobile.css`, fixed bottom-right, z-index 200) floats over the
editor's bottom-right corner; the editor pads 56px below the last line to
clear it, but the end of the horizontal scrollbar still sits under it, so that
control should move (for example into the header menu). `tools/build-client.js` builds the entry as a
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
- *Server.* `clideck show foo.py` no longer needs `--kind text`: an agent-shown
  file with an unknown extension is shown as `text` when it passes the UTF-8
  sniff `addOpenFile` already used (`sniffText` in `src/content-store.js`);
  binary content is still refused (415) and over 1 MiB too (413). An explicit
  `--kind` is never second-guessed, and the session-cwd confinement is
  unchanged.
- *Fallbacks* to the core `renderText` (exactly the old view): the bundle or a
  language chunk fails to load (offline, a 404, an engine without
  `dist/public`), no language matches, any line is over 10,000 characters, or
  the file is over 5 MiB (`LIMITS` in `fork-code-view.js`).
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
- *Routes* (GET only, same loopback / same-origin / Host checks as the code view's
  save route, no token): `/api/changes/info` (worktrees, base candidates, default
  scope), `/summary` (the complete file list with counts and a revision), `/file`
  (one file's two sides, or its patch, or a card). The browser sends only the
  session id, a worktree id taken from the server's `git worktree list`, a base
  name that must be one of the repository's own branches (resolved to a
  merge-base commit id), and a path that must equal a path in the server's
  changed-file list for that scope. Nothing else reaches git or the filesystem.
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
  confinement, refused paths, hostile config, submodule), `test-ui/changes-view-it.mjs`
  (fake DOM with a stand-in bundle, `__setMergeBundleLoader`),
  `test-ui/changes-view-browser.mjs` (Chromium / Firefox, desktop and phone;
  in `test:browser:fork`), `test-ui/changes-gallery.mjs` (screenshots, review only).
- *Rebase friction.* `plugins/git-diff/git.js` is upstream's: the fork changes there
  are `buildGitEnv`/`GIT_ENV_ALLOW`, `SUBMODULE_ARG` in `diffArgs`/`numstatArgs`, and
  the exports `gitPrefix`, `GIT_ENV`, `GIT_TIMEOUT`.

**Security.** Session backup/restore, Files download, content and the Ask agent
listing check Host against DNS rebinding (`allowLocalHost`). Claude, Codex and
Grok hooks must carry the session's launch token (`X-Clideck-Launch`), so hooks
from an older process are ignored. `CLIDECK_ALLOWED_ORIGINS` lists a reverse
proxy's exact public origins (comma-separated); Host must still match Origin.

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
accelerators (`desktop/main.cjs`) and is not covered here.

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
| `src/server.js` | side shells: `session.create` with `sideOf`, close cascade (live and dormant parent), `sideOf`/`resumable` on the dormant snapshot, name checks/`/ask` skip them, project moves sync them, `/show` from a side shell goes to its parent; `split` on the live `content.show` from `/show` and from a path `content.open` (`publishContent`'s `live` argument); guard install first; transport and protocol gate; one `http-routes.handle()` call; resume refusal; shell-resume delegation (`src/fork/shells.js`); `allowLocalHost`; hook launch-token + loopback checks |
| `src/session.js` | `session-methods` mixin (`clearPendingInput`); worker metadata (incl. `sideOf` on both `session.created` paths); desktop env; faint view; `fromUser`/`replay`; separate Enter and queued input; `activityTimer` & post-close output guards |
| `src/persistence.js`, `config-store.js` | worker fields; `historyTruncated`; read-failure buffering; `lastActive`; invalid-config hold and `recover()` |
| `src/screen.js`, `claude-screen.js` | string sequences, faint tracking, line cache |
| `src/control.js` | transport messages; 500×300 bounds; attachment `frames`/`paths`; `content.open` accepts boolean `split` on a path open |
| `src/cli.js`, `ask.js` | usage; `--interrupt-existing`; `show --split`; one-line dispatch to `src/fork/cli.js`; cancelled/failed turns end the ask |
| `src/claude-{provider,settings,hook}.js` | `--session-id`, hook token, extra hooks, status line |
| `src/pty.js`, `static.js`, `updates.js`, `update-install.js`, `content-store.js` | env stripping; `dist/public` and br/gzip; local update policy; offline state and CSP; `content-store.js` unknown-extension text fallback (`sniffText`); `static.js` immutable `vendor/code/chunk-*` |
| `src/context-usage.js`, `agent-session-guide.js`, `security.js` | Codex model from transcript metadata; worker guidance and 7 KiB; `--split` sentence; allowed origins |
| `public/js/ws.js` | `fork-v6`, connection status, attachment input, offline queue; the inventory event goes to `resumeTerminal` (slot features); `setEventInterceptor` hook (side shells) |
| `public/js/ui/{terminal,drop}.js` | renderer, stream, reply filter, fit before subscribe (reports an unmeasurable pane and forgets its last size); drops to the tray, never from a side shell |
| `src/backup.js` | side shells left out of backups and restores |
| `public/js/ui/content-dock.js` | Files click-to-edit: `onPresent` hook (called in `presentInDock`), `dockItems`/`closeDocument` exports, the `preview` tab class and tab double-click pin, colophon wording for file-backed Markdown (`// fork`), `export { markdownShell }`; code view: `documentIndex` reads `node._readText`, `codeReadAlong`; `node._viewerTools` in the toolbar, `node._beforeClose` in `closeItem`/`reloadPreview`, the tab's unsaved dot, `repaintDock()`; reset keeps Files (per-group `pruneEntry`); tab groups: `import * as groups from "../fork-groups.js"`, `renderDock` loops groups, `newEntry()` with `activeId` accessor, `placeTab` in `presentInDock`, `visibleItem` for read-along and viewer text, per-strip toolbars and reveal, group menu rows and group-scoped close, neighbour per group in `dropLocally`, drop over several strips (`armDropStrips`/`hitDropStrip`), `#pane-tabs` reorder routed through `groups.reorder` with `escape: escapeTabDrag`; `openWorkspaceTab` honours `background` (placed on arrival) and `beforeClose`, `dropWorkspaceTab`, the side-shell icon, `afterRender` |
| `src/session-agents.js` | side shells left out of `clideck agents` |
| `public/js/ui/tab-drag.js` | ~90 changed lines vs upstream: `escape` callback (24 px side/up, 8 px down on downward pulls, 24 px during horizontal reorders), vertical start for mouse/pen only (never touch), lone-tab start for mouse/pen, window-level pointer/blur + `lostpointercapture` cleanup and detached-tab `edgeScroll` guard |
| `public/js/ui/plugin-composition.js` | `registerShowTerminal` |
| `public/js/app.js` | `initFork()` only |
| `src/files.js`, `src/fork/http-routes.js`, `src/content-store.js` | code view: `saveText`/`Files.save`/`serialise` split out of `Files.mutate`; the `content-edit` route call; `ContentStore.servable()` |
| `public/js/ui/files.js` | the textarea editor and every `prompt()`/`confirm()` removed; inline name and confirm forms; single click previews (5 MiB, regular files); `recoverEditor` exported with an inline close question; open-document guards through `fork-doc-tabs.js` |
| `public/js/ui/content-viewer.js` | `onOpenFailed` skips a quiet single-click open (`isQuietOpen`) |
| `tools/build-client.js`, `public/index.html`, `public/js/fork-init.js` | code view: the second (code-split) esbuild bundle into `vendor/code/`; the `fork-code-view.css` link; `initCodeView()`, `initMarkdownEdit()`, `initDocTabs()` |
| `public/js/ui/action-registry.js`, `public/js/fork-mobile.js`, `public/js/ui/content-renderers.js` | Changes view: `setActionFilter` hides the plugin's header action; the phone Git button finds `fork-changes/open`; `renderDiff` parses through `fork-diff-ui.js` |
| `plugins/git-diff/git.js`, `src/fork/http-routes.js`, `tools/build-client.js` | Changes view: allowlisted git environment, `--ignore-submodules=dirty`, extra exports; the `changes` route call; `merge` as a second entry of the code-split build |
| `tools/code-editor-entry.js` | `openView` `plain` option (no language) |
| `public/js/notify.js`, `ui/session-menu.js` | `canAlertSession()` suppresses idle sound/browser alerts (and hides Mute) for plain shells and non-agent custom commands |
| `public/js/ui/settings.js` | the "Agent previews" row (`placementSettingRow` from `fork-groups.js`); the Trim & Copy shortcut row; the recorder refuses Super off a Mac |
| `public/js/ui/hotkeys.js` | marked fork lines: Meta folds into Ctrl on a Mac only; `dispatch` guards (repeat, composition, AltGr); `inTerminal` and `firesFromTextField` (in `fork-keys.js`) in the global listener; copy via `handleCopyKey`; Shift+Enter composition guard; clear by `e.code` |
| `public/js/ui/terminal-search.js` | `mountTerminalSearch` (also used by side shells), second Ctrl+F, `e.code` match, tooltip |
| `public/js/ui/{menu,backup-restore}.js` | `menu.js` row `title`; `backup-restore.js` carries `clideck.trimCopyShortcut` |
| `src/plugin-manager.js` | `start()` calls `migrateShortcutDefaults` (`src/fork/plugin-shortcut-migration.js`) |
| `public/js/{connection-status,pwa}.js`, `ui/{ui-version,backup-restore}.js` | `reloadApp()` (from `fork-reload.js`) in place of `location.reload()` / `assign`, so the unload prompt skips the app's own reloads |
| `plugins/{smart-dictation,supertonic}` | default shortcut `Ctrl+Alt+M` / `Ctrl+Alt+R` (manifest, client fallback, README) |

## Antigravity resume

`src/fork/antigravity-hooks.js` owns one named hook, `clideck`, in agy's global
`~/.gemini/config/hooks.json` and leaves every other key alone; a file it can't
parse is left untouched (no handle, nothing else breaks). Its `SessionStart`
handler is the env-driven `src/codex-hook.js`, which posts only inside a CliDeck
session and exits 0 everywhere else, so agy outside CliDeck is unaffected. It is
written (atomically, mode kept, default 0600) by a real launch only: one with a
hook token. The server requires the launch token for agy hooks. The first prompt
creates the conversation and fires the hook; a session that never got a prompt
has no handle and restarts as a fresh agy. The handle stays optional in
`resume-diagnostics.js`: with one, resume passes `--conversation <id>`; without,
agy starts fresh, as before. A launcher that picks its own conversation (`-c`,
`-r`, `--continue`, `--conversation`, `--resume`) keeps it. To remove the
integration, delete the `clideck` key from that hooks.json. The command is
guarded (`[ -x node ] && [ -f helper ] || exit 0`), so an entry left by a
removed install is a silent no-op until the next launch rewrites it.

Known limits: an `agy` started inside an Antigravity session inherits its
session ID and token, so its first prompt replaces the parent's handle. And
`/resume` inside agy may not fire `SessionStart`, so the handle can lag a
conversation switch made that way; `/clear` starts a new conversation and does.

Fork-only files added with 2.7.0-fork.12: `src/fork/antigravity-hooks.js`.

Fork-only files added with 2.7.0-fork.11 (no upstream conflicts, but they follow
`content-dock.js`, the stream protocol and session events):
`public/js/fork-groups.js`, `public/js/groups/{model,placement,storage,drag,divider}.js`,
`public/css/fork-groups.css`, `public/js/terminal-channel.js`,
`public/js/terminal-shared.js`, `public/js/terminal-slots.js`,
`public/js/fork-side-terminal.js`, `src/fork/side-shells.js`, `src/fork/shells.js`;
fork files extended: `src/fork/session-stream.js`, `src/fork/transport.js`,
`src/fork/http-routes.js`, `src/fork-workers.js`, `public/js/terminal-stream.js`,
`public/js/ui/files.js`, `public/js/fork-init.js`.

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
