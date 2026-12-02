import { contextBridge, ipcRenderer } from 'electron'
import type { IpcRendererEvent } from 'electron'
import { AuditVerificationSchema, SettingsSchema, type MayaApi } from '../shared/settings'
import {
  ApprovalResponseSchema,
  DemoActionResultSchema,
  KillSwitchUpdateSchema,
  PolicyStateSchema
} from '../shared/policy'

const mayaApi: MayaApi = {
  settings: {
    get: async () => {
      const result: unknown = await ipcRenderer.invoke('settings:get')
      return SettingsSchema.parse(result)
    },
    save: async (settings) => {
      const validatedSettings = SettingsSchema.parse(settings)
      const result: unknown = await ipcRenderer.invoke('settings:save', validatedSettings)
      return SettingsSchema.parse(result)
    }
  },
  audit: {
    verify: async () => {
      const result: unknown = await ipcRenderer.invoke('audit:verify')
      return AuditVerificationSchema.parse(result)
    }
  },
  policy: {
    getState: async () => {
      const result: unknown = await ipcRenderer.invoke('policy:get-state')
      return PolicyStateSchema.parse(result)
    },
    setKillSwitch: async (enabled) => {
      const update = KillSwitchUpdateSchema.parse({ enabled })
      const result: unknown = await ipcRenderer.invoke('policy:set-kill-switch', update)
      return PolicyStateSchema.parse(result)
    },
    requestDemoDelete: async () => {
      const result: unknown = await ipcRenderer.invoke('policy:demo-delete')
      return DemoActionResultSchema.parse(result)
    },
    respondToApproval: async (requestId, actionHash, approved) => {
      const response = ApprovalResponseSchema.parse({ requestId, actionHash, approved })
      const result: unknown = await ipcRenderer.invoke('policy:respond-to-approval', response)
      return PolicyStateSchema.parse(result)
    },
    onStateChanged: (callback) => {
      const listener = (_event: IpcRendererEvent, state: unknown): void => {
        callback(PolicyStateSchema.parse(state))
      }

      ipcRenderer.on('policy:state-changed', listener)
      return () => ipcRenderer.removeListener('policy:state-changed', listener)
    }
  }
}

contextBridge.exposeInMainWorld('maya', mayaApi)
