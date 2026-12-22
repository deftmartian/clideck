const { version } = require('../package.json');
module.exports = {
  // Shown in About and the startup footer: follow the engine package, not a hand-kept copy.
  extraMetadata: { version },
  appId: 'dev.clideck.desktop', productName: 'CliDeck',
  directories: { output: 'dist', buildResources: 'assets' },
  files: ['main.cjs', 'preload.cjs', 'lib/**', 'renderer/**', 'assets/**', 'package.json'],
  extraResources: [{ from: '.staging/runtime', to: 'runtime' }],
  asar: true, npmRebuild: false,
  // The engine runs on the staged ordinary Node, never on Electron's: switch off the Node entry points a packaged app
  // would otherwise honour (ELECTRON_RUN_AS_NODE, NODE_OPTIONS, --inspect) and load only from the asar.
  electronFuses: { runAsNode: false, enableNodeOptionsEnvironmentVariable: false, enableNodeCliInspectArguments: false,
    onlyLoadAppFromAsar: true },
  mac: {
    category: 'public.app-category.developer-tools', target: ['dmg', 'zip'],
    icon: 'assets/icon.icns', hardenedRuntime: true,
    extendInfo: { NSMicrophoneUsageDescription: 'CliDeck uses your microphone for voice and dictation plugins.' },
  },
  win: { target: ['nsis'], icon: 'assets/icon.ico' },
  nsis: { oneClick: false, allowToChangeInstallationDirectory: true },
  linux: { target: ['AppImage', 'deb'], category: 'Development', icon: 'assets/icon.png' },
};
