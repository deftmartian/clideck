const { execFile } = require('child_process');
const { NETWORK_EXEMPT } = require('./network-guard');

function openProjectPath(cwd, options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const run = options.execFile || execFile;
  if (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    return Promise.resolve({
      success: false,
      code: 'headless',
      headless: true,
      error: 'No graphical desktop is available.',
    });
  }
  const command = platform === 'darwin'
    ? 'open'
    : platform === 'win32' ? 'explorer' : 'xdg-open';
  return new Promise((resolve) => {
    // Fork: opening a folder hands off to the desktop; it is not CliDeck network activity.
    run(command, [cwd], { shell: false, [NETWORK_EXEMPT]: 'desktop hand-off' }, (error) => {
      resolve(error
        ? { success: false, code: 'open_failed', error: error.message }
        : { success: true });
    });
  });
}

module.exports = { openProjectPath };
