const MAX_RENDERED_LINES = 1_000
const MAX_RENDERED_BYTES = 512 * 1024

export function appendOutputRing(
  current: { text: string; truncated: boolean },
  incoming: string
): { text: string; truncated: boolean } {
  let text = current.text + incoming
  let truncated = current.truncated
  const encoder = new TextEncoder()
  while (encoder.encode(text).byteLength > MAX_RENDERED_BYTES) {
    const excess = encoder.encode(text).byteLength - MAX_RENDERED_BYTES
    const start = Math.min(text.length, Math.max(1, excess))
    const newline = text.indexOf('\n', start)
    text = text.slice(newline >= 0 ? newline + 1 : start)
    truncated = true
  }
  const lines = text.split('\n')
  if (lines.length > MAX_RENDERED_LINES) {
    text = lines.slice(-MAX_RENDERED_LINES).join('\n')
    truncated = true
  }
  return { text, truncated }
}
