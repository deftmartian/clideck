// The server's headless terminal owns query replies. Browser render/replay must
// never send a second reply to a program that has already finished its query.
const REPLY_RE = new RegExp(
  '^(?:'
  // CSI: DA1/2/3, CPR, DSR, color-scheme preference (997), DECRPM, Kitty keyboard flags
  + '(?:\\x1b\\[|\\x9b)(?:[?>=][\\d;]*c|\\??[\\d;]+R|[03]n|\\?997;[12]n|\\??[\\d;]+\\$y|\\?[\\d;]+u)'
  // DCS: XTVERSION, DECRQSS, XTGETTCAP
  + '|(?:\\x1bP|\\x90)(?:>\\||[01][$+]r)(?:(?!\\x1b\\\\|\\x9c)[\\s\\S])*(?:\\x1b\\\\|\\x9c)'
  // OSC: palette (4) and dynamic color (10/11/12) rgb replies
  + '|(?:\\x1b\\]|\\x9d)(?:4;\\d+|10|11|12);[rR][gG][bB]:[\\da-fA-F/]+(?:\\x07|\\x1b\\\\|\\x9c)'
  // Kitty graphics replies (probes with an APC query); inert unless an image addon answers.
  + '|(?:\\x1b_|\\x9f)G[^\\x1b\\x9c]*(?:\\x1b\\\\|\\x9c)'
  + ')+$'
);

export function isTerminalReply(data) {
  return typeof data === 'string' && REPLY_RE.test(data);
}
