import { randomUUID } from 'node:crypto'
import {
  AddGatewayKeySchema,
  AddCompatibleGatewayKeySchema,
  GatewayBudgetSchema,
  RotateGatewayKeySchema,
  type GatewayKey
} from '../../shared/gateway'
import { LocalStore } from '../store/database'
import type { StoredGatewayKey } from '../store/database'

export interface SafeStorageAdapter {
  isEncryptionAvailable(): boolean
  encryptString(value: string): Buffer
  decryptString(encrypted: Buffer): string
}

export class GatewayKeyVault {
  constructor(
    private readonly store: LocalStore,
    private readonly safeStorage: SafeStorageAdapter,
    private readonly createId: () => string = randomUUID,
    private readonly now: () => Date = () => new Date()
  ) {}

  addKey(input: unknown): GatewayKey {
    const validated = AddGatewayKeySchema.parse(input)
    const id = this.createId()
    const timestamp = this.now().toISOString()
    this.store.createGatewayKey({
      id,
      provider: 'gemini',
      origin: null,
      label: validated.label,
      encryptedSecret: this.encrypt(validated.secret),
      maskedKey: '••••••••',
      createdAt: timestamp
    })
    return this.getKey(id)
  }

  addCompatibleKey(input: unknown): GatewayKey {
    const validated = AddCompatibleGatewayKeySchema.parse(input)
    const config = this.store.getOpenAICompatibleConfig()
    if (!config) throw new Error('Configure the compatible provider endpoint before adding a key.')
    const id = this.createId()
    const timestamp = this.now().toISOString()
    this.store.createGatewayKey({
      id,
      provider: 'openai-compatible',
      origin: config.origin,
      label: validated.label,
      encryptedSecret: this.encrypt(validated.secret),
      maskedKey: '••••••••',
      createdAt: timestamp
    })
    return this.getKey(id)
  }

  rotateKey(input: unknown): GatewayKey {
    const validated = RotateGatewayKeySchema.parse(input)
    const timestamp = this.now().toISOString()
    this.store.rotateGatewayKey(
      validated.keyId,
      this.encrypt(validated.secret),
      '••••••••',
      timestamp
    )
    return this.getKey(validated.keyId)
  }

  revokeKey(keyId: string): void {
    this.store.revokeGatewayKey(keyId, this.now().toISOString())
  }

  setEnabled(keyId: string, enabled: boolean): GatewayKey {
    this.store.setGatewayKeyEnabled(keyId, enabled, this.now().toISOString())
    return this.getKey(keyId)
  }

  setMonthlyBudget(input: unknown): GatewayKey {
    const validated = GatewayBudgetSchema.parse(input)
    this.store.setGatewayKeyBudget(
      validated.keyId,
      validated.monthlyBudgetNanoUsd,
      this.now().toISOString()
    )
    return this.getKey(validated.keyId)
  }

  getSecretForValidation(keyId: string, expectedOrigin?: string): string {
    const key = this.requireKey(keyId)
    this.assertOriginBinding(key, expectedOrigin)
    if (key.status === 'revoked' || !key.encryptedSecret) {
      throw new Error('This key has been revoked.')
    }
    return this.decrypt(key.encryptedSecret)
  }

  getEnabledSecret(keyId: string, expectedOrigin?: string): string {
    const key = this.requireKey(keyId)
    this.assertOriginBinding(key, expectedOrigin)
    if (key.status !== 'enabled' || key.health !== 'healthy') {
      throw new Error('Enable a validated key before using it.')
    }
    const config =
      key.provider === 'openai-compatible' ? this.store.getOpenAICompatibleConfig() : undefined
    const explicitlyFree =
      key.provider === 'openai-compatible' &&
      key.origin === expectedOrigin &&
      config?.origin === key.origin &&
      config.freeNotBilled
    if (key.monthlyBudgetNanoUsd <= 0 && !explicitlyFree) {
      throw new Error('Set a positive monthly budget before using this key.')
    }
    if (!key.encryptedSecret) throw new Error('The key has been revoked.')
    return this.decrypt(key.encryptedSecret)
  }

  setHealth(keyId: string, health: GatewayKey['health'], validated: boolean): GatewayKey {
    const timestamp = this.now().toISOString()
    this.store.setGatewayKeyHealth(keyId, health, validated ? timestamp : null, timestamp)
    return this.getKey(keyId)
  }

  listKeys(): GatewayKey[] {
    const monthStart = this.monthStart()
    return this.store.listGatewayKeys().map((key) => ({
      id: key.id,
      provider: key.provider,
      origin: key.origin,
      label: key.label,
      maskedKey: key.maskedKey,
      status: key.status,
      health: key.health,
      monthlyBudgetNanoUsd: key.monthlyBudgetNanoUsd,
      monthSpendNanoUsd: this.store.getGatewayMonthSpend(key.id, monthStart),
      createdAt: key.createdAt,
      lastValidatedAt: key.lastValidatedAt
    }))
  }

  getKey(keyId: string): GatewayKey {
    const key = this.requireKey(keyId)
    return {
      id: key.id,
      provider: key.provider,
      origin: key.origin,
      label: key.label,
      maskedKey: key.maskedKey,
      status: key.status,
      health: key.health,
      monthlyBudgetNanoUsd: key.monthlyBudgetNanoUsd,
      monthSpendNanoUsd: this.store.getGatewayMonthSpend(key.id, this.monthStart()),
      createdAt: key.createdAt,
      lastValidatedAt: key.lastValidatedAt
    }
  }

  private requireKey(keyId: string): StoredGatewayKey {
    const key = this.store.getGatewayKey(keyId)
    if (!key) throw new Error('The key was not found.')
    return key
  }

  private assertOriginBinding(key: StoredGatewayKey, expectedOrigin?: string): void {
    if (key.provider === 'openai-compatible') {
      if (!expectedOrigin || key.origin !== expectedOrigin) {
        throw new Error('This key is bound to a different provider origin.')
      }
      return
    }
    if (expectedOrigin) {
      throw new Error('This key belongs to a different provider.')
    }
  }

  private encrypt(secret: string): Buffer {
    if (!this.safeStorage.isEncryptionAvailable()) {
      throw new Error('Secure key storage is unavailable; the key was not saved.')
    }
    return this.safeStorage.encryptString(secret)
  }

  private decrypt(encrypted: Buffer): string {
    if (!this.safeStorage.isEncryptionAvailable()) {
      throw new Error('Secure key storage is unavailable; the key cannot be read.')
    }
    return this.safeStorage.decryptString(encrypted)
  }

  private monthStart(): string {
    const now = this.now()
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString()
  }
}
