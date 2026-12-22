// Shared xterm construction, input filtering, geometry and grid clamping used by both the main agent terminal
// (ui/terminal.js) and side shells (fork-side-terminal.js).
//
// The two terminals differ on purpose, and only in these ways:
//   - the side shell has no WebGL renderer (browsers cap live GL contexts, and the main terminal needs one),
//   - a smaller scrollback (5000 against 10000) and no smooth scrolling,
//   - no scrollback preservation across resizes, no link providers, and the theme of its agent session.
// Everything else (font, options, Unicode 11, reply silencing, dropped input, the grid arithmetic) is here once.
// The wire protocol this client speaks; the engine refuses a socket (and an upload) that names another.
export const FORK_PROTOCOL = "fork-v6";

export const FONT_FAMILY = "'SF Mono','JetBrains Mono','Fira Code',ui-monospace,Menlo,Consolas,monospace";
export const FONT_SIZE = 13;
export const LINE_HEIGHT = 1.3;
// Reports xterm itself raises that are not input: focus in/out (DECSET 1004, which made a mere focus change count
// as typing) and the colour-scheme notification (DECSET 2031, raised when the theme changes, not by a query).
const DROPPED_INPUT = /^(?:\x1b\[[IO]|\x1b\[\?997;[12]n)+$/;
export const isDroppedInput = (data) => DROPPED_INPUT.test(data);

const MIN_COLS = 20;
const MAX_COLS = 500;
const MIN_ROWS = 5;
const MAX_ROWS = 300;

export function clampCols(cols, fallback = 80) {
  return Math.min(MAX_COLS, Math.max(MIN_COLS, Number(cols) || fallback));
}

export function clampRows(rows, fallback = 24) {
  return Math.min(MAX_ROWS, Math.max(MIN_ROWS, Number(rows) || fallback));
}

export function cellSize(term) {
  try {
    const cell = term?._core?._renderService?.dimensions?.css?.cell;
    if (cell && cell.width > 0 && cell.height > 0) return { w: cell.width, h: cell.height };
  } catch {}
  try {
    if (typeof document !== "undefined" && document.createElement) {
      const ctx = document.createElement("canvas").getContext?.("2d");
      if (ctx && typeof ctx.measureText === "function") {
        ctx.font = FONT_SIZE + "px " + FONT_FAMILY;
        return { w: ctx.measureText("M").width || FONT_SIZE * 0.6, h: Math.ceil(FONT_SIZE * LINE_HEIGHT) };
      }
    }
  } catch {}
  return { w: FONT_SIZE * 0.6, h: Math.ceil(FONT_SIZE * LINE_HEIGHT) };
}

// The server's headless terminal answers every query a program sends; a browser terminal answering too would
// reply twice, and on every replay of history. So the browser xterm answers none: each query is consumed here
// before xterm's own handler can reply. This replaces filtering replies out of onData by their shape, which
// could not tell a cursor-position report from a modified F3 (ESC [ 1 ; 2 R).
export function silenceTerminalReplies(term) {
  const parser = term && term.parser;
  if (!parser || !parser.registerCsiHandler) return;
  const swallow = () => true;
  for (const id of [
    { final: "n" }, { prefix: "?", final: "n" },                       // DSR, DECDSR: status and cursor position
    { final: "c" }, { prefix: ">", final: "c" }, { prefix: "=", final: "c" },   // DA1, DA2, DA3
    { intermediates: "$", final: "p" }, { prefix: "?", intermediates: "$", final: "p" },   // DECRQM
    { prefix: ">", final: "q" },                                        // XTVERSION
    { prefix: "?", final: "u" },                                        // kitty keyboard flags
  ]) parser.registerCsiHandler(id, swallow);
  // OSC 4/10/11/12 both set colours and ask for them ("?"); only the asking is consumed.
  for (const ident of [4, 10, 11, 12]) parser.registerOscHandler(ident, (data) => String(data).split(";").includes("?"));
  // DECRQSS (DCS $ q): asks for a setting.
  parser.registerDcsHandler?.({ intermediates: "$", final: "q" }, swallow);
}

// A terminal with the shared options. `overrides` is what a caller adds or changes (theme, size, scrollback, ...).
export function createXterm(overrides = {}) {
  const term = new window.Terminal({
    fontFamily: FONT_FAMILY, fontSize: FONT_SIZE, lineHeight: LINE_HEIGHT, letterSpacing: 0.3,
    cursorStyle: "block", cursorBlink: true, allowProposedApi: true,
    minimumContrastRatio: 4.5, macOptionIsMeta: true, drawBoldTextInBrightColors: true,
    mouseEventsRequireAlt: true,   // a plain drag selects text even under a mouse-tracking app
    ...overrides,
  });
  if (window.Unicode11Addon?.Unicode11Addon) { term.loadAddon(new window.Unicode11Addon.Unicode11Addon()); term.unicode.activeVersion = "11"; }
  silenceTerminalReplies(term);
  return term;
}

// The grid that fits `mount`: its client box less `padX`/`padY` and the viewport scrollbar, in whole cells.
export function gridFor(term, mount, { padX = 0, padY = 0 } = {}) {
  const cell = cellSize(term);
  let scrollbar = 0;
  try { scrollbar = term._core?.viewport?.scrollBarWidth || 0; } catch {}
  return {
    cols: clampCols(Math.floor((mount.clientWidth - padX - scrollbar) / cell.w), 80),
    rows: clampRows(Math.floor((mount.clientHeight - padY) / cell.h), 24),
  };
}
