import { describe, expect, it } from 'vitest'
import {
  AUDIO_FRAME_HEADER_BYTES,
  AUDIO_FRAME_PAYLOAD_BYTES,
  AudioFrameDecoder
} from '../../src/main/voice/audio-protocol'

function frame(sequence: number, payloadBytes = AUDIO_FRAME_PAYLOAD_BYTES): Buffer {
  const buffer = Buffer.alloc(AUDIO_FRAME_HEADER_BYTES + payloadBytes)
  buffer.write('MYA1', 0, 'ascii')
  buffer[4] = 1
  buffer[5] = 1
  buffer.writeUInt32LE(sequence, 8)
  buffer.writeUInt32LE(payloadBytes, 12)
  return buffer
}

describe('voice audio framing', () => {
  it('accepts only complete, ordered PCM frames and buffers partial data', () => {
    const decoder = new AudioFrameDecoder(() => 0)
    const encoded = frame(0)
    expect(decoder.push(encoded.subarray(0, 7))).toEqual([])
    expect(decoder.push(encoded.subarray(7))).toEqual([Buffer.alloc(AUDIO_FRAME_PAYLOAD_BYTES)])
    decoder.finish()
  })

  it('rejects malformed, oversized, replayed, and over-rate frames', () => {
    const invalidHeader = Buffer.alloc(AUDIO_FRAME_HEADER_BYTES)
    invalidHeader.write('BAD!')
    expect(() => new AudioFrameDecoder().push(invalidHeader)).toThrow('invalid frame signature')
    expect(() => new AudioFrameDecoder().push(frame(0, AUDIO_FRAME_PAYLOAD_BYTES + 1))).toThrow(
      'invalid frame size'
    )
    expect(() => new AudioFrameDecoder(() => 0).push(Buffer.concat([frame(0), frame(0)]))).toThrow(
      'frame sequence'
    )
    expect(() =>
      new AudioFrameDecoder(() => 0).push(
        Buffer.concat(Array.from({ length: 23 }, (_, i) => frame(i)))
      )
    ).toThrow('frame-rate limit')
  })

  it('rejects a partial frame at end of stream and oversized stdout chunks', () => {
    const decoder = new AudioFrameDecoder()
    decoder.push(frame(0).subarray(0, AUDIO_FRAME_HEADER_BYTES))
    expect(() => decoder.finish()).toThrow('incomplete frame')
    expect(() => new AudioFrameDecoder().push(Buffer.alloc(64 * 1024 + 1))).toThrow(
      'stream buffer limit'
    )
  })
})
