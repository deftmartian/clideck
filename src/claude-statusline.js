const { spawn } = require('child_process');
const { readFileSync } = require('fs');
const { homedir } = require('os');
const { join } = require('path');
const { claudeContextUsage } = require('./context-usage');

// CliDeck's --settings statusLine reports context usage, and --settings outranks the user's own
// statusLine. Run only the user-level statusLine (never repository .claude/settings*.json, so
// untrusted repositories cannot execute arbitrary shell commands).
function userStatusLine(payload, env = process.env) {
  const cwd = payload?.workspace?.project_dir || payload?.cwd || '';
  const profile = env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude');
  const file = join(profile, 'settings.json');
  let statusLine;
  try { statusLine = JSON.parse(readFileSync(file, 'utf8'))?.statusLine; } catch { return null; }
  if (statusLine?.type !== 'command' || typeof statusLine.command !== 'string') return null;
  if (statusLine.command.includes('claude-hook.js')) return null;
  return { command: statusLine.command, cwd: payload?.workspace?.current_dir || cwd || undefined };
}

function defaultStatusLine(payload) {
  const model = payload?.model?.display_name || payload?.model?.id || '';
  const usage = claudeContextUsage(payload);
  const parts = [model, usage && Number.isFinite(usage.percent) ? `${Math.round(usage.percent)}% context` : ''];
  return parts.filter(Boolean).join(' · ');
}

const MAX_STATUS_BYTES = 8 * 1024;

function runStatusCommand(command, { cwd, input, env, timeoutMs = 3000, run = spawn }) {
  return new Promise((resolve) => {
    let child;
    try {
      // Its own process group, so a timeout can stop the shell's children too.
      child = run(command, { shell: true, cwd, stdio: ['pipe', 'pipe', 'ignore'], env, detached: process.platform !== 'win32' });
    } catch {
      resolve(null);
      return;
    }
    let stdout = '';
    let settled = false;
    let failed = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const stop = () => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        try { child.kill('SIGKILL'); } catch {}
      }
    };
    const timer = setTimeout(() => {
      failed = true;
      stop();
      finish(null);
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      if (settled) return;
      stdout += chunk;
      if (stdout.length > MAX_STATUS_BYTES) {   // a status line is a line; do not buffer a runaway script
        failed = true;
        stop();
        finish(null);
      }
    });
    // A command that ignores stdin can exit before the payload is written; EPIPE still leaves valid output.
    child.stdin?.on('error', (error) => {
      if (error?.code !== 'EPIPE') failed = true;
    });
    child.on('error', (error) => {
      if (error?.code !== 'EPIPE') failed = true;
      finish(null);
    });
    child.on('close', (code) => {
      if (!failed && code === 0 && stdout.trim()) finish(stdout);
      else finish(null);
    });
    try {
      if (child.stdin) child.stdin.end(input || '');
    } catch (error) {
      if (error?.code !== 'EPIPE') failed = true;
    }
  });
}

async function renderStatusLine(input, env = process.env, run = spawn) {
  let payload = {};
  try { payload = JSON.parse(input || '{}'); } catch {}
  const custom = userStatusLine(payload, env);
  if (custom) {
    const output = await runStatusCommand(custom.command, { cwd: custom.cwd, input, env, timeoutMs: 3000, run });
    if (output) return output;
  }
  return defaultStatusLine(payload);
}

module.exports = { userStatusLine, defaultStatusLine, renderStatusLine, runStatusCommand };
