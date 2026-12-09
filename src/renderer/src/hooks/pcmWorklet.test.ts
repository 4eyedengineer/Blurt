import { readFileSync } from 'fs'
import { resolve } from 'path'
import { describe, expect, it } from 'vitest'

/**
 * The worklet is a plain-JS static asset that only runs inside an
 * AudioWorkletGlobalScope, so it is loaded here the way that scope would: the
 * three globals it uses are handed in and the class it registers is returned.
 * Only its own logic is under test - chunking, the flush handshake, and the
 * PCM conversion - not Web Audio.
 */
const SOURCE = readFileSync(resolve('src/renderer/public/pcm-worklet-processor.js'), 'utf8')

type Posted = ArrayBuffer | string

interface Processor {
  port: { onmessage: ((event: { data: unknown }) => void) | null; posted: Posted[] }
  process(inputs: Float32Array[][]): boolean
}

function loadProcessor(sampleRate = 16000): Processor {
  class FakeAudioWorkletProcessor {
    port = {
      onmessage: null as ((event: { data: unknown }) => void) | null,
      posted: [] as Posted[],
      postMessage(data: Posted) {
        this.posted.push(data)
      }
    }
  }
  const registry: { Registered?: new () => Processor } = {}
  new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', SOURCE)(
    FakeAudioWorkletProcessor,
    (_name: string, cls: new () => Processor) => {
      registry.Registered = cls
    },
    sampleRate
  )
  if (!registry.Registered) throw new Error('worklet did not register a processor')
  return new registry.Registered()
}

const feed = (p: Processor, samples: number[] | Float32Array): void => {
  p.process([[Float32Array.from(samples)]])
}
const flush = (p: Processor): void => p.port.onmessage?.({ data: 'flush' })
const samplesIn = (data: Posted): Int16Array => new Int16Array(data as ArrayBuffer)

describe('pcm worklet - chunking', () => {
  it('posts nothing until a full 2048-sample chunk has accumulated', () => {
    const p = loadProcessor()
    feed(p, new Float32Array(2047))
    expect(p.port.posted).toEqual([])
    feed(p, new Float32Array(1))
    expect(p.port.posted).toHaveLength(1)
    expect(samplesIn(p.port.posted[0])).toHaveLength(2048)
  })

  it('splits a long input into whole chunks and keeps the remainder', () => {
    const p = loadProcessor()
    feed(p, new Float32Array(5000))
    expect(p.port.posted).toHaveLength(2)
    flush(p)
    expect(samplesIn(p.port.posted[2])).toHaveLength(5000 - 4096)
  })

  it('converts float samples to PCM16, clamping out-of-range input', () => {
    const p = loadProcessor()
    feed(p, [1, -1, 0, 2, -2, 0.5])
    flush(p)
    expect(Array.from(samplesIn(p.port.posted[0]))).toEqual([
      32767, -32768, 0, 32767, -32768, 16383
    ])
  })

  it('does not overwrite a chunk it has already posted', () => {
    const p = loadProcessor()
    feed(p, new Float32Array(2048).fill(0.5))
    const first = Array.from(samplesIn(p.port.posted[0]))
    feed(p, new Float32Array(2048).fill(-0.5))
    expect(Array.from(samplesIn(p.port.posted[0]))).toEqual(first)
    expect(samplesIn(p.port.posted[1])[0]).toBeLessThan(0)
  })

  it('decimates a faster context down to 16kHz', () => {
    const p = loadProcessor(48000)
    feed(p, new Float32Array(6144))
    expect(p.port.posted).toHaveLength(1)
    expect(samplesIn(p.port.posted[0])).toHaveLength(2048)
  })

  it('keeps running when the input is empty', () => {
    const p = loadProcessor()
    expect(p.process([[]])).toBe(true)
    expect(p.process([])).toBe(true)
  })
})

/**
 * Without a flush, stop() closed the port on whatever was buffered, so the
 * last <128ms - the final word - never reached the transcriber.
 */
describe('pcm worklet - flush', () => {
  it('posts the partial remainder, then the done marker, in that order', () => {
    const p = loadProcessor()
    feed(p, new Float32Array(300).fill(0.25))
    flush(p)
    expect(p.port.posted).toHaveLength(2)
    expect(samplesIn(p.port.posted[0])).toHaveLength(300)
    expect(p.port.posted[1]).toBe('flushed')
  })

  it('posts only the done marker when nothing is buffered', () => {
    const p = loadProcessor()
    flush(p)
    expect(p.port.posted).toEqual(['flushed'])
  })

  it('posts only the done marker right after a chunk boundary', () => {
    const p = loadProcessor()
    feed(p, new Float32Array(2048))
    flush(p)
    expect(p.port.posted).toHaveLength(2)
    expect(p.port.posted[1]).toBe('flushed')
  })

  it('starts a fresh chunk afterwards, without repeating flushed samples', () => {
    const p = loadProcessor()
    feed(p, new Float32Array(100).fill(0.5))
    flush(p)
    feed(p, new Float32Array(50).fill(-0.5))
    flush(p)
    const second = samplesIn(p.port.posted[2])
    expect(second).toHaveLength(50)
    expect(second.every((v) => v < 0)).toBe(true)
  })

  it('ignores messages that are not a flush request', () => {
    const p = loadProcessor()
    feed(p, new Float32Array(10))
    p.port.onmessage?.({ data: 'something else' })
    expect(p.port.posted).toEqual([])
  })
})
