// The phone layout (fork): a sessions drawer, a header menu, a composer that owns the keyboard, a row of terminal
// keys, and the visual viewport. Four sections, one `initMobile` that wires them together:
//   createHeader()   the drawer toggle, the "Git"/"..." header buttons, the status dot, the layout select
//   createComposer() the prompt box, the key row and the attach/select/direct/paste/discard buttons
//   createViewport() what "phone layout" means right now: the Desktop/Phone setting, the screen, the keyboard
//   initMobile()     one refresh() that brings all of them in line with the active session
import { closeTerminalDraft, discardDraft, getDraft, setDraft, submitDraft, onDraftChange, registerMobileDraftView } from './ui/terminal-draft.js';
import { pluginCompositionState, onPluginCompositionChange } from './ui/plugin-composition.js';
import { showTerminalTab } from './ui/content-dock.js';
import { resolveImmediateActions, runAction, onActionsChange } from './ui/action-registry.js';
import { pluginActionContext } from './ui/plugin-host.js';
import { createMobileTouchScroll } from './mobile-touch-scroll.js';
import { createMobileSelection } from './mobile-selection.js';
import { isTouchUiEnabled, getTouchUiMode, setTouchUiMode, onTouchUiChange } from './touch-ui.js';
import { writeClipboardText } from './terminal-clipboard.js';
import { store } from './store.js';
import { send } from './ws.js';
import { terminalFocusTarget, mobileTerminalEntry } from './ui/terminal.js';
import { toast } from './ui/toast.js';

const DRAFT_OWNER = '$terminal-draft';

function button(label, text = label) {
  const el = document.createElement('button');
  el.type = 'button';
  el.textContent = text;
  el.setAttribute('aria-label', label);
  return el;
}

// ── header: drawer, menu, status ──────────────────────────────────────────────────────────────────────────

function createHeader({ app, header }) {
  const nav = button('Sessions', '☰');
  nav.className = 'fork-mobile-nav';
  app.prepend(nav);
  const backdrop = button('Close sessions');
  backdrop.className = 'mobile-sidebar-backdrop';
  app.append(backdrop);

  function closeNav(focus = false) {
    const wasOpen = document.body.classList.contains('fork-sidebar-open');
    document.body.classList.remove('fork-sidebar-open');
    nav.setAttribute('aria-expanded', 'false');
    if (focus && wasOpen) nav.focus({ preventScroll: true });
  }
  nav.onclick = () => {
    const open = !document.body.classList.contains('fork-sidebar-open');
    document.body.classList.toggle('fork-sidebar-open', open);
    nav.setAttribute('aria-expanded', String(open));
  };
  backdrop.onclick = () => closeNav(true);
  closeNav();

  const git = button('Git changes', 'Git');
  git.className = 'mobile-git';
  const more = button('Session actions', '•••');
  more.className = 'mobile-more';
  header.append(git, more);

  function closeMenu() {
    document.body.classList.remove('mobile-menu-open');
    more.setAttribute('aria-expanded', 'false');
  }
  more.onclick = () => {
    const open = !document.body.classList.contains('mobile-menu-open');
    document.body.classList.toggle('mobile-menu-open', open);
    more.setAttribute('aria-expanded', String(open));
  };
  closeMenu();

  const indicator = document.createElement('span');
  indicator.className = 'mobile-session-status';
  indicator.setAttribute('role', 'status');
  document.querySelector('.th-id').prepend(indicator);

  const actions = document.querySelector('.th-actions');
  const reload = button('Refresh CliDeck', 'Reload');
  reload.id = 'mobile-page-reload';
  actions.append(reload);

  const mode = document.createElement('select');
  mode.id = 'interface-mode';
  mode.setAttribute('aria-label', 'Interface mode');
  for (const [value, label] of [['auto', 'Auto layout'], ['touch', 'Phone layout'], ['desktop', 'Desktop layout']]) mode.append(new Option(label, value));
  mode.value = getTouchUiMode();
  mode.onchange = () => { setTouchUiMode(mode.value); closeMenu(); };
  actions.append(mode);

  document.addEventListener('click', (event) => {
    if (!actions.contains(event.target) && !more.contains(event.target)) closeMenu();
    if (event.target.closest('.th-actions button')) closeMenu();
  });
  window.addEventListener('orientationchange', () => closeNav());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) closeNav(); });
  window.addEventListener('pageshow', () => closeNav());
  document.querySelector('.sidebar')?.addEventListener('click', (event) => {
    if (event.target.closest('button') && !event.target.closest('.row')) closeNav();
  });

  return {
    git, mode, closeNav, closeMenu,
    // The dot: offline, stopped, or the session's own status.
    paintStatus(session) {
      const state = !store.connected ? 'offline' : session?.live === false ? 'stopped' : session?.status || 'unknown';
      indicator.dataset.state = state;
      indicator.title = state;
      indicator.setAttribute('aria-label', state);
    },
  };
}

