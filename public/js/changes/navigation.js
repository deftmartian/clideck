// Fork: scroll-anchor place keeping, hunk/file jumping and keyboard navigation for the Changes view.

// Marks the list row of the file being read. In the tree that file may sit inside a closed folder: then the closed
// folder row that hides it is marked instead (the only visible one on its path: anything inside it is not drawn), so
// the list never loses track of where the reader is.
export function paintActiveRows(rows, activePath) {
  let shown = false;
  for (const row of rows.children) if (row.dataset.path !== undefined) { const on = !!activePath && row.dataset.path === activePath; row.classList.toggle("on", on); shown = shown || on; }
  for (const row of rows.children) {
    if (row.dataset.dir === undefined) continue;
    row.classList.toggle("on", !shown && !!activePath && row.dataset.collapsed === "1" && activePath.startsWith(row.dataset.dir + "/"));
  }
}

export function createNavigation({ root, scroll, sectionsEl, rows, sections, ordered, ensure, isDisposed }) {
  let lastAnchor = null;
  let activePath = "";
  let scrollQueued = false;
  let ro = null;

  const scrollTop = () => scroll.getBoundingClientRect().top;
  const headRoom = () => {
    const head = sectionsEl.querySelector(".chg-fhead");
    return (head ? head.getBoundingClientRect().height : 36) + 10;
  };

  function anchorNow() {
    const top = scrollTop();
    for (const section of ordered()) {
      const r = section.card.el.getBoundingClientRect();
      if (r.bottom > top + 1) return { el: section.card.el, offset: r.top - top, at: scroll.scrollTop };
    }
    return null;
  }

  function restore(anchor = lastAnchor) {
    if (!anchor || !anchor.el.isConnected || (scroll.scrollTop === 0 && anchor.offset >= 0)) return;
    // A reader who has scrolled since the anchor was taken (a jump, a drag) owns the position.
    if (Math.abs(scroll.scrollTop - anchor.at) > 1) return;
    const delta = anchor.el.getBoundingClientRect().top - scrollTop() - anchor.offset;
    if (Math.abs(delta) > 0.5) { scroll.scrollTop += delta; anchor.at = scroll.scrollTop; }
  }

  function markActive() {
    const top = scrollTop() + 80;
    let current = "";
    for (const section of ordered()) {
      if (section.card.el.getBoundingClientRect().top <= top) current = section.meta.path;
      else break;
    }
    if (current === activePath) return;
    activePath = current;
    const reached = sections.get(current);
    if (reached) reached.card.updated.hidden = true;
    paintActiveRows(rows, activePath);
  }

  scroll.addEventListener("scroll", () => {
    if (scrollQueued) return;
    scrollQueued = true;
    const run = () => { scrollQueued = false; if (isDisposed()) return; lastAnchor = anchorNow(); markActive(); };
    typeof requestAnimationFrame === "function" ? requestAnimationFrame(run) : run();
  });
  if (typeof ResizeObserver === "function") { ro = new ResizeObserver(() => restore(lastAnchor)); ro.observe(sectionsEl); }

  function scrollToY(top) { scroll.scrollTop += top - (scrollTop() + headRoom()); }

  function hunkTops() {
    const out = [];
    for (const section of ordered()) {
      if (section.state !== "ready" || !section.card.isOpen()) continue;
      if (section.controller) for (const y of section.controller.hunkTops()) out.push({ y, section });
      else if (section.patch) for (const el of section.patch.body.querySelectorAll("[data-hunk]")) out.push({ y: el.getBoundingClientRect().top, section });
    }
    return out.sort((a, b) => a.y - b.y);
  }

  function currentIndex() {
    const list = ordered();
    const top = scrollTop() + headRoom() + 2;
    let at = -1;
    list.forEach((section, index) => { if (section.card.el.getBoundingClientRect().top <= top) at = index; });
    return { list, at };
  }

  function goToFile(path) {
    const section = sections.get(path);
    if (!section) return false;
    if (!section.card.isOpen()) { section.card.set(true); section.userOpen = true; }
    ensure(section);
    scroll.scrollTop += section.card.el.getBoundingClientRect().top - scrollTop();
    lastAnchor = anchorNow();
    section.card.updated.hidden = true;
    return true;
  }

  function goFile(direction) {
    const { list: files, at } = currentIndex();
    const target = files[Math.max(0, Math.min(files.length - 1, at + direction))];
    if (!target || (direction < 0 && at <= 0 && scroll.scrollTop <= 0)) return false;
    return goToFile(target.meta.path);
  }

  function goHunk(direction) {
    const ref = scrollTop() + headRoom();
    const tops = hunkTops();
    const target = direction > 0 ? tops.find((t) => t.y > ref + 3) : [...tops].reverse().find((t) => t.y < ref - 3);
    if (target) { scrollToY(target.y); lastAnchor = anchorNow(); return true; }
    return goFile(direction);
  }

  root.addEventListener("keydown", (event) => {
    if (event.ctrlKey || event.metaKey || event.defaultPrevented) return;
    const tag = event.target && event.target.tagName;
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
    if (!event.altKey && event.key === "]") { event.preventDefault(); goHunk(1); }
    else if (!event.altKey && event.key === "[") { event.preventDefault(); goHunk(-1); }
    else if (event.altKey && event.key === "ArrowDown") { event.preventDefault(); goFile(1); }
    else if (event.altKey && event.key === "ArrowUp") { event.preventDefault(); goFile(-1); }
  });

  return {
    anchorNow,
    restore,
    markActive,
    hunkTops,
    goHunk,
    goFile,
    goToFile,
    ensureAnchor() { lastAnchor = lastAnchor || anchorNow(); },
    captureAnchor() { return anchorNow() || lastAnchor; },
    getActivePath() { return activePath; },
    reset() { lastAnchor = null; activePath = ""; scroll.scrollTop = 0; },
    dispose() { if (ro) ro.disconnect(); },
  };
}
