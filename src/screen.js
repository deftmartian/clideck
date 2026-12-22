const { isRegionalIndicator, wcwidth } = require('./wcwidth');

const DEFAULT_HISTORY_LINES = 2000;
const CONTINUATION = Symbol('wide-cell-continuation');

function positiveNumber(value, fallback = 1) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

// `omitFaint` renders faint (SGR 2) cells as blanks: Claude Code draws its input placeholder
// ("Try …") faint, and an input prompt holding only a placeholder is empty.
function rowText(row, omitFaint = false) {
  let last = row.length - 1;
  while (last >= 0 && row[last] === undefined) last -= 1;
  let output = '';
  for (let index = 0; index <= last; index += 1) {
    const cell = row[index];
    if (cell === CONTINUATION) continue;
    output += cell === undefined || (omitFaint && row.faint?.has(index)) ? ' ' : cell;
  }
  return output;
}

function clearCell(row, index) {
  row.faint?.delete(index);
  if (row[index] === CONTINUATION) {
    row[index] = undefined;
    if (index > 0) {
      row[index - 1] = undefined;
      row.faint?.delete(index - 1);
    }
    return;
  }
  if (row[index] !== undefined && row[index + 1] === CONTINUATION) {
    row[index + 1] = undefined;
  }
  row[index] = undefined;
}

class Screen {
  constructor(cols = 120, rows = 40, maxHistoryLines = DEFAULT_HISTORY_LINES) {
    this.cols = Math.max(20, Number(cols));
    this.rows = Math.max(5, Number(rows));
    this.clearCount = 0;
    this.maxHistoryLines = Math.max(200, Number(maxHistoryLines));
    this.x = 0;
    this.y = 0;
    this.cachedLines = null;
    this.history = [];
    this.screen = Array.from({ length: this.rows }, () => []);
    this.state = 'normal';
    this.sequence = '';
    this.oscEscape = false;
    this.faint = false;
  }

  resize(cols, rows) {
    this.cachedLines = null;
    this.cols = Math.max(20, Number(cols || this.cols));
    const nextRows = Math.max(5, Number(rows || this.rows));
    // Like a terminal: blank rows below the cursor go first; only then do top rows move to history, and the
    // cursor moves up with them.
    let removed = 0;
    while (this.screen.length > nextRows) {
      const last = this.screen[this.screen.length - 1];
      if (this.screen.length - 1 > this.y && !rowText(last).trim()) this.screen.pop();
      else { this.history.push(this.screen.shift() || []); removed += 1; }
    }
    while (this.screen.length < nextRows) this.screen.push([]);
    for (const row of this.screen) {
      if (row[this.cols] === CONTINUATION) {
        row[this.cols - 1] = undefined;
        row.faint?.delete(this.cols - 1);
      }
      row.length = Math.min(row.length, this.cols);
      if (row.faint) {
        for (const index of row.faint) {
          if (index >= this.cols) row.faint.delete(index);
        }
      }
    }
    this.rows = nextRows;
    this.y = Math.max(0, Math.min(this.y - removed, this.rows - 1));   // rows moved to history take the cursor up with them
    this.x = Math.min(this.x, this.cols);
    this.trimHistory();
  }

  trimHistory() {
    if (this.history.length > this.maxHistoryLines) {
      this.history.splice(0, this.history.length - this.maxHistoryLines);
    }
  }

  scroll(count = 1) {
    for (let index = 0; index < count; index += 1) {
      this.history.push(this.screen.shift() || []);
      this.screen.push([]);
    }
    this.y = this.rows - 1;
    this.trimHistory();
  }

  newline() {
    if (this.y >= this.rows - 1) this.scroll();
    else this.y += 1;
  }

  wrap() {
    this.x = 0;
    this.newline();
  }

  previousCell() {
    const row = this.screen[this.y];
    for (let index = Math.min(this.x - 1, this.cols - 1); index >= 0; index -= 1) {
      if (typeof row[index] === 'string') return { row, index };
    }
    return null;
  }

