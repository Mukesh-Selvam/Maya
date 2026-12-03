import type { OrbitApi } from '../shared/settings'

declare global {
  interface Window {
    orbit: OrbitApi
  }
}

export {}
