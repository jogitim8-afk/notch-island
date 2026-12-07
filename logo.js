// The Start button's logo, shared by the taskbar and Settings (which shows every choice as a preview).
// settings.startLogo: orb | sunset | ocean | mono | grid | text | image (+ startLogoText / startLogoImage).
(() => {
  const css = `
  .logo { position: relative; display: inline-block; flex: none; width: 26px; height: 26px; border-radius: 50%;
    --orb: conic-gradient(from 200deg, #2fd0ff, #6a5cff, #d34bff, #ff5f9e, #ffb547, #2fd0ff); --glow: #7b5cffa0;
    box-shadow: 0 0 12px var(--glow), 0 0 3px #ffffff40; }
  .logo::before, .logo::after, .logo i { content: ''; position: absolute; border-radius: 50%; }
  .logo::before { inset: 0; background: var(--orb); }
  .logo i { inset: 0; background: radial-gradient(circle at 50% 56%, #fff 0 13%, #ffffff70 30%, #ffffff00 58%), radial-gradient(circle, #00000000 52%, #00000055 100%); }
  .logo::after { left: 19%; right: 19%; top: 8%; height: 35%; background: linear-gradient(#ffffffd0, #ffffff00); }
  .logo[data-v=sunset] { --orb: conic-gradient(from 200deg, #ffcf4a, #ff8a3d, #ff4f7b, #c74dff, #ff8a3d, #ffcf4a); --glow: #ff5f7ea0; }
  .logo[data-v=ocean] { --orb: conic-gradient(from 200deg, #00f0c8, #00b8ff, #3d6bff, #7a5cff, #00b8ff, #00f0c8); --glow: #1fa8ffa0; }
  .logo[data-v=mono] { --orb: conic-gradient(from 200deg, #ffffff, #8e8e93, #3a3a3c, #8e8e93, #ffffff); --glow: #ffffff40; }
  .logo.flat { box-shadow: none; border-radius: 0; display: grid; place-items: center; color: #fff; }
  .logo.flat::before, .logo.flat::after { display: none; }
  .logo.flat i { position: static; inset: auto; background: none; border-radius: 0; font: 600 19px/1 "Segoe UI Emoji", "Segoe UI", system-ui; font-style: normal; white-space: nowrap; }
  .logo.flat svg { width: 22px; height: 22px; }
  .logo.flat img { width: 30px; height: 30px; border-radius: 8px; object-fit: cover; }`;
  document.head.append(Object.assign(document.createElement('style'), { textContent: css }));

  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const grid = '<svg viewBox="0 0 24 24"><rect x="3" y="3" width="8" height="8" rx="2.4" fill="#2fd0ff"/><rect x="13" y="3" width="8" height="8" rx="2.4" fill="#a25cff"/><rect x="3" y="13" width="8" height="8" rx="2.4" fill="#ff5f9e"/><rect x="13" y="13" width="8" height="8" rx="2.4" fill="#ffb547"/></svg>';

  window.LOGOS = ['orb', 'sunset', 'ocean', 'mono', 'grid', 'text', 'image'];
  window.logoHTML = (s = {}, kind = s.startLogo || 'orb') => {
    if (kind === 'grid') return `<span class="logo flat">${grid}</span>`;
    if (kind === 'text') return `<span class="logo flat"><i>${esc([...new Intl.Segmenter().segment(s.startLogoText || 'J')].slice(0, 2).map((x) => x.segment).join(''))}</i></span>`;
    if (kind === 'image' && /^data:image\/(png|jpeg|webp|gif);base64,/.test(s.startLogoImage || '')) return `<span class="logo flat"><img alt="" src="${s.startLogoImage}"></span>`;
    return `<span class="logo" data-v="${LOGOS.includes(kind) && kind !== 'image' ? kind : 'orb'}"><i></i></span>`;
  };
})();
