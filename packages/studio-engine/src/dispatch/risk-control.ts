import fs from 'node:fs/promises'
import path from 'node:path'
import type { Cookie } from '@wechatsync/core'
import type { AccountHealthStatus, StudioPaths } from '../types'
import { getStudioPaths, loadAccountsConfig, writeFileAtomic } from '../workspace'
import { AccountVault } from '../vault'
import { NodeRuntime } from '../runtime/node-runtime'
import { createNodeAdapter } from '../runtime/adapter-factory'
import { CoverPoolResolver } from '../channels/cover-pool'
import { WechatOfficialApiChannel } from '../channels/wechat-official-api'

const RISK_CONTROL_PATTERN =
  /验证|captcha|风控|频繁|冻结|滑块|异常访问|forbidden|too\s+many\s+requests|rate[\s_-]*limit/i
const AUTH_EXPIRED_PATTERN =
  /未登录|登录失效|登录过期|cookie.*过期|unauthorized|not\s+logged\s+in|token.*invalid|invalid.*credential|40001|40125/i
const HTTP_STATUS_IN_MSG_PATTERN =
  /(?:\bHTTP(?:\/\d(?:\.\d)?)?\s+|\bstatus(?:\s+code)?[:\s=]+|\()(401|403|429)\b|\b(401|403|429)\s+(?:Unauthorized|Forbidden|Too\s+Many\s+Requests)\b/i
const ACCOUNT_ID_PATTERN = /^[a-zA-Z0-9._-]+$/
const EXPIRING_SOON_WINDOW_MS = 24 * 60 * 60 * 1000
const DEFAULT_CORRUPT_LOCK_GRACE_MS = 2000

export interface RiskSignalClassification {
  isRiskControl: boolean
  isAuthExpired: boolean
  reason: string
}

export interface AccountRiskState {
  accountId: string
  status: AccountHealthStatus
  reason?: string
  updatedAt: string
  pausedAt?: string
}

export interface AcquireLockOptions {
  timeoutMs?: number
  pollIntervalMs?: number
  corruptLockGraceMs?: number
}

export interface AccountHealthCheckResult {
  accountId: string
  platform: string
  status: AccountHealthStatus
  reason?: string
  username?: string
}

export interface CheckAccountsHealthOptions {
  vaultMasterKey?: string
  fetchImpl?: typeof fetch
  nowMs?: number
}

function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message
  }
  if (typeof error === 'string') {
    return error
  }
  if (error && typeof error === 'object') {
    const obj = error as Record<string, unknown>
    if (typeof obj.message === 'string') return obj.message
    if (typeof obj.error === 'string') return obj.error
  }
  return error === undefined || error === null ? '' : String(error)
}

function extractHttpStatus(error: unknown, explicitStatus?: number): number | undefined {
  if (typeof explicitStatus === 'number' && Number.isFinite(explicitStatus)) {
    return explicitStatus
  }
  if (error && typeof error === 'object') {
    const obj = error as Record<string, unknown>
    for (const key of ['status', 'statusCode', 'httpStatus']) {
      if (typeof obj[key] === 'number' && Number.isFinite(obj[key])) {
        return obj[key] as number
      }
    }
  }
  const msg = extractErrorMessage(error)
  const match = HTTP_STATUS_IN_MSG_PATTERN.exec(msg)
  const matchedCode = match?.[1] ?? match?.[2]
  if (matchedCode) {
    return Number.parseInt(matchedCode, 10)
  }
  return undefined
}

export function classifyRiskSignal(
  error: unknown,
  httpStatus?: number,
): RiskSignalClassification {
  const message = extractErrorMessage(error).trim()
  const status = extractHttpStatus(error, httpStatus)

  const matchesRiskMessage = RISK_CONTROL_PATTERN.test(message)
  const matchesAuthMessage = AUTH_EXPIRED_PATTERN.test(message)

  const isRiskControl = status === 403 || status === 429 || matchesRiskMessage
  const isAuthExpired = status === 401 || (!isRiskControl && matchesAuthMessage)

  let reason = message
  if (status !== undefined && !message.includes(String(status))) {
    reason = message ? `HTTP ${status}: ${message}` : `HTTP ${status}`
  }
  if (!reason) {
    if (isRiskControl) {
      reason = 'Risk control signal detected'
    } else if (isAuthExpired) {
      reason = 'Authentication expired'
    } else {
      reason = 'Unknown error'
    }
  }

  return {
    isRiskControl,
    isAuthExpired,
    reason,
  }
}

