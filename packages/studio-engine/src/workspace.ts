import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import YAML from 'yaml'
import { z } from 'zod'
import {
  AccountDescriptorSchema,
  BatchManifestSchema,
  RiskControlConfigSchema,
  RoutingPresetSchema,
  ScheduleConfigSchema,
  type AccountDescriptor,
  type BatchManifest,
  type RiskControlConfig,
  type RoutingPreset,
  type ScheduleConfig,
  type StudioPaths,
} from './types'

const SAFE_BATCH_ID_PATTERN = /^[a-zA-Z0-9._-]+$/
const SAFE_LOCK_KEY_PATTERN = /^[a-zA-Z0-9._-]+$/
const DEFAULT_CORRUPT_LOCK_GRACE_MS = 2000

export interface FileLockOptions {
  timeoutMs?: number
  pollIntervalMs?: number
  corruptLockGraceMs?: number
}

export function assertSafeBatchId(batchId: string): string {
  if (
    typeof batchId !== 'string' ||
    batchId.length === 0 ||
    batchId === '.' ||
    batchId === '..' ||
    !SAFE_BATCH_ID_PATTERN.test(batchId)
  ) {
    throw new Error(
      `Invalid batchId "${batchId}": must match /^[a-zA-Z0-9._-]+$/ and not be "." or ".."`,
    )
  }
  return batchId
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

export async function acquireFileLock(
  locksDir: string,
  lockKey: string,
  options: FileLockOptions = {},
): Promise<() => Promise<void>> {
  if (!lockKey || !SAFE_LOCK_KEY_PATTERN.test(lockKey) || lockKey === '.' || lockKey === '..') {
    throw new Error(`Invalid lock key: "${lockKey}"`)
  }

  await fs.mkdir(locksDir, { recursive: true })
  const lockPath = path.join(locksDir, `${lockKey}.lock`)
  const timeoutMs = options.timeoutMs ?? 15_000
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
            `Lock for "${lockKey}" is currently being initialized (${lockPath})`,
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
          `Lock for "${lockKey}" is currently held by active process PID ${holderPid} (${lockPath})`,
        )
      }

      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs))
    }
  }
}

export async function withFileLock<T>(
  locksDir: string,
  lockKey: string,
  fn: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const release = await acquireFileLock(locksDir, lockKey, options)
  try {
    return await fn()
  } finally {
    await release()
  }
}

function expandTilde(targetPath: string): string {
  if (targetPath === '~') {
    return os.homedir()
  }
  if (targetPath.startsWith('~/')) {
    return path.join(os.homedir(), targetPath.slice(2))
  }
  return targetPath
}

export function resolveStudioHome(override?: string): string {
  const candidate = override?.trim() || process.env.CONTENT_STUDIO_HOME?.trim()
  if (candidate) {
    return path.resolve(expandTilde(candidate))
  }
  return path.join(os.homedir(), '.content-studio')
}

export function getStudioPaths(studioHome: string): StudioPaths {
  const root = resolveStudioHome(studioHome)
  const coversDir = path.join(root, 'covers')
  const configDir = path.join(root, 'config')
  const stateDir = path.join(root, 'state')

  return {
    root,
    stylesDir: path.join(root, 'styles'),
    materialsDir: path.join(root, 'materials'),
    coversDir,
    defaultCoversDir: path.join(coversDir, 'default'),
    configDir,
    vaultDir: path.join(root, 'vault'),
    stateDir,
    locksDir: path.join(stateDir, 'locks'),
    jobsDir: path.join(stateDir, 'jobs'),
    batchesDir: path.join(root, 'batches'),
    logsDir: path.join(root, 'logs'),
    accountsConfigPath: path.join(configDir, 'accounts.yaml'),
    riskControlConfigPath: path.join(configDir, 'risk-control.yaml'),
    routingPresetsPath: path.join(configDir, 'routing-presets.yaml'),
    schedulesConfigPath: path.join(configDir, 'schedules.yaml'),
  }
}

export async function ensureStudioWorkspace(studioHome: string): Promise<StudioPaths> {
  const paths = getStudioPaths(studioHome)
  const directories = [
    paths.root,
    paths.stylesDir,
    paths.materialsDir,
    paths.defaultCoversDir,
    paths.configDir,
    paths.vaultDir,
    paths.locksDir,
    paths.jobsDir,
    paths.batchesDir,
    paths.logsDir,
  ]

  await Promise.all(directories.map((dir) => fs.mkdir(dir, { recursive: true })))
  await fs.chmod(paths.vaultDir, 0o700)

  return paths
}

