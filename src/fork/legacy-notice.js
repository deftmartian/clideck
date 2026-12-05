'use strict';
// The fork no longer imports v1 data (UPGRADING.md). A v1 user who starts it on a fresh default data directory
// would otherwise see an empty sidebar with no explanation, so say so once, at startup.
const { existsSync } = require('fs');
const { homedir } = require('os');
const { join, resolve } = require('path');

function legacyDataNotice({ dataDir, defaultDataDir, freshInstall, home = homedir() }) {
  if (!freshInstall || resolve(dataDir) !== resolve(defaultDataDir)) return null;
  const legacy = join(home, '.clideck');
  if (!existsSync(join(legacy, 'sessions.json')) && !existsSync(join(legacy, 'config.json'))) return null;
  return `Found CliDeck v1 data in ${legacy}. This version does not import it or remove v1 agent hooks. `
    + 'To bring sessions across, install an older CliDeck 2.x fork, start it once to import, then upgrade. See UPGRADING.md.';
}

module.exports = { legacyDataNotice };
