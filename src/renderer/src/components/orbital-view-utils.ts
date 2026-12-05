import type {
  OrbitalActivityState,
  OrbitalPrimaryState,
  OrbitalStatusSnapshot
} from '../../../shared/orbital-status'

export const MAX_ORBITAL_CANVAS_WIDTH = 640
export const MAX_ORBITAL_CANVAS_HEIGHT = 480
export const MAX_ORBITAL_DEVICE_PIXEL_RATIO = 1.5
export const MAX_ORBITAL_BITMAP_BYTES = 3 * 1024 * 1024
export const ORBITAL_FRAME_INTERVAL_MS = 1_000 / 24

const STATE_COLORS: Record<OrbitalPrimaryState, string> = {
  'kill-switch-engaged': '#7b373b',
  'needs-approval': '#5e4b31',
  error: '#7b373b',
  acting: '#4d463d',
  thinking: '#647c91',
  listening: '#43596b',
  idle: '#536252'
}

export const ORBITAL_STATE_ANGLES: Record<OrbitalPrimaryState, number> = {
  'kill-switch-engaged': Math.PI,
  'needs-approval': Math.PI / 3,
  error: -Math.PI / 3,
  acting: Math.PI / 2,
  thinking: 0,
  listening: -Math.PI / 2,
  idle: 0
}

export const ORBITAL_CAPABILITY_NODES = [
  { id: 'gateway', label: 'Gateway', x: 16, y: 29 },
  { id: 'brain', label: 'Brain', x: 50, y: 12 },
  { id: 'memory', label: 'Memory', x: 84, y: 29 },
  { id: 'tools', label: 'Tools', x: 84, y: 71 },
  { id: 'code-agent', label: 'Code Agent', x: 50, y: 88 },
  { id: 'timeline', label: 'Timeline', x: 16, y: 71 },
  { id: 'settings', label: 'Settings', x: 50, y: 50 }
] as const

export type OrbitalVisualState = {
  state: OrbitalPrimaryState
  alsoActive: readonly OrbitalActivityState[]
  offline: boolean
  color: string
}

export interface OrbitalCanvasSize {
  cssWidth: number
  cssHeight: number
  bitmapWidth: number
  bitmapHeight: number
  devicePixelRatio: number
}

export function mapOrbitalSnapshot(snapshot: OrbitalStatusSnapshot): OrbitalVisualState {
  return {
    state: snapshot.state,
    alsoActive: snapshot.alsoActive,
    offline: snapshot.offline,
    color: STATE_COLORS[snapshot.state]
  }
}

export function getOrbitalCanvasSize(
  cssWidth: number,
  cssHeight: number,
  devicePixelRatio: number
): OrbitalCanvasSize {
  const width = Math.min(MAX_ORBITAL_CANVAS_WIDTH, Math.max(0, finiteOrZero(cssWidth)))
  const height = Math.min(MAX_ORBITAL_CANVAS_HEIGHT, Math.max(0, finiteOrZero(cssHeight)))
  const ratio = Math.min(
    MAX_ORBITAL_DEVICE_PIXEL_RATIO,
    Math.max(0.1, finiteOrOne(devicePixelRatio))
  )
  let bitmapWidth = Math.ceil(width * ratio)
  const bitmapHeight = Math.ceil(height * ratio)

  if (bitmapWidth * bitmapHeight * 4 >= MAX_ORBITAL_BITMAP_BYTES && bitmapHeight > 0) {
    bitmapWidth = Math.max(1, Math.floor((MAX_ORBITAL_BITMAP_BYTES - 4) / (4 * bitmapHeight)))
  }

  return {
    cssWidth: width,
    cssHeight: height,
    bitmapWidth,
    bitmapHeight,
    devicePixelRatio: bitmapWidth / (width || 1)
  }
}

export function shouldDrawOrbitalFrame(now: number, lastDrawAt: number): boolean {
  return lastDrawAt === Number.NEGATIVE_INFINITY || now - lastDrawAt >= ORBITAL_FRAME_INTERVAL_MS
}

export function drawOrbital(
  context: CanvasRenderingContext2D,
  variant: 'mark' | 'home',
  size: OrbitalCanvasSize,
  visual: OrbitalVisualState | null,
  angle: number
): void {
  const width = size.cssWidth
  const height = size.cssHeight
  if (width <= 0 || height <= 0) return

  context.setTransform(size.devicePixelRatio, 0, 0, size.devicePixelRatio, 0, 0)
  context.clearRect(0, 0, width, height)
  context.lineWidth = 1
  context.strokeStyle = '#d3d0c7'

  if (variant === 'mark') {
    const centerX = width / 2
    const centerY = height / 2
    const radius = Math.max(2, Math.min(width, height) * 0.39)
    context.beginPath()
    context.arc(centerX, centerY, radius, 0, Math.PI * 2)
    context.stroke()
    context.save()
    context.translate(centerX, centerY)
    context.rotate(Math.PI / 3)
    context.beginPath()
    context.ellipse(0, 0, radius * 0.7, radius * 0.34, 0, 0, Math.PI * 2)
    context.stroke()
    context.restore()
    context.fillStyle = visual?.color ?? '#536252'
    context.beginPath()
    context.arc(centerX, centerY, Math.max(1.5, Math.min(width, height) * 0.1), 0, Math.PI * 2)
    context.fill()
    return
  }

  const centerX = width / 2
  const centerY = height / 2
  const radiusX = width * 0.4
  const radiusY = height * 0.34
  context.setLineDash(visual?.offline ? [5, 5] : [])
  context.beginPath()
  context.ellipse(centerX, centerY, radiusX, radiusY, 0, 0, Math.PI * 2)
  context.stroke()
  context.setLineDash([])

  context.save()
  context.translate(centerX, centerY)
  context.rotate(angle)
  context.strokeStyle = visual?.color ?? '#d3d0c7'
  context.beginPath()
  context.ellipse(0, 0, radiusX * 0.65, radiusY * 0.55, 0, 0, Math.PI * 2)
  context.stroke()
  context.restore()

  context.fillStyle = visual?.color ?? '#d3d0c7'
  context.beginPath()
  context.arc(centerX, centerY, 10, 0, Math.PI * 2)
  context.fill()

  if (visual) {
    const markerCount = Math.min(visual.alsoActive.length, 5)
    for (let index = 0; index < markerCount; index += 1) {
      const markerAngle = (Math.PI * 2 * index) / Math.max(markerCount, 1) - Math.PI / 2
      context.beginPath()
      context.arc(
        centerX + Math.cos(markerAngle) * radiusX * 0.65,
        centerY + Math.sin(markerAngle) * radiusY * 0.55,
        3,
        0,
        Math.PI * 2
      )
      context.fill()
    }
  }

  for (const node of ORBITAL_CAPABILITY_NODES) {
    context.fillStyle = '#ffffff'
    context.beginPath()
    context.arc((width * node.x) / 100, (height * node.y) / 100, 4, 0, Math.PI * 2)
    context.fill()
    context.strokeStyle = visual?.color ?? '#d3d0c7'
    context.stroke()
  }
}

function finiteOrZero(value: number): number {
  return Number.isFinite(value) ? value : 0
}

function finiteOrOne(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 1
}
