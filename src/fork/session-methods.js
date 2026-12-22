'use strict';
// Fork-only AgentSession methods, mixed into the prototype by src/session.js
// (Object.assign(AgentSession.prototype, …)), so upstream's session.js carries one line for them.
const BRACKETED_PASTE_START = '\x1b[200~';
const BRACKETED_PASTE_END = '\x1b[201~';

module.exports = {
  releaseGrokPrompt() {
    if (this.provider.id !== 'grok') return;
    this.grokActivePromptId = '';
  },

  // Grok can deliver an older turn ending after the next UserPromptSubmit.
  // Missing IDs are session-wide backstops; unseen IDs can be bash-mode turns.
  grokHookIgnored(route, payload) {
    if (this.provider.id !== 'grok') return false;
    if (payload.subagentType || payload.subagent_type) return true;
    const promptId = typeof payload.promptId === 'string' ? payload.promptId
      : (typeof payload.prompt_id === 'string' ? payload.prompt_id : '');
    if (route === 'start') {
      if (promptId) this.grokSeenPromptIds.add(promptId);
      if (this.grokSeenPromptIds.size > 256) this.grokSeenPromptIds.delete(this.grokSeenPromptIds.values().next().value);
      this.grokActivePromptId = promptId;
      return false;
    }
    const ending = route === 'stop' || route === 'stop-failure' || route === 'stop-cancelled' || route === 'idle';
    if (!ending) return false;
    if (route === 'idle') {
      const kind = payload.notificationType || payload.notification_type || '';
      if (kind && kind !== 'idle_prompt') return true;
    }
    return Boolean(promptId && this.grokSeenPromptIds.has(promptId) && promptId !== this.grokActivePromptId);
  },

  clearPendingInput() {
    clearTimeout(this.inputSubmitTimer);
    this.inputSubmitTimer = null;
    this.queuedInput = [];
    this.queuedInputBytes = 0;
    this.attachmentFrames = null;
  },

  writeAttachmentDraft(frames, submit, { fromUser = false } = {}) {
    if (!Array.isArray(frames) || !frames.length || frames.length > 33
      || frames.some(frame => typeof frame !== 'string' || !frame.startsWith(BRACKETED_PASTE_START) || !frame.endsWith(BRACKETED_PASTE_END))
      || frames.reduce((bytes, frame) => bytes + Buffer.byteLength(frame), 0) > 66 * 1024
      || this.pendingSubmission?.reset   // a /clear in flight holds input and would replay the frames out of order
      || this.inputSubmitTimer || !this.terminal || this.closed || this.closeRequested) return false;
    this.attachmentFrames = [...frames.slice(1), ...(submit ? ['\r'] : [])];
    this.writeInput(frames[0], { fromUser });
    // Native image decoding is asynchronous; keep frames separate and pacing alive across browser navigation.
    this.inputSubmitTimer = setTimeout(() => this.flushInputSubmit(), 1700);
    return true;
  },

  flushInputSubmit() {
    clearTimeout(this.inputSubmitTimer);
    this.inputSubmitTimer = null;
    if (this.attachmentFrames?.length) {
      const frame = this.attachmentFrames.shift();
      if (this.closed) { this.attachmentFrames = null; return; }
      this.writeInput(frame, { replay: true });
      this.inputSubmitTimer = setTimeout(() => this.flushInputSubmit(), frame === '\r' ? 0 : 1700);
      return;
    }
    const attachment = this.attachmentFrames;
    this.attachmentFrames = null;
    const queued = this.queuedInput;
    this.queuedInput = [];
    this.queuedInputBytes = 0;
    if (this.closed) return;
    if (!attachment) this.writeInput('\r', { replay: true });
    for (const data of queued) this.writeInput(data, { replay: true });
  },
};
