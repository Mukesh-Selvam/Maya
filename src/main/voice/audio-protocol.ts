export const AUDIO_FRAME_HEADER_BYTES = 16
export const AUDIO_FRAME_PAYLOAD_BYTES = 1_600
export const MAX_AUDIO_STREAM_CHUNK_BYTES = 64 * 1024
export const AUDIO_FRAMES_PER_SECOND = 20
const MAX_AUDIO_FRAMES_PER_SECOND = AUDIO_FRAMES_PER_SECOND + 2

const MAGIC = Buffer.from('MYA1', 'ascii')
const VERSION = 1
const FRAME_TYPE_PCM_S16_MONO_16KHZ = 1

export class AudioFrameDecoder {
  private buffered = Buffer.alloc(0)
  private expectedSequence = 0
  private frameTimes: number[] = []

  constructor(private readonly now: () => number = () => performance.now()) {}

  push(chunk: Buffer): Buffer[] {
    if (
      chunk.byteLength > MAX_AUDIO_STREAM_CHUNK_BYTES ||
      this.buffered.byteLength + chunk.byteLength > MAX_AUDIO_STREAM_CHUNK_BYTES
    ) {
      throw new Error('Audio helper exceeded the stream buffer limit.')
    }

    this.buffered = Buffer.concat([this.buffered, chunk])
    const frames: Buffer[] = []
    while (this.buffered.byteLength >= AUDIO_FRAME_HEADER_BYTES) {
      if (!this.buffered.subarray(0, 4).equals(MAGIC)) {
        throw new Error('Audio helper sent an invalid frame signature.')
      }
      if (
        this.buffered[4] !== VERSION ||
        this.buffered[5] !== FRAME_TYPE_PCM_S16_MONO_16KHZ ||
        this.buffered.readUInt16LE(6) !== 0
      ) {
        throw new Error('Audio helper sent an unsupported frame header.')
      }

      const payloadLength = this.buffered.readUInt32LE(12)
      if (payloadLength !== AUDIO_FRAME_PAYLOAD_BYTES) {
        throw new Error('Audio helper sent an invalid frame size.')
      }
      const frameLength = AUDIO_FRAME_HEADER_BYTES + payloadLength
      if (this.buffered.byteLength < frameLength) break

      const sequence = this.buffered.readUInt32LE(8)
      if (sequence !== this.expectedSequence) {
        throw new Error('Audio helper frame sequence is invalid.')
      }
      this.expectedSequence = (this.expectedSequence + 1) >>> 0
      this.acceptFrameRate()
      frames.push(Buffer.from(this.buffered.subarray(AUDIO_FRAME_HEADER_BYTES, frameLength)))
      this.buffered = this.buffered.subarray(frameLength)
    }
    return frames
  }

  finish(): void {
    if (this.buffered.byteLength !== 0) {
      throw new Error('Audio helper closed with an incomplete frame.')
    }
  }

  reset(): void {
    this.buffered = Buffer.alloc(0)
    this.expectedSequence = 0
    this.frameTimes = []
  }

  private acceptFrameRate(): void {
    const now = this.now()
    this.frameTimes = this.frameTimes.filter((time) => now - time < 1_000)
    if (this.frameTimes.length >= MAX_AUDIO_FRAMES_PER_SECOND) {
      throw new Error('Audio helper exceeded the frame-rate limit.')
    }
    this.frameTimes.push(now)
  }
}
