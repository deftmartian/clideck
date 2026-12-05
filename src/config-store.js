const {
  constants,
  copyFileSync,
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} = require('fs');
const { join, isAbsolute } = require('path');
const { ensurePrivateDataDir } = require('./private-data-dir');
const { isValidProfile, mergeProfile } = require('./user-profile');
const { isValidOnboarding, mergeOnboarding } = require('./onboarding');

const STARTER_PROMPTS = Object.freeze([
  Object.freeze({
    id: 'starter-prompt-update-documentation',
    name: 'Update documentation',
    text: 'Our docs needs to be updated based on the latest diff changes. Please review the latest changes and udpate the docs accordingly. List the changes you did in concise points in your response. Thanks.',
  }),
  Object.freeze({
    id: 'starter-prompt-investigate-codebase',
    name: 'Investigate codebase',
    text: `Learn the codebase and investigate it for:
- Critical issues
- Serious logical issues
- Things you dont understand why they are there
- Redundent code
- Ugly workarounds / plasters / band-aids

list your fidings please.`,
  }),
  Object.freeze({
    id: 'starter-prompt-reviewer-findings',
    name: 'Reviewer findings',
    text: 'Here are the reviewer findings, if you find that any are valid and relevant, please fix with pure solutions, simple approaches, never apply workarounds / plasters.\nWhen finish, list what you fix and how:',
  }),
]);
const EMPTY_CONFIG = Object.freeze({
  prompts: Object.freeze([]),
  defaultCwd: '',
  commands: Object.freeze([]),
  projects: Object.freeze([]),
  providerArgs: Object.freeze({}),
});
const DEFAULT_CONFIG = Object.freeze({
  prompts: STARTER_PROMPTS,
  defaultCwd: '',
  commands: Object.freeze([]),
  projects: Object.freeze([]),
  providerArgs: Object.freeze({}),
});
const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_CONFIG_KEYS = 100;
const MAX_PROMPTS = 500;
const MAX_PROMPT_BYTES = 64 * 1024;
const MAX_COMMANDS = 100;
const MAX_COMMAND_BYTES = 16 * 1024;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_PROJECTS = 500;
const MAX_PROJECT_BYTES = 16 * 1024;
const MAX_PROVIDER_ARGS = 4096;
const PROVIDER_ID = /^[a-z][a-z0-9-]{0,99}$/;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function jsonSize(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value));
  } catch {
    return Infinity;
  }
}

function isValidCommand(command) {
  if (!isObject(command) || jsonSize(command) > MAX_COMMAND_BYTES) return false;
  if (typeof command.id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(command.id)) return false;
  if (typeof command.label !== 'string' || !command.label.trim() || command.label.length > 200) return false;
  if (typeof command.icon !== 'string' || command.icon.length > 200 || command.icon.includes('\0')) return false;
  if (typeof command.command !== 'string' || !command.command.trim()
    || command.command.length > 4096 || command.command.includes('\0')) return false;
  if (typeof command.enabled !== 'boolean' || typeof command.isAgent !== 'boolean'
    || typeof command.canResume !== 'boolean') return false;
  if (!isObject(command.env) || Object.keys(command.env).length > 100) return false;
  if (Object.entries(command.env).some(([key, value]) => !ENV_NAME.test(key)
    || typeof value !== 'string' || value.length > 4096 || value.includes('\0'))) return false;
  if (command.resumeCommand !== null
    && (typeof command.resumeCommand !== 'string' || command.resumeCommand.length > 4096
      || command.resumeCommand.includes('\0'))) return false;
  if (command.sessionIdPattern !== null
    && (typeof command.sessionIdPattern !== 'string' || command.sessionIdPattern.length > 1000
      || command.sessionIdPattern.includes('\0'))) return false;
  try {
    if (command.sessionIdPattern) new RegExp(command.sessionIdPattern, 'i');
  } catch {
    return false;
  }
  return true;
}

function isValidProject(project) {
  return isObject(project)
    && jsonSize(project) <= MAX_PROJECT_BYTES
    && typeof project.id === 'string'
    && /^[A-Za-z0-9_-]{1,100}$/.test(project.id)
    && typeof project.name === 'string'
    && project.name.trim().length > 0
    && project.name.length <= 200
    && !project.name.includes('\0')
    && typeof project.path === 'string'
    && project.path.length <= 4096
    && !project.path.includes('\0')
    && typeof project.color === 'string'
    && project.color.length <= 100
    && !project.color.includes('\0')
    && typeof project.collapsed === 'boolean';
}

function isValidProviderArgs(value) {
  return isObject(value)
    && Object.keys(value).length <= 100
    && Object.entries(value).every(([id, args]) => PROVIDER_ID.test(id)
      && typeof args === 'string'
      && args.length <= MAX_PROVIDER_ARGS
      && !/[\0\r\n]/.test(args));
}

