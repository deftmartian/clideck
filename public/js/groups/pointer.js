// The pointer wiring every captured drag in the tab groups needs: move, up and cancel on the dragged element
// and on the window (the pointer may leave the element), a lost capture, window blur and Escape. Returns the
// function that removes all of it. A move event seen on both the element and the window is delivered once.
export function trackPointer(el, { move, up, cancel, lost, key }) {
  let last = null;
  const onMove = (e) => { if (e === last) return; last = e; move(e); };
  el.addEventListener("pointermove", onMove); el.addEventListener("pointerup", up); el.addEventListener("pointercancel", cancel);
  el.addEventListener("lostpointercapture", lost);
  window.addEventListener("pointermove", onMove, true); window.addEventListener("pointerup", up, true); window.addEventListener("pointercancel", cancel, true);
  window.addEventListener("blur", lost); window.addEventListener("keydown", key, true);
  return () => {
    el.removeEventListener("pointermove", onMove); el.removeEventListener("pointerup", up); el.removeEventListener("pointercancel", cancel);
    el.removeEventListener("lostpointercapture", lost);
    window.removeEventListener("pointermove", onMove, true); window.removeEventListener("pointerup", up, true); window.removeEventListener("pointercancel", cancel, true);
    window.removeEventListener("blur", lost); window.removeEventListener("keydown", key, true);
  };
}
