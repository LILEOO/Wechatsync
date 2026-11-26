import fs from 'node:fs/promises'
import path from 'node:path'
import type { Article, PlatformAdapter, SyncResult } from '@wechatsync/core'
import type { AccountDescriptor, ManifestDispatchEntry } from '../types'
import {
  getStudioPaths,
  loadAccountsConfig,
  loadRiskControlConfig,
  readManifest,
  writeManifestAtomic,
} from '../workspace'
import { AccountVault } from '../vault'
import { NodeRuntime } from '../runtime/node-runtime'
import { createNodeAdapter } from '../runtime/adapter-factory'
import { CoverPoolResolver } from '../channels/cover-pool'
import {
  WechatOfficialApiChannel,
  type WechatOfficialApiChannelOptions,
} from '../channels/wechat-official-api'
import { classifyRiskSignal, RiskControlStore } from './risk-control'
import type { DistributionPlan, PlannedDispatchTask } from './planner'

export interface DispatchProgress {
  batchId: string
  total: number
  completed: number
  synced: number
  failed: number
  skippedRiskControl: number
  cancelled: number
  currentTask?: PlannedDispatchTask
  lastResult?: ManifestDispatchEntry
}

export interface BatchExecutionParams {
  studioHome: string
  batchId: string
  plan: DistributionPlan
  shouldCancel?: () => Promise<boolean> | boolean
  onProgress?: (progress: DispatchProgress) => Promise<void> | void
  sleepImpl?: (ms: number) => Promise<void>
  rngImpl?: () => number
}

export interface BatchExecutionSummary {
  batchId: string
  total: number
  synced: number
  failed: number
  skipped: number
  skippedRiskControl: number
  cancelled: number
  pausedAccounts: string[]
  manifestPath: string
}

export interface BatchDispatcherOptions {
  vaultMasterKey?: string
  fetchImpl?: typeof fetch
  createAdapterImpl?: (platform: string, runtime: NodeRuntime) => Promise<PlatformAdapter>
  createWechatChannelImpl?: (options: WechatOfficialApiChannelOptions) => WechatOfficialApiChannel
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function computeJitterDelayMs(minDelayMs: number, maxDelayMs: number, rng: () => number): number {
  const min = Math.max(0, minDelayMs)
  const max = Math.max(min, maxDelayMs)
  const sample = Math.min(1, Math.max(0, rng()))
  return Math.round(min + sample * (max - min))
}

export class BatchDispatcher {
  private readonly options: BatchDispatcherOptions

  constructor(options: BatchDispatcherOptions = {}) {
    this.options = options
  }

