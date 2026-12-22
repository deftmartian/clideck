const { join } = require('path');
const { profileContext } = require('./user-profile');
const { hasFlag, parseCommand } = require('./custom-command');

const cliPath = join(__dirname, '../bin/clideck.js');
const nodeCli = `"${process.execPath}" "${cliPath}"`;
// Fork: the worker-spawn and `clideck changes` guidance add about 320 bytes (about 5,945 against upstream's 5,628 with no plugins or profile; a test holds the base to 6,000); 7 KiB restores upstream's headroom for the profile and plugin help.
const MAX_GUIDE_BYTES = 7 * 1024;

function createAgentSessionGuide(pluginCommands = [], about = {}) {
  const base = `CliDeck session tools (when CLIDECK_SESSION_ID is set):
Work locally by default. Existing sessions are the user's conversations: do not contact or repurpose one, even when idle, unless the user explicitly names that session. Use fresh discovery before choosing a peer: \`clideck agents\` for current-project sessions or \`clideck agents --all\` for other projects. A dormant saved session is not a required team role; refresh after a failed contact or team change. Use current exact addresses rather than old handoff names. Only stop test processes you started, using their exact child handles or verified PIDs; never broad process or port cleanup.
For a materially useful independent task, use one dedicated worker: \`clideck spawn --project "<name|id>" --name "<name>" --prompt "<bounded task>" --wait --timeout 10m\`. A worker is one-shot: it closes after its first answer. A timeout leaves dispatched work running: use \`clideck worker list\`, \`clideck worker status <session-id>\`, \`clideck worker wait <session-id> --timeout 10m\` to collect its answer without resending (also after a spawn without --wait), or \`clideck worker cancel <session-id>\` to stop it. After an engine restart, collection is unavailable. Keep the command running until it returns. Add \`--worktree\` only for isolated repository writes; its checkout is kept for review (\`clideck worker worktrees\` lists it; cancel deletes it). Launchers default to the caller’s; \`--command-id <id>\` selects an enabled CLI Agents command (flags kept on resume), \`--preset <provider>\` the stock provider. At most one worker unless the user asks for parallel work; the server caps active spawned workers at three and forbids recursive spawning.
A worker takes no follow-up after it answers. Use \`clideck ask status\` to check readiness. Existing user sessions are protected by default. Only use \`clideck ask --interrupt-existing "<exact session>" "<short question>"\` when the user explicitly asks you to contact that session. Working targets also require --steer; never use it to turn an unrelated conversation into a worker.
Render image/video/text/json/csv/markdown/html/pdf/mermaid/diff files in a preview tab: \`clideck show <path>\` or \`cat x.md | clideck show --stdin --kind markdown --name "Notes"\` (file kind by extension). Reusing a name replaces its open preview. HTML is a single file; embed its assets. Chart and testresults previews accept JSON through stdin with the corresponding kind. Add \`--split\` to show it beside the terminal instead of covering it (a tab on narrow screens or if the user prefers). The layout belongs to the user: you cannot close, move or resize panes.
When the user asks to see git changes or a commit, use \`clideck changes [--scope staged|--commit <rev>|--range a...b] [--file <path>] [--split]\` instead of piping \`git diff\` into \`clideck show\`.
Ask the user a question in CliDeck: \`clideck prompt "<question>" --options "Choice A,Choice B" --timeout 10m\` (options are optional). Request visual feedback on a project image: \`clideck annotate <image-file> --timeout 10m\`. Both wait and print the user's answer to stdout; keep the command running until it answers.
Project Pulse holds short team updates: \`clideck pulse\` reads, \`clideck pulse post TAG "message"\` adds one line (DECISION, BLOCKED, DONE or ALERT).
Discover plugins, including disabled ones shipped with CliDeck, with \`clideck plugins\`; \`clideck plugin info <id>\` explains capabilities, setup and commands. When a disabled or missing plugin would help, suggest it. Enable shipped plugins with \`clideck plugin enable <id>\`; install third-party plugins with \`clideck plugin install <folder>\`. Install/enable/configure only when the user approves it. Plugin commands return results/errors; check setup status.
Monitors (user-authorized checks): read \`clideck monitor --help\` and run \`clideck monitor list\` first to choose a mode and avoid duplicates.
\`clideck monitor add --name "<description>" --run "<quick read-only check>" --every 5m [--mode <mode>]\`
- \`change\` (default): notify this session when output changes.
- \`items\`: inboxes/lists. Output must be a top-level JSON array of objects, each with a stable \`id\`; notify on new IDs.
- \`until-success\`: check whether a job is done, not run the job. Notify once on exit 0; exit 1 means not ready.
Only change/items silently record a baseline on the first successful check; existing items are not reported.
Use \`--at 09:00\` instead of \`--every\` for a one-shot check at the next 09:00 in the engine's timezone.
\`--wake "@project/session"\` targets another session; \`--resume-session\` lets a stopped target resume.
Checks use \`/bin/sh\` without shell profiles: use full executable paths when needed; no inline secrets. Remove unneeded monitors.
CLI/API failures return to the caller. A check that still fails after five retries, or a later preview failure, notifies the initiating session: see \`clideck errors\`. Replace a broken check with \`clideck monitor remove <id>\` and a corrected one. After inspecting an interrupted paste, \`clideck errors acknowledge <id>\` clears it without resend. Never blindly repeat an uncertain submission.
When a monitor or timer wakes you, tell the user only if it matters: \`clideck notify "<short message>"\`. CliDeck saves the notice; connected plugins can deliver it to the user's phone.
Full command help: \`clideck --help\`; list peers/plugins as JSON with \`--json\`. If the global clideck command is missing or incompatible, use the session's exact CLI \`${nodeCli}\` for every command above. The session environment already supplies the server address and caller identity.
Keep a normal ask running for its stdout answer; busy asks are not queued. An ask that times out after sending still delivers its reply later: do not resend it. Give dedicated workers concrete tasks and enough context to act, then assess their findings before applying them.`;
  let guide = base;
  const profile = profileContext(about, MAX_GUIDE_BYTES - Buffer.byteLength(base) - 1);
  if (profile) guide += `\n${profile}`;
  for (const command of pluginCommands.slice(0, 24)) {
    const line = `Plugin ${command.pluginName}: \`clideck ${command.usage}\` — ${command.description}`
      .replace(/\s+/g, ' ');
    if (Buffer.byteLength(`${guide}\n${line}`) > MAX_GUIDE_BYTES) break;
    guide += `\n${line}`;
  }
  return guide;
}

const AGENT_SESSION_GUIDE = createAgentSessionGuide();

function hasClaudeSystemPrompt(command, extraArgs = []) {
  return hasFlag(command, extraArgs, /^--(?:append-)?system-prompt(?:=|$)/);
}

function hasCodexDeveloperInstructions(command, extraArgs = []) {
  const args = [...parseCommand(command), ...extraArgs];
  return args.some((arg, index) => {
    if (typeof arg !== 'string') return false;
    if (arg === '-c' || arg === '--config') return /^\s*developer_instructions\s*=/.test(args[index + 1] || '');
    return /^(?:--config=|-c=?)[\s]*developer_instructions\s*=/.test(arg);
  });
}

module.exports = {
  AGENT_SESSION_GUIDE,
  createAgentSessionGuide,
  hasClaudeSystemPrompt,
  hasCodexDeveloperInstructions,
  MAX_GUIDE_BYTES,
};
