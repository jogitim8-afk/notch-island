// Shared by the island and the setup window.

// Plays Gemini's 24 kHz 16-bit PCM chunks back to back. `level()` gives a 0..1 loudness for animations.
class Player {
  constructor() {
    this.ctx = new AudioContext({ sampleRate: 24000 });
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 256;
    this.analyser.connect(this.ctx.destination);
    this.sources = new Set();
    this.at = 0;
    this.onIdle = null;
  }
  play(b64) {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const pcm = new Int16Array(bytes.buffer, 0, bytes.length >> 1);
    const buf = this.ctx.createBuffer(1, pcm.length, 24000);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.analyser);
    this.at = Math.max(this.at, this.ctx.currentTime + 0.02);
    src.start(this.at);
    this.at += buf.duration;
    this.sources.add(src);
    src.onended = () => { this.sources.delete(src); if (!this.sources.size) this.onIdle?.(); };
  }
  get busy() { return this.sources.size > 0; }
  stop() { this.sources.forEach((s) => s.stop()); this.sources.clear(); this.at = 0; }
  level() { return rms(this.analyser); }
}

// Mic as 16 kHz 16-bit PCM in 100 ms chunks (for Gemini), plus a 0..1 level for animations.
class Mic {
  async start(onChunk) {
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    this.ctx = new AudioContext({ sampleRate: 16000 });
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 256;
    src.connect(this.analyser);
    if (onChunk) {
      await this.ctx.audioWorklet.addModule('mic-worklet.js');
      const node = new AudioWorkletNode(this.ctx, 'mic');
      node.port.onmessage = (e) => onChunk(e.data);
      src.connect(node);
    }
  }
  stop() { this.stream?.getTracks().forEach((t) => t.stop()); this.ctx?.close(); this.stream = this.ctx = this.analyser = null; }
  level() { return this.analyser ? rms(this.analyser) : 0; }
}

function rms(analyser) {
  const d = new Uint8Array(analyser.fftSize);
  analyser.getByteTimeDomainData(d);
  let sum = 0;
  for (const v of d) sum += ((v - 128) / 128) ** 2;
  return Math.min(1, Math.sqrt(sum / d.length) * 4);
}

// A soft two-note "I'm listening" chime, made on the fly.
function chime(up = true) {
  const ctx = new AudioContext();
  const notes = up ? [659.25, 987.77] : [987.77, 659.25];
  notes.forEach((f, i) => {
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = 'sine'; o.frequency.value = f;
    const t = ctx.currentTime + i * 0.09;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.12, t + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.35);
    o.connect(g).connect(ctx.destination);
    o.start(t); o.stop(t + 0.4);
  });
  setTimeout(() => ctx.close(), 800);
}
