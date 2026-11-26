import crypto from 'node:crypto'
import { spawn, type SpawnOptions } from 'node:child_process'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assertSafeBatchId,
  ensureStudioWorkspace,
  getStudioPaths,
  writeFileAtomic,
} from '../workspace'

export type JobStatus = 'queued' | 'running' | 'completed' | 'cancelled' | 'failed'

export interface JobProgress {
  total: number
  completed: number
  synced: number
  failed: number
  skipped: number
  skippedRiskControl: number
  cancelled: number
}

export interface JobRecord {
  jobId: string
  batchId: string
  studioHome: string
  status: JobStatus
  pid?: number
  createdAt: string
  startedAt?: string
  updatedAt: string
  completedAt?: string
  cancelRequested: boolean
  routingOverrides?: Record<string, string[]>
  allowDuplicateOnSamePlatform?: boolean
  retryFailedOnly?: boolean
  progress: JobProgress
  pausedAccounts?: string[]
  error?: string
}

export interface EnqueueBatchJobParams {
  studioHome: string
  batchId: string
  routingOverrides?: Record<string, string[]>
  allowDuplicateOnSamePlatform?: boolean
  retryFailedOnly?: boolean
  workerEntryPath?: string
  env?: NodeJS.ProcessEnv
}

export interface SpawnLikeChild {
  pid?: number
  unref?: () => void
}

export type SpawnImpl = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => SpawnLikeChild

export interface JobManagerOptions {
  spawnImpl?: SpawnImpl
  workerEntryPath?: string
}

const SAFE_JOB_ID_PATTERN = /^[a-zA-Z0-9._-]+$/

export function getJobFilePath(studioHome: string, jobId: string): string {
  if (!jobId || !SAFE_JOB_ID_PATTERN.test(jobId) || jobId === '.' || jobId === '..') {
    throw new Error(`Invalid jobId "${jobId}"`)
  }
  const paths = getStudioPaths(studioHome)
  return path.join(paths.jobsDir, `${jobId}.json`)
}

export function getJobCancelSentinelPath(studioHome: string, jobId: string): string {
  if (!jobId || !SAFE_JOB_ID_PATTERN.test(jobId) || jobId === '.' || jobId === '..') {
    throw new Error(`Invalid jobId "${jobId}"`)
  }
  const paths = getStudioPaths(studioHome)
  return path.join(paths.jobsDir, `${jobId}.cancel`)
}

export async function isJobCancelRequested(studioHome: string, jobId: string): Promise<boolean> {
  if (!jobId || !SAFE_JOB_ID_PATTERN.test(jobId) || jobId === '.' || jobId === '..') {
    return false
  }
  const sentinelPath = getJobCancelSentinelPath(studioHome, jobId)
  try {
    await fs.access(sentinelPath)
    return true
  } catch {
    // Fall through to check persisted job record flag
  }
  const latest = await readJobRecord(studioHome, jobId)
  return Boolean(latest?.cancelRequested)
}

export async function readJobRecord(studioHome: string, jobId: string): Promise<JobRecord | null> {
  if (!jobId || !SAFE_JOB_ID_PATTERN.test(jobId) || jobId === '.' || jobId === '..') {
    return null
  }
  const filePath = getJobFilePath(studioHome, jobId)
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    return JSON.parse(raw) as JobRecord
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null
    }
    throw err
  }
}

export async function writeJobRecord(studioHome: string, record: JobRecord): Promise<void> {
  const filePath = getJobFilePath(studioHome, record.jobId)
  await writeFileAtomic(filePath, `${JSON.stringify(record, null, 2)}\n`)
}

function resolveDefaultWorkerEntryPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url))
  const sibling = path.resolve(currentDir, 'worker-entry.js')
  if (existsSync(sibling)) {
    return sibling
  }
  const distCandidate = path.resolve(currentDir, '../../dist/worker-entry.js')
  if (existsSync(distCandidate)) {
    return distCandidate
  }
  return sibling
}