// ── composer: prompt box and key row ──────────────────────────────────────────────────────────────────────

function createComposer({ pane, panel, state, refresh }) {
  const root = document.createElement('section');
  root.id = 'mobile-composer';
  root.setAttribute('aria-label', 'Mobile terminal input');
  root.innerHTML = `
    <div id="mobile-voice-slot"></div>
    <div id="mobile-composer-accessories" hidden></div>
    <div id="mobile-selection-actions" class="fork-selection-actions">
      <span id="mobile-selection-status">Drag across terminal text</span>
      <button id="mobile-selection-copy" type="button">Copy</button>
      <button id="mobile-selection-done" type="button">Done</button>
    </div>
    <div class="mobile-composer-editor">
      <button id="mobile-composer-tools" type="button" aria-label="Terminal tools" aria-expanded="false">⌨</button>
      <textarea id="mobile-composer-text" rows="1" maxlength="64000" autocomplete="on" autocorrect="on" autocapitalize="sentences" spellcheck="true" enterkeyhint="send" aria-label="Prompt" placeholder="Write a prompt or command…"></textarea>
      <button id="mobile-composer-send" type="button" aria-label="Send">➤</button>
    </div>
    <div class="mobile-draft-status" role="status"></div>`;
  pane.append(root);
  const editor = root.querySelector('textarea');
  const sendButton = root.querySelector('#mobile-composer-send');
  const tools = root.querySelector('#mobile-composer-tools');
  const accessories = root.querySelector('#mobile-composer-accessories');
  const status = root.querySelector('.mobile-draft-status');
  let toolsOpen = false;
  let keyboardWasUp = false;

  function focusEditor() { if (state.enabled && !editor.disabled && !root.hidden) editor.focus({ preventScroll: true }); }
  function resizeEditor() {
    editor.style.height = '44px';
    editor.style.height = `${Math.min(82, Math.max(44, editor.scrollHeight))}px`;
  }
  function setTools(open) {
    toolsOpen = !!open;
    accessories.hidden = !toolsOpen;
    tools.setAttribute('aria-expanded', String(toolsOpen));
  }
  tools.onclick = () => setTools(!toolsOpen);

  // The key row: terminal keys a phone keyboard lacks, then the buttons that change who owns the input.
  const keyButtons = [];
  for (const [label, data] of [['Esc', '\x1b'], ['Tab', '\t'], ['Up', '\x1b[A'], ['Down', '\x1b[B'], ['Enter', '\r'], ['Ctrl+C', '\x03']]) {
    const key = button(label, { Up: '↑', Down: '↓', Enter: '↵' }[label] || label);
    accessories.append(key);
    keyButtons.push(key);
    key.onclick = () => {
      const s = store.active();
      if (!s || s.live === false || !store.connected) return;
      send({ type: 'input', sessionId: s.id, data, userActivity: true });
      if (keyboardWasUp && !state.direct.has(s.id)) focusEditor();
    };
  }
  const attach = button('Attach files', 'Attach');
  attach.id = 'mobile-composer-attach';
  accessories.append(attach);
  const install = button('Install CliDeck', 'Install');
  install.id = 'mobile-composer-install';
  install.hidden = true;
  accessories.append(install);
  const select = button('Select terminal text', 'Select');
  select.id = 'mobile-selection-toggle';
  accessories.append(select);
  const directButton = button('Direct terminal input', 'Direct');
  accessories.append(directButton);
  const paste = button('Paste draft', 'Paste');
  accessories.append(paste);
  const discard = button('Discard current draft', 'Discard');
  accessories.append(discard);
  discard.onclick = () => {
    const id = store.activeId;
    if (id && confirm('Discard the current unsent draft?')) discardDraft(id);
  };

  const isVoiceActive = () => {
    const composition = pluginCompositionState();
    return !!composition && composition.pluginId !== DRAFT_OWNER;
  };

  function commit(submit = true) {
    const id = store.activeId;
    if (!id || state.direct.has(id)) return;
    const keep = keyboardWasUp || document.activeElement === editor;
    if (submitDraft(id, { submit })) {
      setTools(false);
      if (keep) focusEditor();
    }
  }
  sendButton.onclick = () => commit();
  paste.onclick = () => commit(false);
  directButton.onclick = () => {
    const id = store.activeId;
    if (!id) return;
    state.selection.deactivate();
    if (state.direct.has(id)) state.direct.delete(id); else state.direct.add(id);
    setTools(false);
    refresh();
    if (state.direct.has(id)) terminalFocusTarget()?.focus({ preventScroll: true });
    else focusEditor();
  };
  root.addEventListener('pointerdown', (event) => {
    if (!event.target.closest('button')) return;
    keyboardWasUp = document.activeElement === editor;
    if (event.pointerType !== 'touch') event.preventDefault();
  });
  root.addEventListener('mousedown', (event) => { if (event.target.closest('button')) event.preventDefault(); });

  editor.addEventListener('input', () => {
    if (store.activeId) setDraft(store.activeId, editor.value);
    resizeEditor();
  });
  // Enter sends, Shift+Enter is a newline. A hardware keyboard reports the key; an Android soft keyboard in the
  // middle of a composition reports it as composing (keyCode 229), so the text would get a newline instead. The
  // browser's own line-break request (beforeinput) is the one signal both agree on.
  let shiftEnter = false;
  editor.addEventListener('keydown', (event) => {
    shiftEnter = event.key === 'Enter' && event.shiftKey;
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      commit();
    }
  });
  editor.addEventListener('keyup', () => { shiftEnter = false; });
  editor.addEventListener('beforeinput', (event) => {
    if (event.inputType !== 'insertLineBreak' || shiftEnter) return;
    event.preventDefault();
    commit();
  });
  panel.addEventListener('touchmove', () => { if (state.enabled && document.activeElement === editor) editor.blur(); }, { passive: true });

  let showing = false;
  return {
    root, editor, setTools, focusEditor, resizeEditor,
    // Everything that depends on the session and its draft. Only runs while the composer is on screen.
    refresh(session, live, voice) {
      if (root.hidden) { showing = false; return; }
      const id = session?.id;
      const direct = state.direct.has(id);
      editor.disabled = !live || voice || direct;
      editor.placeholder = direct ? 'Direct input · Tools → Composer' : 'Write a prompt or command…';
      const d = session ? getDraft(id) : null;
      const text = d?.draft || '';
      // Sizing forces a layout, and a hidden editor measures 0, so only resize for new text or a first showing.
      if (editor.value !== text) { editor.value = text; resizeEditor(); } else if (!showing) resizeEditor();
      showing = true;
      discard.disabled = (!text && !d?.attachments.length) || !!d?.sending || voice;
      sendButton.disabled = !live || voice || direct || !d?.canSend;
      paste.disabled = sendButton.disabled;
      tools.disabled = !live || voice;
      attach.disabled = !live || voice;
      directButton.disabled = !live || voice || !store.connected;
      directButton.textContent = direct ? 'Composer' : 'Direct';
      directButton.setAttribute('aria-pressed', String(!!session && direct));
      for (const key of keyButtons) key.disabled = !live || voice || !store.connected;
      select.disabled = !session || voice;
      status.textContent = d?.pending ? 'Attaching file…' : d?.draft && !d.canSend ? d.hint : '';
    },
    isVoiceActive,
    blur: () => editor.blur(),
    isFocused: () => document.activeElement === editor,
  };
}