function recoveryMessage(reason) {
  const why = {
    malformed_json: 'config.json is not valid JSON',
    invalid_entries: 'config.json has entries that fail validation',
    too_large: 'config.json is larger than the 256 KiB settings limit',
    unreadable: 'config.json could not be read',
    not_a_file: 'config.json is not a regular file',
  }[reason] || 'config.json could not be loaded';
  return `${why}. The original file was left unchanged. Settings changes are blocked so a later save cannot replace it. Recover archives those original bytes as config.json.rejected-<time> and writes a new default config. Run \`clideck config recover\` in a terminal.`;
}

function isValidConfigPatch(value) {
  if (!isObject(value)
    || Object.keys(value).length > MAX_CONFIG_KEYS
    || jsonSize(value) > MAX_CONFIG_BYTES) return false;
  if (value.defaultCwd !== undefined
    && (typeof value.defaultCwd !== 'string'
      || value.defaultCwd.length > 4096
      || value.defaultCwd.includes('\0'))) return false;
  if (value.prompts !== undefined
    && (!Array.isArray(value.prompts)
      || value.prompts.length > MAX_PROMPTS
      || value.prompts.some((prompt) => !isObject(prompt) || jsonSize(prompt) > MAX_PROMPT_BYTES))) {
    return false;
  }
  if (value.commands !== undefined
    && (!Array.isArray(value.commands)
      || value.commands.length > MAX_COMMANDS
      || value.commands.some((command) => !isValidCommand(command))
      || new Set(value.commands.map((command) => command.id)).size !== value.commands.length)) {
    return false;
  }
  if (value.projects !== undefined
    && (!Array.isArray(value.projects)
      || value.projects.length > MAX_PROJECTS
      || value.projects.some((project) => !isValidProject(project))
      || new Set(value.projects.map((project) => project.id)).size !== value.projects.length)) {
    return false;
  }
  if (value.providerArgs !== undefined && !isValidProviderArgs(value.providerArgs)) return false;
  if (value.archive !== undefined && (!isObject(value.archive)
    || typeof value.archive.enabled !== 'boolean'
    || typeof value.archive.directory !== 'string'
    || value.archive.directory.length > 4096
    || /[\0\r\n]/.test(value.archive.directory)
    || (value.archive.directory !== '' && !isAbsolute(value.archive.directory))
    || (value.archive.enabled && !value.archive.directory.trim()))) return false;
  if (value.about !== undefined && !isValidProfile(value.about)) return false;
  if (value.onboarding !== undefined && !isValidOnboarding(value.onboarding)) return false;
  return true;
}

class ConfigStore {
  constructor(options = {}) {
    this.dataDir = options.dataDir;
    if (!this.dataDir) throw new Error('ConfigStore requires a dataDir.');
    this.path = join(this.dataDir, 'config.json');
    this.recovery = null;
    this.chmod = options.chmod || chmodSync;   // seams for tests
    this.link = options.link || linkSync;
    const freshInstall = options.freshInstall ?? !existsSync(this.dataDir);
    ensurePrivateDataDir(this.dataDir);
    this.document = this.load();
    if (freshInstall && !this.recovery && !existsSync(this.path)) {
      this.update({ onboarding: { completed: false, seenTips: [] } });
    }
  }

  holdRecovery(reason, byteLength) {
    this.recovery = Object.freeze({
      reason,
      byteLength: Number(byteLength) || 0,
      message: recoveryMessage(reason),
    });
    return clone(EMPTY_CONFIG);
  }

  load() {
    this.recovery = null;
    let stat;
    try {
      stat = lstatSync(this.path);
    } catch (error) {
      if (error.code === 'ENOENT') return clone(DEFAULT_CONFIG);
      return this.holdRecovery('unreadable', 0);
    }
    if (stat.isSymbolicLink()) {
      try {
        stat = statSync(this.path);
      } catch {
        return this.holdRecovery('not_a_file', 0);
      }
    }
    if (!stat.isFile()) return this.holdRecovery('not_a_file', stat.size);
    if (stat.size > MAX_CONFIG_BYTES) return this.holdRecovery('too_large', stat.size);
    let bytes;
    try {
      bytes = readFileSync(this.path);
    } catch {
      return this.holdRecovery('unreadable', stat.size);
    }
    let value;
    try {
      value = JSON.parse(bytes.toString('utf8'));
    } catch {
      return this.holdRecovery('malformed_json', bytes.length);
    }
    if (!isValidConfigPatch(value)) return this.holdRecovery('invalid_entries', bytes.length);
    const document = { ...clone(EMPTY_CONFIG), ...value };
    if (jsonSize(document) > MAX_CONFIG_BYTES) return this.holdRecovery('too_large', bytes.length);
    return document;
  }

