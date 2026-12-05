import { attachPickedFiles } from './fork-files-dock.js';
import { stageFiles, initAttachmentTray } from './ui/attachments.js';
import { store } from './store.js';
import { terminalSelection } from './ui/terminal.js';
import { copyTrimmedTerminalSelection, writeClipboardText } from './terminal-clipboard.js';
import { toast } from './ui/toast.js';
import { registerHotkey, unregisterHotkey } from './ui/hotkeys.js';
import { trimCopyShortcut, onTrimCopyShortcut, withChord } from './fork-keys.js';

export function initClipboard() {
  initAttachmentTray();
  document.addEventListener('paste', event => {
    // Rich clipboard content can contain an image representation of the text.
    if (event.clipboardData?.getData('text/plain')) return;
    const files = [...(event.clipboardData?.items || [])].filter(item => item.kind === 'file').map(item => item.getAsFile()).filter(Boolean);
    const session = store.active();
    if (!files.length || !session || session.live === false || !document.getElementById('rp')?.contains(event.target) || event.target?.closest?.('.side-term, .files-dock')) return;
    event.preventDefault(); event.stopImmediatePropagation();
    void stageFiles(session, files);
  }, true);
  // The file input behind both Attach buttons (the header's and the phone composer's). It is this module's own;
  // the id is what the phone layout's tests and styles know it by.
  let picker = document.getElementById('mobile-composer-file');
  if (!picker) {
    picker = document.createElement('input'); picker.id = 'mobile-composer-file'; picker.type = 'file'; picker.multiple = true; picker.hidden = true;
    document.body.append(picker);
  }
  const attach = document.getElementById('mobile-composer-attach');
  let pickerSessionId = null;
  const openPicker = () => {
    const session = store.active();
    if (!session || session.closed || session.live === false) return;
    pickerSessionId = session.id;
    picker?.click();
  };
  attach?.addEventListener('click', openPicker);
  const desktopAttach = document.createElement('button'); desktopAttach.id = 'terminal-attach'; desktopAttach.type = 'button'; desktopAttach.textContent = 'Attach'; desktopAttach.setAttribute('aria-label', 'Attach files'); desktopAttach.onclick = openPicker;
  document.querySelector('.th-actions')?.append(desktopAttach);
  const syncAttach = () => {
    const session = store.active();
    desktopAttach.disabled = !session || session.closed || session.live === false;
  };
  for (const event of ['active', 'session:update', 'session:remove']) store.on(event, syncAttach);
  syncAttach();
  picker?.addEventListener('change', () => {
    const hadPicker = pickerSessionId !== null;
    const session = hadPicker ? store.sessions.get(pickerSessionId) : store.active();
    const files = [...picker.files];
    picker.value = '';
    if (files.length && session && !session.closed && session.live !== false) {
      // Exactly as before the dock, whether it is open or not: images to the image store, other files per the
      // attachment rules. The dock only refreshes afterwards.
      void attachPickedFiles(session, files);
    }
    pickerSessionId = null;
  });
  const trim = async () => {
    const text = terminalSelection();
    if (!text.trim()) { toast.info({ title: 'Trim & Copy', body: 'Select terminal text first.' }); return; }
    try {
      const result = await copyTrimmedTerminalSelection(text, writeClipboardText);
      toast.success({ title: 'Copied', body: `${result.saved || 0} padding characters removed.` });
    } catch (error) { toast.error({ title: 'Copy failed', body: error.message }); }
  };
  const button = document.createElement('button'); button.type = 'button'; button.textContent = '✂'; button.title = withChord('Trim & Copy', trimCopyShortcut()); button.setAttribute('aria-label', 'Trim and copy terminal selection'); button.onclick = trim;
  document.querySelector('.th-actions')?.append(button);
  // Handled inside xterm's key pipeline, before it clears selection or sends escape bytes. The chord is
  // remappable (Settings > Behavior); the tooltip follows it.
  let bound = null;
  const bind = () => {
    if (bound) unregisterHotkey('trim-copy', bound);
    bound = null;
    const combo = trimCopyShortcut();
    button.title = withChord('Trim & Copy', combo);
    if (combo && registerHotkey('trim-copy', combo, event => { if (!event.repeat) trim(); })) bound = combo;
  };
  bind(); onTrimCopyShortcut(bind);
  button.addEventListener('mousedown', event => event.preventDefault());
}
