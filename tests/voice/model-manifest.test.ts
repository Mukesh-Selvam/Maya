import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  resolveVerifiedVoiceModel,
  VoiceModelManifestSchema,
  type VoiceModel
} from '../../src/main/voice/model-manifest'

describe('voice model manifest', () => {
  let directory: string

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'orbit-voice-model-'))
  })

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  it('accepts the committed empty manifest and enforces artifact metadata fields', () => {
    expect(VoiceModelManifestSchema.parse({ schemaVersion: 1, models: [] })).toEqual({
      schemaVersion: 1,
      models: []
    })
    expect(() =>
      VoiceModelManifestSchema.parse({
        schemaVersion: 1,
        models: [{ id: 'wake-word' }]
      })
    ).toThrow()
  })

  it('verifies the exact model size and SHA-256 before resolving a model path', async () => {
    const bytes = Buffer.from('voice-model-fixture')
    writeFileSync(join(directory, 'fixture.onnx'), bytes)
    const model: VoiceModel = {
      id: 'fixture-model',
      fileName: 'fixture.onnx',
      upstreamUrl: 'https://models.example.invalid/fixture.onnx',
      license: 'CC-BY-4.0',
      licenseUrl: 'https://models.example.invalid/license',
      sizeBytes: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      verifiedAt: '2026-12-03'
    }
    const manifest = VoiceModelManifestSchema.parse({ schemaVersion: 1, models: [model] })

    const resolvedPath = await resolveVerifiedVoiceModel(manifest, directory, model.id)
    expect(resolvedPath.endsWith(model.fileName)).toBe(true)
    writeFileSync(join(directory, model.fileName), 'tampered')
    await expect(resolveVerifiedVoiceModel(manifest, directory, model.id)).rejects.toThrow(
      'unexpected file size'
    )
  })

  it('rejects unknown model IDs and unlisted artifact fields', async () => {
    await expect(
      resolveVerifiedVoiceModel(
        VoiceModelManifestSchema.parse({ schemaVersion: 1, models: [] }),
        directory,
        'not-listed'
      )
    ).rejects.toThrow('not present in the committed manifest')
    expect(() =>
      VoiceModelManifestSchema.parse({
        schemaVersion: 1,
        models: [],
        modelPath: 'C:\\outside.onnx'
      })
    ).toThrow()
  })
})
