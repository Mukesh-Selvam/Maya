import { z } from 'zod'

export const BackupNameSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^orbit-backup-(?:pre-restore-)?[\dTZ-]+-[0-9a-f-]{36}\.sqlite$/i)

export const DatabaseBackupEntrySchema = z
  .object({
    name: BackupNameSchema,
    sizeBytes: z.number().int().nonnegative().safe(),
    modifiedAt: z.string().datetime(),
    retentionDate: z.string().datetime(),
    retentionEligible: z.boolean(),
    schemaVersion: z.number().int().positive().nullable()
  })
  .strict()
export type DatabaseBackupEntry = z.infer<typeof DatabaseBackupEntrySchema>

export const DatabaseBackupInfoSchema = z
  .object({
    directoryPath: z.string().min(1).max(4_096),
    isSyncedFolder: z.boolean()
  })
  .strict()
export type DatabaseBackupInfo = z.infer<typeof DatabaseBackupInfoSchema>

export const DatabaseBackupRetentionSchema = z.number().int().min(1).max(3650)
export const DatabaseBackupDeleteRequestSchema = z.object({ name: BackupNameSchema }).strict()
export const DatabaseBackupRestoreRequestSchema = z.object({ name: BackupNameSchema }).strict()

export const DatabaseBackupRestoreResultSchema = z
  .object({
    name: BackupNameSchema,
    restartRequired: z.literal(true)
  })
  .strict()
export const DatabaseBackupRestoreOutcomeSchema = DatabaseBackupRestoreResultSchema.nullable()
export type DatabaseBackupRestoreResult = z.infer<typeof DatabaseBackupRestoreResultSchema>

export function isSyncedFolderPath(
  path: string,
  environment: Record<string, string | undefined> = process.env
): boolean {
  const normalizedPath = normalizePath(path)
  const knownRoots = [
    environment['OneDrive'],
    environment['OneDriveCommercial'],
    environment['OneDriveConsumer'],
    environment['Dropbox'],
    environment['GoogleDrive'],
    environment['GOOGLE_DRIVE']
  ]
    .filter((root): root is string => Boolean(root))
    .map(normalizePath)

  if (
    knownRoots.some((root) => normalizedPath === root || normalizedPath.startsWith(`${root}\\`))
  ) {
    return true
  }

  return /(?:^|\\)(?:onedrive(?: - [^\\]+)?|dropbox|google drive(?: for desktop)?)(?:\\|$)/i.test(
    normalizedPath
  )
}

function normalizePath(path: string): string {
  return path
    .replaceAll('/', '\\')
    .replace(/[\\]+$/, '')
    .toLocaleLowerCase('en-US')
}

export interface DatabaseBackupApi {
  getInfo(): Promise<DatabaseBackupInfo>
  list(retentionDays: number): Promise<DatabaseBackupEntry[]>
  create(): Promise<DatabaseBackupEntry>
  delete(name: string): Promise<boolean>
  restore(name: string): Promise<DatabaseBackupRestoreResult | null>
}
