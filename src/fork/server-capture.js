'use strict';

const { installScrollbackPreservation } = require(require('../static').publicFile('/js/terminal-scrollback.js'));
const { Terminal } = require('@xterm/headless');
const { SerializeAddon } = require('@xterm/addon-serialize');
const { requireTerminalSize } = require('./terminal-size');
const { trimUtf8Prefix } = require('./replay-ring');

const SCROLLBACK_LINES = 5000;
const MENU_LINES = 80;
const SNAPSHOT_SCROLLBACK_LINES = 1000;
const MAX_SNAPSHOT_BYTES = 1024 * 1024;
const CAPTURE_HIGH_WATER = 1024 * 1024;
const CAPTURE_RECOVERY = 256 * 1024;

function integer(value, fallback) {
  return Number.isSafeInteger(value) ? value : fallback;
}

class ServerCapture {
  constructor({ cols, rows, onReply, onPause, onResume } = {}) {
    const size = requireTerminalSize(cols, rows);
    this.terminal = new Terminal({
      cols: size.cols,
      rows: size.rows,
      scrollback: SCROLLBACK_LINES,
      allowProposedApi: true,
    });
    installScrollbackPreservation(this.terminal);
    this.serializer = new SerializeAddon();
    this.terminal.loadAddon(this.serializer);
    this.processedSeq = 0;
    this.enqueuedSeq = 0;
    this.queuedBytes = 0;
    this.queue = [];
    this.waiters = [];
    this.operationWaiters = [];
    this.enqueuedOperation = 0;
    this.processedOperation = 0;
    this.processing = false;
    this.drainScheduled = false;
    this.sourcePaused = false;
    this.writePasses = 0;
    this.disposed = false;
    this.suppressRepliesUntilSeq = 0;
    this.onReply = typeof onReply === 'function' ? onReply : () => {};
    this.onPause = typeof onPause === 'function' ? onPause : () => {};
    this.onResume = typeof onResume === 'function' ? onResume : () => {};
    this.replyDisposable = this.terminal.onData(data => {
      if (this.processedSeq < this.suppressRepliesUntilSeq) return;
      this.onReply(data);
    });
  }

  _pauseIfNeeded() {
    if (this.sourcePaused || this.queuedBytes < CAPTURE_HIGH_WATER) return;
    this.sourcePaused = true;
    this.onPause();
  }

  _resumeIfReady() {
    if (!this.sourcePaused || this.queuedBytes >= CAPTURE_RECOVERY) return;
    this.sourcePaused = false;
    this.onResume();
  }

  _scheduleDrain() {
    if (this.processing || this.drainScheduled || this.disposed) return;
    this.drainScheduled = true;
    setImmediate(() => {
      this.drainScheduled = false;
      this._drain();
    });
  }

  _resolveWaiters() {
    const pending = [];
    for (const waiter of this.waiters) {
      if (this.disposed || waiter.atSeq <= this.processedSeq) waiter.resolve(!this.disposed);
      else pending.push(waiter);
    }
    this.waiters = pending;
    const operationPending = [];
    for (const waiter of this.operationWaiters) {
      if (this.disposed || waiter.operation <= this.processedOperation) waiter.resolve(!this.disposed);
      else operationPending.push(waiter);
    }
    this.operationWaiters = operationPending;
  }

