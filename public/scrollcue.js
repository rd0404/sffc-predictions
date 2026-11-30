// Makes sideways-scrolling tables obvious, especially on phones where scroll bars stay hidden:
// a fade on whichever edge has more content, and a "Swipe →" label until the first swipe.
(function () {
  function update(w) {
    const s = w.firstElementChild;
    const max = s.scrollWidth - s.clientWidth;
    const over = max > 4;
    w.classList.toggle("x-over", over);
    w.classList.toggle("x-more-r", over && s.scrollLeft < max - 4);
    w.classList.toggle("x-more-l", over && s.scrollLeft > 4);
  }
  const ro = "ResizeObserver" in window ? new ResizeObserver((es) => es.forEach((e) => { const w = e.target.parentElement; if (w && w.classList.contains("xwrap")) update(w); })) : null;
  window.enhanceScroll = function (root) {
    (root || document).querySelectorAll(".hscroll, .scroll").forEach((s) => {
      if (s.parentElement.classList.contains("xwrap")) { update(s.parentElement); return; }
      const w = document.createElement("div");
      w.className = "xwrap";
      s.parentNode.insertBefore(w, s);
      w.appendChild(s);
      const hint = document.createElement("span");
      hint.className = "xhint";
      hint.textContent = "Swipe →";
      w.appendChild(hint);
      s.addEventListener("scroll", () => { update(w); if (s.scrollLeft > 4) w.classList.add("x-used"); }, { passive: true });
      if (ro) ro.observe(s);
      update(w);
    });
  };
  window.addEventListener("resize", () => document.querySelectorAll(".xwrap").forEach(update));
})();
