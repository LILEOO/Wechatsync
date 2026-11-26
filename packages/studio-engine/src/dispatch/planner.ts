import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { AccountChannel, AccountDescriptor, ManifestDispatchEntry } from '../types'
import {
  assertSafeBatchId,
  getStudioPaths,
  loadAccountsConfig,
  loadRiskControlConfig,
  readManifest,
} from '../workspace'
import { CoverPoolResolver } from '../channels/cover-pool'
import { RiskControlStore } from './risk-control'

export interface PlanBatchDistributionParams {
  studioHome: string
  batchId: string
  routingOverrides?: Record<string, string[]>
  allowDuplicateOnSamePlatform?: boolean
  retryFailedOnly?: boolean
}

export interface PlannedDispatchTask {
  dispatchId: string
  articleId: string
  articleTitle: string
  sourcePath: string
  accountId: string
  platform: string
  channel: AccountChannel
  contentHash: string
  resolvedCover?: string
}

export interface SkippedDispatchTask {
  articleId: string
  accountId: string
  platform: string
  reason: 'already_synced' | 'retry_failed_only_not_failed'
  contentHash: string
}

export interface PlanIssue {
  code:
    | 'DUPLICATE_ARTICLE_ON_PLATFORM'
    | 'MISSING_COVER'
    | 'DAILY_LIMIT_EXCEEDED'
    | 'ACCOUNT_PAUSED_RISK_CONTROL'
    | 'ACCOUNT_EXPIRED'
    | 'ACCOUNT_NOT_FOUND'
    | 'ARTICLE_NOT_FOUND'
    | 'ACCOUNT_DISABLED'
  severity: 'error' | 'warning'
  message: string
  articleId?: string
  accountId?: string
  platform?: string
}

export interface DistributionPlan {
  batchId: string
  createdAt: string
  canExecute: boolean
  tasks: PlannedDispatchTask[]
  skipped: SkippedDispatchTask[]
  issues: PlanIssue[]
  estimatedDurationMs: number
  perPlatformCounts: Record<string, number>
}

async function hashFileSha256(filePath: string): Promise<string> {
  const bytes = await fs.readFile(filePath)
  return crypto.createHash('sha256').update(bytes).digest('hex')
}

function resolveArticlePath(batchDir: string, sourcePath: string): string {
  return path.isAbsolute(sourcePath) ? sourcePath : path.resolve(batchDir, sourcePath)
}

function estimateBatchDurationMs(
  perPlatformCounts: Record<string, number>,
  midpointDelayMs: number,
  crossPlatformConcurrency: number,
): number {
  const platformDurations = Object.values(perPlatformCounts)
    .map((count) => Math.max(0, count - 1) * midpointDelayMs)
    .sort((a, b) => b - a)

  if (platformDurations.length === 0) {
    return 0
  }

  const concurrency = Math.max(1, crossPlatformConcurrency)
  const workerLoads = new Array<number>(Math.min(concurrency, platformDurations.length)).fill(0)
  for (const duration of platformDurations) {
    let minIdx = 0
    for (let i = 1; i < workerLoads.length; i++) {
      if (workerLoads[i] < workerLoads[minIdx]) {
        minIdx = i
      }
    }
    workerLoads[minIdx] += duration
  }
  return Math.round(Math.max(...workerLoads))
}

