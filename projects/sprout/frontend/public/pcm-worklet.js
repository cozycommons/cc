const TARGET_RATE = 16000;
const FRAME = 320;
const ZERO_CROSSINGS = 16;
const PHASES = 128;

class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / TARGET_RATE;
    this.cutoff = Math.min(1, 1 / this.step) * 0.92;
    this.half = Math.ceil(ZERO_CROSSINGS / this.cutoff);
    this.kernel = this.buildKernel();
    this.history = new Float32Array(this.half * 2);
    this.position = this.half;
    this.frame = new Float32Array(FRAME);
    this.filled = 0;
    this.closed = false;
    this.port.onmessage = () => {
      this.closed = true;
    };
  }

  buildKernel() {
    const kernel = new Float32Array(this.half * PHASES + 2);
    for (let i = 0; i < kernel.length; i += 1) {
      const x = i / PHASES;
      const angle = Math.PI * x * this.cutoff;
      const window = x >= this.half ? 0 : 0.5 + 0.5 * Math.cos((Math.PI * x) / this.half);
      kernel[i] = (i === 0 ? 1 : Math.sin(angle) / angle) * window * this.cutoff;
    }
    return kernel;
  }

  sampleAt(input, position) {
    const first = Math.ceil(position - this.half);
    const last = Math.floor(position + this.half);
    let sum = 0;
    for (let i = Math.max(0, first); i <= last && i < input.length; i += 1) {
      const at = Math.abs(i - position) * PHASES;
      const slot = Math.floor(at);
      sum += input[i] * (this.kernel[slot] + (this.kernel[slot + 1] - this.kernel[slot]) * (at - slot));
    }
    return sum;
  }

  process(inputs) {
    if (this.closed) return false;
    const channels = inputs[0];
    if (!channels || channels.length === 0) return true;
    const size = channels[0].length;
    const input = new Float32Array(this.history.length + size);
    input.set(this.history);
    for (const channel of channels) {
      for (let i = 0; i < size; i += 1) input[this.history.length + i] += channel[i] / channels.length;
    }

    while (this.position + this.half < input.length) {
      this.frame[this.filled] = this.sampleAt(input, this.position);
      this.filled += 1;
      this.position += this.step;
      if (this.filled === FRAME) {
        const end = currentTime + (this.position - this.history.length) / sampleRate;
        this.port.postMessage({ time: end - FRAME / TARGET_RATE, pcm: this.frame }, [this.frame.buffer]);
        this.frame = new Float32Array(FRAME);
        this.filled = 0;
      }
    }

    const keep = this.history.length;
    this.history = input.slice(input.length - keep);
    this.position -= size;
    return true;
  }
}

registerProcessor("pcm-capture", PcmCapture);