// ── viewport: what phone layout means right now ───────────────────────────────────────────────────────────

function createViewport({ app, header, state, onChange }) {
  let raf = 0;
  function fit() {
    raf = 0;
    state.enabled = getTouchUiMode() !== 'desktop' && (isTouchUiEnabled() || matchMedia('(max-width:760px)').matches);
    document.body.classList.toggle('mobile-ui', state.enabled);
    header.mode.value = getTouchUiMode();
    const viewport = window.visualViewport;
    const zoomed = Math.abs((viewport?.scale || 1) - 1) > .01;
    if (state.enabled) {
      const height = zoomed ? innerHeight : Math.round(viewport?.height || innerHeight);
      const top = zoomed ? 0 : Math.round(viewport?.offsetTop || 0);
      app.style.setProperty('--mobile-height', `${height}px`);
      app.style.setProperty('--mobile-top', `${top}px`);
      app.classList.toggle('mobile-short', height < 420);
      closeTerminalDraft();
    } else {
      app.style.removeProperty('--mobile-height');
      app.style.removeProperty('--mobile-top');
      app.classList.remove('mobile-short');
      header.closeNav();
      header.closeMenu();
    }
    onChange();
  }
  const schedule = () => { if (!raf) raf = requestAnimationFrame(fit); };
  window.visualViewport?.addEventListener('resize', schedule);
  window.visualViewport?.addEventListener('scroll', schedule);
  window.addEventListener('resize', schedule);
  onTouchUiChange(schedule);
  return { fit };
}