export async function planBatchDistribution(
  params: PlanBatchDistributionParams,
): Promise<DistributionPlan> {
  const {
    studioHome,
    batchId,
    routingOverrides,
    allowDuplicateOnSamePlatform = false,
    retryFailedOnly = false,
  } = params

  assertSafeBatchId(batchId)
  const paths = getStudioPaths(studioHome)
  const batchDir = path.join(paths.batchesDir, batchId)
  const manifestPath = path.join(batchDir, 'manifest.json')

  const [manifest, accounts, riskConfig] = await Promise.all([
    readManifest(manifestPath),
    loadAccountsConfig(studioHome),
    loadRiskControlConfig(studioHome),
  ])

  const riskStore = new RiskControlStore(studioHome)
  const coverResolver = new CoverPoolResolver(paths)

  const accountById = new Map<string, AccountDescriptor>(
    accounts.map((account) => [account.id, account]),
  )

  const articleIdsInManifest = new Set(manifest.articles.map((a) => a.articleId))
  const issues: PlanIssue[] = []
  const tasks: PlannedDispatchTask[] = []
  const skipped: SkippedDispatchTask[] = []

  if (routingOverrides) {
    for (const overrideArticleId of Object.keys(routingOverrides)) {
      if (!articleIdsInManifest.has(overrideArticleId)) {
        issues.push({
          code: 'ARTICLE_NOT_FOUND',
          severity: 'error',
          articleId: overrideArticleId,
          message: `Routing override references unknown articleId "${overrideArticleId}" not present in batch "${batchId}".`,
        })
      }
    }
  }

  // Index latest existing dispatch entry by (articleId, accountId)
  const latestDispatchMap = new Map<string, ManifestDispatchEntry>()
  for (const entry of manifest.dispatches) {
    latestDispatchMap.set(`${entry.articleId}::${entry.accountId}`, entry)
  }

  // Precompute contentHash for each article
  const articleHashMap = new Map<string, { contentHash: string; absSourcePath: string }>()
  for (const article of manifest.articles) {
    const absSourcePath = resolveArticlePath(batchDir, article.sourcePath)
    const contentHash = await hashFileSha256(absSourcePath)
    articleHashMap.set(article.articleId, { contentHash, absSourcePath })
  }

  // Track checked accounts so we don't duplicate account-level issues
  const checkedAccountHealth = new Set<string>()
  const plannedCountByAccount = new Map<string, number>()

  for (const article of manifest.articles) {
    const hashInfo = articleHashMap.get(article.articleId)!

    let targetAccountIds: string[]
    if (routingOverrides && routingOverrides[article.articleId] !== undefined) {
      targetAccountIds = routingOverrides[article.articleId]
    } else if (article.targetAccounts && article.targetAccounts.length > 0) {
      targetAccountIds = article.targetAccounts
    } else {
      const fromDispatches = manifest.dispatches
        .filter((d) => d.articleId === article.articleId)
        .map((d) => d.accountId)
      targetAccountIds = Array.from(new Set(fromDispatches))
    }

    // Track platforms per article to enforce one-article-one-account per platform
    const platformAccountsForArticle = new Map<string, string[]>()

    for (const accountId of targetAccountIds) {
      const account = accountById.get(accountId)
      if (!account) {
        issues.push({
          code: 'ACCOUNT_NOT_FOUND',
          severity: 'error',
          articleId: article.articleId,
          accountId,
          message: `Target account "${accountId}" not found in accounts.yaml.`,
        })
        continue
      }

      const platformList = platformAccountsForArticle.get(account.platform) ?? []
      platformList.push(account.id)
      platformAccountsForArticle.set(account.platform, platformList)

      // Check existing manifest dispatch entry for idempotency (Review Focus #4)
      const existing = latestDispatchMap.get(`${article.articleId}::${account.id}`)
      const isExistingSynced =
        existing !== undefined &&
        (existing.status === 'synced' || existing.status === 'succeeded')
      const hashMatches = isExistingSynced && existing.contentHash === hashInfo.contentHash

      if (hashMatches) {
        skipped.push({
          articleId: article.articleId,
          accountId: account.id,
          platform: account.platform,
          reason: 'already_synced',
          contentHash: hashInfo.contentHash,
        })
        continue
      }

      if (retryFailedOnly) {
        const isEditedSynced = isExistingSynced && existing.contentHash !== hashInfo.contentHash
        const isFailed = existing?.status === 'failed'
        if (!isFailed && !isEditedSynced) {
          skipped.push({
            articleId: article.articleId,
            accountId: account.id,
            platform: account.platform,
            reason: 'retry_failed_only_not_failed',
            contentHash: hashInfo.contentHash,
          })
          continue
        }
      }

      if (!account.enabled) {
        issues.push({
          code: 'ACCOUNT_DISABLED',
          severity: 'error',
          articleId: article.articleId,
          accountId: account.id,
          platform: account.platform,
          message: `Account "${account.id}" is disabled.`,
        })
      }

      if (!checkedAccountHealth.has(account.id)) {
        checkedAccountHealth.add(account.id)
        const riskState = await riskStore.getAccountState(account.id)
        const effectiveStatus = riskState.updatedAt ? riskState.status : account.healthStatus

        if (effectiveStatus === 'paused_risk_control') {
          issues.push({
            code: 'ACCOUNT_PAUSED_RISK_CONTROL',
            severity: 'error',
            accountId: account.id,
            platform: account.platform,
            message: `Account "${account.id}" is paused due to risk control${riskState.reason ? `: ${riskState.reason}` : ''}.`,
          })
        } else if (effectiveStatus === 'expired') {
          issues.push({
            code: 'ACCOUNT_EXPIRED',
            severity: 'error',
            accountId: account.id,
            platform: account.platform,
            message: `Account "${account.id}" credentials are expired${riskState.reason ? `: ${riskState.reason}` : ''}.`,
          })
        }
      }

      let resolvedCover: string | undefined
      if (account.channel === 'wechat-official-api') {
        try {
          resolvedCover = await coverResolver.resolveCover({
            articleDir: path.dirname(hashInfo.absSourcePath),
            explicitCover: article.cover,
            accountId: account.id,
            style: manifest.style,
            coverPoolDir: account.coverPool,
            peekOnly: true,
          })
        } catch (err) {
          issues.push({
            code: 'MISSING_COVER',
            severity: 'error',
            articleId: article.articleId,
            accountId: account.id,
            platform: account.platform,
            message: err instanceof Error ? err.message : String(err),
          })
        }
      }

      plannedCountByAccount.set(account.id, (plannedCountByAccount.get(account.id) ?? 0) + 1)

      tasks.push({
        dispatchId: existing?.dispatchId ?? `${batchId}:${article.articleId}:${account.id}`,
        articleId: article.articleId,
        articleTitle: article.title,
        sourcePath: hashInfo.absSourcePath,
        accountId: account.id,
        platform: account.platform,
        channel: account.channel,
        contentHash: hashInfo.contentHash,
        ...(resolvedCover ? { resolvedCover } : {}),
      })
    }

    if (!allowDuplicateOnSamePlatform) {
      for (const [platform, accIds] of platformAccountsForArticle.entries()) {
        if (accIds.length > 1) {
          issues.push({
            code: 'DUPLICATE_ARTICLE_ON_PLATFORM',
            severity: 'error',
            articleId: article.articleId,
            platform,
            message: `Article "${article.articleId}" is routed to multiple "${platform}" accounts (${accIds.join(', ')}). Pass allowDuplicateOnSamePlatform=true to override.`,
          })
        }
      }
    }
  }

  // Check daily limits per account
  for (const [accountId, plannedCount] of plannedCountByAccount.entries()) {
    const account = accountById.get(accountId)!
    const dailyLimit =
      account.dailyLimit ??
      riskConfig.platformDailyLimits?.[account.platform] ??
      riskConfig.defaultDailyLimit
    const todayCount = await riskStore.getTodayCount(accountId)

    if (todayCount + plannedCount > dailyLimit) {
      issues.push({
        code: 'DAILY_LIMIT_EXCEEDED',
        severity: 'error',
        accountId,
        platform: account.platform,
        message: `Account "${accountId}" would exceed its daily limit (${todayCount} used + ${plannedCount} planned > ${dailyLimit} limit).`,
      })
    }
  }

  const perPlatformCounts: Record<string, number> = {}
  for (const task of tasks) {
    perPlatformCounts[task.platform] = (perPlatformCounts[task.platform] ?? 0) + 1
  }

  const midpointDelayMs = (riskConfig.minDelayMs + riskConfig.maxDelayMs) / 2
  const estimatedDurationMs = estimateBatchDurationMs(
    perPlatformCounts,
    midpointDelayMs,
    riskConfig.crossPlatformConcurrency,
  )

  return {
    batchId,
    createdAt: new Date().toISOString(),
    canExecute: issues.every((issue) => issue.severity !== 'error'),
    tasks,
    skipped,
    issues,
    estimatedDurationMs,
    perPlatformCounts,
  }
}