function generateJobId(): string {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  const suffix = crypto.randomBytes(4).toString('hex')
  return `job-${stamp}-${suffix}`
}

export class JobManager {
  private readonly spawnImpl: SpawnImpl
  private readonly defaultWorkerEntryPath?: string

  constructor(options: JobManagerOptions = {}) {
    this.spawnImpl = options.spawnImpl ?? spawn
    this.defaultWorkerEntryPath = options.workerEntryPath
  }

  async enqueueBatchJob(params: EnqueueBatchJobParams): Promise<JobRecord> {
    assertSafeBatchId(params.batchId)
    const paths = await ensureStudioWorkspace(params.studioHome)
    const now = new Date().toISOString()
    const jobId = generateJobId()

    const record: JobRecord = {
      jobId,
      batchId: params.batchId,
      studioHome: paths.root,
      status: 'queued',
      createdAt: now,
      updatedAt: now,
      cancelRequested: false,
      ...(params.routingOverrides ? { routingOverrides: params.routingOverrides } : {}),
      ...(params.allowDuplicateOnSamePlatform !== undefined
        ? { allowDuplicateOnSamePlatform: params.allowDuplicateOnSamePlatform }
        : {}),
      ...(params.retryFailedOnly !== undefined ? { retryFailedOnly: params.retryFailedOnly } : {}),
      progress: {
        total: 0,
        completed: 0,
        synced: 0,
        failed: 0,
        skipped: 0,
        skippedRiskControl: 0,
        cancelled: 0,
      },
    }

    await writeJobRecord(paths.root, record)

    const workerScript =
      params.workerEntryPath ?? this.defaultWorkerEntryPath ?? resolveDefaultWorkerEntryPath()

    const child = this.spawnImpl(
      process.execPath,
      [workerScript, '--studio-home', paths.root, '--job-id', jobId],
      {
        detached: true,
        stdio: 'ignore',
        env: params.env ?? process.env,
      },
    )
    child.unref?.()

    // Do not perform a post-spawn RMW on the job file; worker-entry.ts owns pid on disk.
    return typeof child.pid === 'number' ? { ...record, pid: child.pid } : record
  }

  async listJobs(studioHome: string): Promise<JobRecord[]> {
    const paths = getStudioPaths(studioHome)
    let entries: string[]
    try {
      entries = await fs.readdir(paths.jobsDir)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return []
      }
      throw err
    }

    const jobs: JobRecord[] = []
    for (const file of entries) {
      if (!file.endsWith('.json')) continue
      try {
        const raw = await fs.readFile(path.join(paths.jobsDir, file), 'utf8')
        const parsed = JSON.parse(raw) as JobRecord
        if (parsed && typeof parsed.jobId === 'string') {
          jobs.push(parsed)
        }
      } catch {
        // Ignore malformed or transient files
      }
    }

    jobs.sort((a, b) => {
      const cmp = b.createdAt.localeCompare(a.createdAt)
      return cmp !== 0 ? cmp : b.jobId.localeCompare(a.jobId)
    })
    return jobs
  }

  async getJobStatus(studioHome: string, idOrBatchId: string): Promise<JobRecord | null> {
    const direct = await readJobRecord(studioHome, idOrBatchId)
    if (direct) {
      return direct
    }

    const jobs = await this.listJobs(studioHome)
    const match = jobs.find((job) => job.batchId === idOrBatchId)
    return match ?? null
  }

  async cancelJob(studioHome: string, jobId: string): Promise<JobRecord> {
    const record = await readJobRecord(studioHome, jobId)
    if (!record) {
      throw new Error(`Job "${jobId}" not found in "${getStudioPaths(studioHome).jobsDir}"`)
    }

    const now = new Date().toISOString()
    const sentinelPath = getJobCancelSentinelPath(studioHome, jobId)
    await writeFileAtomic(sentinelPath, `${now}\n`)

    const updated: JobRecord = {
      ...record,
      cancelRequested: true,
      updatedAt: now,
    }
    await writeJobRecord(studioHome, updated)
    return updated
  }
}
