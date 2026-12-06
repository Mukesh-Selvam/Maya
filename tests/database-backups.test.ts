import { describe, expect, it } from 'vitest'
import { isSyncedFolderPath } from '../src/shared/database-backups'

describe('isSyncedFolderPath', () => {
  it('detects common sync roots and leaves a normal local path unflagged', () => {
    expect(isSyncedFolderPath('C:\\Users\\User\\OneDrive\\ORBIT\\backups', {})).toBe(true)
    expect(isSyncedFolderPath('D:\\Dropbox\\ORBIT\\backups', {})).toBe(true)
    expect(isSyncedFolderPath('C:\\Users\\User\\Google Drive\\ORBIT\\backups', {})).toBe(true)
    expect(
      isSyncedFolderPath('C:\\Users\\User\\Cloud\\ORBIT\\backups', {
        OneDrive: 'C:\\Users\\User\\Cloud'
      })
    ).toBe(true)
    expect(isSyncedFolderPath('C:\\Users\\User\\AppData\\ORBIT\\backups', {})).toBe(false)
  })
})
