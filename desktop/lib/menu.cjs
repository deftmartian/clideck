// The application menu template, kept free of Electron so a test can inspect it.
// Off macOS a menu accelerator is a Ctrl chord that Electron handles before the page, so Ctrl+W, N, F, Y, J and Q would
// never reach the terminal (and Ctrl+Q would quit). There the page's own hotkeys (public/js/ui/hotkeys.js) own the
// keys and the menu shows none; only Settings keeps its chord, which no shell binds.
function menuTemplate({ mac, action, quit, closeWindow, systemLink, showLogs }) {
  const acc = (accelerator, keep) => (mac || keep ? accelerator : undefined);
  const menuItem = (label, accelerator, id, keep) => ({ label, accelerator: acc(accelerator, keep), click: () => action(id) });
  // Role items default to registered accelerators (Ctrl+R reload, Ctrl+C and the rest of the edit menu); off macOS they
  // are displayed by the menu role but not registered, so the terminal keeps them.
  const role = name => (mac ? { role: name } : { role: name, registerAccelerator: false });
  return [
    { label: 'CliDeck', submenu: [{ role: 'about' }, menuItem('Settings…', 'CmdOrCtrl+,', 'settings', true),
      menuItem('Check for Updates…', undefined, 'check-updates'), { type: 'separator' },
      ...(mac ? [{ role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }] : []),
      { label: 'Quit CliDeck', accelerator: acc('CmdOrCtrl+Q'), click: quit }] },
    { label: 'File', submenu: [menuItem('New Session', 'CmdOrCtrl+N', 'new-session'),
      menuItem('New Project', 'CmdOrCtrl+Shift+N', 'new-project'), { type: 'separator' },
      menuItem('Close Tab', 'CmdOrCtrl+W', 'close-tab'), { label: 'Close Window', accelerator: acc('CmdOrCtrl+Shift+W'), click: closeWindow }] },
    { label: 'Edit', submenu: [role('undo'), role('redo'), { type: 'separator' }, role('cut'), role('copy'), role('paste'),
      role('selectAll')] },
    { label: 'View', submenu: [menuItem('Toggle Sidebar', 'Ctrl+Command+S', 'toggle-sidebar'),
      menuItem('Find', 'CmdOrCtrl+F', 'find'), menuItem('Conversation History', 'CmdOrCtrl+Y', 'history'),
      { type: 'separator' }, role('reload'), role('forceReload'), role('resetZoom'), role('zoomIn'), role('zoomOut'),
      { type: 'separator' }, { role: 'togglefullscreen' }] },
    { label: 'Go', submenu: [menuItem('Next Session', 'Ctrl+Tab', 'next-session', true), menuItem('Previous Session', 'Ctrl+Shift+Tab', 'prev-session', true),
      menuItem('Next Unread', 'CmdOrCtrl+J', 'next-unread'), { type: 'separator' },
      ...Array.from({ length: 9 }, (_, i) => menuItem(`Session ${i + 1}`, `CmdOrCtrl+${i + 1}`, `session-${i + 1}`))] },
    // Electron's windowMenu role adds Close (Ctrl+W) and Minimize (Ctrl+M) off macOS: build it by hand there.
    mac ? { role: 'windowMenu' } : { label: 'Window', submenu: [role('minimize'), role('close')] },
    { label: 'Help', submenu: [
      { label: 'CliDeck Help', click: () => { void systemLink('https://clideck.dev'); } },
      { label: 'Show Logs', click: showLogs },
    ] },
  ];
}
module.exports = { menuTemplate };