  appendToPrevious(character) {
    const previous = this.previousCell();
    if (!previous) return false;
    previous.row[previous.index] += character;
    if (character === '\ufe0f'
      && previous.row[previous.index + 1] !== CONTINUATION
      && this.x === previous.index + 1) {
      if (previous.index === this.cols - 1) {
        const cluster = previous.row[previous.index];
        const wasFaint = Boolean(previous.row.faint?.delete(previous.index));
        previous.row[previous.index] = undefined;
        this.wrap();
        const nextRow = this.screen[this.y];
        clearCell(nextRow, 0);
        clearCell(nextRow, 1);
        nextRow[0] = cluster;
        nextRow[1] = CONTINUATION;
        if (wasFaint) (nextRow.faint ||= new Set()).add(0);
        else nextRow.faint?.delete(0);
        this.x = 2;
      } else {
        clearCell(previous.row, previous.index + 1);
        previous.row[previous.index + 1] = CONTINUATION;
        this.x += 1;
      }
    }
    return true;
  }

  shouldJoinPrevious(character) {
    const previous = this.previousCell();
    if (!previous) return false;
    const value = previous.row[previous.index];
    if (value.endsWith('\u200d')) return true;
    return isRegionalIndicator(character)
      && Array.from(value).filter(isRegionalIndicator).length === 1;
  }

  put(character) {
    const width = wcwidth(character);
    if (width === 0 || this.shouldJoinPrevious(character)) {
      this.appendToPrevious(character);
      return;
    }
    if (this.x >= this.cols || (width === 2 && this.x === this.cols - 1)) this.wrap();
    const row = this.screen[this.y];
    clearCell(row, this.x);
    if (width === 2) clearCell(row, this.x + 1);
    row[this.x] = character;
    if (this.faint) (row.faint ||= new Set()).add(this.x);
    else row.faint?.delete(this.x);
    if (width === 2) row[this.x + 1] = CONTINUATION;
    this.x += width;
  }

  clearRange(start, end) {
    const row = this.screen[this.y];
    for (let index = Math.max(0, start); index < Math.min(this.cols, end); index += 1) {
      clearCell(row, index);
    }
  }

  eraseLine(mode) {
    if (mode === 2) this.screen[this.y] = [];
    else if (mode === 1) this.clearRange(0, this.x + 1);
    else this.clearRange(this.x, this.cols);
  }

  eraseDisplay(mode) {
    if (mode === 2 || mode === 3) {
      this.clearCount++;
      this.history = [];
      this.screen = Array.from({ length: this.rows }, () => []);
      this.x = 0;
      this.y = 0;
      return;
    }
    if (mode === 1) {
      for (let index = 0; index < this.y; index++) this.screen[index] = [];
      this.clearRange(0, this.x + 1);
      return;
    }
    this.eraseLine(0);
    for (let index = this.y + 1; index < this.rows; index++) this.screen[index] = [];
  }

  handleCsi(sequence) {
    const final = sequence[sequence.length - 1];
    const raw = sequence.slice(0, -1).replace(/[?=]/g, '');
    const parts = raw.split(';').filter(Boolean);
    const first = positiveNumber(parts[0]);
    const second = positiveNumber(parts[1]);

    if (final === 'A') this.y = Math.max(0, this.y - first);
    else if (final === 'B') this.y = Math.min(this.rows - 1, this.y + first);
    else if (final === 'C') this.x = Math.min(this.cols - 1, this.x + first);
    else if (final === 'D') this.x = Math.max(0, this.x - first);
    else if (final === 'G') this.x = Math.min(this.cols - 1, Math.max(0, first - 1));
    else if (final === 'H' || final === 'f') {
      this.y = Math.min(this.rows - 1, Math.max(0, first - 1));
      this.x = Math.min(this.cols - 1, Math.max(0, second - 1));
    } else if (final === 'K') this.eraseLine(Number(parts[0] || 0));
    else if (final === 'J') this.eraseDisplay(Number(parts[0] || 0));
    else if (final === 'S') this.scroll(first);
    else if (/^[0-9;:]*m$/.test(sequence)) this.applySgr(sequence.slice(0, -1));
    else if (final === 'p' && sequence === '!p') this.faint = false;   // DECSTR soft reset
  }

