import type { MayaApi } from '../shared/settings'

declare global {
  interface Window {
    maya: MayaApi
  }
}

export {}
