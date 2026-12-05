'use strict';

// Prompt text goes to an agent's TUI inside a bracketed paste. An embedded ESC[201~ ends the paste early and
// everything after it arrives as keystrokes (Shift+Tab, digits, Enter), so a prompt relayed from another
// agent or a web page could drive an approval menu. Drop every control character the paste could use to
// escape: C0 except tab and newline, DEL, and the C1 range (8-bit CSI/OSC). Line endings become newlines.
const UNSAFE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

function pasteSafe(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n').replace(UNSAFE, '');
}

module.exports = { pasteSafe };
