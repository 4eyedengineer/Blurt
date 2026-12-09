/**
 * AudioWorkletProcessor: downsamples the mic to ~16kHz mono Int16 PCM in fixed-size chunks, posted as transferable ArrayBuffers.
 *
 * A 'flush' message posts the buffered partial chunk, then a 'flushed' marker; without it the last <128ms (the final word) is lost.
 *
 * Plain JS served unbundled from src/renderer/public: it runs in AudioWorkletGlobalScope, not a module context.
 */

// Must equal PCM_SAMPLE_RATE in src/shared/backend.ts; this file cannot import it.
const TARGET_SAMPLE_RATE = 16000
const CHUNK_SIZE = 2048 // samples at TARGET_SAMPLE_RATE (~128ms per chunk)

class PcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.inputSampleRate = sampleRate // global provided by AudioWorkletGlobalScope
    this.resampleRatio = this.inputSampleRate / TARGET_SAMPLE_RATE
    // Filled in place: a plain array meant a push per sample and a splice per chunk, allocating on the audio thread.
    this.chunk = new Int16Array(CHUNK_SIZE)
    this.filled = 0
    this.sampleAccumulator = 0

    this.port.onmessage = (event) => {
      if (event.data !== 'flush') return
      this.postChunk(this.filled)
      this.port.postMessage('flushed')
    }
  }

  /** Posts the first `length` buffered samples (if any) and starts the next chunk. */
  postChunk(length) {
    if (length === 0) return
    const out = length === CHUNK_SIZE ? this.chunk : this.chunk.slice(0, length)
    this.port.postMessage(out.buffer, [out.buffer])
    if (out === this.chunk) this.chunk = new Int16Array(CHUNK_SIZE)
    this.filled = 0
  }

  process(inputs) {
    const input = inputs[0]
    const channel = input && input[0]
    if (!channel || channel.length === 0) return true

    for (let i = 0; i < channel.length; i++) {
      this.sampleAccumulator += 1
      if (this.sampleAccumulator >= this.resampleRatio) {
        this.sampleAccumulator -= this.resampleRatio
        const sample = Math.max(-1, Math.min(1, channel[i]))
        this.chunk[this.filled++] = sample < 0 ? sample * 0x8000 : sample * 0x7fff
        if (this.filled === CHUNK_SIZE) this.postChunk(CHUNK_SIZE)
      }
    }

    return true
  }
}

registerProcessor('pcm-processor', PcmProcessor)