export async function writeFileAtomic(
  filePath: string,
  content: string,
  mode?: number,
): Promise<void> {
  const dir = path.dirname(filePath)
  await fs.mkdir(dir, { recursive: true })

  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  )

  try {
    await fs.writeFile(tmpPath, content, {
      encoding: 'utf8',
      ...(mode !== undefined ? { mode } : {}),
    })
    if (mode !== undefined) {
      await fs.chmod(tmpPath, mode)
    }
    await fs.rename(tmpPath, filePath)
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined)
    throw err
  }
}

async function readYamlFile(filePath: string): Promise<unknown | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    if (!raw.trim()) {
      return null
    }
    return YAML.parse(raw)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null
    }
    throw err
  }
}

const AccountsFileSchema = z.union([
  z.array(AccountDescriptorSchema),
  z.object({ accounts: z.array(AccountDescriptorSchema) }),
])

export async function loadAccountsConfig(studioHome: string): Promise<AccountDescriptor[]> {
  const paths = getStudioPaths(studioHome)
  const parsed = await readYamlFile(paths.accountsConfigPath)
  if (parsed === null || parsed === undefined) {
    return []
  }
  const validated = AccountsFileSchema.parse(parsed)
  return Array.isArray(validated) ? validated : validated.accounts
}

export async function saveAccountsConfig(
  studioHome: string,
  accounts: AccountDescriptor[],
): Promise<void> {
  const paths = getStudioPaths(studioHome)
  const validated = z.array(AccountDescriptorSchema).parse(accounts)
  const content = YAML.stringify({ accounts: validated })
  await writeFileAtomic(paths.accountsConfigPath, content)
}

export async function loadRiskControlConfig(studioHome: string): Promise<RiskControlConfig> {
  const paths = getStudioPaths(studioHome)
  const parsed = await readYamlFile(paths.riskControlConfigPath)
  if (parsed === null || parsed === undefined) {
    return RiskControlConfigSchema.parse({})
  }
  return RiskControlConfigSchema.parse(parsed)
}

const RoutingPresetsMapSchema = z.record(z.string(), RoutingPresetSchema)
const RoutingPresetsFileSchema = z.union([
  z.object({ presets: RoutingPresetsMapSchema }),
  RoutingPresetsMapSchema,
])

export async function loadRoutingPresets(
  studioHome: string,
): Promise<Record<string, RoutingPreset>> {
  const paths = getStudioPaths(studioHome)
  const parsed = await readYamlFile(paths.routingPresetsPath)
  if (parsed === null || parsed === undefined) {
    return {}
  }
  const validated = RoutingPresetsFileSchema.parse(parsed)
  if (
    'presets' in validated &&
    Object.keys(validated).length === 1 &&
    typeof validated.presets === 'object' &&
    validated.presets !== null &&
    !('accounts' in validated.presets && Array.isArray(validated.presets.accounts))
  ) {
    return validated.presets as Record<string, RoutingPreset>
  }
  return validated as Record<string, RoutingPreset>
}

const SchedulesFileSchema = z.union([
  z.array(ScheduleConfigSchema),
  z.object({ schedules: z.array(ScheduleConfigSchema) }),
])

export async function loadSchedulesConfig(studioHome: string): Promise<ScheduleConfig[]> {
  const paths = getStudioPaths(studioHome)
  const parsed = await readYamlFile(paths.schedulesConfigPath)
  if (parsed === null || parsed === undefined) {
    return []
  }
  const validated = SchedulesFileSchema.parse(parsed)
  return Array.isArray(validated) ? validated : validated.schedules
}

export async function saveSchedulesConfig(
  studioHome: string,
  schedules: ScheduleConfig[],
): Promise<void> {
  const paths = getStudioPaths(studioHome)
  const validated = z.array(ScheduleConfigSchema).parse(schedules)
  const content = YAML.stringify({ schedules: validated })
  await writeFileAtomic(paths.schedulesConfigPath, content)
}

export async function readManifest(manifestPath: string): Promise<BatchManifest> {
  const raw = await fs.readFile(manifestPath, 'utf8')
  const parsed: unknown = JSON.parse(raw)
  return BatchManifestSchema.parse(parsed)
}

export async function writeManifestAtomic(
  manifestPath: string,
  manifest: BatchManifest,
): Promise<void> {
  const validated = BatchManifestSchema.parse(manifest)
  const content = `${JSON.stringify(validated, null, 2)}\n`
  await writeFileAtomic(manifestPath, content)
}
