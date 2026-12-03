import { z } from 'zod'

export const VoiceTranscriptSchema = z
  .object({
    id: z.string().uuid(),
    text: z.string().trim().min(1).max(19_000),
    receivedAt: z.string().datetime()
  })
  .strict()
export type VoiceTranscript = z.infer<typeof VoiceTranscriptSchema>

function containsUnsafeVoiceText(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (
      code <= 0x1f ||
      code === 0x7f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return true
    }
  }
  return false
}

export const VoiceStateSchema = z
  .object({
    muted: z.boolean(),
    status: z.enum(['muted', 'starting', 'listening', 'restarting', 'failed']),
    message: z.string().max(256).nullable()
  })
  .strict()
export type VoiceState = z.infer<typeof VoiceStateSchema>

export const VoiceDeviceSchema = z
  .object({
    id: z.string().min(1).max(2_048),
    name: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .refine((value) => !containsUnsafeVoiceText(value))
  })
  .strict()
export type VoiceDevice = z.infer<typeof VoiceDeviceSchema>

export const VoiceDeviceListSchema = z.array(VoiceDeviceSchema).max(64)

export const VoiceCaptionSchema = z.string().trim().min(1).max(4_000)

export interface VoiceApi {
  getState(): Promise<VoiceState>
  listDevices(): Promise<VoiceDevice[]>
  setMuted(muted: boolean): Promise<VoiceState>
  stopInteraction(): Promise<void>
  stopEverything(): Promise<void>
  onStateChanged(callback: (state: VoiceState) => void): () => void
  onTranscript(callback: (transcript: VoiceTranscript) => void): () => void
  onCaption(callback: (caption: string) => void): () => void
}
