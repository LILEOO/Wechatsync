import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Article, AuthResult, PlatformAdapter, PublishOptions, SyncResult } from '@wechatsync/core'
import {
  ensureStudioWorkspace,
  saveAccountsConfig,
  writeFileAtomic,
  writeManifestAtomic,
  readManifest,
} from '../workspace'
import { AccountVault } from '../vault'
import type { AccountDescriptor, BatchManifest } from '../types'
import {
  classifyRiskSignal,
  RiskControlStore,
  checkAccountsHealth,
} from '../dispatch/risk-control'
import { planBatchDistribution } from '../dispatch/planner'
import { BatchDispatcher } from '../dispatch/dispatcher'

const MASTER_KEY = 'dispatch-engine-test-master-key'

function sha256(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex')
}

async function writeBatchFixture(
  studioHome: string,
  batchId: string,
  articles: Array<{ articleId: string; title: string; markdown: string; cover?: string }>,
  dispatches: BatchManifest['dispatches'] = [],
): Promise<{ batchDir: string; manifestPath: string; articlePaths: Record<string, string> }> {
  const batchDir = path.join(studioHome, 'batches', batchId)
  const articlesDir = path.join(batchDir, 'articles')
  await fs.mkdir(articlesDir, { recursive: true })

  const articlePaths: Record<string, string> = {}
  const manifestArticles: BatchManifest['articles'] = []

  for (const art of articles) {
    const relPath = `articles/${art.articleId}.md`
    const absPath = path.join(batchDir, relPath)
    await fs.writeFile(absPath, art.markdown, 'utf8')
    articlePaths[art.articleId] = absPath
    manifestArticles.push({
      articleId: art.articleId,
      title: art.title,
      sourcePath: relPath,
      ...(art.cover ? { cover: art.cover } : {}),
    })
  }

  const manifestPath = path.join(batchDir, 'manifest.json')
  const manifest: BatchManifest = {
    batchId,
    createdAt: '2026-11-26T12:00:00.000Z',
    style: 'minimal-tech',
    articles: manifestArticles,
    dispatches,
  }
  await writeManifestAtomic(manifestPath, manifest)
  return { batchDir, manifestPath, articlePaths }
}

