// At engine start, bring hook entries that an earlier CliDeck wrote up to date: fork.15 left Grok entries pointing at
// a deleted helper until the next Grok launch, and fork.20 and older left a global Antigravity entry that per-launch
// hooks replaced. Only entries CliDeck owns are touched, and nothing is created: a missing file stays missing.
const grokHooks = require('./grok-hooks');
const antigravity = require('./antigravity-hooks');

// Returns the list of files it rewrote. Never throws.
function repairInstalledHooks({ grokRoot, antigravityRoot, log = () => {} } = {}) {
  const rewritten = [];
  try {
    const root = grokRoot || require('path').join(require('os').homedir(), '.grok');
    if (grokHooks.hasCliDeckEntries(root) && !grokHooks.complete(root)) {
      const result = grokHooks.install(root);
      if (result.success) rewritten.push(grokHooks.configPath(root));
      else log(`[hooks] Grok hooks not repaired: ${result.message}`);
    }
  } catch (error) { log(`[hooks] Grok hooks not repaired: ${error.message}`); }
  try {
    const result = antigravity.removeOldAntigravityHook({ configRoot: antigravityRoot });
    if (result.error) log(`[hooks] Old Antigravity hook not removed: ${result.error}`);
    else if (result.changed) rewritten.push(result.path);
  } catch (error) { log(`[hooks] Antigravity hooks not repaired: ${error.message}`); }
  return rewritten;
}

module.exports = { repairInstalledHooks };