  _drain() {
    if (this.processing || this.disposed) return;
    const first = this.queue.shift();
    if (!first) {
      this._resumeIfReady();
      return;
    }
    if (first.type === 'resize') {
      if (!this.disposed) this.terminal.resize(first.cols, first.rows);
      this.processedSeq = Math.max(this.processedSeq, first.atSeq);
      this.processedOperation = Math.max(this.processedOperation, first.operation);
      this._resolveWaiters();
      this._scheduleDrain();
      return;
    }

    if (first.type === 'noop') {
      if (!this.disposed) this.processedSeq = Math.max(this.processedSeq, first.atSeq);
      this.processedOperation = Math.max(this.processedOperation, first.operation);
      this._resolveWaiters();
      this._scheduleDrain();
      return;
    }

    const writes = [first];
    while (this.queue[0]?.type === 'write' && this.queue[0].suppressReplies === first.suppressReplies) {
      writes.push(this.queue.shift());
    }
    const data = writes.length === 1 ? first.data : writes.map(item => item.data).join('');
    const bytes = writes.reduce((total, item) => total + item.bytes, 0);
    const atSeq = writes[writes.length - 1].atSeq;
    this.processing = true;
    this.writePasses += 1;
    this.terminal.write(data, () => {
      this.processing = false;
      this.queuedBytes = Math.max(0, this.queuedBytes - bytes);
      if (!this.disposed) this.processedSeq = Math.max(this.processedSeq, atSeq);
      this.processedOperation = Math.max(
        this.processedOperation,
        writes[writes.length - 1].operation,
      );
      this._resolveWaiters();
      this._resumeIfReady();
      this._scheduleDrain();
    });
  }

  barrier(atSeq = this.enqueuedSeq) {
    const target = Number(atSeq);
    if (!Number.isSafeInteger(target) || target < 0) {
      return Promise.reject(new RangeError('capture barrier sequence must be a non-negative safe integer'));
    }
    if (this.disposed || target <= this.processedSeq) return Promise.resolve(!this.disposed);
    return new Promise(resolve => {
      this.waiters.push({ atSeq: target, resolve });
      this._scheduleDrain();
    });
  }

  operationBarrier(operation = this.enqueuedOperation) {
    if (this.disposed || operation <= this.processedOperation) return Promise.resolve(!this.disposed);
    return new Promise(resolve => {
      this.operationWaiters.push({ operation, resolve });
      this._scheduleDrain();
    });
  }

  write(data, atSeq, { suppressReplies = false } = {}) {
    if (this.disposed) return Promise.resolve(false);
    const text = String(data || '');
    const targetSeq = Number(atSeq);
    if (!Number.isSafeInteger(targetSeq) || targetSeq < this.enqueuedSeq) {
      return Promise.reject(new RangeError('capture writes must have monotonic sequence numbers'));
    }
    const suppress = Boolean(suppressReplies);
    if (suppress) this.suppressRepliesUntilSeq = Math.max(this.suppressRepliesUntilSeq, targetSeq);
    this.enqueuedSeq = targetSeq;
    if (text) {
      const bytes = Buffer.byteLength(text);
      const operation = ++this.enqueuedOperation;
      const last = this.queue[this.queue.length - 1];
      if (last?.type === 'write' && last.suppressReplies === suppress) {
        last.data += text;
        last.bytes += bytes;
        last.atSeq = targetSeq;
        last.operation = operation;
      } else {
        this.queue.push({ type: 'write', data: text, bytes, atSeq: targetSeq, operation, suppressReplies: suppress });
      }
      this.queuedBytes += bytes;
      this._pauseIfNeeded();
    } else if (!this.processing && this.queue.length === 0) {
      this.processedSeq = Math.max(this.processedSeq, targetSeq);
      this._resolveWaiters();
    } else {
      const last = this.queue[this.queue.length - 1];
      if (last) last.atSeq = Math.max(last.atSeq, targetSeq);
      else {
        const operation = ++this.enqueuedOperation;
        this.queue.push({ type: 'noop', atSeq: targetSeq, operation });
      }
    }
    this._scheduleDrain();
    return this.barrier(targetSeq);
  }

  resize(cols, rows) {
    if (this.disposed) return Promise.resolve(false);
    const size = requireTerminalSize(cols, rows);
    const operation = ++this.enqueuedOperation;
    this.queue.push({ type: 'resize', ...size, atSeq: this.enqueuedSeq, operation });
    this._scheduleDrain();
    return this.operationBarrier(operation);
  }

