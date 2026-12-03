import { setInterval } from 'node:timers'

const HEADER_BYTES = 16
const PAYLOAD_BYTES = 1_600

/** @returns {Buffer} */
// This JavaScript fixture is executed directly by Node without a TypeScript build.
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function frame(sequence, payloadBytes = PAYLOAD_BYTES) {
  const buffer = Buffer.alloc(HEADER_BYTES + payloadBytes)
  buffer.write('MYA1', 0, 'ascii')
  buffer[4] = 1
  buffer[5] = 1
  buffer.writeUInt32LE(sequence, 8)
  buffer.writeUInt32LE(payloadBytes, 12)
  return buffer
}

const mode = process.argv[2]
if (mode === 'malformed') {
  process.stdout.write(Buffer.alloc(HEADER_BYTES, 0x41))
} else if (mode === 'oversized') {
  process.stdout.write(frame(0, PAYLOAD_BYTES + 1))
} else if (mode === 'flood') {
  process.stdout.write(Buffer.concat(Array.from({ length: 24 }, (_, index) => frame(index))))
} else if (mode === 'crash') {
  setTimeout(() => process.exit(1), 50)
} else if (mode === 'hang') {
  setInterval(() => {}, 1_000)
} else if (mode === 'frames') {
  let sequence = 0
  setInterval(() => process.stdout.write(frame(sequence++)), 50)
} else {
  process.exit(2)
}
