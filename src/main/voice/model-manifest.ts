import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { z } from 'zod'

export const VoiceModelSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/),
    fileName: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
    upstreamUrl: z.string().url().startsWith('https://'),
    license: z.string().trim().min(1).max(128),
    licenseUrl: z.string().url().startsWith('https://'),
    sizeBytes: z.number().int().positive().max(20_000_000_000),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    verifiedAt: z.string().date()
  })
  .strict()
export type VoiceModel = z.infer<typeof VoiceModelSchema>

export const VoiceModelManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    models: z.array(VoiceModelSchema).max(64)
  })
  .strict()
  .superRefine((manifest, context) => {
    const ids = new Set<string>()
    const fileNames = new Set<string>()
    for (const [index, model] of manifest.models.entries()) {
      if (ids.has(model.id)) {
        context.addIssue({
          code: 'custom',
          path: ['models', index, 'id'],
          message: 'Model IDs must be unique.'
        })
      }
      if (fileNames.has(model.fileName.toLowerCase())) {
        context.addIssue({
          code: 'custom',
          path: ['models', index, 'fileName'],
          message: 'Model file names must be unique.'
        })
      }
      ids.add(model.id)
      fileNames.add(model.fileName.toLowerCase())
    }
  })
export type VoiceModelManifest = z.infer<typeof VoiceModelManifestSchema>

export async function loadVoiceModelManifest(path: string): Promise<VoiceModelManifest> {
  const contents = await readFile(path, 'utf8')
  if (Buffer.byteLength(contents, 'utf8') > 128 * 1024) {
    throw new Error('Voice model manifest exceeded its size limit.')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(contents)
  } catch {
    throw new Error('Voice model manifest is not valid JSON.')
  }
  return VoiceModelManifestSchema.parse(parsed)
}

export async function verifyVoiceModelArtifact(
  artifactDirectory: string,
  model: VoiceModel
): Promise<void> {
  const root = await realpath(artifactDirectory)
  const path = join(root, model.fileName)
  const metadata = await lstat(path)
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1) {
    throw new Error(`Voice model ${model.id} is not a standalone regular file.`)
  }
  const actualPath = await realpath(path)
  if (basename(actualPath) !== model.fileName) {
    throw new Error(`Voice model ${model.id} resolved outside its model directory.`)
  }
  if (metadata.size !== model.sizeBytes) {
    throw new Error(`Voice model ${model.id} has an unexpected file size.`)
  }

  const hash = createHash('sha256')
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(actualPath)
    stream.on('data', (chunk) => hash.update(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    stream.once('error', reject)
    stream.once('end', resolve)
  })
  if (hash.digest('hex') !== model.sha256) {
    throw new Error(`Voice model ${model.id} failed SHA-256 verification.`)
  }
}

export async function resolveVerifiedVoiceModel(
  manifest: VoiceModelManifest,
  artifactDirectory: string,
  modelId: string
): Promise<string> {
  const model = manifest.models.find((entry) => entry.id === modelId)
  if (!model) throw new Error(`Voice model ${modelId} is not present in the committed manifest.`)
  await verifyVoiceModelArtifact(artifactDirectory, model)
  return join(await realpath(artifactDirectory), model.fileName)
}
