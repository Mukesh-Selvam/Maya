import { useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import {
  ORBITAL_STATUS_UNAVAILABLE_TEXT,
  formatOrbitalStatusText,
  type OrbitalStatusSnapshot
} from '../../../shared/orbital-status'
import {
  drawOrbital,
  getOrbitalCanvasSize,
  mapOrbitalSnapshot,
  ORBITAL_CAPABILITY_NODES,
  ORBITAL_STATE_ANGLES,
  shouldDrawOrbitalFrame,
  type OrbitalCanvasSize,
  type OrbitalVisualState
} from './orbital-view-utils'

function documentIsVisible(): boolean {
  return !document.hidden && document.visibilityState === 'visible'
}

function prefersReducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

function OrbitalCanvas({
  variant,
  snapshot
}: {
  variant: 'mark' | 'home'
  snapshot: OrbitalStatusSnapshot | null
}): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const animationFrameRef = useRef<number | null>(null)
  const previousSignatureRef = useRef<string | null>(null)
  const previousAngleRef = useRef(0)
  const [canvasSize, setCanvasSize] = useState<OrbitalCanvasSize>({
    cssWidth: 0,
    cssHeight: 0,
    bitmapWidth: 0,
    bitmapHeight: 0,
    devicePixelRatio: 1
  })
  const [visible, setVisible] = useState(documentIsVisible)
  const [reduceMotion, setReduceMotion] = useState(prefersReducedMotion)
  const signature = snapshot
    ? `${snapshot.state}|${snapshot.alsoActive.join(',')}|${snapshot.offline}`
    : 'unavailable'
  const visual = snapshot ? mapOrbitalSnapshot(snapshot) : null
  const visualRef = useRef<OrbitalVisualState | null>(visual)

  useEffect(() => {
    visualRef.current = visual
  })

  useEffect(() => {
    const updateVisibility = (): void => setVisible(documentIsVisible())
    document.addEventListener('visibilitychange', updateVisibility)
    return () => document.removeEventListener('visibilitychange', updateVisibility)
  }, [])

  useEffect(() => {
    const query = window.matchMedia?.('(prefers-reduced-motion: reduce)')
    if (!query) return
    const updateMotionPreference = (): void => setReduceMotion(query.matches)
    query.addEventListener?.('change', updateMotionPreference)
    return () => query.removeEventListener?.('change', updateMotionPreference)
  }, [])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return

    const resize = (): void => {
      const bounds = canvas.getBoundingClientRect()
      const nextSize = getOrbitalCanvasSize(
        bounds.width,
        bounds.height,
        window.devicePixelRatio || 1
      )
      if (canvas.width !== nextSize.bitmapWidth) canvas.width = nextSize.bitmapWidth
      if (canvas.height !== nextSize.bitmapHeight) canvas.height = nextSize.bitmapHeight
      setCanvasSize((current) =>
        current.cssWidth === nextSize.cssWidth &&
        current.cssHeight === nextSize.cssHeight &&
        current.bitmapWidth === nextSize.bitmapWidth &&
        current.bitmapHeight === nextSize.bitmapHeight
          ? current
          : nextSize
      )
    }

    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resize)
    observer?.observe(canvas)
    if (!observer) window.addEventListener('resize', resize)
    resize()
    return () => {
      observer?.disconnect()
      if (!observer) window.removeEventListener('resize', resize)
    }
  }, [])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || canvasSize.cssWidth <= 0 || canvasSize.cssHeight <= 0) return
    if (animationFrameRef.current !== null) {
      cancelAnimationFrame(animationFrameRef.current)
      animationFrameRef.current = null
    }

    const currentVisual = visualRef.current
    const targetAngle = currentVisual ? ORBITAL_STATE_ANGLES[currentVisual.state] : 0
    if (!visible) {
      previousSignatureRef.current = signature
      previousAngleRef.current = targetAngle
      return
    }

    const context = canvas.getContext('2d')
    if (!context) return
    const draw = (angle: number): void =>
      drawOrbital(context, variant, canvasSize, currentVisual, angle)
    const previousSignature = previousSignatureRef.current
    const animate =
      variant === 'home' &&
      !reduceMotion &&
      previousSignature !== null &&
      previousSignature !== signature

    previousSignatureRef.current = signature
    if (!animate) {
      previousAngleRef.current = targetAngle
      draw(targetAngle)
      return
    }

    const startAngle = previousAngleRef.current
    const startedAt = performance.now()
    let lastDrawAt = Number.NEGATIVE_INFINITY
    const drawFrame = (now: number): void => {
      if (!visible || !documentIsVisible()) return
      const progress = Math.min(1, (now - startedAt) / 300)
      const mayDraw = shouldDrawOrbitalFrame(now, lastDrawAt)
      if (mayDraw) {
        draw(startAngle + (targetAngle - startAngle) * progress)
        lastDrawAt = now
      }
      if (progress < 1 || !mayDraw) {
        animationFrameRef.current = requestAnimationFrame(drawFrame)
      } else {
        animationFrameRef.current = null
        previousAngleRef.current = targetAngle
      }
    }
    animationFrameRef.current = requestAnimationFrame(drawFrame)
    return () => {
      if (animationFrameRef.current !== null) {
        cancelAnimationFrame(animationFrameRef.current)
        animationFrameRef.current = null
      }
    }
  }, [canvasSize, reduceMotion, signature, variant, visible])

  return (
    <canvas
      ref={canvasRef}
      className={variant === 'mark' ? 'orbital-mark-canvas' : 'orbital-home-canvas'}
      aria-hidden="true"
    />
  )
}

export function OrbitalHome({
  snapshot,
  onScreenChange
}: {
  snapshot: OrbitalStatusSnapshot | null
  onScreenChange: (screen: (typeof ORBITAL_CAPABILITY_NODES)[number]['id']) => void
}): React.JSX.Element {
  return (
    <section className="orbital-home" aria-labelledby="orbital-home-heading">
      <header className="orbital-home-header">
        <h1 id="orbital-home-heading">Home</h1>
        <p>{snapshot ? formatOrbitalStatusText(snapshot) : ORBITAL_STATUS_UNAVAILABLE_TEXT}</p>
      </header>
      <div className="orbital-home-visual">
        <OrbitalCanvas variant="home" snapshot={snapshot} />
        <nav className="orbital-capability-nodes" aria-label="Available sections">
          {ORBITAL_CAPABILITY_NODES.map((node) => {
            const style: CSSProperties = { left: `${node.x}%`, top: `${node.y}%` }
            return (
              <button
                type="button"
                className="orbital-capability-node"
                key={node.id}
                style={style}
                aria-label={node.label}
                onClick={() => onScreenChange(node.id)}
              >
                {node.label}
              </button>
            )
          })}
        </nav>
      </div>
      <p className="orbital-home-caption">Select a section to open it.</p>
    </section>
  )
}

export function OrbitalMark({
  snapshot
}: {
  snapshot: OrbitalStatusSnapshot | null
}): React.JSX.Element {
  return <OrbitalCanvas variant="mark" snapshot={snapshot} />
}
