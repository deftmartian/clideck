// Cross-group tab dragging (pointer events with capture; the drop changes only the model).
// tab-drag.js hands a document tab over (`escape`) when the pointer leaves its strip; the Terminal tab starts
// here. Targets are found by rectangle on every move: a strip (insert at a position), a group's body (move to
// it) or a body's outer quarter (a new group on that side). Nothing moves while dragging, so previews do not
// reload and the PTY resizes once, on drop. Off on phones, narrow panes, merged displays and touch.
import { h } from "../util.js";
import { TERMINAL_TAB, MAX_GROUPS, tabCount, attached } from "./model.js";

const EDGE_MAX_PX = 160;
const TERM_DRAG_PX = 4;
const OWN_BAND_PX = 44;   // just under the tab's own strip a drop is a reorder or nothing, never a split

const inside = (r, x, y) => !!r && r.width > 0 && r.height > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;

export function createCrossDragController(ctx) {
  let xd = null;

  const canDragAcross = (pointerType) => pointerType !== "touch" && !ctx.isMobile() && ctx.cap() >= 2
    && !!ctx.viewEntry() && ctx.view().length === ctx.viewEntry().groups.length;

  function clearMarks(list) {
    for (const el of list) el.classList.remove("cd-drop-before", "cd-drop-after", "cd-drop-end");
  }

  function stripTarget(strip, d, x, sameGroup) {
    if (xd.id === TERMINAL_TAB) {
      if (sameGroup) return null;
      const first = strip.querySelector(".cd-tab[data-item-id]");
      return { kind: "strip", group: d, before: first ? first.dataset.itemId : null, strip, tab: first || null, noop: false };
    }
    const tabs = [...strip.querySelectorAll(".cd-tab[data-item-id]")];
    const next = tabs.find((t) => { const r = t.getBoundingClientRect(); return r.left + r.width / 2 > x; });
    const before = next ? next.dataset.itemId : null;
    let noop = false;
    if (sameGroup) {
      const idx = tabs.findIndex((t) => t.dataset.itemId === xd.id);
      const nextSibling = idx >= 0 ? (tabs[idx + 1]?.dataset.itemId ?? null) : undefined;
      noop = tabs.length <= 1 || before === xd.id || before === nextSibling;
    }
    return { kind: "strip", group: d, before, strip, tab: next || null, noop };
  }

  function crossTarget(x, y) {
    const entry = xd.entry, groups = entry.groups.length, view = ctx.view();
    const from = xd.id === TERMINAL_TAB ? entry.termGroup : (entry.items.find((it) => it.id === xd.id) || {}).group;
    const stripEls = ctx.grouped() ? ctx.strips().slice(0, view.length) : [ctx.tabsEl()];
    const body = ctx.bodyEl().getBoundingClientRect();
    for (let d = 0; d < view.length; d++) {
      const strip = stripEls[d], sr = strip.getBoundingClientRect();
      const sameGroup = view[d].groups.includes(from);
      if (inside(sr, x, y)) return stripTarget(strip, d, x, sameGroup);
      // The group's body: the column under its strip (one group: all of #pane-body).
      const col = ctx.grouped()
        ? { left: sr.left, right: sr.right, top: sr.bottom, bottom: body.bottom }
        : { left: body.left, right: body.right, top: body.top, bottom: body.bottom };
      col.width = col.right - col.left; col.height = col.bottom - col.top;
      if (!inside(col, x, y)) continue;
      const edge = Math.min(EDGE_MAX_PX, col.width / 4);
      const edges = groups < Math.min(MAX_GROUPS, ctx.cap()) && tabCount(entry, from) >= 2;
      if (sameGroup && y < col.top + OWN_BAND_PX) {
        // A sloppy in-strip reorder dips under the strip: treat it as the strip (or nothing for Terminal), not a split.
        return stripTarget(strip, d, x, true);
      }
      if (edges && sameGroup) {
        const mid = col.left + col.width / 2;
        return x < mid
          ? { kind: "edge", newAt: d, group: d, rect: { ...col, right: mid } }
          : { kind: "edge", newAt: d + 1, group: d, rect: { ...col, left: mid } };
      }
      if (edges && x < col.left + edge) return { kind: "edge", newAt: d, group: d, rect: { ...col, right: col.left + col.width / 2 } };
      if (edges && x > col.right - edge) return { kind: "edge", newAt: d + 1, group: d, rect: { ...col, left: col.left + col.width / 2 } };
      return { kind: "body", group: d, rect: col };
    }
    return null;
  }

  function paintTarget(target) {
    clearMarks(xd.marked);
    xd.marked = [];
    const overlay = xd.overlay;
    if (!target || target.kind === "strip") {
      overlay.hidden = true;
      if (target && !target.noop) {
        if (target.tab) {
          target.tab.classList.add("cd-drop-before");
          xd.marked.push(target.tab);
        } else {
          const allTabs = [...target.strip.querySelectorAll(".cd-tab")];
          const last = allTabs[allTabs.length - 1] || target.strip;
          last.classList.add("cd-drop-after");
          xd.marked.push(last);
        }
      }
      return;
    }
    const body = ctx.bodyEl().getBoundingClientRect(), r = target.rect;
    overlay.style.left = Math.round(r.left - body.left) + "px"; overlay.style.top = Math.round(r.top - body.top) + "px";
    overlay.style.width = Math.round(r.right - r.left) + "px"; overlay.style.height = Math.round(r.bottom - r.top) + "px";
    overlay.hidden = false;
  }

  function updateCrossDrag(x, y) {
    xd.target = crossTarget(x, y);
    paintTarget(xd.target);
  }

  function endCrossDrag(apply) {
    const drag = xd;
    if (!drag) return;
    xd = null;
    drag.detach();
    clearMarks(drag.marked);
    drag.overlay.remove();
    drag.tab.classList.remove("cd-tab-moving");
    ctx.bodyEl().classList.remove("cd-tab-dragging");
    document.body?.classList?.remove("cd-tab-dragging");
    // The pointerup that ended the drag is followed by a click on the dragged tab; it is not a selection.
    const swallow = (e) => { e.stopPropagation?.(); e.preventDefault?.(); };
    window.addEventListener("click", swallow, true);
    setTimeout(() => window.removeEventListener("click", swallow, true), 0);
    try { drag.tab.releasePointerCapture?.(drag.pointerId); } catch {}
    const t = drag.target;
    if (!apply || !t || !attached(drag.tab)) return;   // a render replaced the strip under the drag: cancel
    if (t.kind === "strip" && t.noop) return;
    const entry = drag.entry;
    const from = drag.id === TERMINAL_TAB ? entry.termGroup : (entry.items.find((it) => it.id === drag.id) || {}).group;
    if (t.kind === "body" && t.group === from) return;            // its own body: nothing would change
    if (t.kind === "edge") ctx.moveTab(drag.entry, drag.id, { newAt: t.newAt, splitOf: t.group });
    else if (t.kind === "body") ctx.moveTab(drag.entry, drag.id, t.group, drag.id === TERMINAL_TAB ? {} : { before: null });
    else ctx.moveTab(drag.entry, drag.id, t.group, drag.id === TERMINAL_TAB ? {} : { before: t.before });
  }

  function beginCrossDrag({ id, tab, pointerId, x, y, pointerType }) {
    if (xd || !tab || !attached(tab) || !canDragAcross(pointerType)) return false;
    const entry = ctx.viewEntry(), key = id || TERMINAL_TAB;
    if (key !== TERMINAL_TAB && !entry.items.some((it) => it.id === key)) return false;
    const bodyEl = ctx.bodyEl();
    const overlay = h("div", "cd-group-drop"); overlay.setAttribute("aria-hidden", "true"); overlay.hidden = true;
    bodyEl.appendChild(overlay);
    bodyEl.classList.add("cd-tab-dragging");
    document.body?.classList?.add("cd-tab-dragging");
    tab.classList.add("cd-tab-moving");
    xd = { entry, id: key, tab, pointerId, overlay, target: null, marked: [] };
    let lastMove = null;
    const move = (e) => {
      if (e === lastMove || e.pointerId !== pointerId) return;
      lastMove = e;
      if (!attached(tab)) endCrossDrag(false);
      else updateCrossDrag(e.clientX, e.clientY);
    };
    const up = (e) => { if (e.pointerId === pointerId) endCrossDrag(true); };
    const cancel = (e) => { if (e.pointerId === pointerId) endCrossDrag(false); };
    const key2 = (e) => { if (e.key === "Escape") { e.preventDefault?.(); e.stopPropagation?.(); endCrossDrag(false); } };
    const lost = () => endCrossDrag(false);
    tab.addEventListener("pointermove", move); tab.addEventListener("pointerup", up); tab.addEventListener("pointercancel", cancel);
    tab.addEventListener("lostpointercapture", lost);
    window.addEventListener("pointermove", move, true); window.addEventListener("pointerup", up, true); window.addEventListener("pointercancel", cancel, true);
    window.addEventListener("blur", lost); window.addEventListener("keydown", key2, true);
    xd.detach = () => {
      tab.removeEventListener("pointermove", move); tab.removeEventListener("pointerup", up); tab.removeEventListener("pointercancel", cancel);
      tab.removeEventListener("lostpointercapture", lost);
      window.removeEventListener("pointermove", move, true); window.removeEventListener("pointerup", up, true); window.removeEventListener("pointercancel", cancel, true);
      window.removeEventListener("blur", lost); window.removeEventListener("keydown", key2, true);
    };
    try { tab.setPointerCapture?.(pointerId); } catch {}
    updateCrossDrag(x, y);
    return true;
  }

  // The Terminal tab has no reorder in its strip (it is pinned first), so its cross-group drag starts here.
  function onTerminalPointerDown(e) {
    const tab = e.target && e.target.closest && e.target.closest(".cd-tab-term");
    if (!tab || e.button !== 0 || xd || !attached(tab) || !canDragAcross(e.pointerType)) return;
    const pointerId = e.pointerId, x0 = e.clientX, y0 = e.clientY;
    const move = (ev) => {
      if (ev.pointerId !== pointerId) return;
      if (!attached(tab)) { stop(); return; }
      if (Math.abs(ev.clientX - x0) < TERM_DRAG_PX && Math.abs(ev.clientY - y0) < TERM_DRAG_PX) return;
      stop();
      beginCrossDrag({ id: TERMINAL_TAB, tab, pointerId, x: ev.clientX, y: ev.clientY, pointerType: e.pointerType });
    };
    const stop = () => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", stop, true);
      window.removeEventListener("pointercancel", stop, true);
      window.removeEventListener("blur", stop);
    };
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", stop, true);
    window.addEventListener("pointercancel", stop, true);
    window.addEventListener("blur", stop);
  }

  function cancelIfDetached() {
    if (xd && !attached(xd.tab)) endCrossDrag(false);
  }

  function stateForTest() {
    return xd ? { id: xd.id, target: xd.target && { ...xd.target, strip: undefined, tab: undefined } } : null;
  }

  return { escapeTabDrag: beginCrossDrag, onTerminalPointerDown, cancelIfDetached, stateForTest };
}