  recoveryStatus() {
    if (!this.recovery) return null;
    return { ...this.recovery };
  }

  get() {
    return clone(this.document);
  }

  update(patch) {
    this.assertWritable();
    if (!isValidConfigPatch(patch)) {
      const error = new Error('Invalid config update.');
      error.code = 'invalid_config';
      throw error;
    }
    const document = { ...this.document, ...clone(patch) };
    if (patch.about !== undefined) document.about = mergeProfile(this.document.about, patch.about);
    if (patch.onboarding !== undefined) {
      document.onboarding = mergeOnboarding(this.document.onboarding, patch.onboarding);
    }
    return this.replace(document);
  }

  assertWritable() {
    if (!this.recovery) return;
    const error = new Error(this.recovery.message);
    error.code = 'config_recovery_required';
    throw error;
  }

  // Keep the original in place until the replacement succeeds, including on disk errors.
  recover() {
    if (!this.recovery) return { recovered: false, preserved: null, config: this.get() };
    let stat = null;
    try {
      stat = statSync(this.path);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      let linkStat = null;
      try { linkStat = lstatSync(this.path); } catch (linkError) {
        if (linkError.code !== 'ENOENT') throw linkError;
      }
      if (linkStat) {
        const notFile = new Error('config.json is not a regular file, so it was not moved.');
        notFile.code = 'config_recovery_required';
        throw notFile;
      }
    }
    let preserved = null;
    if (stat) {
      if (!stat.isFile()) {
        const error = new Error('config.json is not a regular file, so it was not moved.');
        error.code = 'config_recovery_required';
        throw error;
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      preserved = join(this.dataDir, `config.json.rejected-${stamp}`);
      let suffix = 0;
      while (existsSync(preserved)) {
        suffix += 1;
        preserved = join(this.dataDir, `config.json.rejected-${stamp}-${suffix}`);
      }
      // config.json is never moved: it stays in place until the atomic replace below, so any failure leaves it
      // there. Copy it; a file recovery exists for because it cannot be read cannot be copied, so link it (a second
      // name for the same bytes, needing only directory permission), which the replace then leaves behind.
      try {
        copyFileSync(this.path, preserved, constants.COPYFILE_EXCL);
        try { this.chmod(preserved, 0o600); } catch {}   // best effort: the archive is already complete
      } catch (error) {
        try { unlinkSync(preserved); } catch {}
        if (!['EACCES', 'EPERM'].includes(error.code)) throw error;
        // link(2) does not follow a symlink, so link the real file or the archive would be a second symlink to
        // the target that the replace is about to overwrite.
        try {
          this.link(realpathSync(this.path), preserved);
        } catch (linkError) {
          const refused = new Error('config.json cannot be read or archived by this user (it may belong to another user, for example after running clideck with sudo). Nothing was changed. Fix its owner or permissions, for example sudo chown $USER config.json in the data folder, then run clideck config recover again.');
          refused.code = 'config_recovery_required';
          refused.cause = linkError;
          throw refused;
        }
      }
    }
    const recovery = this.recovery;
    this.recovery = null;
    try {
      this.replace(clone(DEFAULT_CONFIG));
    } catch (error) {
      this.recovery = recovery;
      if (preserved) { try { unlinkSync(preserved); } catch {} }
      throw error;
    }
    return { recovered: true, preserved, config: this.get() };
  }

  replace(document) {
    this.assertWritable();
    if (!isValidConfigPatch(document)) {
      const error = new Error('Config exceeds the size limit.');
      error.code = 'config_too_large';
      throw error;
    }
    // load() accepts a symlinked config.json, so write beside its target and keep the link. Sync before the rename:
    // a power loss must not leave an empty config.json, which would land in the recovery hold.
    let target = this.path;
    try { target = realpathSync(this.path); } catch {}
    const temporary = `${target}.${process.pid}.tmp`;
    const fd = openSync(temporary, 'w', 0o600);
    try {
      writeFileSync(fd, `${JSON.stringify(document, null, 2)}\n`);
      fsyncSync(fd);
    } catch (error) {
      closeSync(fd);
      try { unlinkSync(temporary); } catch {}
      throw error;
    }
    closeSync(fd);
    try {
      renameSync(temporary, target);
    } catch (error) {
      try { unlinkSync(temporary); } catch {}
      throw error;
    }
    this.document = clone(document);
    return this.get();
  }
}

module.exports = {
  ConfigStore,
  DEFAULT_CONFIG,
  STARTER_PROMPTS,
  MAX_CONFIG_BYTES,
  isValidCommand,
  isValidProject,
  isValidConfigPatch,
  recoveryMessage,
};