function formatLocalDate(date: Date = new Date()): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ESRCH') {
      return false
    }
    return true
  }
}

function hasExpiringSoonCookie(cookies: Cookie[], nowMs: number): boolean {
  for (const cookie of cookies) {
    if (cookie.expirationDate === undefined) continue
    const expiryMs =
      cookie.expirationDate > 1e12 ? cookie.expirationDate : cookie.expirationDate * 1000
    if (expiryMs > nowMs && expiryMs - nowMs < EXPIRING_SOON_WINDOW_MS) {
      return true
    }
  }
  return false
}

export class RiskControlStore {
  private readonly paths: StudioPaths
  private readonly riskStatePath: string
  private readonly dailyCountersPath: string
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(studioHome: string) {
    this.paths = getStudioPaths(studioHome)
    this.riskStatePath = path.join(this.paths.stateDir, 'risk-state.json')
    this.dailyCountersPath = path.join(this.paths.stateDir, 'daily-counters.json')
  }

  private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(fn, fn)
    this.writeQueue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private async readJsonMap<T>(filePath: string): Promise<Record<string, T>> {
    try {
      const raw = await fs.readFile(filePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {}
      }
      return parsed as Record<string, T>
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return {}
      }
      throw err
    }
  }

  async getAccountState(accountId: string): Promise<AccountRiskState> {
    const map = await this.readJsonMap<AccountRiskState>(this.riskStatePath)
    const existing = map[accountId]
    if (existing) {
      return existing
    }
    return {
      accountId,
      status: 'healthy',
      updatedAt: '',
    }
  }

  async markPaused(accountId: string, reason: string): Promise<AccountRiskState> {
    return this.enqueueWrite(async () => {
      const map = await this.readJsonMap<AccountRiskState>(this.riskStatePath)
      const nowIso = new Date().toISOString()
      const state: AccountRiskState = {
        accountId,
        status: 'paused_risk_control',
        reason,
        pausedAt: nowIso,
        updatedAt: nowIso,
      }
      map[accountId] = state
      await writeFileAtomic(this.riskStatePath, `${JSON.stringify(map, null, 2)}\n`)
      return state
    })
  }

  async markExpired(accountId: string, reason: string): Promise<AccountRiskState> {
    return this.enqueueWrite(async () => {
      const map = await this.readJsonMap<AccountRiskState>(this.riskStatePath)
      const nowIso = new Date().toISOString()
      const state: AccountRiskState = {
        accountId,
        status: 'expired',
        reason,
        updatedAt: nowIso,
      }
      map[accountId] = state
      await writeFileAtomic(this.riskStatePath, `${JSON.stringify(map, null, 2)}\n`)
      return state
    })
  }

  async resumeAccount(accountId: string): Promise<AccountRiskState> {
    return this.enqueueWrite(async () => {
      const map = await this.readJsonMap<AccountRiskState>(this.riskStatePath)
      const nowIso = new Date().toISOString()
      const state: AccountRiskState = {
        accountId,
        status: 'healthy',
        updatedAt: nowIso,
      }
      map[accountId] = state
      await writeFileAtomic(this.riskStatePath, `${JSON.stringify(map, null, 2)}\n`)
      return state
    })
  }

  async getTodayCount(accountId: string, date: Date = new Date()): Promise<number> {
    const dayKey = formatLocalDate(date)
    const counters = await this.readJsonMap<Record<string, number>>(this.dailyCountersPath)
    const count = counters[dayKey]?.[accountId]
    return typeof count === 'number' && Number.isInteger(count) && count >= 0 ? count : 0
  }

  async incrementTodayCount(accountId: string, date: Date = new Date()): Promise<number> {
    return this.enqueueWrite(async () => {
      const dayKey = formatLocalDate(date)
      const counters = await this.readJsonMap<Record<string, number>>(this.dailyCountersPath)
      const dayBucket = counters[dayKey] ?? {}
      const nextCount = (dayBucket[accountId] ?? 0) + 1
      dayBucket[accountId] = nextCount
      counters[dayKey] = dayBucket
      await writeFileAtomic(this.dailyCountersPath, `${JSON.stringify(counters, null, 2)}\n`)
      return nextCount
    })
  }

  async acquireAccountLock(
    accountId: string,
    options: AcquireLockOptions = {},
  ): Promise<() => Promise<void>> {
    if (!accountId || !ACCOUNT_ID_PATTERN.test(accountId) || accountId === '.' || accountId === '..') {
      throw new Error(`Invalid accountId for lock: "${accountId}"`)
    }

    await fs.mkdir(this.paths.locksDir, { recursive: true })
    const lockPath = path.join(this.paths.locksDir, `${accountId}.lock`)
    const timeoutMs = options.timeoutMs ?? 200
    const pollIntervalMs = options.pollIntervalMs ?? 25
    const corruptLockGraceMs = options.corruptLockGraceMs ?? DEFAULT_CORRUPT_LOCK_GRACE_MS
    const deadline = Date.now() + timeoutMs

    while (true) {
      try {
        const handle = await fs.open(lockPath, 'wx')
        try {
          const payload = JSON.stringify({
            pid: process.pid,
            createdAt: new Date().toISOString(),
          })
          await handle.writeFile(`${payload}\n`, 'utf8')
        } finally {
          await handle.close()
        }

        let released = false
        return async () => {
          if (released) return
          released = true
          await fs.unlink(lockPath).catch((err) => {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
              throw err
            }
          })
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw err
        }

        let holderPid: number | null = null
        try {
          const raw = await fs.readFile(lockPath, 'utf8')
          const parsed = JSON.parse(raw) as { pid?: unknown }
          if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid)) {
            holderPid = parsed.pid
          }
        } catch {
          holderPid = null
        }

        if (holderPid === null) {
          // Guard against TOCTOU race where a concurrent creator opened the lock
          // file with O_EXCL and hasn't finished writing its PID JSON yet.
          let ageMs = Infinity
          try {
            const stat = await fs.stat(lockPath)
            ageMs = Date.now() - stat.mtimeMs
          } catch (statErr) {
            if ((statErr as NodeJS.ErrnoException).code === 'ENOENT') {
              continue
            }
            throw statErr
          }

          if (ageMs >= corruptLockGraceMs) {
            await fs.unlink(lockPath).catch(() => undefined)
            continue
          }

          if (Date.now() >= deadline) {
            throw new Error(
              `Account lock for "${accountId}" is currently being initialized (${lockPath})`,
            )
          }

          await new Promise((resolve) => setTimeout(resolve, pollIntervalMs))
          continue
        }

        // Reclaim stale lock file whose holder PID is no longer alive
        if (!isProcessAlive(holderPid)) {
          await fs.unlink(lockPath).catch(() => undefined)
          continue
        }

        if (Date.now() >= deadline) {
          throw new Error(
            `Account lock for "${accountId}" is currently held by active process PID ${holderPid} (${lockPath})`,
          )
        }

        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs))
      }
    }
  }
}

