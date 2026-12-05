// Fork: the dictation and read-aloud shortcut defaults moved off bare F4 / F5 onto the Ctrl+Alt layer.
// The plugin manager saves a plugin's whole resolved settings on any change, so an install that ever touched a
// setting of either plugin has the old default stored as if it were a choice. Once per config, replace a stored
// value that is exactly the old default with the new one; any other stored value is left alone. A deliberate
// F4 / F5 is reset by this too, and can be re-recorded in the plugin's settings.
const { existsSync, writeFileSync } = require('fs');
const { join } = require('path');
// The marker is a file beside the config, not a config key: the config document is broadcast to clients and
// compared by tests, and a backup restore must not clear it.
const MARKER = '.fork-shortcut-defaults-v1';
const MOVES = [
  { plugin: 'smart-dictation', key: 'shortcut', from: 'F4', to: 'Ctrl+Alt+KeyM' },
  { plugin: 'supertonic', key: 'shortcut', from: 'F5', to: 'Ctrl+Alt+KeyR' },
];
const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

// Returns the plugin ids whose stored shortcut changed. A config held for recovery is left untouched and unmarked.
function migrateShortcutDefaults(configStore, dataDir) {
  if (!configStore || typeof configStore.get !== 'function' || !dataDir) return [];
  const marker = join(dataDir, MARKER);
  if (existsSync(marker)) return [];
  const config = configStore.get();
  const plugins = isObject(config.plugins) ? config.plugins : {};
  const changed = [];
  for (const move of MOVES) {
    const state = plugins[move.plugin];
    if (isObject(state) && isObject(state.settings) && state.settings[move.key] === move.from) {
      plugins[move.plugin] = { ...state, settings: { ...state.settings, [move.key]: move.to } };
      changed.push(move.plugin);
    }
  }
  try {
    if (changed.length) configStore.update({ plugins });
    else if (typeof configStore.assertWritable === 'function') configStore.assertWritable();
    writeFileSync(marker, 'done\n', { mode: 0o600 });
  } catch { return []; }
  return changed;
}

module.exports = { migrateShortcutDefaults, SHORTCUT_MIGRATION_MARKER: MARKER };
