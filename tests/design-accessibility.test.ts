import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const themeCss = readFileSync(
  new URL('../src/renderer/src/assets/base.css', import.meta.url),
  'utf8'
)

function colorToken(name: string): string {
  const token = themeCss.match(new RegExp(`--${name}:\\s*(#[\\da-fA-F]{6})`))
  if (!token?.[1]) throw new Error(`Missing color token: ${name}`)
  return token[1]
}

function luminance(hex: string): number {
  const channels = hex
    .slice(1)
    .match(/.{2}/g)
    ?.map((channel) => parseInt(channel, 16) / 255)
  if (!channels || channels.length !== 3) throw new Error(`Invalid color: ${hex}`)
  const [red, green, blue] = channels.map((channel) =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  )
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

function contrast(foreground: string, background: string): number {
  const foregroundLuminance = luminance(foreground)
  const backgroundLuminance = luminance(background)
  return (
    (Math.max(foregroundLuminance, backgroundLuminance) + 0.05) /
    (Math.min(foregroundLuminance, backgroundLuminance) + 0.05)
  )
}

describe('ORBIT ivory theme accessibility', () => {
  it('keeps body text, muted labels, and interactive accent text at WCAG AA contrast', () => {
    const text = colorToken('orbit-text')
    const muted = colorToken('orbit-text-muted')
    const pairs = [
      [text, colorToken('orbit-background')],
      [muted, colorToken('orbit-background')],
      [text, colorToken('orbit-surface')],
      [muted, colorToken('orbit-surface')],
      [muted, colorToken('orbit-disabled')],
      [colorToken('orbit-sage-ink'), colorToken('orbit-sage-soft')],
      [colorToken('orbit-slate-ink'), colorToken('orbit-slate-soft')],
      [colorToken('orbit-sand-ink'), colorToken('orbit-sand-soft')]
    ]

    for (const [foreground, background] of pairs) {
      expect(
        contrast(foreground!, background!),
        `${foreground} on ${background}`
      ).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('disables motion for users who prefer reduced motion', () => {
    expect(themeCss).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?transition-duration:\s*0\.01ms[\s\S]*?animation-duration:\s*0\.01ms/
    )
  })
})
