import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BatchDispatcher } from '../dispatch/dispatcher'
import { planBatchDistribution } from '../dispatch/planner'
import {
  isJobCancelRequested,
  readJobRecord,
  writeJobRecord,
  type JobRecord,
} from './job-manager'

export interface RunWorkerJobParams {
  studioHome: string
  jobId: string
  dispatcher?: BatchDispatcher
  sleepImpl?: (ms: number) => Promise<void>
}

async function persistJobPatch(
  studioHome: string,
  jobId: string,
  updater: (current: JobRecord) => JobRecord,
): Promise<JobRecord> {
  const current = await readJobRecord(studioHome, jobId)
  if (!current) {
    throw new Error(`Job "${jobId}" not found`)
  }
  const next = updater(current)
  await writeJobRecord(studioHome, next)
  return next
}

export async function runWorkerJob(params: RunWorkerJobParams): Promise<JobRecord> {
  const { studioHome, jobId } = params
  const initial = await readJobRecord(studioHome, jobId)
  if (!initial) {
    throw new Error(`Job "${jobId}" not found in "${studioHome}"`)
  }

  if (initial.cancelRequested || (await isJobCancelRequested(studioHome, jobId))) {
    const now = new Date().toISOString()
    return persistJobPatch(studioHome, jobId, (cur) => ({
      ...cur,
      cancelRequested: true,
      status: 'cancelled',
      pid: process.pid,
      completedAt: now,
      updatedAt: now,
    }))
  }

  const startedAt = new Date().toISOString()
  await persistJobPatch(studioHome, jobId, (cur) => ({
    ...cur,
    status: 'running',
    pid: process.pid,
    startedAt: cur.startedAt ?? startedAt,
    updatedAt: startedAt,
  }))

  const dispatcher = params.dispatcher ?? new BatchDispatcher()

  try {
    const plan = await planBatchDistribution({
      studioHome,
      batchId: initial.batchId,
      routingOverrides: initial.routingOverrides,
      allowDuplicateOnSamePlatform: initial.allowDuplicateOnSamePlatform,
      retryFailedOnly: initial.retryFailedOnly,
    })

    await persistJobPatch(studioHome, jobId, (cur) => ({
      ...cur,
      updatedAt: new Date().toISOString(),
      progress: {
        ...cur.progress,
        total: plan.tasks.length,
        skipped: plan.skipped.length,
      },
    }))

    const summary = await dispatcher.execute({
      studioHome,
      batchId: initial.batchId,
      plan,
      sleepImpl: params.sleepImpl,
      shouldCancel: async () => {
        return isJobCancelRequested(studioHome, jobId)
      },
      onProgress: async (progress) => {
        await persistJobPatch(studioHome, jobId, (cur) => ({
          ...cur,
          updatedAt: new Date().toISOString(),
          progress: {
            total: progress.total,
            completed: progress.completed,
            synced: progress.synced,
            failed: progress.failed,
            skipped: plan.skipped.length,
            skippedRiskControl: progress.skippedRiskControl,
            cancelled: progress.cancelled,
          },
        }))
      },
    })

    const completedAt = new Date().toISOString()
    const cancelSignalled = await isJobCancelRequested(studioHome, jobId)
    return await persistJobPatch(studioHome, jobId, (cur) => {
      const wasCancelled = cur.cancelRequested || cancelSignalled || summary.cancelled > 0
      return {
        ...cur,
        cancelRequested: cur.cancelRequested || cancelSignalled,
        status: wasCancelled ? 'cancelled' : 'completed',
        completedAt,
        updatedAt: completedAt,
        pausedAccounts: summary.pausedAccounts,
        progress: {
          total: summary.total,
          completed: summary.synced + summary.failed + summary.skippedRiskControl + summary.cancelled,
          synced: summary.synced,
          failed: summary.failed,
          skipped: summary.skipped,
          skippedRiskControl: summary.skippedRiskControl,
          cancelled: summary.cancelled,
        },
      }
    })
  } catch (err) {
    const completedAt = new Date().toISOString()
    const errorMessage = err instanceof Error ? err.message : String(err)
    return await persistJobPatch(studioHome, jobId, (cur) => ({
      ...cur,
      status: 'failed',
      completedAt,
      updatedAt: completedAt,
      error: errorMessage,
    }))
  }
}

function parseWorkerArgs(argv: string[]): { studioHome?: string; jobId?: string } {
  let studioHome: string | undefined
  let jobId: string | undefined

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--studio-home' && i + 1 < argv.length) {
      studioHome = argv[++i]
    } else if (arg.startsWith('--studio-home=')) {
      studioHome = arg.slice('--studio-home='.length)
    } else if (arg === '--job-id' && i + 1 < argv.length) {
      jobId = argv[++i]
    } else if (arg.startsWith('--job-id=')) {
      jobId = arg.slice('--job-id='.length)
    }
  }

  return { studioHome, jobId }
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false
  try {
    const selfPath = path.resolve(fileURLToPath(import.meta.url))
    return (
      path.basename(selfPath).startsWith('worker-entry') &&
      path.resolve(process.argv[1]) === selfPath
    )
  } catch {
    return false
  }
}

if (isMainModule()) {
  const { studioHome, jobId } = parseWorkerArgs(process.argv.slice(2))
  if (!studioHome || !jobId) {
    process.stderr.write('Usage: worker-entry --studio-home <path> --job-id <id>\n')
    process.exit(1)
  }

  runWorkerJob({ studioHome, jobId })
    .then((record) => {
      process.exit(record.status === 'failed' ? 1 : 0)
    })
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
      process.exit(1)
    })
}
