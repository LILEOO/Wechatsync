import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { AccountSecretSchema, type AccountSecret } from './types'
import { writeFileAtomic } from './workspace'

export type VaultErrorCode =
  | 'MISSING_MASTER_KEY'
  | 'INVALID_ACCOUNT_ID'
  | 'SECRET_NOT_FOUND'
  | 'CORRUPTED_VAULT_FILE'
  | 'INVALID_BUNDLE'
  | 'DECRYPTION_FAILED'

export class VaultError extends Error {
  readonly code: VaultErrorCode
  readonly filePath?: string

  constructor(code: VaultErrorCode, message: string, filePath?: string) {
    super(message)
    this.name = 'VaultError'
    this.code = code
    this.filePath = filePath
  }
}

const EncryptedEnvelopeSchema = z.object({
  version: z.literal(1),
  algorithm: z.literal('aes-256-gcm'),
  kdf: z.literal('scrypt'),
  salt: z.string().min(1),
  iv: z.string().min(1),
  authTag: z.string().min(1),
  ciphertext: z.string().min(1),
})

type EncryptedEnvelope = z.infer<typeof EncryptedEnvelopeSchema>

const BundleEnvelopeSchema = EncryptedEnvelopeSchema.extend({
  kind: z.literal('studio-account-bundle'),
})

const BundlePayloadSchema = z.object({
  accountId: z.string().min(1),
  secret: AccountSecretSchema,
})

const SALT_BYTES = 16
const IV_BYTES = 12
const KEY_BYTES = 32
const AUTH_TAG_BYTES = 16
const ACCOUNT_ID_PATTERN = /^[a-zA-Z0-9._-]+$/

function encryptPayload(plaintext: string, keyMaterial: string): EncryptedEnvelope {
  const salt = crypto.randomBytes(SALT_BYTES)
  const iv = crypto.randomBytes(IV_BYTES)
  const derivedKey = crypto.scryptSync(keyMaterial, salt, KEY_BYTES)
  const cipher = crypto.createCipheriv('aes-256-gcm', derivedKey, iv)
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const authTag = cipher.getAuthTag()

  return {
    version: 1,
    algorithm: 'aes-256-gcm',
    kdf: 'scrypt',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  }
}

function decryptPayload(envelope: EncryptedEnvelope, keyMaterial: string): string {
  const salt = Buffer.from(envelope.salt, 'base64')
  const iv = Buffer.from(envelope.iv, 'base64')
  const authTag = Buffer.from(envelope.authTag, 'base64')
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64')

  if (salt.length !== SALT_BYTES || iv.length !== IV_BYTES || authTag.length !== AUTH_TAG_BYTES) {
    throw new Error('Invalid cryptographic parameter length')
  }

  const derivedKey = crypto.scryptSync(keyMaterial, salt, KEY_BYTES)
  const decipher = crypto.createDecipheriv('aes-256-gcm', derivedKey, iv)
  decipher.setAuthTag(authTag)
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  return plaintext.toString('utf8')
}

export class AccountVault {
  private readonly vaultDir: string
  private readonly masterKey: string

  constructor(vaultDir: string, masterKey: string = process.env.CONTENT_STUDIO_VAULT_KEY ?? '') {
    this.vaultDir = path.resolve(vaultDir)
    this.masterKey = masterKey
  }

  private requireMasterKey(): string {
    if (!this.masterKey || !this.masterKey.trim()) {
      throw new VaultError(
        'MISSING_MASTER_KEY',
        'Vault master key is missing. Set the CONTENT_STUDIO_VAULT_KEY environment variable (or pass a non-empty masterKey to AccountVault) before reading or writing credentials.',
      )
    }
    return this.masterKey
  }

  private validateAccountId(accountId: string): string {
    if (!accountId || !ACCOUNT_ID_PATTERN.test(accountId) || accountId === '.' || accountId === '..') {
      throw new VaultError(
        'INVALID_ACCOUNT_ID',
        `Invalid accountId "${accountId}". Use only letters, digits, dots, hyphens, or underscores.`,
      )
    }
    return accountId
  }

  getSecretFilePath(accountId: string): string {
    const safeId = this.validateAccountId(accountId)
    return path.join(this.vaultDir, `${safeId}.vault.json`)
  }

  async save(accountId: string, secret: AccountSecret): Promise<void> {
    const key = this.requireMasterKey()
    const filePath = this.getSecretFilePath(accountId)
    const validated = AccountSecretSchema.parse(secret)
    const envelope = encryptPayload(JSON.stringify(validated), key)
    await writeFileAtomic(filePath, `${JSON.stringify(envelope, null, 2)}\n`, 0o600)
  }

  async load(accountId: string): Promise<AccountSecret | null> {
    const key = this.requireMasterKey()
    const filePath = this.getSecretFilePath(accountId)

    let raw: string
    try {
      raw = await fs.readFile(filePath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return null
      }
      throw err
    }

    try {
      const envelope = EncryptedEnvelopeSchema.parse(JSON.parse(raw))
      const plaintext = decryptPayload(envelope, key)
      const secretPayload: unknown = JSON.parse(plaintext)
      return AccountSecretSchema.parse(secretPayload)
    } catch {
      throw new VaultError(
        'CORRUPTED_VAULT_FILE',
        `Failed to decrypt or parse vault file "${filePath}". The file may be corrupted or encrypted with a different CONTENT_STUDIO_VAULT_KEY. Verify CONTENT_STUDIO_VAULT_KEY or re-save credentials for account "${accountId}".`,
        filePath,
      )
    }
  }

  async exportEncryptedBundle(accountId: string, passphrase: string): Promise<string> {
    if (!passphrase || !passphrase.trim()) {
      throw new VaultError(
        'INVALID_BUNDLE',
        'A non-empty passphrase is required to export an encrypted account bundle.',
      )
    }

    const secret = await this.load(accountId)
    if (!secret) {
      const filePath = this.getSecretFilePath(accountId)
      throw new VaultError(
        'SECRET_NOT_FOUND',
        `No vault credentials found for account "${accountId}" at "${filePath}". Save credentials before exporting.`,
        filePath,
      )
    }

    const envelope = encryptPayload(JSON.stringify({ accountId, secret }), passphrase)
    return JSON.stringify(
      {
        kind: 'studio-account-bundle',
        ...envelope,
      },
      null,
      2,
    )
  }

  async importEncryptedBundle(bundleJson: string, passphrase: string): Promise<string> {
    this.requireMasterKey()
    if (!passphrase || !passphrase.trim()) {
      throw new VaultError(
        'INVALID_BUNDLE',
        'A non-empty passphrase is required to import an encrypted account bundle.',
      )
    }

    let payload: z.infer<typeof BundlePayloadSchema>
    try {
      const envelope = BundleEnvelopeSchema.parse(JSON.parse(bundleJson))
      const plaintext = decryptPayload(envelope, passphrase)
      payload = BundlePayloadSchema.parse(JSON.parse(plaintext))
    } catch {
      throw new VaultError(
        'DECRYPTION_FAILED',
        'Failed to decrypt or validate account bundle. Verify the passphrase and ensure the bundle JSON is intact.',
      )
    }

    await this.save(payload.accountId, payload.secret)
    return payload.accountId
  }
}
