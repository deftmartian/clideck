// Shared xterm constants, geometry helpers and grid clamping used by both the
// main agent terminal (ui/terminal.js) and side shells (fork-side-terminal.js).
export const FONT_FAMILY = "'SF Mono','JetBrains Mono','Fira Code',ui-monospace,Menlo,Consolas,monospace";
export const FONT_SIZE = 13;
export const LINE_HEIGHT = 1.3;
export const FOCUS_REPORTS = /^(?:\x1b\[[IO])+$/;

export const MIN_COLS = 20;
export const MAX_COLS = 500;
export const MIN_ROWS = 5;
export const MAX_ROWS = 300;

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
