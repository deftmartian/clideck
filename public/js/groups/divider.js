// Tab-group dividers: ghost-line pointer drag (applies on release), double-click equalise, keyboard nudge.
import { h } from "../util.js";
import { DIVIDER_PX, MIN_DRAG_PX, attached } from "./model.js";

let activeDrag = null;

export function cancelDividerDrag() {
  const drag = activeDrag;
  if (!drag) return;
  activeDrag = null;
  drag.detach();
  drag.el.classList.remove("dragging");
  drag.ghost.remove();
  try { drag.el.releasePointerCapture?.(drag.pointerId); } catch {}
}

export function cancelDividerDragIfDetached() {
  if (activeDrag && !attached(activeDrag.el)) cancelDividerDrag();
}

export function createDividerController(ctx) {
  const sizeOf = (entry, d) => ctx.view()[d].groups.reduce((sum, g) => sum + entry.groups[g].size, 0);

  function resizePair(entry, d, wanted) {
    const view = ctx.view();
    if (!view[d] || !view[d + 1]) return;
    const a = view[d].groups, b = view[d + 1].groups, sa = sizeOf(entry, d), sb = sizeOf(entry, d + 1), total = sa + sb;
    const width = ctx.bodyEl().getBoundingClientRect().width || 0;
    const avail = Math.max(1, width - DIVIDER_PX * (view.length - 1));
    const min = Math.min(total / 2, MIN_DRAG_PX / avail);
    const na = Math.min(total - min, Math.max(min, wanted)), nb = total - na;
    if (Math.abs(na - sa) < 1e-4) return;
    for (const g of a) entry.groups[g].size *= na / sa;
    for (const g of b) entry.groups[g].size *= nb / sb;
    ctx.applyTemplate(entry);
    ctx.markDirty(entry, true);
  }

  function equalise() {
    const entry = ctx.viewEntry(), view = ctx.view();
    if (!entry) return;
    for (const v of view) for (const g of v.groups) entry.groups[g].size = 1 / view.length / v.groups.length;
    ctx.applyTemplate(entry);
    ctx.markDirty(entry, true);
  }

  function dragDivider(el, e) {
    if (e.button !== 0 || !ctx.viewEntry()) return;
    cancelDividerDrag();
    const dividers = ctx.dividers(), view = ctx.view(), entry = ctx.viewEntry();
    const d = dividers.indexOf(el);
    if (d < 0 || !view[d + 1]) return;
    e.preventDefault();
    const bodyEl = ctx.bodyEl();
    const rect = bodyEl.getBoundingClientRect();
    const avail = Math.max(1, rect.width - DIVIDER_PX * (view.length - 1));
    let before = 0;
    for (let k = 0; k < d; k++) before += sizeOf(entry, k);
    const start = rect.left + before * avail + DIVIDER_PX * d;
    const span = (sizeOf(entry, d) + sizeOf(entry, d + 1)) * avail;
    const minPx = Math.min(span / 2, MIN_DRAG_PX);
    const ghost = h("div", "cd-group-ghost");
    let x = e.clientX;
    const pointerId = e.pointerId;
    const paint = () => { ghost.style.left = Math.round(x - rect.left) + "px"; };
    const clampX = (cx) => Math.min(start + span - minPx + DIVIDER_PX, Math.max(start + minPx, cx));
    x = clampX(x); paint(); bodyEl.appendChild(ghost);
    try { el.setPointerCapture?.(pointerId); } catch {}
    el.classList.add("dragging");

    let lastMove = null;
    const move = (ev) => {
      if (ev === lastMove || ev.pointerId !== pointerId) return;
      lastMove = ev;
      if (!attached(el)) { cancelDividerDrag(); return; }
      x = clampX(ev.clientX);
      paint();
    };
    const finish = (apply) => (ev) => {
      if (ev && ev.pointerId !== undefined && ev.pointerId !== pointerId) return;
      if (activeDrag !== drag) return;
      cancelDividerDrag();
      // The layout can change under a drag (an agent closes a group's last document): then the drop does nothing.
      if (apply && ctx.viewEntry() === entry && ctx.view()[d + 1] && ctx.dividers()[d] === el) {
        resizePair(entry, d, (x - start - DIVIDER_PX / 2) / avail);
      }
    };
    const up = finish(true);
    const cancel = finish(false);
    const lost = () => cancelDividerDrag();
    const key = (ev) => {
      if (ev.key === "Escape") { ev.preventDefault?.(); ev.stopPropagation?.(); cancelDividerDrag(); }
    };
    const drag = {
      el, ghost, pointerId,
      detach() {
        el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up); el.removeEventListener("pointercancel", cancel);
        el.removeEventListener("lostpointercapture", lost);
        window.removeEventListener("pointermove", move, true); window.removeEventListener("pointerup", up, true); window.removeEventListener("pointercancel", cancel, true);
        window.removeEventListener("blur", lost); window.removeEventListener("keydown", key, true);
      },
    };
    activeDrag = drag;
    el.addEventListener("pointermove", move); el.addEventListener("pointerup", up); el.addEventListener("pointercancel", cancel);
    el.addEventListener("lostpointercapture", lost);
    window.addEventListener("pointermove", move, true); window.addEventListener("pointerup", up, true); window.addEventListener("pointercancel", cancel, true);
    window.addEventListener("blur", lost); window.addEventListener("keydown", key, true);
  }

  function makeDivider() {
    const el = h("div", "cd-group-divider");
    el.setAttribute("role", "separator"); el.setAttribute("aria-orientation", "vertical"); el.setAttribute("aria-label", "Resize groups");
    el.tabIndex = 0;
    el.addEventListener("pointerdown", (e) => dragDivider(el, e));
    el.addEventListener("dblclick", () => equalise());
    el.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      const d = ctx.dividers().indexOf(el), entry = ctx.viewEntry();
      if (!entry || !ctx.view()[d + 1]) return;
      resizePair(entry, d, sizeOf(entry, d) + (e.key === "ArrowLeft" ? -0.04 : 0.04));
    });
    return el;
  }

  return { makeDivider, resizePair, equalise, cancelDividerDrag, cancelDividerDragIfDetached };
}
