// At engine start, bring hook entries that an earlier CliDeck wrote up to date: fork.15 left Antigravity entries
// without a provider tag and Grok entries pointing at a deleted helper, and both stayed that way until that agent's
// next CliDeck launch. Only entries CliDeck owns are touched, and nothing is created: a missing file stays missing.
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
    if (antigravity.hasCliDeckHook(antigravityRoot)) {
      const result = antigravity.ensureAntigravityHooks({ configRoot: antigravityRoot });
      if (result.error) log(`[hooks] Antigravity hooks not repaired: ${result.error}`);
      else if (result.changed) rewritten.push(result.path);
    }
  } catch (error) { log(`[hooks] Antigravity hooks not repaired: ${error.message}`); }
  return rewritten;
}

module.exports = { repairInstalledHooks };
