// Hands microphone samples to the page in blocks of 512 (32 ms at 16 kHz).
registerProcessor(
  "pcm",
  class extends AudioWorkletProcessor {
    block = new Float32Array(512);
    filled = 0;

    process([input]) {
      for (const sample of input[0] ?? []) {
        this.block[this.filled++] = sample;
        if (this.filled === this.block.length) {
          this.port.postMessage(this.block.slice());
          this.filled = 0;
        }
      }
      return true;
    }
  },
);
