const { statSync } = require('fs');
const { isSafeResumeHandle } = require('./fork/resume-handle');

function resumeHandleRequired(provider) {
  if (!provider) return false;
  if (provider.id === 'shell' || provider.id === 'antigravity') return false;
  if (provider.id === 'custom-command') return provider.canResume === true;
  return typeof provider.resumeMetadata === 'function';
}

function transcriptStatus(transcriptPath) {
  const path = String(transcriptPath || '').trim();
  if (!path) return null;
  try {
    const stat = statSync(path);
    return { path, exists: stat.isFile(), modifiedAt: stat.mtime.toISOString(), provesContinuity: false };
  } catch {
    return { path, exists: false, provesContinuity: false };
  }
}

function resolveResume(provider, entry = {}) {
  const handle = String(entry.resumeHandle || '').trim();
  const transcript = transcriptStatus(entry.transcriptPath);
  const required = resumeHandleRequired(provider);
  if (required && !handle) {
    const label = entry.name || entry.id || 'this session';
    return {
      ok: false,
      resumed: false,
      handle: '',
      transcript,
      code: 'missing_resume_handle',
      message: `Resume blocked for ${label}: no native conversation handle is saved. CliDeck will not start a new ${provider.id} conversation in this session. Start a new session to continue. Handles are not repaired automatically.`,
      warnings: [],
    };
  }
  if (handle && !isSafeResumeHandle(handle)) {
    return {
      ok: false, resumed: false, handle: '', transcript, code: 'unsafe_resume_handle', warnings: [],
      message: `Resume blocked for ${entry.name || entry.id || 'this session'}: the saved conversation handle is not a valid handle (it starts with a dash or holds control characters), so it was not passed to the CLI.`,
    };
  }
  const warnings = [];
  if (handle && transcript && !transcript.exists) {
    warnings.push('The cached transcript path is missing. Resume still uses the saved native handle. The provider CLI may resolve the conversation. A missing file does not by itself prove the conversation is gone, and a present file would not prove continuity either.');
  }
  const passHandle = Boolean(handle)
    && (provider?.id !== 'custom-command' || provider.canResume === true);
  return {
    ok: true,
    resumed: passHandle,
    handle: passHandle ? handle : '',
    transcript,
    code: null,
    message: '',
    warnings,
  };
}

module.exports = {
  resolveResume,
  resumeHandleRequired,
  transcriptStatus,
};
