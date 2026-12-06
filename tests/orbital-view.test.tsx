// @vitest-environment happy-dom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OrbitalHome, OrbitalMark } from '../src/renderer/src/components/OrbitalView'
import {
  getOrbitalCanvasSize,
  mapOrbitalSnapshot,
  ORBITAL_CAPABILITY_NODES,
  ORBITAL_FRAME_INTERVAL_MS,
  shouldDrawOrbitalFrame
} from '../src/renderer/src/components/orbital-view-utils'
import { OrbitalStatusService } from '../src/main/orbital/orbital-status-service'
import type { OrbitalStatusSnapshot } from '../src/shared/orbital-status'

const thinkingOperation = '60f3fd5e-dcbc-43da-9443-54890b6fe25e'
const actingOperation = 'eabbd261-cd4c-44d2-a0bc-28dc1965df3a'

let hidden = false
let visibilityState: DocumentVisibilityState = 'visible'
let context: CanvasRenderingContext2D
let animationCallbacks: FrameRequestCallback[]
let currentFrameTime: number
let drawTimes: number[]

function makeSnapshots(): Record<string, OrbitalStatusSnapshot> {
  const service = new OrbitalStatusService()
  const snapshots: Record<string, OrbitalStatusSnapshot> = {
    idle: service.getSnapshot()
  }
  service.setVoiceState({ muted: false, status: 'listening', message: null })
  snapshots.listening = service.getSnapshot()
  service.startOperation(thinkingOperation, 'thinking')
  snapshots.thinking = service.getSnapshot()
  service.startOperation(actingOperation, 'acting')
  snapshots.acting = service.getSnapshot()
  service.recordError()
  snapshots.error = service.getSnapshot()
  service.setPendingApprovalCount(1)
  snapshots['needs-approval'] = service.getSnapshot()
  service.setKillSwitchEnabled(true)
  snapshots['kill-switch-engaged'] = service.getSnapshot()
  return snapshots
}

function installCanvasMocks(): void {
  const partialContext = {
    setTransform: vi.fn(),
    clearRect: vi.fn(() => drawTimes.push(currentFrameTime)),
    lineWidth: 1,
    strokeStyle: '',
    fillStyle: '',
    beginPath: vi.fn(),
    arc: vi.fn(),
    stroke: vi.fn(),
    save: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    ellipse: vi.fn(),
    restore: vi.fn(),
    setLineDash: vi.fn(),
    fill: vi.fn()
  }
  context = partialContext as unknown as CanvasRenderingContext2D
  vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 640, 480)
  )
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context)
  vi.stubGlobal(
    'ResizeObserver',
    class implements ResizeObserver {
      private observedElement: Element | null = null

      constructor(private readonly callback: ResizeObserverCallback) {}

      observe(target: Element): void {
        this.observedElement = target
        this.callback([], this)
      }

      unobserve(target: Element): void {
        if (this.observedElement === target) this.observedElement = null
      }

      disconnect(): void {
        this.observedElement = null
      }
    }
  )
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    }))
  )
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    animationCallbacks.push(callback)
    return animationCallbacks.length
  })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined)
}

beforeEach(() => {
  hidden = false
  visibilityState = 'visible'
  animationCallbacks = []
  currentFrameTime = -1
  drawTimes = []
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visibilityState
  })
  installCanvasMocks()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(document, 'hidden')
  Reflect.deleteProperty(document, 'visibilityState')
})

