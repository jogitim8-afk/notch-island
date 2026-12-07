// Look settings shared by the island, the taskbar and Settings: accent colour, material, sizes and the assistant's name.
(() => {
  window.ACCENTS = {
    blue: '#0a84ff', indigo: '#5e5ce6', purple: '#bf5af2', pink: '#ff375f', red: '#ff453a',
    orange: '#ff9f0a', green: '#30d158', teal: '#30b0c7', graphite: '#636366',
  };
  window.SIZES = { small: 0.86, medium: 1, large: 1.14 };

  // Swaps "Jonny" for the chosen name in visible text and labels (pages are written with the default name).
  // Remembers each original, and notices when the app has since changed that text itself.
  const orig = new WeakMap(); // node -> { attr|text: [original, what we set] }
  const fix = (node, slot, cur, name, set) => {
    const m = orig.get(node) || {}; orig.set(node, m);
    if (!m[slot] || m[slot][1] !== cur) m[slot] = [cur, cur];
    const want = m[slot][0].replaceAll('Jonny', name);
    if (want !== cur) { m[slot][1] = want; set(want); }
  };
  const swapName = (root, name) => {
    if (root.nodeType === 3) return fix(root, 'text', root.nodeValue, name, (v) => (root.nodeValue = v));
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n; (n = walk.nextNode());) {
      if (n.parentElement?.closest('script,style')) continue;
      fix(n, 'text', n.nodeValue, name, (v) => (n.nodeValue = v));
    }
    for (const el of [root, ...root.querySelectorAll('[aria-label],[title],[placeholder]')]) {
      for (const a of ['aria-label', 'title', 'placeholder']) if (el.hasAttribute?.(a)) fix(el, a, el.getAttribute(a), name, (v) => el.setAttribute(a, v));
    }
  };
  let observer;
  window.applyTheme = (s = {}) => {
    const r = document.documentElement;
    r.style.setProperty('--blue', ACCENTS[s.accent] || ACCENTS.blue);
    r.dataset.material = ['solid', 'glass', 'clear'].includes(s.material) ? s.material : 'solid';
    r.style.setProperty('--iz', SIZES[s.islandSize] || 1);
    r.style.setProperty('--dz', SIZES[s.dockSize] || 1);
    const name = (s.agentName || '').trim() || 'Jonny';
    window.AGENT = name;
    swapName(document.body, name);
    // Text that appears later (toasts, lists) gets the name too.
    observer?.disconnect();
    if (name !== 'Jonny') {
      observer = new MutationObserver((ms) => {
        observer.disconnect();
        for (const m of ms) for (const n of m.addedNodes) if (n.nodeType === 1 || n.nodeType === 3) swapName(n, name);
        observer.observe(document.body, { childList: true, subtree: true });
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }
  };
})();