  // Only the faint attribute is tracked. Extended colours (38/48/58;5;n and ;2;r;g;b) are skipped so
  // their numbers are not mistaken for attributes; colon sub-parameters stay inside one field.
  applySgr(raw) {
    const parts = raw === '' ? ['0'] : raw.split(';');
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index];
      const code = part.includes(':') ? Number(part.split(':')[0]) : Number(part || 0);
      if (code === 38 || code === 48 || code === 58) {
        if (!part.includes(':')) {
          const mode = Number(parts[index + 1]);
          index += mode === 5 ? 2 : mode === 2 ? 4 : 0;
        }
        continue;
      }
      if (code === 0) this.faint = false;
      else if (code === 2) this.faint = true;
      else if (code === 22) this.faint = false;
    }
  }

  // Screen text with faint cells blanked; see rowText. Not cached: used only for prompt checks.
  linesWithoutFaint() {
    const lines = [...this.history.slice(-this.rows), ...this.screen].map((row) => rowText(row, true).replace(/[ \t]+$/g, ''));
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    return lines;
  }

  write(data) {
    this.cachedLines = null;
    for (const character of Array.from(String(data || ''))) {
      // Fork: DCS, SOS, PM and APC strings (ESC P/X/^/_ … ESC \\) are consumed, not printed. Claude Code
      // 2.1.3xx probes for kitty graphics with an APC query; printed, its payload landed on the input
      // prompt line, so the session never looked idle.
      if (this.state === 'string' || this.state === 'osc') {
        // ST (ESC \\) ends the string. BEL also ends it here, although xterm lets BEL end only an OSC: being
        // lenient costs nothing in a heuristic parser. CAN/SUB abort it; an ESC that does not
        // start ST begins a new sequence, so an unterminated string cannot swallow later output.
        if (this.oscEscape) {
          if (character === '\x1b') continue;
          this.oscEscape = false;
          if (character === '\\') { this.state = 'normal'; continue; }
          this.state = 'escape';
        } else {
          if (character === '\x07' || character === '\x18' || character === '\x1a') { this.state = 'normal'; continue; }
          if (character === '\x1b') this.oscEscape = true;
          continue;
        }
      }

      // Fork: the designated character set (ESC ( B and friends) takes one more byte; don't print it.
      if (this.state === 'charset') {
        this.state = 'normal';
        continue;
      }

      if (this.state === 'csi') {
        this.sequence += character;
        if (character >= '@' && character <= '~') {
          this.handleCsi(this.sequence);
          this.sequence = '';
          this.state = 'normal';
        }
        continue;
      }

      if (this.state === 'escape') {
        if (character === '[') {
          this.state = 'csi';
          this.sequence = '';
          continue;
        }
        if (character === ']') {
          this.state = 'osc';
          this.oscEscape = false;
          continue;
        }
        if (character === 'P' || character === '_' || character === '^' || character === 'X') {
          this.state = 'string';
          this.oscEscape = false;
          continue;
        }
        if ('()*+-./'.includes(character)) {
          this.state = 'charset';
          continue;
        }
        if (character === 'c') this.faint = false;   // RIS: full reset clears attributes
        this.state = 'normal';
        continue;
      }

      if (character === '\x1b') this.state = 'escape';
      else if (character === '\r') this.x = 0;
      else if (character === '\n') this.newline();
      else if (character === '\b' || character === '\x7f') this.x = Math.max(0, this.x - 1);
      else if (character === '\t') {
        const next = Math.min(this.cols, this.x + (8 - (this.x % 8)));
        while (this.x < next) this.put(' ');
      } else if (character >= ' ') this.put(character);
    }
  }

  cursorLine() {
    return rowText(this.screen[this.y]);
  }

  lines() {
    if (this.cachedLines) return this.cachedLines.slice();
    const lines = [...this.history, ...this.screen]
      .map((row) => rowText(row).replace(/[ \t]+$/g, ''));
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    this.cachedLines = lines.slice(-this.maxHistoryLines);
    return this.cachedLines.slice();
  }
}

module.exports = { Screen };
