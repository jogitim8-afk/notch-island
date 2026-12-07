// Turns mic audio into 100 ms chunks of 16-bit PCM at 16 kHz, the format Gemini Live expects.
class Mic extends AudioWorkletProcessor {
  buf = new Int16Array(1600);
  n = 0;
  process([input]) {
    const ch = input[0];
    if (!ch) return true;
    for (const s of ch) {
      this.buf[this.n++] = Math.max(-1, Math.min(1, s)) * 0x7fff;
      if (this.n === this.buf.length) {
        this.port.postMessage(this.buf.buffer.slice(0));
        this.n = 0;
      }
    }
    return true;
  }
}
registerProcessor('mic', Mic);
