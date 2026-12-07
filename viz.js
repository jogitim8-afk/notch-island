// The little "music is playing" animation, shared by the island, the taskbar and Settings (as previews).
// Styles: bars, wave, spectrum, dots, pulse, off. It moves while an ancestor has the class "playing",
// and is drawn in var(--song): the song's colour, the accent colour or white (settings.vizColour).
(() => {
  const css = `
  .viz { display: flex; align-items: center; justify-content: center; gap: 2.5px; height: 16px; flex: none; color: var(--song, #fff); }
  .viz i { display: block; background: currentColor; transition: background .6s; animation: var(--a) var(--d, 1s) ease-in-out var(--dl, 0s) infinite alternate; animation-play-state: paused; }
  .viz.bars { width: 20px; }
  .viz.bars i { width: 3px; height: 100%; border-radius: 2px; scale: 1 .25; --a: vz-bar; }
  .viz.spectrum { width: 30px; gap: 1.5px; }
  .viz.spectrum i { width: 2px; height: 100%; border-radius: 1px; scale: 1 .2; --a: vz-bar; }
  .viz.dots { width: 20px; gap: 3px; }
  .viz.dots i { width: 4.5px; height: 4.5px; border-radius: 50%; --a: vz-dot; }
  .viz.pulse { width: 20px; }
  .viz.pulse i { width: 8px; height: 8px; border-radius: 50%; --a: vz-pulse; animation-direction: normal; animation-timing-function: ease-out; }
  .viz.wave { width: 26px; overflow: hidden; justify-content: flex-start; }
  .viz.wave svg { width: 52px; height: 16px; flex: none; animation: vz-wave 1.1s linear infinite; animation-play-state: paused; }
  .viz.wave path { fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; transition: stroke .6s; }
  .viz.off { display: none; }
  .playing .viz i, .playing .viz.wave svg { animation-play-state: running; }
  @keyframes vz-bar { 0% { scale: 1 .25; } 50% { scale: 1 .95; } 100% { scale: 1 .45; } }
  @keyframes vz-dot { 0% { translate: 0 3px; opacity: .55; } 100% { translate: 0 -3px; opacity: 1; } }
  @keyframes vz-pulse { 0% { box-shadow: 0 0 0 0 currentColor; } 100% { box-shadow: 0 0 0 7px transparent; } }
  @keyframes vz-wave { to { translate: -26px 0; } }
  /* Live: driven by the real loudness instead of a loop */
  .viz.live i { animation: none !important; }
  .viz.live.bars i, .viz.live.spectrum i { scale: 1 var(--lv, .3); }
  .viz.live.dots i { translate: 0 calc((.5 - var(--lv, .5)) * 9px); }
  .viz.live.pulse i { scale: calc(1 + var(--amp, 0) * .45); box-shadow: 0 0 0 calc(var(--amp, 0) * 7px) color-mix(in srgb, currentColor 30%, transparent); }
  .viz.live.wave svg { scale: 1 var(--amp, .5); }
  .viz.tap { cursor: pointer; border-radius: 6px; transition: background .15s; }
  .viz.tap:hover { background: #ffffff14; }`;
  document.head.append(Object.assign(document.createElement('style'), { textContent: css }));

  // Durations and delays per piece, so the pieces never move in step.
  const timed = (n, base) => Array.from({ length: n }, (_, i) => {
    const d = base * (0.72 + ((i * 37) % 11) / 20), dl = -((i * 0.29) % 1);
    return `<i style="--d:${d.toFixed(2)}s;--dl:${dl.toFixed(2)}s"></i>`;
  }).join('');
  // Two periods of a sine wave, 26 px each, so sliding left by one period loops seamlessly.
  const wave = (() => { let d = 'M0 8'; for (let x = 0; x <= 52; x += 1) d += ` L${x} ${(8 + 4.5 * Math.sin((x / 26) * Math.PI * 2)).toFixed(2)}`; return d; })();

  window.VIZ = { bars: 'Bars', wave: 'Wave', spectrum: 'Spectrum', dots: 'Dots', pulse: 'Pulse', off: 'Off' };
  window.vizHTML = (style) => {
    if (style === 'wave') return `<div class="viz wave" aria-hidden="true"><svg viewBox="0 0 52 16"><path d="${wave}"/></svg></div>`;
    if (style === 'spectrum') return `<div class="viz spectrum" aria-hidden="true">${timed(9, 0.75)}</div>`;
    if (style === 'dots') return `<div class="viz dots" aria-hidden="true">${[0, 1, 2].map((i) => `<i style="--d:.45s;--dl:${(-i * 0.15).toFixed(2)}s"></i>`).join('')}</div>`;
    if (style === 'pulse') return `<div class="viz pulse" aria-hidden="true"><i style="--d:1.3s"></i></div>`;
    if (style === 'off') return '<div class="viz off"></div>';
    return `<div class="viz bars" aria-hidden="true">${timed(4, 0.85)}</div>`;
  };

  // The cover's main colour: every colourful pixel votes for its hue, so a big area of colour beats a small bright detail.
  // Resolves to { song, soft } CSS colours, or white when the cover has no real colour (black-and-white art).
  window.songColour = (src) => new Promise((done) => {
    const img = new Image();
    img.onerror = () => done(null);
    img.onload = () => {
      const N = 24, c = Object.assign(document.createElement('canvas'), { width: N, height: N });
      const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0, N, N);
      const d = g.getImageData(0, 0, N, N).data;
      const votes = new Array(36).fill(0), sats = new Array(36).fill(0); let total = 0;
      for (let i = 0; i < d.length; i += 4) {
        const [h, s, l] = hsl(d[i], d[i + 1], d[i + 2]);
        if (l < 0.07 || l > 0.96 || s < 0.18) continue;
        const w = s * (1 - Math.abs(l - 0.5));
        const b = Math.floor(h / 10) % 36; votes[b] += w; sats[b] += s * w; total += w;
      }
      if (total < N * N * 0.015) return done({ song: 'hsl(0 0% 92%)', soft: 'hsl(0 0% 70% / .35)' });
      let best = 0, bestV = -1;
      for (let b = 0; b < 36; b++) { const v = votes[(b + 35) % 36] / 2 + votes[b] + votes[(b + 1) % 36] / 2; if (v > bestV) { bestV = v; best = b; } }
      const h = best * 10 + 5, s = Math.round(Math.min(1, Math.max(0.6, sats[best] / (votes[best] || 1))) * 100);
      done({ song: `hsl(${h} ${s}% 68%)`, soft: `hsl(${h} ${s}% 55% / .45)` });
    };
    img.src = src;
  });
  function hsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2;
    if (max === min) return [0, 0, l];
    const d = max - min, s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return [h * 60, s, l];
  }
  // ----- Live: follows how loud the PC is (levels arrive ~30 times a second while music plays) -----
  // The bars jump on the beat: each moment is measured between the song's average and its recent loudest point,
  // so quiet songs (or a low volume) still fill the bars.
  let env = 0, avg = 0.1, hi = 0.1, cur = 0, lastFeed = 0, raf = 0;
  window.vizFeed = (p) => {
    p = +p || 0;
    hi = Math.max(p, hi * 0.995); avg = avg * 0.97 + p * 0.03;
    const floor = avg * 0.6;
    env = Math.max((p - floor) / Math.max(0.02, hi - floor), env * 0.75);
    lastFeed = performance.now();
    if (!raf) raf = requestAnimationFrame(tick);
  };
  function tick(now) {
    raf = 0;
    const live = now - lastFeed < 400;
    const target = Math.max(0.12, Math.min(1, 0.15 + env * 0.85));
    cur += (target - cur) * (target > cur ? 0.6 : 0.2);
    const t = now / 1000;
    for (const v of document.querySelectorAll('.playing .viz:not(.off)')) {
      v.classList.toggle('live', live);
      if (!live) continue;
      if (v.classList.contains('wave') || v.classList.contains('pulse')) { v.style.setProperty('--amp', (v.classList.contains('wave') ? 0.15 + cur * 1.05 : cur).toFixed(3)); continue; }
      v.querySelectorAll('i').forEach((i, k) => {
        const wob = 0.5 + 0.5 * Math.sin(t * (4.5 + k * 1.9) + k * 2.3); // each piece a little different
        i.style.setProperty('--lv', Math.max(0.12, Math.min(1, cur * (0.45 + wob * 0.75))).toFixed(3));
      });
    }
    if (live) raf = requestAnimationFrame(tick);
  }

  // Which colour the animation uses: the song's (default), the accent, or plain white.
  window.applyVizColour = (root, s, song) => {
    const c = s.vizColour === 'accent' ? 'var(--blue)' : s.vizColour === 'white' ? '#fff' : song || '#fff';
    root.style.setProperty('--song', c);
  };
})();