describe('RiskControlStore, Planner & BatchDispatcher', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-dispatch-test-'))
    await ensureStudioWorkspace(tmpDir)
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('1. planBatchDistribution rejects routing same articleId to two accounts of same platform unless allowDuplicateOnSamePlatform=true; allows cross-platform', async () => {
    const accounts: AccountDescriptor[] = [
      {
        id: 'wx-1',
        platform: 'weixin',
        displayName: '公众号A',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
      },
      {
        id: 'wx-2',
        platform: 'weixin',
        displayName: '公众号B',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
      },
      {
        id: 'zhihu-1',
        platform: 'zhihu',
        displayName: '知乎号A',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
      },
    ]
    await saveAccountsConfig(tmpDir, accounts)
    await writeBatchFixture(tmpDir, 'batch-dup', [
      { articleId: 'art-1', title: 'Article One', markdown: '# Hello\n\nBody' },
    ])

    // Same article -> two weixin accounts should be rejected by default
    const rejectedPlan = await planBatchDistribution({
      studioHome: tmpDir,
      batchId: 'batch-dup',
      routingOverrides: {
        'art-1': ['wx-1', 'wx-2'],
      },
    })
    expect(rejectedPlan.canExecute).toBe(false)
    expect(
      rejectedPlan.issues.some(
        (i) => i.code === 'DUPLICATE_ARTICLE_ON_PLATFORM' && i.articleId === 'art-1' && i.platform === 'weixin',
      ),
    ).toBe(true)

    // Allowed when allowDuplicateOnSamePlatform=true
    const allowedDupPlan = await planBatchDistribution({
      studioHome: tmpDir,
      batchId: 'batch-dup',
      routingOverrides: {
        'art-1': ['wx-1', 'wx-2'],
      },
      allowDuplicateOnSamePlatform: true,
    })
    expect(allowedDupPlan.canExecute).toBe(true)
    expect(allowedDupPlan.tasks).toHaveLength(2)

    // Allowed across different platforms ('weixin' + 'zhihu')
    const crossPlatformPlan = await planBatchDistribution({
      studioHome: tmpDir,
      batchId: 'batch-dup',
      routingOverrides: {
        'art-1': ['wx-1', 'zhihu-1'],
      },
    })
    expect(crossPlatformPlan.canExecute).toBe(true)
    expect(crossPlatformPlan.tasks).toHaveLength(2)
    expect(crossPlatformPlan.perPlatformCounts).toEqual({ weixin: 1, zhihu: 1 })
  })

  it('2. planBatchDistribution blocks when wechat-official-api target has no cover and pool is empty, and flags dailyLimit / paused_risk_control', async () => {
    const accounts: AccountDescriptor[] = [
      {
        id: 'wx-api-1',
        platform: 'weixin',
        displayName: 'API主号',
        channel: 'wechat-official-api',
        enabled: true,
        healthStatus: 'healthy',
        dailyLimit: 2,
      },
      {
        id: 'zhihu-paused',
        platform: 'zhihu',
        displayName: '知乎风控号',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
      },
      {
        id: 'juejin-capped',
        platform: 'juejin',
        displayName: '掘金限额号',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
        dailyLimit: 1,
      },
    ]
    await saveAccountsConfig(tmpDir, accounts)

    const riskStore = new RiskControlStore(tmpDir)
    await riskStore.markPaused('zhihu-paused', 'HTTP 403 captcha')
    await riskStore.incrementTodayCount('juejin-capped')

    await writeBatchFixture(tmpDir, 'batch-guards', [
      { articleId: 'art-1', title: 'Guarded Article', markdown: '# Guarded\n\nContent' },
    ])

    const plan = await planBatchDistribution({
      studioHome: tmpDir,
      batchId: 'batch-guards',
      routingOverrides: {
        'art-1': ['wx-api-1', 'zhihu-paused', 'juejin-capped'],
      },
    })

    expect(plan.canExecute).toBe(false)
    expect(plan.issues.some((i) => i.code === 'MISSING_COVER' && i.accountId === 'wx-api-1')).toBe(true)
    expect(
      plan.issues.some((i) => i.code === 'ACCOUNT_PAUSED_RISK_CONTROL' && i.accountId === 'zhihu-paused'),
    ).toBe(true)
    expect(
      plan.issues.some((i) => i.code === 'DAILY_LIMIT_EXCEEDED' && i.accountId === 'juejin-capped'),
    ).toBe(true)
  })

  it('3. Review Focus #4: partial batch retry skips synced with matching contentHash, re-runs failed items, AND re-runs edited synced articles (changed contentHash)', async () => {
    const accounts: AccountDescriptor[] = [
      {
        id: 'zhihu-1',
        platform: 'zhihu',
        displayName: '知乎号',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
      },
      {
        id: 'juejin-1',
        platform: 'juejin',
        displayName: '掘金号',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
      },
    ]
    await saveAccountsConfig(tmpDir, accounts)

    const art1Content = '# Article 1\n\nUnchanged content'
    const art2ContentOriginal = '# Article 2\n\nOriginal content'
    const art3Content = '# Article 3\n\nFailed previously'

    const { articlePaths } = await writeBatchFixture(
      tmpDir,
      'batch-retry',
      [
        { articleId: 'art-1', title: 'Art 1', markdown: art1Content },
        { articleId: 'art-2', title: 'Art 2', markdown: art2ContentOriginal },
        { articleId: 'art-3', title: 'Art 3', markdown: art3Content },
      ],
      [
        {
          dispatchId: 'd-1',
          articleId: 'art-1',
          accountId: 'zhihu-1',
          platform: 'zhihu',
          status: 'synced',
          attempts: 1,
          contentHash: sha256(art1Content),
        },
        {
          dispatchId: 'd-2',
          articleId: 'art-2',
          accountId: 'zhihu-1',
          platform: 'zhihu',
          status: 'synced',
          attempts: 1,
          contentHash: sha256(art2ContentOriginal),
        },
        {
          dispatchId: 'd-3',
          articleId: 'art-3',
          accountId: 'juejin-1',
          platform: 'juejin',
          status: 'failed',
          attempts: 1,
          contentHash: sha256(art3Content),
          error: 'network timeout',
        },
      ],
    )

    // Edit art-2 on disk so its contentHash changes
    const art2Edited = '# Article 2\n\nEdited content v2!'
    await fs.writeFile(articlePaths['art-2'], art2Edited, 'utf8')

    const plan = await planBatchDistribution({
      studioHome: tmpDir,
      batchId: 'batch-retry',
      retryFailedOnly: true,
    })

    expect(plan.canExecute).toBe(true)
    // art-1 + zhihu-1 should be skipped
    expect(plan.skipped).toHaveLength(1)
    expect(plan.skipped[0]).toMatchObject({
      articleId: 'art-1',
      accountId: 'zhihu-1',
      reason: 'already_synced',
    })

    // art-2 (edited) + art-3 (failed) should both be scheduled
    const taskKeys = plan.tasks.map((t) => `${t.articleId}:${t.accountId}`).sort()
    expect(taskKeys).toEqual(['art-2:zhihu-1', 'art-3:juejin-1'])
    const art2Task = plan.tasks.find((t) => t.articleId === 'art-2')
    expect(art2Task?.contentHash).toBe(sha256(art2Edited))
  })

  it('4. same-platform dispatches run strictly serially with injected sleepImpl receiving delays within [minDelayMs, maxDelayMs]', async () => {
    const accounts: AccountDescriptor[] = [
      {
        id: 'zhihu-a',
        platform: 'zhihu',
        displayName: '知乎A',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
        footerMarkdown: '---\n知乎A专属尾注',
      },
      {
        id: 'zhihu-b',
        platform: 'zhihu',
        displayName: '知乎B',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
      },
    ]
    await saveAccountsConfig(tmpDir, accounts)
    await writeFileAtomic(
      path.join(tmpDir, 'config', 'risk-control.yaml'),
      'minDelayMs: 1000\nmaxDelayMs: 5000\nsamePlatformConcurrency: 1\ncrossPlatformConcurrency: 3\n',
    )

    const vault = new AccountVault(path.join(tmpDir, 'vault'), MASTER_KEY)
    await vault.save('zhihu-a', {
      type: 'cookie',
      cookies: [{ name: 'z_c0', value: 'a', domain: '.zhihu.com' }],
      userAgent: 'UA-A',
    })
    await vault.save('zhihu-b', {
      type: 'cookie',
      cookies: [{ name: 'z_c0', value: 'b', domain: '.zhihu.com' }],
      userAgent: 'UA-B',
    })

    await writeBatchFixture(tmpDir, 'batch-serial', [
      { articleId: 'art-1', title: 'A1', markdown: '# A1' },
      { articleId: 'art-2', title: 'A2', markdown: '# A2' },
      { articleId: 'art-3', title: 'A3', markdown: '# A3' },
    ])

    const plan = await planBatchDistribution({
      studioHome: tmpDir,
      batchId: 'batch-serial',
      routingOverrides: {
        'art-1': ['zhihu-a'],
        'art-2': ['zhihu-b'],
        'art-3': ['zhihu-a'],
      },
    })
    expect(plan.canExecute).toBe(true)

    let activeCount = 0
    let maxConcurrent = 0
    const receivedMarkdowns: string[] = []
    const sleepDelays: number[] = []

    const dispatcher = new BatchDispatcher({
      vaultMasterKey: MASTER_KEY,
      createAdapterImpl: async (platform) =>
        ({
          meta: { id: platform, name: platform, icon: '', homepage: '', capabilities: ['draft'] },
          init: async () => undefined,
          checkAuth: async (): Promise<AuthResult> => ({ isAuthenticated: true }),
          publish: async (article: Article, _opts?: PublishOptions): Promise<SyncResult> => {
            activeCount++
            maxConcurrent = Math.max(maxConcurrent, activeCount)
            receivedMarkdowns.push(article.markdown)
            await new Promise((r) => setTimeout(r, 10))
            activeCount--
            return {
              platform,
              success: true,
              postId: `post-${article.title}`,
              draftOnly: true,
              timestamp: Date.now(),
            }
          },
        }) as PlatformAdapter,
    })

    const summary = await dispatcher.execute({
      studioHome: tmpDir,
      batchId: 'batch-serial',
      plan,
      sleepImpl: async (ms) => {
        sleepDelays.push(ms)
      },
      rngImpl: () => 0.5,
    })

    expect(summary.synced).toBe(3)
    expect(summary.failed).toBe(0)
    expect(maxConcurrent).toBe(1)
    expect(sleepDelays).toHaveLength(2)
    for (const delay of sleepDelays) {
      expect(delay).toBeGreaterThanOrEqual(1000)
      expect(delay).toBeLessThanOrEqual(5000)
    }
    // Verify footerMarkdown was appended for zhihu-a
    expect(receivedMarkdowns[0]).toContain('知乎A专属尾注')
  })

  it('5. Circuit breaker: acct-1 failing with HTTP 403/captcha immediately pauses with zero retries, skips remaining entries, while healthy acct-2 completes', async () => {
    const accounts: AccountDescriptor[] = [
      {
        id: 'acct-1',
        platform: 'zhihu',
        displayName: '风控号',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
      },
      {
        id: 'acct-2',
        platform: 'zhihu',
        displayName: '健康号',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
      },
    ]
    await saveAccountsConfig(tmpDir, accounts)
    await writeFileAtomic(
      path.join(tmpDir, 'config', 'risk-control.yaml'),
      'minDelayMs: 0\nmaxDelayMs: 0\nmaxRetries: 3\n',
    )

    const vault = new AccountVault(path.join(tmpDir, 'vault'), MASTER_KEY)
    await vault.save('acct-1', {
      type: 'cookie',
      cookies: [{ name: 'z_c0', value: '1', domain: '.zhihu.com' }],
      userAgent: 'UA-1',
    })
    await vault.save('acct-2', {
      type: 'cookie',
      cookies: [{ name: 'z_c0', value: '2', domain: '.zhihu.com' }],
      userAgent: 'UA-2',
    })

    const { manifestPath } = await writeBatchFixture(tmpDir, 'batch-breaker', [
      { articleId: 'art-1', title: 'Art 1', markdown: '# 1' },
      { articleId: 'art-2', title: 'Art 2', markdown: '# 2' },
      { articleId: 'art-3', title: 'Art 3', markdown: '# 3' },
    ])

    const plan = await planBatchDistribution({
      studioHome: tmpDir,
      batchId: 'batch-breaker',
      routingOverrides: {
        'art-1': ['acct-1'],
        'art-2': ['acct-1'],
        'art-3': ['acct-2'],
      },
    })

    let acct1Calls = 0
    let acct2Calls = 0

    const dispatcher = new BatchDispatcher({
      vaultMasterKey: MASTER_KEY,
      createAdapterImpl: async (platform, runtime) =>
        ({
          meta: { id: platform, name: platform, icon: '', homepage: '', capabilities: ['draft'] },
          init: async () => undefined,
          checkAuth: async () => ({ isAuthenticated: true }),
          publish: async (): Promise<SyncResult> => {
            if (runtime.accountId === 'acct-1') {
              acct1Calls++
              return {
                platform,
                success: false,
                error: 'HTTP 403 Forbidden: 触发人机验证 (captcha required)',
                timestamp: Date.now(),
              }
            }
            acct2Calls++
            return {
              platform,
              success: true,
              postId: 'ok-post-2',
              draftOnly: true,
              timestamp: Date.now(),
            }
          },
        }) as PlatformAdapter,
    })

    const summary = await dispatcher.execute({
      studioHome: tmpDir,
      batchId: 'batch-breaker',
      plan,
      sleepImpl: async () => undefined,
    })

    // Zero retries on risk-control signal
    expect(acct1Calls).toBe(1)
    expect(acct2Calls).toBe(1)
    expect(summary.failed).toBe(1)
    expect(summary.skippedRiskControl).toBe(1)
    expect(summary.synced).toBe(1)
    expect(summary.pausedAccounts).toContain('acct-1')

    const riskStore = new RiskControlStore(tmpDir)
    const acct1State = await riskStore.getAccountState('acct-1')
    expect(acct1State.status).toBe('paused_risk_control')

    const manifest = await readManifest(manifestPath)
    const d1 = manifest.dispatches.find((d) => d.articleId === 'art-1' && d.accountId === 'acct-1')
    const d2 = manifest.dispatches.find((d) => d.articleId === 'art-2' && d.accountId === 'acct-1')
    const d3 = manifest.dispatches.find((d) => d.articleId === 'art-3' && d.accountId === 'acct-2')
    expect(d1?.status).toBe('failed')
    expect(d1?.attempts).toBe(1)
    expect(d2?.status).toBe('skipped_risk_control')
    expect(d3?.status).toBe('synced')
  })

  it('6. Review Focus #2: acquireAccountLock reclaims a stale lock file whose recorded PID is dead (999999), while rejecting on an active lock held by current process', async () => {
    const riskStore = new RiskControlStore(tmpDir)
    const lockPath = path.join(tmpDir, 'state', 'locks', 'acct-lock-test.lock')

    // Write stale lock with dead PID 999999
    await fs.writeFile(
      lockPath,
      JSON.stringify({ pid: 999999, createdAt: '2026-01-01T00:00:00.000Z' }),
      'utf8',
    )

    // Should reclaim stale lock cleanly
    const release = await riskStore.acquireAccountLock('acct-lock-test')
    const lockContent = JSON.parse(await fs.readFile(lockPath, 'utf8')) as { pid: number }
    expect(lockContent.pid).toBe(process.pid)

    // While held by current process (alive PID), acquiring again should reject
    await expect(
      riskStore.acquireAccountLock('acct-lock-test', { timeoutMs: 80, pollIntervalMs: 20 }),
    ).rejects.toThrow(/lock/i)

    // Release and verify lock file removed and re-acquirable
    await release()
    await expect(fs.stat(lockPath)).rejects.toThrow()

    const release2 = await riskStore.acquireAccountLock('acct-lock-test')
    await release2()
  })

  it('7. shouldCancel returning true stops further dispatches cleanly while preserving already-synced entries in manifest.json', async () => {
    const accounts: AccountDescriptor[] = [
      {
        id: 'zhihu-cancel',
        platform: 'zhihu',
        displayName: '知乎取消测试号',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
      },
    ]
    await saveAccountsConfig(tmpDir, accounts)
    await writeFileAtomic(
      path.join(tmpDir, 'config', 'risk-control.yaml'),
      'minDelayMs: 0\nmaxDelayMs: 0\n',
    )

    const vault = new AccountVault(path.join(tmpDir, 'vault'), MASTER_KEY)
    await vault.save('zhihu-cancel', {
      type: 'cookie',
      cookies: [{ name: 'z_c0', value: 'c', domain: '.zhihu.com' }],
      userAgent: 'UA-Cancel',
    })

    const { manifestPath } = await writeBatchFixture(tmpDir, 'batch-cancel', [
      { articleId: 'art-1', title: 'Art 1', markdown: '# 1' },
      { articleId: 'art-2', title: 'Art 2', markdown: '# 2' },
      { articleId: 'art-3', title: 'Art 3', markdown: '# 3' },
    ])

    const plan = await planBatchDistribution({
      studioHome: tmpDir,
      batchId: 'batch-cancel',
      routingOverrides: {
        'art-1': ['zhihu-cancel'],
        'art-2': ['zhihu-cancel'],
        'art-3': ['zhihu-cancel'],
      },
    })

    let publishCount = 0
    const dispatcher = new BatchDispatcher({
      vaultMasterKey: MASTER_KEY,
      createAdapterImpl: async (platform) =>
        ({
          meta: { id: platform, name: platform, icon: '', homepage: '', capabilities: ['draft'] },
          init: async () => undefined,
          checkAuth: async () => ({ isAuthenticated: true }),
          publish: async (article: Article): Promise<SyncResult> => {
            publishCount++
            return {
              platform,
              success: true,
              postId: `p-${article.title}`,
              draftOnly: true,
              timestamp: Date.now(),
            }
          },
        }) as PlatformAdapter,
    })

    const summary = await dispatcher.execute({
      studioHome: tmpDir,
      batchId: 'batch-cancel',
      plan,
      shouldCancel: async () => publishCount >= 1,
      sleepImpl: async () => undefined,
    })

    expect(publishCount).toBe(1)
    expect(summary.synced).toBe(1)
    expect(summary.cancelled).toBe(2)

    const manifest = await readManifest(manifestPath)
    const d1 = manifest.dispatches.find((d) => d.articleId === 'art-1')
    const d2 = manifest.dispatches.find((d) => d.articleId === 'art-2')
    const d3 = manifest.dispatches.find((d) => d.articleId === 'art-3')
    expect(d1?.status).toBe('synced')
    expect(d1?.postId).toBe('p-Art 1')
    expect(d2?.status).toBe('cancelled')
    expect(d3?.status).toBe('cancelled')
  })

  it('8. classifyRiskSignal and checkAccountsHealth handle risk signals, cookie expiry <24h, wechat-official-api, and paused_risk_control', async () => {
    expect(classifyRiskSignal(new Error('触发滑块验证'), 403)).toMatchObject({
      isRiskControl: true,
    })
    expect(classifyRiskSignal(new Error('Too Many Requests'), 429)).toMatchObject({
      isRiskControl: true,
    })
    expect(classifyRiskSignal(new Error('Unauthorized'), 401)).toMatchObject({
      isAuthExpired: true,
    })
    expect(classifyRiskSignal(new Error('temporary ECONNRESET'))).toMatchObject({
      isRiskControl: false,
      isAuthExpired: false,
    })

    const accounts: AccountDescriptor[] = [
      {
        id: 'wx-official',
        platform: 'weixin',
        displayName: '官方API号',
        channel: 'wechat-official-api',
        enabled: true,
        healthStatus: 'healthy',
      },
      {
        id: 'zhihu-expiring',
        platform: 'zhihu',
        displayName: '即将过期知乎号',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
      },
      {
        id: 'juejin-paused',
        platform: 'juejin',
        displayName: '已暂停掘金号',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
      },
    ]
    await saveAccountsConfig(tmpDir, accounts)

    const nowMs = Date.now()
    const in12HoursSec = Math.floor((nowMs + 12 * 60 * 60 * 1000) / 1000)

    const vault = new AccountVault(path.join(tmpDir, 'vault'), MASTER_KEY)
    await vault.save('wx-official', {
      type: 'official-api',
      appId: 'wx-test-id',
      appSecret: 'wx-test-secret',
    })
    await vault.save('zhihu-expiring', {
      type: 'cookie',
      cookies: [
        { name: 'z_c0', value: 'valid', domain: '.zhihu.com', expirationDate: in12HoursSec },
      ],
      userAgent: 'UA-Health',
    })

    const riskStore = new RiskControlStore(tmpDir)
    await riskStore.markPaused('juejin-paused', '风控触发')

    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/cgi-bin/token')) {
        return new Response(JSON.stringify({ access_token: 'tok-123', expires_in: 7200 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.includes('zhihu.com')) {
        return new Response(JSON.stringify({ id: 'u1', name: 'ZhihuUser' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch

    const results = await checkAccountsHealth(tmpDir, undefined, {
      vaultMasterKey: MASTER_KEY,
      fetchImpl: mockFetch,
      nowMs,
    })

    const wxRes = results.find((r) => r.accountId === 'wx-official')
    const zhihuRes = results.find((r) => r.accountId === 'zhihu-expiring')
    const juejinRes = results.find((r) => r.accountId === 'juejin-paused')

    expect(wxRes).toMatchObject({ status: 'healthy', username: '官方API号' })
    expect(zhihuRes).toMatchObject({ status: 'expiring_soon' })
    expect(juejinRes).toMatchObject({ status: 'paused_risk_control' })
  })

  it('9. expired (401) account skips remaining tasks in the same batch while healthy accounts still complete', async () => {
    const accounts: AccountDescriptor[] = [
      {
        id: 'acct-exp',
        platform: 'zhihu',
        displayName: '过期号',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
      },
      {
        id: 'acct-ok',
        platform: 'zhihu',
        displayName: '正常号',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
      },
    ]
    await saveAccountsConfig(tmpDir, accounts)
    await writeFileAtomic(
      path.join(tmpDir, 'config', 'risk-control.yaml'),
      'minDelayMs: 0\nmaxDelayMs: 0\nmaxRetries: 2\n',
    )

    const vault = new AccountVault(path.join(tmpDir, 'vault'), MASTER_KEY)
    await vault.save('acct-exp', {
      type: 'cookie',
      cookies: [{ name: 'z_c0', value: 'old', domain: '.zhihu.com' }],
      userAgent: 'UA-Exp',
    })
    await vault.save('acct-ok', {
      type: 'cookie',
      cookies: [{ name: 'z_c0', value: 'ok', domain: '.zhihu.com' }],
      userAgent: 'UA-Ok',
    })

    const { manifestPath } = await writeBatchFixture(tmpDir, 'batch-expired', [
      { articleId: 'art-1', title: 'Art 1', markdown: '# 1' },
      { articleId: 'art-2', title: 'Art 2', markdown: '# 2' },
      { articleId: 'art-3', title: 'Art 3', markdown: '# 3' },
    ])

    const plan = await planBatchDistribution({
      studioHome: tmpDir,
      batchId: 'batch-expired',
      routingOverrides: {
        'art-1': ['acct-exp'],
        'art-2': ['acct-exp'],
        'art-3': ['acct-ok'],
      },
    })

    let expCalls = 0
    let okCalls = 0
    const dispatcher = new BatchDispatcher({
      vaultMasterKey: MASTER_KEY,
      createAdapterImpl: async (platform, runtime) =>
        ({
          meta: { id: platform, name: platform, icon: '', homepage: '', capabilities: ['draft'] },
          init: async () => undefined,
          checkAuth: async () => ({ isAuthenticated: true }),
          publish: async (): Promise<SyncResult> => {
            if (runtime.accountId === 'acct-exp') {
              expCalls++
              return {
                platform,
                success: false,
                error: 'Request failed with status code 401',
                timestamp: Date.now(),
              }
            }
            okCalls++
            return {
              platform,
              success: true,
              postId: 'ok-3',
              draftOnly: true,
              timestamp: Date.now(),
            }
          },
        }) as PlatformAdapter,
    })

    const summary = await dispatcher.execute({
      studioHome: tmpDir,
      batchId: 'batch-expired',
      plan,
      sleepImpl: async () => undefined,
    })

    expect(expCalls).toBe(1)
    expect(okCalls).toBe(1)
    expect(summary.failed).toBe(1)
    expect(summary.skipped).toBe(1)
    expect(summary.synced).toBe(1)

    const riskStore = new RiskControlStore(tmpDir)
    expect((await riskStore.getAccountState('acct-exp')).status).toBe('expired')

    const manifest = await readManifest(manifestPath)
    const d1 = manifest.dispatches.find((d) => d.articleId === 'art-1')
    const d2 = manifest.dispatches.find((d) => d.articleId === 'art-2')
    const d3 = manifest.dispatches.find((d) => d.articleId === 'art-3')
    expect(d1?.status).toBe('failed')
    expect(d1?.attempts).toBe(1)
    expect(d2?.status).toBe('skipped')
    expect(d3?.status).toBe('synced')
  })

  it('10. classifyRiskSignal recognizes status 429, status code 403/401, 429 Too Many Requests, and rate limit strings without explicit httpStatus', () => {
    expect(classifyRiskSignal(new Error('Upstream returned status 429')).isRiskControl).toBe(true)
    expect(classifyRiskSignal(new Error('Request failed with status code 403')).isRiskControl).toBe(true)
    expect(classifyRiskSignal(new Error('429 Too Many Requests')).isRiskControl).toBe(true)
    expect(classifyRiskSignal(new Error('API rate limit exceeded')).isRiskControl).toBe(true)
    expect(classifyRiskSignal(new Error('too many requests, slow down')).isRiskControl).toBe(true)
    expect(classifyRiskSignal(new Error('Request failed with status code 401'))).toMatchObject({
      isAuthExpired: true,
      isRiskControl: false,
    })
  })

  it('11. acquireAccountLock protects fresh 0-byte lock file within grace window (TOCTOU guard) and reclaims old corrupted lock file', async () => {
    const riskStore = new RiskControlStore(tmpDir)
    const lockPath = path.join(tmpDir, 'state', 'locks', 'acct-toctou.lock')

    // Simulate a concurrent creator that just opened the lock file (0 bytes, fresh mtime)
    await fs.writeFile(lockPath, '', 'utf8')

    // Within grace window (default 2000ms), acquireAccountLock must NOT unlink/steal it
    await expect(
      riskStore.acquireAccountLock('acct-toctou', {
        timeoutMs: 60,
        pollIntervalMs: 15,
        corruptLockGraceMs: 2000,
      }),
    ).rejects.toThrow(/lock/i)

    // File must still exist (not stolen)
    await expect(fs.stat(lockPath)).resolves.toBeDefined()

    // Backdate mtime beyond grace window -> now treated as truly corrupted/abandoned and reclaimed
    const oldTime = new Date(Date.now() - 5000)
    await fs.utimes(lockPath, oldTime, oldTime)

    const release = await riskStore.acquireAccountLock('acct-toctou', {
      corruptLockGraceMs: 2000,
    })
    const lockData = JSON.parse(await fs.readFile(lockPath, 'utf8')) as { pid: number }
    expect(lockData.pid).toBe(process.pid)
    await release()
  })

  it('12. node-cookie channel strips YAML front matter, converts local relative images to data URIs, and populates article.html', async () => {
    const accounts: AccountDescriptor[] = [
      {
        id: 'zhihu-html',
        platform: 'zhihu',
        displayName: '知乎图文号',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
        footerMarkdown: '---\n尾注内容',
      },
    ]
    await saveAccountsConfig(tmpDir, accounts)
    await writeFileAtomic(
      path.join(tmpDir, 'config', 'risk-control.yaml'),
      'minDelayMs: 0\nmaxDelayMs: 0\n',
    )

    const vault = new AccountVault(path.join(tmpDir, 'vault'), MASTER_KEY)
    await vault.save('zhihu-html', {
      type: 'cookie',
      cookies: [{ name: 'z_c0', value: 'valid', domain: '.zhihu.com' }],
      userAgent: 'UA-Html',
    })

    const markdownWithFrontmatterAndImg = [
      '---',
      'title: Frontmatter Title',
      'tags: [ai, studio]',
      '---',
      '# Real Heading',
      '',
      '![Diagram](./images/diagram.png)',
      '',
      'Body paragraph.',
    ].join('\n')

    const { batchDir } = await writeBatchFixture(tmpDir, 'batch-html', [
      { articleId: 'art-1', title: 'HTML Test', markdown: markdownWithFrontmatterAndImg },
    ])

    const imgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const imgPath = path.join(batchDir, 'articles', 'images', 'diagram.png')
    await fs.mkdir(path.dirname(imgPath), { recursive: true })
    await fs.writeFile(imgPath, imgBytes)

    const plan = await planBatchDistribution({
      studioHome: tmpDir,
      batchId: 'batch-html',
      routingOverrides: { 'art-1': ['zhihu-html'] },
    })

    let capturedArticle: Article | undefined
    const dispatcher = new BatchDispatcher({
      vaultMasterKey: MASTER_KEY,
      createAdapterImpl: async (platform) =>
        ({
          meta: { id: platform, name: platform, icon: '', homepage: '', capabilities: ['draft'] },
          init: async () => undefined,
          checkAuth: async () => ({ isAuthenticated: true }),
          publish: async (article: Article): Promise<SyncResult> => {
            capturedArticle = article
            return {
              platform,
              success: true,
              postId: 'html-post-1',
              draftOnly: true,
              timestamp: Date.now(),
            }
          },
        }) as PlatformAdapter,
    })

    const summary = await dispatcher.execute({
      studioHome: tmpDir,
      batchId: 'batch-html',
      plan,
      sleepImpl: async () => undefined,
    })

    expect(summary.synced).toBe(1)
    expect(capturedArticle).toBeDefined()
    const expectedDataUri = `data:image/png;base64,${imgBytes.toString('base64')}`
    expect(capturedArticle!.markdown).not.toContain('Frontmatter Title')
    expect(capturedArticle!.markdown).toContain(expectedDataUri)
    expect(capturedArticle!.markdown).toContain('尾注内容')
    expect(capturedArticle!.html).toBeTruthy()
    expect(capturedArticle!.html).not.toContain('Frontmatter Title')
    expect(capturedArticle!.html).toContain('<h1>Real Heading</h1>')
    expect(capturedArticle!.html).toContain(`src="${expectedDataUri}"`)
    expect(capturedArticle!.html).toContain('尾注内容')
  })

  it('13. node-cookie adapter throwing SyntaxError after NodeRuntime observes HTTP 403 immediately trips paused_risk_control with 0 retries', async () => {
    const accounts: AccountDescriptor[] = [
      {
        id: 'zhihu-403-html',
        platform: 'zhihu',
        displayName: '知乎HTML拦截号',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
      },
    ]
    await saveAccountsConfig(tmpDir, accounts)
    await writeFileAtomic(
      path.join(tmpDir, 'config', 'risk-control.yaml'),
      'minDelayMs: 0\nmaxDelayMs: 0\nmaxRetries: 3\n',
    )

    const vault = new AccountVault(path.join(tmpDir, 'vault'), MASTER_KEY)
    await vault.save('zhihu-403-html', {
      type: 'cookie',
      cookies: [{ name: 'z_c0', value: 'blocked', domain: '.zhihu.com' }],
      userAgent: 'UA-403',
    })

    await writeBatchFixture(tmpDir, 'batch-403-syntax', [
      { articleId: 'art-1', title: 'Art 1', markdown: '# Blocked' },
    ])

    const plan = await planBatchDistribution({
      studioHome: tmpDir,
      batchId: 'batch-403-syntax',
      routingOverrides: { 'art-1': ['zhihu-403-html'] },
    })

    let publishAttempts = 0
    const mockFetch = vi.fn(async () => {
      return new Response('<html><body>Access Denied</body></html>', {
        status: 403,
        headers: { 'Content-Type': 'text/html' },
      })
    }) as unknown as typeof fetch

    const dispatcher = new BatchDispatcher({
      vaultMasterKey: MASTER_KEY,
      fetchImpl: mockFetch,
      createAdapterImpl: async (platform, runtime) =>
        ({
          meta: { id: platform, name: platform, icon: '', homepage: '', capabilities: ['draft'] },
          init: async () => undefined,
          checkAuth: async () => ({ isAuthenticated: true }),
          publish: async (): Promise<SyncResult> => {
            publishAttempts++
            const res = await runtime.fetch('https://zhuanlan.zhihu.com/api/articles/drafts', {
              method: 'POST',
            })
            // Adapter blindly parses HTML 403 response as JSON -> SyntaxError
            await res.json()
            return {
              platform,
              success: true,
              timestamp: Date.now(),
            }
          },
        }) as PlatformAdapter,
    })

    const summary = await dispatcher.execute({
      studioHome: tmpDir,
      batchId: 'batch-403-syntax',
      plan,
      sleepImpl: async () => undefined,
    })

    expect(publishAttempts).toBe(1)
    expect(summary.failed).toBe(1)
    expect(summary.pausedAccounts).toContain('zhihu-403-html')

    const riskStore = new RiskControlStore(tmpDir)
    const state = await riskStore.getAccountState('zhihu-403-html')
    expect(state.status).toBe('paused_risk_control')
    expect(state.reason).toContain('403')
  })

  it('14. checkAccountsHealth clears stale expired state when credentials recover and rejects unsafe batchId traversal', async () => {
    const accounts: AccountDescriptor[] = [
      {
        id: 'wx-recover',
        platform: 'weixin',
        displayName: '恢复号',
        channel: 'wechat-official-api',
        enabled: true,
        healthStatus: 'healthy',
      },
    ]
    await saveAccountsConfig(tmpDir, accounts)

    const vault = new AccountVault(path.join(tmpDir, 'vault'), MASTER_KEY)
    await vault.save('wx-recover', {
      type: 'official-api',
      appId: 'wx-id',
      appSecret: 'wx-secret',
    })

    const riskStore = new RiskControlStore(tmpDir)
    await riskStore.markExpired('wx-recover', 'Old expired token')
    expect((await riskStore.getAccountState('wx-recover')).status).toBe('expired')

    const mockFetch = vi.fn(async () => {
      return new Response(JSON.stringify({ access_token: 'fresh-token', expires_in: 7200 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as unknown as typeof fetch

    const results = await checkAccountsHealth(tmpDir, ['wx-recover'], {
      vaultMasterKey: MASTER_KEY,
      fetchImpl: mockFetch,
    })
    expect(results[0]?.status).toBe('healthy')
    expect((await riskStore.getAccountState('wx-recover')).status).toBe('healthy')

    // Path traversal batchId must be rejected by planner
    await expect(
      planBatchDistribution({ studioHome: tmpDir, batchId: '../escape' }),
    ).rejects.toThrow(/Invalid batchId/)
    await expect(
      planBatchDistribution({ studioHome: tmpDir, batchId: '..' }),
    ).rejects.toThrow(/Invalid batchId/)
  })
})