  async lines({ atSeq = this.enqueuedSeq, limit = SCROLLBACK_LINES } = {}) {
    const operation = this.enqueuedOperation;
    await Promise.all([this.barrier(atSeq), this.operationBarrier(operation)]);
    if (this.disposed) return [];
    const buffer = this.terminal.buffer.active;
    const count = Math.min(SCROLLBACK_LINES, Math.max(1, integer(limit, SCROLLBACK_LINES)));
    const lines = [];
    for (let index = Math.max(0, buffer.length - count); index < buffer.length; index += 1) {
      const line = buffer.getLine(index);
      if (line) lines.push(line.translateToString(true));
    }
    return lines;
  }

  async snapshot(requestedScrollback = SNAPSHOT_SCROLLBACK_LINES, atSeq = this.enqueuedSeq) {
    const operation = this.enqueuedOperation;
    await Promise.all([this.barrier(atSeq), this.operationBarrier(operation)]);
    if (this.disposed) throw new Error('terminal capture is disposed');
    let scrollback = Math.min(
      SNAPSHOT_SCROLLBACK_LINES,
      Math.max(0, integer(requestedScrollback, SNAPSHOT_SCROLLBACK_LINES)),
    );
    while (true) {
      // SerializeAddon preserves tracking but omits the mouse wire encoding.
      // Read the pinned xterm service so reconnect cannot turn SGR reports into legacy bytes.
      const encoding = this.terminal._core.mouseStateService.activeEncoding;
      const mouseMode = encoding === 'SGR' ? '\x1b[?1006h' : encoding === 'SGR_PIXELS' ? '\x1b[?1016h' : '';
      const data = this.serializer.serialize({ scrollback }) + '\x1b[?1006l\x1b[?1016l' + mouseMode;
      const bytes = Buffer.byteLength(data);
      if (bytes <= MAX_SNAPSHOT_BYTES) {
        return {
          data,
          bytes,
          scrollback,
          atSeq: this.processedSeq,
          cols: this.terminal.cols,
          rows: this.terminal.rows,
        };
      }
      if (scrollback === 0) {
        const suffix = '\x1b[?1006l\x1b[?1016l' + mouseMode;
        const prefix = '\x1b[0m';
        const buffer = this.terminal.buffer.active;
        const startRow = Math.max(0, buffer.length - this.terminal.rows);
        const viewportLines = [];
        for (let index = startRow; index < buffer.length; index += 1) {
          const line = buffer.getLine(index);
          if (line) viewportLines.push(line.translateToString(true));
        }
        let plain = viewportLines.join('\r\n');
        const budget = MAX_SNAPSHOT_BYTES - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
        const plainBytes = Buffer.byteLength(plain);
        if (plainBytes > budget) {
          plain = trimUtf8Prefix(plain, plainBytes - budget).data;
        }
        const fallback = prefix + plain + suffix;
        return {
          data: fallback,
          bytes: Buffer.byteLength(fallback),
          scrollback: 0,
          truncated: true,
          atSeq: this.processedSeq,
          cols: this.terminal.cols,
          rows: this.terminal.rows,
        };
      }
      scrollback = Math.floor(scrollback / 2);
    }
  }

  stats() {
    return {
      processedSeq: this.processedSeq,
      enqueuedSeq: this.enqueuedSeq,
      queuedBytes: this.queuedBytes,
      paused: this.sourcePaused,
      writePasses: this.writePasses,
    };
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.queue = [];
    this.queuedBytes = 0;
    if (this.sourcePaused) {
      this.sourcePaused = false;
      this.onResume();
    }
    this._resolveWaiters();
    try { this.replyDisposable?.dispose(); } catch {}
    try { this.serializer.dispose(); } catch {}
    try { this.terminal.dispose(); } catch {}
  }
}

module.exports = {
  CAPTURE_HIGH_WATER,
  CAPTURE_RECOVERY,
  MAX_SNAPSHOT_BYTES,
  MENU_LINES,
  SCROLLBACK_LINES,
  SNAPSHOT_SCROLLBACK_LINES,
  ServerCapture,
};