// ── wiring ────────────────────────────────────────────────────────────────────────────────────────────────

export function initMobile() {
  const app = document.querySelector('.app');
  const pane = document.getElementById('rp');
  if (!app || !pane) return;
  const headerEl = document.getElementById('term-head');
  const panel = document.getElementById('term-panel');
  // `direct`: sessions whose terminal takes the keys itself instead of the composer.
  const state = { enabled: false, direct: new Set(), selection: null };

  const header = createHeader({ app, header: headerEl });
  const composer = createComposer({ pane, panel, state, refresh: () => refresh() });
  const { root, editor } = composer;
  let attachedTerm = null;

  state.selection = createMobileSelection({
    getActiveId: () => store.activeId,
    getEntry: mobileTerminalEntry,
    available: () => state.enabled,
    isToggleDisabled: composer.isVoiceActive,
    writeText: writeClipboardText,
    onActivate: () => { showTerminalTab(); composer.setTools(false); editor.blur(); },
    onModeChange: () => refresh(),
    onCopied: (length) => toast.success({ title: 'Copied', body: `${length} characters copied.` }),
    onEmptyCopy: () => toast.info({ title: 'Nothing to copy', body: 'Selection contained only blank spaces.' }),
    onCopyError: () => toast.error({ title: 'Copy failed', body: 'Allow clipboard access and try again.' }),
  });
  const selection = state.selection;
  const scroll = createMobileTouchScroll({
    isSelectionActive: () => !state.enabled || selection.isActive() || panel.hidden || document.hidden,
    isNativeScroll: () => store.active()?.nativeScroll === true,
    sendInput: (data) => {
      const s = store.active();
      if (state.enabled && !document.hidden && !panel.hidden && store.connected && s && s.live !== false) send({ type: 'input', sessionId: s.id, data });
    },
    onDragClaim: () => editor.blur(),
    onLongPress: () => { if (state.enabled && !panel.hidden) selection.activate(); },
  });
  // There is one terminal for all sessions, so selection and touch scrolling attach to it once.
  function attachTerminal() {
    const entry = mobileTerminalEntry();
    if (!entry || entry.term === attachedTerm) return;
    attachedTerm = entry.term;
    selection.attach(entry.term, entry.host);
    scroll.attach(entry.term, entry.host);
  }

  const gitAction = () => resolveImmediateActions('terminal.header', pluginActionContext('terminal', ''))
    .find((a) => (a.pluginId === 'fork-changes' || a.pluginId === 'git-diff') && a.id === 'open');
  header.git.onclick = async () => {
    composer.blur();
    header.closeMenu();
    composer.setTools(false);
    await runAction(gitAction());
  };
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    header.closeNav(true);
    header.closeMenu();
    composer.setTools(false);
  });

  function refresh() {
    const s = store.active();
    const live = !!s && s.live !== false;
    const voice = composer.isVoiceActive();
    header.paintStatus(s);
    const terminalVisible = !panel.hidden;
    if (attachedTerm && (!terminalVisible || !state.enabled || document.hidden)) scroll.interrupt();
    root.hidden = !state.enabled || !s || (!terminalVisible && !voice);
    root.classList.toggle('voice-active', voice);
    root.classList.toggle('direct-active', !!s && state.direct.has(s.id));
    // A voice plugin's panel lives in the composer on a phone and in the terminal panel otherwise.
    const shell = document.querySelector('.plugin-composition:not(.terminal-draft)');
    if (shell) {
      const target = state.enabled ? root.querySelector('#mobile-voice-slot') : panel;
      if (shell.parentElement !== target) target.append(shell);
    }
    // The terminal's own input belongs to the composer on a phone unless the session is in Direct mode.
    const textarea = terminalFocusTarget();
    if (textarea) {
      const owns = state.enabled && (!s || !state.direct.has(s.id) || voice || !terminalVisible);
      textarea.disabled = owns;
      textarea.readOnly = owns || !live;
      if (owns) {
        textarea.setAttribute('inputmode', 'none');
        if (document.activeElement === textarea) textarea.blur();
      } else textarea.removeAttribute('inputmode');
    }
    // On a desktop the rest is the composer's, and it is not there.
    if (!state.enabled) return;
    header.git.disabled = !s || !gitAction();
    if (!terminalVisible && composer.isFocused()) composer.blur();
    composer.refresh(s, live, voice);
  }
  registerMobileDraftView({
    enabled: () => state.enabled,
    open: ({ focus }) => {
      state.direct.delete(store.activeId);
      selection.deactivate();
      refresh();
      if (focus) composer.focusEditor();
    },
  });
  const viewport = createViewport({ app, header, state, onChange: () => { selection.refresh(); refresh(); } });

  onDraftChange((id) => { if (id === store.activeId) refresh(); });
  onPluginCompositionChange(refresh);
  onActionsChange(refresh);
  store.on('session:update', (id) => { if (id === store.activeId) refresh(); });
  store.on('connection', refresh);
  store.on('session:remove', (id) => { state.direct.delete(id); refresh(); });
  store.on('active', () => {
    header.closeNav();
    header.closeMenu();
    composer.setTools(false);
    attachTerminal();
    if (attachedTerm) scroll.interrupt();   // a flick or long press began on the previous session
    selection.refresh();
    refresh();
  });
  document.addEventListener('visibilitychange', refresh);
  panel.addEventListener('click', (event) => { if (event.target.closest('.scroll-btn') && attachedTerm) scroll.interrupt(); });
  new MutationObserver(refresh).observe(panel, { attributes: true, attributeFilter: ['hidden'] });
  attachTerminal();
  viewport.fit();
}