export async function checkAccountsHealth(
  studioHome: string,
  accountIds?: string[],
  options: CheckAccountsHealthOptions = {},
): Promise<AccountHealthCheckResult[]> {
  const paths = getStudioPaths(studioHome)
  const allAccounts = await loadAccountsConfig(studioHome)
  const filterSet = accountIds ? new Set(accountIds) : null
  const targets = filterSet
    ? allAccounts.filter((account) => filterSet.has(account.id))
    : allAccounts

  const riskStore = new RiskControlStore(studioHome)
  const vault = new AccountVault(paths.vaultDir, options.vaultMasterKey)
  const coverResolver = new CoverPoolResolver(paths)
  const nowMs = options.nowMs ?? Date.now()

  const results: AccountHealthCheckResult[] = []

  for (const account of targets) {
    const riskState = await riskStore.getAccountState(account.id)
    const effectiveStoredStatus = riskState.updatedAt ? riskState.status : account.healthStatus

    if (effectiveStoredStatus === 'paused_risk_control') {
      results.push({
        accountId: account.id,
        platform: account.platform,
        status: 'paused_risk_control',
        reason: riskState.reason ?? 'Account paused due to risk control',
      })
      continue
    }

    if (account.channel === 'extension-bridge') {
      results.push({
        accountId: account.id,
        platform: account.platform,
        status: effectiveStoredStatus,
        reason: 'Extension bridge health check requires an active browser extension session',
      })
      continue
    }

    const secret = await vault.load(account.id)
    if (!secret) {
      results.push({
        accountId: account.id,
        platform: account.platform,
        status: 'expired',
        reason: `No credentials found in vault for account "${account.id}"`,
      })
      continue
    }

    if (account.channel === 'wechat-official-api') {
      if (secret.type !== 'official-api') {
        results.push({
          accountId: account.id,
          platform: account.platform,
          status: 'expired',
          reason: `Vault secret type mismatch for "${account.id}": expected "official-api"`,
        })
        continue
      }

      const channel = new WechatOfficialApiChannel({
        account,
        appId: secret.appId,
        appSecret: secret.appSecret,
        proxyUrl: secret.proxyUrl,
        coverResolver,
        fetchImpl: options.fetchImpl,
      })

      try {
        const auth = await channel.checkAuth()
        if (auth.isAuthenticated) {
          results.push({
            accountId: account.id,
            platform: account.platform,
            status: 'healthy',
            username: auth.username,
          })
        } else {
          results.push({
            accountId: account.id,
            platform: account.platform,
            status: 'expired',
            reason: auth.error ?? 'WeChat Official API authentication failed',
          })
        }
      } finally {
        await channel.close()
      }
      continue
    }

    // node-cookie channel
    if (secret.type !== 'cookie') {
      results.push({
        accountId: account.id,
        platform: account.platform,
        status: 'expired',
        reason: `Vault secret type mismatch for "${account.id}": expected "cookie"`,
      })
      continue
    }

    const runtime = new NodeRuntime({
      accountId: account.id,
      cookies: secret.cookies,
      userAgent: secret.userAgent,
      acceptLanguage: secret.acceptLanguage,
      proxyUrl: secret.proxyUrl,
      fetchImpl: options.fetchImpl,
      onCookiesUpdated: async (updatedCookies) => {
        await vault.save(account.id, {
          ...secret,
          cookies: updatedCookies,
        })
      },
    })

    try {
      const adapter = await createNodeAdapter(account.platform, runtime)
      const auth = await adapter.checkAuth()
      if (!auth.isAuthenticated) {
        const signal = classifyRiskSignal(auth.error ?? 'Authentication expired')
        if (signal.isRiskControl) {
          await riskStore.markPaused(account.id, signal.reason)
          results.push({
            accountId: account.id,
            platform: account.platform,
            status: 'paused_risk_control',
            reason: signal.reason,
          })
        } else {
          results.push({
            accountId: account.id,
            platform: account.platform,
            status: 'expired',
            reason: auth.error ?? 'Cookie session expired',
          })
        }
      } else if (hasExpiringSoonCookie(runtime.exportCookies(), nowMs)) {
        results.push({
          accountId: account.id,
          platform: account.platform,
          status: 'expiring_soon',
          username: auth.username,
          reason: 'One or more session cookies expire within 24 hours',
        })
      } else {
        results.push({
          accountId: account.id,
          platform: account.platform,
          status: 'healthy',
          username: auth.username,
        })
      }
    } catch (err) {
      const signal = classifyRiskSignal(err)
      if (signal.isRiskControl) {
        await riskStore.markPaused(account.id, signal.reason)
        results.push({
          accountId: account.id,
          platform: account.platform,
          status: 'paused_risk_control',
          reason: signal.reason,
        })
      } else {
        results.push({
          accountId: account.id,
          platform: account.platform,
          status: 'expired',
          reason: signal.reason,
        })
      }
    } finally {
      await runtime.close()
    }
  }

  return results
}