  async execute(params: BatchExecutionParams): Promise<BatchExecutionSummary> {
    const { studioHome, batchId, plan, shouldCancel, onProgress } = params
    const sleep = params.sleepImpl ?? defaultSleep
    const rng = params.rngImpl ?? Math.random

    if (!plan.canExecute) {
      const errorMessages = plan.issues
        .filter((i) => i.severity === 'error')
        .map((i) => `[${i.code}] ${i.message}`)
        .join('; ')
      throw new Error(`Cannot execute distribution plan for batch "${batchId}": ${errorMessages}`)
    }

    const paths = getStudioPaths(studioHome)
    const batchDir = path.join(paths.batchesDir, batchId)
    const manifestPath = path.join(batchDir, 'manifest.json')

    const [manifest, accounts, riskConfig] = await Promise.all([
      readManifest(manifestPath),
      loadAccountsConfig(studioHome),
      loadRiskControlConfig(studioHome),
    ])

    const accountById = new Map<string, AccountDescriptor>(
      accounts.map((account) => [account.id, account]),
    )
    const articleById = new Map(manifest.articles.map((article) => [article.articleId, article]))

    const riskStore = new RiskControlStore(studioHome)
    const vault = new AccountVault(paths.vaultDir, this.options.vaultMasterKey)
    const coverResolver = new CoverPoolResolver(paths)

    let manifestWriteQueue = Promise.resolve()
    const persistDispatchEntry = (entry: ManifestDispatchEntry): Promise<void> => {
      const op = manifestWriteQueue.then(async () => {
        const idx = manifest.dispatches.findIndex(
          (d) => d.articleId === entry.articleId && d.accountId === entry.accountId,
        )
        if (idx >= 0) {
          manifest.dispatches[idx] = entry
        } else {
          manifest.dispatches.push(entry)
        }
        manifest.updatedAt = new Date().toISOString()
        await writeManifestAtomic(manifestPath, manifest)
      })
      manifestWriteQueue = op.then(
        () => undefined,
        () => undefined,
      )
      return op
    }

    // Group tasks by platform so same-platform tasks run strictly serially
    const platformQueues = new Map<string, PlannedDispatchTask[]>()
    for (const task of plan.tasks) {
      const queue = platformQueues.get(task.platform) ?? []
      queue.push(task)
      platformQueues.set(task.platform, queue)
    }

    const pausedAccounts = new Set<string>()
    const expiredAccounts = new Set<string>()
    let synced = 0
    let failed = 0
    let skippedExpired = 0
    let skippedRiskControl = 0
    let cancelled = 0
    let completed = 0
    const total = plan.tasks.length

    const emitProgress = async (
      currentTask?: PlannedDispatchTask,
      lastResult?: ManifestDispatchEntry,
    ): Promise<void> => {
      if (!onProgress) return
      await onProgress({
        batchId,
        total,
        completed,
        synced,
        failed,
        skippedRiskControl,
        cancelled,
        currentTask,
        lastResult,
      })
    }

    const executeSingleAttempt = async (
      task: PlannedDispatchTask,
      account: AccountDescriptor,
    ): Promise<SyncResult> => {
      const manifestArticle = articleById.get(task.articleId)
      const baseMarkdown = await fs.readFile(task.sourcePath, 'utf8')
      const baseArticle: Article = {
        title: manifestArticle?.title ?? task.articleTitle,
        markdown: baseMarkdown,
        summary: manifestArticle?.summary,
        cover: manifestArticle?.cover,
        tags: manifestArticle?.tags,
      }

      if (account.channel === 'wechat-official-api') {
        const secret = await vault.load(account.id)
        if (!secret || secret.type !== 'official-api') {
          throw new Error(
            `Missing or invalid official-api credentials in vault for account "${account.id}"`,
          )
        }

        const channelOptions: WechatOfficialApiChannelOptions = {
          account,
          appId: secret.appId,
          appSecret: secret.appSecret,
          proxyUrl: secret.proxyUrl,
          coverResolver,
          fetchImpl: this.options.fetchImpl,
        }
        const channel = this.options.createWechatChannelImpl
          ? this.options.createWechatChannelImpl(channelOptions)
          : new WechatOfficialApiChannel(channelOptions)

        try {
          return await channel.publishDraft(baseArticle, {
            articleDir: path.dirname(task.sourcePath),
            style: manifest.style,
          })
        } finally {
          await channel.close()
        }
      }

      if (account.channel === 'node-cookie') {
        const secret = await vault.load(account.id)
        if (!secret || secret.type !== 'cookie') {
          throw new Error(
            `Missing or invalid cookie credentials in vault for account "${account.id}"`,
          )
        }

        const footer = account.footerMarkdown?.trim()
        const articleWithFooter: Article = {
          ...baseArticle,
          markdown: footer ? `${baseMarkdown.trimEnd()}\n\n${footer}\n` : baseMarkdown,
        }

        const runtime = new NodeRuntime({
          accountId: account.id,
          cookies: secret.cookies,
          userAgent: secret.userAgent,
          acceptLanguage: secret.acceptLanguage,
          proxyUrl: secret.proxyUrl,
          fetchImpl: this.options.fetchImpl,
          onCookiesUpdated: async (updatedCookies) => {
            await vault.save(account.id, {
              ...secret,
              cookies: updatedCookies,
            })
          },
        })

        try {
          const createAdapter = this.options.createAdapterImpl ?? createNodeAdapter
          const adapter = await createAdapter(account.platform, runtime)
          return await adapter.publish(articleWithFooter, { draftOnly: true })
        } finally {
          await runtime.close()
        }
      }

      throw new Error(`Unsupported dispatch channel "${account.channel}" for account "${account.id}"`)
    }

    const runPlatformQueue = async (queue: PlannedDispatchTask[]): Promise<void> => {
      let executedOnPlatform = 0

      for (let i = 0; i < queue.length; i++) {
        const task = queue[i]

        if (shouldCancel && (await shouldCancel())) {
          const entry: ManifestDispatchEntry = {
            dispatchId: task.dispatchId,
            articleId: task.articleId,
            accountId: task.accountId,
            platform: task.platform,
            status: 'cancelled',
            attempts: 0,
            contentHash: task.contentHash,
            completedAt: new Date().toISOString(),
          }
          await persistDispatchEntry(entry)
          cancelled++
          completed++
          await emitProgress(task, entry)
          continue
        }

        const storedState =
          pausedAccounts.has(task.accountId) || expiredAccounts.has(task.accountId)
            ? null
            : await riskStore.getAccountState(task.accountId)

        const isPaused =
          pausedAccounts.has(task.accountId) || storedState?.status === 'paused_risk_control'

        if (isPaused) {
          pausedAccounts.add(task.accountId)
          const entry: ManifestDispatchEntry = {
            dispatchId: task.dispatchId,
            articleId: task.articleId,
            accountId: task.accountId,
            platform: task.platform,
            status: 'skipped_risk_control',
            attempts: 0,
            contentHash: task.contentHash,
            completedAt: new Date().toISOString(),
            error: `Account "${task.accountId}" is paused due to risk control`,
          }
          await persistDispatchEntry(entry)
          skippedRiskControl++
          completed++
          await emitProgress(task, entry)
          continue
        }

        const isExpired =
          expiredAccounts.has(task.accountId) || storedState?.status === 'expired'

        if (isExpired) {
          expiredAccounts.add(task.accountId)
          const entry: ManifestDispatchEntry = {
            dispatchId: task.dispatchId,
            articleId: task.articleId,
            accountId: task.accountId,
            platform: task.platform,
            status: 'skipped',
            attempts: 0,
            contentHash: task.contentHash,
            completedAt: new Date().toISOString(),
            error: `Account "${task.accountId}" credentials expired`,
          }
          await persistDispatchEntry(entry)
          skippedExpired++
          completed++
          await emitProgress(task, entry)
          continue
        }

        // Strict serial jitter delay between actual dispatches on the same platform
        if (executedOnPlatform > 0) {
          const delayMs = computeJitterDelayMs(riskConfig.minDelayMs, riskConfig.maxDelayMs, rng)
          await sleep(delayMs)

          if (shouldCancel && (await shouldCancel())) {
            const entry: ManifestDispatchEntry = {
              dispatchId: task.dispatchId,
              articleId: task.articleId,
              accountId: task.accountId,
              platform: task.platform,
              status: 'cancelled',
              attempts: 0,
              contentHash: task.contentHash,
              completedAt: new Date().toISOString(),
            }
            await persistDispatchEntry(entry)
            cancelled++
            completed++
            await emitProgress(task, entry)
            continue
          }
        }

        const account = accountById.get(task.accountId)
        if (!account) {
          const entry: ManifestDispatchEntry = {
            dispatchId: task.dispatchId,
            articleId: task.articleId,
            accountId: task.accountId,
            platform: task.platform,
            status: 'failed',
            attempts: 0,
            contentHash: task.contentHash,
            completedAt: new Date().toISOString(),
            error: `Account "${task.accountId}" not found in accounts.yaml`,
          }
          await persistDispatchEntry(entry)
          failed++
          completed++
          await emitProgress(task, entry)
          continue
        }

        const startedAt = new Date().toISOString()
        const maxAttempts = 1 + riskConfig.maxRetries
        let finalEntry: ManifestDispatchEntry | null = null

        const releaseLock = await riskStore.acquireAccountLock(task.accountId)
        try {
          executedOnPlatform++
          for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            try {
              const result = await executeSingleAttempt(task, account)
              if (result.success) {
                await riskStore.incrementTodayCount(task.accountId)
                finalEntry = {
                  dispatchId: task.dispatchId,
                  articleId: task.articleId,
                  accountId: task.accountId,
                  platform: task.platform,
                  status: 'synced',
                  attempts: attempt,
                  contentHash: task.contentHash,
                  startedAt,
                  completedAt: new Date().toISOString(),
                  postId: result.postId,
                  postUrl: result.postUrl,
                  draftOnly: result.draftOnly ?? true,
                  result,
                }
                synced++
                break
              }

              const signal = classifyRiskSignal(result.error ?? 'Publish failed')
              if (signal.isRiskControl) {
                await riskStore.markPaused(task.accountId, signal.reason)
                pausedAccounts.add(task.accountId)
                finalEntry = {
                  dispatchId: task.dispatchId,
                  articleId: task.articleId,
                  accountId: task.accountId,
                  platform: task.platform,
                  status: 'failed',
                  attempts: attempt,
                  contentHash: task.contentHash,
                  startedAt,
                  completedAt: new Date().toISOString(),
                  error: signal.reason,
                  result,
                }
                failed++
                break
              }

              if (signal.isAuthExpired) {
                await riskStore.markExpired(task.accountId, signal.reason)
                expiredAccounts.add(task.accountId)
                finalEntry = {
                  dispatchId: task.dispatchId,
                  articleId: task.articleId,
                  accountId: task.accountId,
                  platform: task.platform,
                  status: 'failed',
                  attempts: attempt,
                  contentHash: task.contentHash,
                  startedAt,
                  completedAt: new Date().toISOString(),
                  error: signal.reason,
                  result,
                }
                failed++
                break
              }

              if (attempt === maxAttempts) {
                finalEntry = {
                  dispatchId: task.dispatchId,
                  articleId: task.articleId,
                  accountId: task.accountId,
                  platform: task.platform,
                  status: 'failed',
                  attempts: attempt,
                  contentHash: task.contentHash,
                  startedAt,
                  completedAt: new Date().toISOString(),
                  error: result.error ?? 'Publish failed',
                  result,
                }
                failed++
              }
            } catch (err) {
              const signal = classifyRiskSignal(err)
              if (signal.isRiskControl) {
                await riskStore.markPaused(task.accountId, signal.reason)
                pausedAccounts.add(task.accountId)
                finalEntry = {
                  dispatchId: task.dispatchId,
                  articleId: task.articleId,
                  accountId: task.accountId,
                  platform: task.platform,
                  status: 'failed',
                  attempts: attempt,
                  contentHash: task.contentHash,
                  startedAt,
                  completedAt: new Date().toISOString(),
                  error: signal.reason,
                }
                failed++
                break
              }

              if (signal.isAuthExpired) {
                await riskStore.markExpired(task.accountId, signal.reason)
                expiredAccounts.add(task.accountId)
                finalEntry = {
                  dispatchId: task.dispatchId,
                  articleId: task.articleId,
                  accountId: task.accountId,
                  platform: task.platform,
                  status: 'failed',
                  attempts: attempt,
                  contentHash: task.contentHash,
                  startedAt,
                  completedAt: new Date().toISOString(),
                  error: signal.reason,
                }
                failed++
                break
              }

              if (attempt === maxAttempts) {
                finalEntry = {
                  dispatchId: task.dispatchId,
                  articleId: task.articleId,
                  accountId: task.accountId,
                  platform: task.platform,
                  status: 'failed',
                  attempts: attempt,
                  contentHash: task.contentHash,
                  startedAt,
                  completedAt: new Date().toISOString(),
                  error: err instanceof Error ? err.message : String(err),
                }
                failed++
              }
            }
          }
        } finally {
          await releaseLock()
        }

        if (finalEntry) {
          await persistDispatchEntry(finalEntry)
          completed++
          await emitProgress(task, finalEntry)
        }
      }
    }

    // Run platform queues concurrently up to crossPlatformConcurrency
    const queues = Array.from(platformQueues.values())
    const concurrency = Math.max(1, riskConfig.crossPlatformConcurrency)
    let nextQueueIdx = 0

    const workers = Array.from({ length: Math.min(concurrency, queues.length) }, async () => {
      while (true) {
        const currentIdx = nextQueueIdx++
        if (currentIdx >= queues.length) return
        await runPlatformQueue(queues[currentIdx])
      }
    })

    await Promise.all(workers)
    await manifestWriteQueue

    return {
      batchId,
      total,
      synced,
      failed,
      skipped: plan.skipped.length + skippedExpired,
      skippedRiskControl,
      cancelled,
      pausedAccounts: Array.from(pausedAccounts),
      manifestPath,
    }
  }
}
