// Copies mic samples to the main thread with the frame they were captured at.
class Capture extends AudioWorkletProcessor {
  constructor() { super(); this.on = false; this.port.onmessage = e => { this.on = e.data; }; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      let sum = 0; for (let i = 0; i < ch.length; i++) sum += ch[i] * ch[i];
      this.port.postMessage({ frame: currentFrame, level: Math.sqrt(sum / ch.length), data: this.on ? ch.slice() : null });
    }
    return true;
  }
}
registerProcessor('capture', Capture);