describe('Orbital Canvas view', () => {
  it('maps every primary state to its visual state and fixed color', () => {
    const snapshots = makeSnapshots()
    expect(
      Object.keys(snapshots).map((state) => mapOrbitalSnapshot(snapshots[state]!).state)
    ).toEqual([
      'idle',
      'listening',
      'thinking',
      'acting',
      'error',
      'needs-approval',
      'kill-switch-engaged'
    ])
    expect(
      Object.fromEntries(
        Object.entries(snapshots).map(([state, snapshot]) => [
          state,
          mapOrbitalSnapshot(snapshot).color
        ])
      )
    ).toEqual({
      idle: '#536252',
      listening: '#43596b',
      thinking: '#647c91',
      acting: '#4d463d',
      error: '#7b373b',
      'needs-approval': '#5e4b31',
      'kill-switch-engaged': '#7b373b'
    })
  })

  it('caps CSS bounds, device pixel ratio, and backing bitmap memory', () => {
    const size = getOrbitalCanvasSize(2_000, 1_000, 4)
    expect(size).toMatchObject({
      cssWidth: 640,
      cssHeight: 480,
      bitmapWidth: 960,
      bitmapHeight: 720
    })
    expect(size.bitmapWidth * size.bitmapHeight * 4).toBeLessThan(3 * 1024 * 1024)
    expect(getOrbitalCanvasSize(Number.NaN, -10, 0).bitmapWidth).toBe(0)
  })

  it('does not redraw the sidebar mark for non-visual snapshot updates', () => {
    const snapshots = makeSnapshots()
    const { rerender } = render(<OrbitalMark snapshot={snapshots.idle!} />)
    const initialDrawCount = drawTimes.length

    rerender(
      <OrbitalMark snapshot={{ ...snapshots.idle!, sequence: snapshots.idle!.sequence + 1 }} />
    )
    expect(drawTimes).toHaveLength(initialDrawCount)

    rerender(<OrbitalMark snapshot={snapshots.thinking!} />)
    expect(drawTimes).toHaveLength(initialDrawCount + 1)
    expect(animationCallbacks).toHaveLength(0)
  })

  it('pauses drawing while hidden or minimized and draws a fresh state when shown', () => {
    const snapshots = makeSnapshots()
    const { rerender } = render(<OrbitalMark snapshot={snapshots.idle!} />)
    const initialDrawCount = drawTimes.length

    hidden = true
    act(() => document.dispatchEvent(new Event('visibilitychange')))

    rerender(<OrbitalMark snapshot={snapshots.thinking!} />)
    expect(drawTimes).toHaveLength(initialDrawCount)

    hidden = false
    visibilityState = 'hidden'
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    rerender(<OrbitalMark snapshot={snapshots.error!} />)
    expect(drawTimes).toHaveLength(initialDrawCount)

    visibilityState = 'visible'
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    expect(drawTimes).toHaveLength(initialDrawCount + 1)
  })

  it('does not draw a queued transition frame after the document is hidden', () => {
    const snapshots = makeSnapshots()
    const { rerender } = render(<OrbitalHome snapshot={snapshots.idle!} onScreenChange={vi.fn()} />)
    rerender(<OrbitalHome snapshot={snapshots.thinking!} onScreenChange={vi.fn()} />)
    const drawCountBeforeHide = drawTimes.length
    const queuedFrame = animationCallbacks.shift()
    expect(queuedFrame).toBeDefined()

    hidden = true
    visibilityState = 'hidden'
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
      queuedFrame?.(16)
    })

    expect(drawTimes).toHaveLength(drawCountBeforeHide)
    expect(animationCallbacks).toHaveLength(0)
  })

  it('draws the current state directly with reduced motion and does not animate idle', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({
        matches: true,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      }))
    )
    const snapshots = makeSnapshots()
    const { rerender } = render(<OrbitalHome snapshot={snapshots.idle!} onScreenChange={vi.fn()} />)
    expect(animationCallbacks).toHaveLength(0)

    rerender(<OrbitalHome snapshot={snapshots.thinking!} onScreenChange={vi.fn()} />)
    expect(animationCallbacks).toHaveLength(0)
    expect(drawTimes.length).toBeGreaterThan(1)
  })

  it('caps animated transitions at 24 FPS and settles on the final state', () => {
    const snapshots = makeSnapshots()
    vi.spyOn(performance, 'now').mockReturnValue(0)
    const { rerender } = render(<OrbitalHome snapshot={snapshots.idle!} onScreenChange={vi.fn()} />)
    drawTimes = []
    rerender(<OrbitalHome snapshot={snapshots.thinking!} onScreenChange={vi.fn()} />)

    let timestamp = 0
    let iterations = 0
    while (animationCallbacks.length > 0 && iterations < 40) {
      const callback = animationCallbacks.shift()!
      timestamp += 1_000 / 60
      currentFrameTime = timestamp
      act(() => callback(timestamp))
      iterations += 1
    }

    expect(iterations).toBeLessThan(40)
    expect(drawTimes.length).toBeGreaterThan(1)
    expect(
      drawTimes
        .slice(1)
        .every((time, index) => time - drawTimes[index]! >= ORBITAL_FRAME_INTERVAL_MS)
    ).toBe(true)
    expect(shouldDrawOrbitalFrame(100, 100 - ORBITAL_FRAME_INTERVAL_MS)).toBe(true)
    expect(shouldDrawOrbitalFrame(100, 99)).toBe(false)
    expect(animationCallbacks).toHaveLength(0)
  })

  it('provides keyboard-ordered navigation-only buttons for built capabilities', () => {
    const onScreenChange = vi.fn()
    const snapshots = makeSnapshots()
    render(<OrbitalHome snapshot={snapshots.idle!} onScreenChange={onScreenChange} />)
    const buttons = screen.getAllByRole('button')

    expect(buttons.map((button) => button.textContent)).toEqual(
      ORBITAL_CAPABILITY_NODES.map(({ label }) => label)
    )
    expect(buttons.every((button) => button.tabIndex === 0)).toBe(true)
    expect(screen.queryByRole('button', { name: /Research|Scheduler|API Studio/ })).toBeNull()
    expect(document.querySelector('canvas')?.getAttribute('aria-hidden')).toBe('true')

    for (const node of ORBITAL_CAPABILITY_NODES) {
      fireEvent.click(screen.getByRole('button', { name: node.label }))
    }
    expect(onScreenChange.mock.calls).toEqual(ORBITAL_CAPABILITY_NODES.map(({ id }) => [id]))
  })

  it('marks the canvas decorative and leaves text status available', () => {
    const snapshots = makeSnapshots()
    render(<OrbitalHome snapshot={snapshots.thinking!} onScreenChange={vi.fn()} />)
    expect(screen.getByText(/Thinking\./)).toBeTruthy()
    expect(document.querySelector('canvas')?.getAttribute('aria-hidden')).toBe('true')
  })
})
