// Chrome-style tab dragging for the pane's tab strip (content-dock). Grab a document tab and it follows the
// pointer along the strip while the tabs it passes slide aside to open its slot; let go and it settles into that
// slot. The Terminal tab stays first and nothing can pass it. With more tabs than fit, holding the tab near the
// strip's left/right edge (or past it) scrolls the strip, and the vertical wheel scrolls it sideways at any time.
// This module only moves pixels; `commit(from, to)` (indices among the draggable tabs) does the real reorder and
// re-render, after which the dropped tab glides from where it was released into its new place.
const THRESHOLD = 4;     // px before a press becomes a drag (a click still selects the tab)
const EDGE = 36;         // px band inside each strip edge that auto-scrolls during a drag
const MAX_STEP = 14;     // px per frame at the very edge (and anywhere past it)
const ESCAPE = 24;       // fork: px outside the strip at which a drag is offered to `escape` (another tab group)
const ESCAPE_DOWN = 8;   // fork: below the strip is the pane's body, so a downward pull leaves it quickly

export function initTabDrag(strip, { commit, escape }) {
  let ds = null;
  let lastEv = null;

  strip.addEventListener("wheel", (e) => {
    if (Math.abs(e.deltaY) <= Math.abs(e.deltaX) || strip.scrollWidth <= strip.clientWidth) return;
    strip.scrollLeft += e.deltaY; e.preventDefault();
  }, { passive: false });

  function onMove(e) {
    if (e === lastEv || !ds || e.pointerId !== ds.pointerId) return;
    lastEv = e;
    if (e.buttons === 0 && !ds.active) { cancelPending(); return; }
    ds.x = e.clientX;
    // Fork: with `escape`, a drag straight down (out to another group or to split the pane) starts it too (mouse/pen only).
    if (!ds.active) {
      const dx = Math.abs(e.clientX - ds.startX), dy = Math.abs(e.clientY - ds.startY);
      if (dx < THRESHOLD && !(escape && ds.pointerType !== "touch" && dy >= THRESHOLD)) return;
      if (!start(dx >= dy)) return;
    }
    if (!ds.tab.isConnected) { finish(false); return; }   // the strip re-rendered under the drag
    if (escape && outside(e) && escape({ id: ds.tab.dataset.itemId, tab: ds.tab, pointerId: ds.pointerId, x: e.clientX, y: e.clientY, pointerType: e.pointerType })) { abandon(); return; }
    layout();
  }
  function onUp(e) {
    if (e === lastEv || !ds || e.pointerId !== ds.pointerId) return;
    lastEv = e;
    finish(true);
  }
  function onCancel(e) {
    if (e === lastEv || !ds || (e && e.pointerId !== undefined && e.pointerId !== ds.pointerId)) return;
    lastEv = e;
    finish(false);
  }
  function onLost() {
    if (ds) finish(false);
  }

  function bindGlobal(tab) {
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onCancel, true);
    window.addEventListener("blur", onLost);
    tab.addEventListener("lostpointercapture", onLost);
  }
  function unbindGlobal(tab) {
    window.removeEventListener("pointermove", onMove, true);
    window.removeEventListener("pointerup", onUp, true);
    window.removeEventListener("pointercancel", onCancel, true);
    window.removeEventListener("blur", onLost);
    tab?.removeEventListener("lostpointercapture", onLost);
  }
  function cancelPending() {
    const d = ds; ds = null;
    if (d) unbindGlobal(d.tab);
  }

  strip.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || ds || e.target.closest("button")) return;
    const tab = e.target.closest(".cd-tab[data-item-id]");
    if (tab) {
      ds = { tab, pointerId: e.pointerId, pointerType: e.pointerType, startX: e.clientX, startY: e.clientY, x: e.clientX, active: false, horizontal: false };
      bindGlobal(tab);
    }
  });
  strip.addEventListener("pointermove", onMove);
  strip.addEventListener("pointerup", onUp);
  strip.addEventListener("pointercancel", onCancel);
  strip.addEventListener("lostpointercapture", onLost);

  function start(horizontal) {
    const tabs = [...strip.querySelectorAll(".cd-tab[data-item-id]")];
    const from = tabs.indexOf(ds.tab);
    // A lone tab has nothing to pass in its strip, but may still leave it for another group (fork: escape).
    if (from < 0 || (tabs.length < 2 && !(escape && ds.pointerType !== "touch"))) { cancelPending(); return false; }
    ds.active = true; ds.horizontal = !!horizontal; ds.tabs = tabs; ds.from = ds.to = from; ds.scroll = strip.scrollLeft;
    ds.box = tabs.map((t) => ({ left: t.offsetLeft, width: t.offsetWidth }));
    ds.gap = tabs.length > 1 ? Math.max(0, ds.box[1].left - (ds.box[0].left + ds.box[0].width)) : 0;
    try { ds.tab.setPointerCapture(ds.pointerId); } catch {}
    strip.classList.add("tab-dragging"); ds.tab.classList.add("dragging");
    ds.raf = requestAnimationFrame(edgeScroll);
    return true;
  }
  function layout() {
    const { box, from } = ds, me = box[from], last = box[box.length - 1];
    const pos = Math.max(box[0].left, Math.min(last.left + last.width - me.width, me.left + (ds.x - ds.startX) + (strip.scrollLeft - ds.scroll)));
    ds.tab.style.transform = "translateX(" + (pos - me.left) + "px)";
    const center = pos + me.width / 2;
    let to = from;
    for (let i = from + 1; i < box.length; i++) if (center > box[i].left + box[i].width / 2) to = i;
    for (let i = from - 1; i >= 0; i--) if (center < box[i].left + box[i].width / 2) to = i;
    ds.to = to;
    if (to !== from) ds.horizontal = true;
    const shift = me.width + ds.gap;
    ds.tabs.forEach((t, i) => {
      if (i === from) return;
      const d = from < i && i <= to ? -shift : to <= i && i < from ? shift : 0;
      t.style.transform = d ? "translateX(" + d + "px)" : "";
    });
  }
  function edgeScroll() {
    if (!ds || !ds.active) return;
    if (!ds.tab.isConnected) { finish(false); return; }
    const r = strip.getBoundingClientRect(), before = strip.scrollLeft;
    const edge = Math.min(EDGE, r.width / 4);
    const depth = ds.x < r.left + edge ? ds.x - (r.left + edge) : ds.x > r.right - edge ? ds.x - (r.right - edge) : 0;
    if (depth) strip.scrollLeft += Math.sign(depth) * Math.ceil(MAX_STEP * Math.min(1, Math.abs(depth) / edge));
    if (strip.scrollLeft !== before && ds.tab.isConnected) layout();
    ds.raf = requestAnimationFrame(edgeScroll);
  }
  // Fork: the pointer left the strip for another tab group, which took the drag over (pointer capture stays on
  // the tab). Use tight ESCAPE_DOWN only when pulling downward; keep 24px forgiveness during horizontal reorders.
  function outside(e) {
    const r = strip.getBoundingClientRect();
    if (!(r.width > 0)) return false;
    const dx = Math.abs(e.clientX - ds.startX), dy = Math.abs(e.clientY - ds.startY);
    const downEscape = !ds.horizontal && dy > dx && e.clientY > ds.startY ? ESCAPE_DOWN : ESCAPE;
    return e.clientX < r.left - ESCAPE || e.clientX > r.right + ESCAPE || e.clientY < r.top - ESCAPE || e.clientY > r.bottom + downEscape;
  }
  function abandon() {
    const d = ds; ds = null;
    if (!d) return;
    unbindGlobal(d.tab);
    cancelAnimationFrame(d.raf);
    strip.classList.remove("tab-dragging"); d.tab.classList.remove("dragging");
    for (const t of d.tabs) t.style.transform = "";
  }
  function finish(drop) {
    const d = ds; ds = null;
    if (!d) return;
    unbindGlobal(d.tab);
    if (!d.active) return;
    cancelAnimationFrame(d.raf);
    const id = d.tab.dataset.itemId, released = d.tab.getBoundingClientRect().left;
    strip.classList.remove("tab-dragging"); d.tab.classList.remove("dragging");
    for (const t of d.tabs) t.style.transform = "";
    if (drop && d.tab.isConnected) commit(d.from, d.to);
    // Settle: start the (possibly new) tab element where it was let go, then glide it into its slot.
    const now = [...strip.querySelectorAll(".cd-tab[data-item-id]")].find((t) => t.dataset.itemId === id);
    if (!now) return;
    const dx = released - now.getBoundingClientRect().left;
    if (Math.abs(dx) < 1 || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    now.style.transition = "none"; now.style.transform = "translateX(" + dx + "px)";
    void now.offsetWidth;
    now.style.transition = ""; now.classList.add("settling"); now.style.transform = "";
    now.addEventListener("transitionend", () => now.classList.remove("settling"), { once: true });
  }
}
