import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AccountVault,
  JobManager,
  RiskControlStore,
  ensureStudioWorkspace,
  loadSchedulesConfig,
  saveAccountsConfig,
  writeFileAtomic,
  writeManifestAtomic,
  type BatchManifest,
} from '@wechatsync/studio-engine'
import {
  STUDIO_TOOL_DEFINITIONS,
  handleStudioToolCall,
  isStudioTool,
  type StudioToolDeps,
} from '../studio-tools'
import { dispatchToolCall } from '../index'

const EXPECTED_STUDIO_TOOLS = [
  'list_accounts',
  'check_accounts_health',
  'list_styles_and_materials',
  'plan_batch_distribution',
  'execute_batch_sync',
  'get_batch_status',
  'cancel_batch',
  'manage_schedules',
] as const

describe('MCP Studio Tools', () => {
  let tmpDir: string
  let studioHome: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wechatsync-mcp-studio-test-'))
    studioHome = path.join(tmpDir, 'studio-home')
    await ensureStudioWorkspace(studioHome)
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  async function seedBatch(batchId: string, manifest: BatchManifest, articles: Record<string, string>) {
    const batchDir = path.join(studioHome, 'batches', batchId)
    await fs.mkdir(batchDir, { recursive: true })
    for (const [relPath, content] of Object.entries(articles)) {
      await writeFileAtomic(path.join(batchDir, relPath), content)
    }
    await writeManifestAtomic(path.join(batchDir, 'manifest.json'), manifest)
  }

  it('1. Review Focus #5: executes all 8 studio tools cleanly when bridge is disconnected, while legacy sync_article fails with extension-not-connected error', async () => {
    // Verify all 8 tools are registered in STUDIO_TOOL_DEFINITIONS and recognized by isStudioTool
    const definedNames = STUDIO_TOOL_DEFINITIONS.map((t) => t.name)
    expect(definedNames).toEqual([...EXPECTED_STUDIO_TOOLS])
    for (const name of EXPECTED_STUDIO_TOOLS) {
      expect(isStudioTool(name)).toBe(true)
    }
    expect(isStudioTool('sync_article')).toBe(false)

    // Seed minimal valid workspace state so all 8 tools can execute end-to-end
    await saveAccountsConfig(studioHome, [
      {
        id: 'zhihu-main',
        platform: 'zhihu',
        displayName: 'Zhihu Main',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
      },
    ])

    await seedBatch(
      'batch-headless-1',
      {
        batchId: 'batch-headless-1',
        createdAt: '2026-11-26T00:00:00.000Z',
        style: 'default',
        articles: [
          {
            articleId: 'art-1',
            title: 'Headless Test Article',
            sourcePath: 'art-1.md',
            targetAccounts: ['zhihu-main'],
          },
        ],
        dispatches: [],
      },
      { 'art-1.md': '# Headless Test Article\n\nBody text.' },
    )

    const disconnectedBridge = {
      isConnected: vi.fn(() => false),
      request: vi.fn(async () => {
        throw new Error('bridge.request should not be called')
      }),
      uploadImageChunked: vi.fn(async () => {
        throw new Error('bridge.uploadImageChunked should not be called')
      }),
    }

    const fakeJobManager = new JobManager({
      spawnImpl: vi.fn(() => ({ pid: 54321, unref: vi.fn() })),
    })

    const deps: StudioToolDeps = {
      jobManager: fakeJobManager,
      checkAccountsHealthImpl: vi.fn(async () => [
        { accountId: 'zhihu-main', platform: 'zhihu', status: 'healthy' as const, username: 'tester' },
      ]),
      syncHostSchedulesImpl: vi.fn(async () => ({ applied: [], preview: '# preview' })),
      runScheduledJobImpl: vi.fn(async () => ({
        scheduleId: 'sched-1',
        mode: 'generate_only' as const,
        status: 'completed' as const,
        phase1Invoked: true,
        phase2Invoked: false,
        batchId: 'batch-headless-1',
        logPath: path.join(studioHome, 'logs', 'run.md'),
        healthChecks: [],
        draftUrls: [],
      })),
    }

    // Legacy sync_article MUST fail with isError=true and extension-not-connected message
    const legacyRes = await dispatchToolCall({
      name: 'sync_article',
      args: { platforms: ['zhihu'], title: 'Hi', markdown: 'Body' },
      bridge: disconnectedBridge,
      studioHome,
      studioDeps: deps,
    })
    expect(legacyRes.isError).toBe(true)
    expect(legacyRes.content[0].text).toContain('Chrome Extension 未连接')

    // All 8 studio tools MUST succeed with isError undefined/false while bridge.isConnected() === false
    const listAccRes = await dispatchToolCall({
      name: 'list_accounts',
      args: {},
      bridge: disconnectedBridge,
      studioHome,
      studioDeps: deps,
    })
    expect(listAccRes.isError).toBeFalsy()

    const healthRes = await dispatchToolCall({
      name: 'check_accounts_health',
      args: { accountIds: ['zhihu-main'] },
      bridge: disconnectedBridge,
      studioHome,
      studioDeps: deps,
    })
    expect(healthRes.isError).toBeFalsy()

    const stylesRes = await dispatchToolCall({
      name: 'list_styles_and_materials',
      args: {},
      bridge: disconnectedBridge,
      studioHome,
      studioDeps: deps,
    })
    expect(stylesRes.isError).toBeFalsy()

    const planRes = await dispatchToolCall({
      name: 'plan_batch_distribution',
      args: { batchId: 'batch-headless-1' },
      bridge: disconnectedBridge,
      studioHome,
      studioDeps: deps,
    })
    expect(planRes.isError).toBeFalsy()

    const execRes = await dispatchToolCall({
      name: 'execute_batch_sync',
      args: { batchId: 'batch-headless-1' },
      bridge: disconnectedBridge,
      studioHome,
      studioDeps: deps,
    })
    expect(execRes.isError).toBeFalsy()
    const execPayload = JSON.parse(execRes.content[0].text) as { jobId: string }
    expect(execPayload.jobId).toMatch(/^job-/)

    const statusRes = await dispatchToolCall({
      name: 'get_batch_status',
      args: { jobId: execPayload.jobId },
      bridge: disconnectedBridge,
      studioHome,
      studioDeps: deps,
    })
    expect(statusRes.isError).toBeFalsy()

    const cancelRes = await dispatchToolCall({
      name: 'cancel_batch',
      args: { jobId: execPayload.jobId },
      bridge: disconnectedBridge,
      studioHome,
      studioDeps: deps,
    })
    expect(cancelRes.isError).toBeFalsy()

    const schedRes = await dispatchToolCall({
      name: 'manage_schedules',
      args: { action: 'list' },
      bridge: disconnectedBridge,
      studioHome,
      studioDeps: deps,
    })
    expect(schedRes.isError).toBeFalsy()

    expect(disconnectedBridge.request).not.toHaveBeenCalled()
  })

  it('2. list_accounts merges RiskControlStore health status and todayCount/dailyLimit and never exposes secrets', async () => {
    await saveAccountsConfig(studioHome, [
      {
        id: 'wx-official-1',
        platform: 'weixin',
        displayName: 'WeChat Tech',
        channel: 'wechat-official-api',
        enabled: true,
        healthStatus: 'healthy',
        dailyLimit: 3,
      },
      {
        id: 'zhihu-acc-2',
        platform: 'zhihu',
        displayName: 'Zhihu Secondary',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
      },
    ])

    // Store real secrets in vault — list_accounts must NEVER read or expose them
    const vault = new AccountVault(path.join(studioHome, 'vault'), 'test-master-key-for-mcp')
    await vault.save('wx-official-1', {
      type: 'official-api',
      appId: 'wx-super-secret-appid',
      appSecret: 'wx-super-secret-value-12345',
    })
    await vault.save('zhihu-acc-2', {
      type: 'cookie',
      cookies: [{ name: 'z_c0', value: 'cookie-secret-token-xyz', domain: '.zhihu.com' }],
      userAgent: 'Mozilla/5.0',
    })

    const riskStore = new RiskControlStore(studioHome)
    await riskStore.incrementTodayCount('wx-official-1')
    await riskStore.incrementTodayCount('wx-official-1')
    await riskStore.markPaused('zhihu-acc-2', 'HTTP 429 rate limited')

    const result = (await handleStudioToolCall('list_accounts', {}, studioHome)) as {
      studioHome: string
      count: number
      accounts: Array<{
        id: string
        healthStatus: string
        effectiveHealthStatus: string
        healthReason?: string
        todayCount: number
        dailyLimit: number
      }>
    }

    expect(result.count).toBe(2)

    const wx = result.accounts.find((a) => a.id === 'wx-official-1')!
    expect(wx.effectiveHealthStatus).toBe('healthy')
    expect(wx.todayCount).toBe(2)
    expect(wx.dailyLimit).toBe(3)

    const zhihu = result.accounts.find((a) => a.id === 'zhihu-acc-2')!
    expect(zhihu.healthStatus).toBe('paused_risk_control')
    expect(zhihu.effectiveHealthStatus).toBe('paused_risk_control')
    expect(zhihu.healthReason).toContain('429')
    expect(zhihu.todayCount).toBe(0)
    expect(zhihu.dailyLimit).toBe(5) // defaultDailyLimit

    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('wx-super-secret-value-12345')
    expect(serialized).not.toContain('wx-super-secret-appid')
    expect(serialized).not.toContain('cookie-secret-token-xyz')
  })

  it('3. list_styles_and_materials discovers styles/*/SKILL.md, compatible workspace skills, materials/*, and cover pool counts', async () => {
    // Studio styles/*/SKILL.md
    await writeFileAtomic(
      path.join(studioHome, 'styles', 'tech-deep-dive', 'SKILL.md'),
      '---\nname: tech-deep-dive\ndescription: Technical deep dive essays\n---\n# Tech Deep Dive\n',
    )
    // Compatible workspace skill under .agents/skills/*/SKILL.md
    const extraWorkspace = path.join(tmpDir, 'my-workspace')
    await writeFileAtomic(
      path.join(extraWorkspace, '.agents', 'skills', 'promo-micro', 'SKILL.md'),
      '---\nname: promo-micro\ndescription: Micro scenario promo writing\n---\n# Promo Micro\n',
    )
    // Materials
    await writeFileAtomic(path.join(studioHome, 'materials', 'product-docs', 'faq.md'), '# FAQ')
    await writeFileAtomic(path.join(studioHome, 'materials', 'product-docs', 'pricing.md'), '# Pricing')
    await writeFileAtomic(path.join(studioHome, 'materials', 'glossary.md'), '# Glossary')

    // Cover pools
    await writeFileAtomic(path.join(studioHome, 'covers', 'default', 'c1.png'), 'png')
    await writeFileAtomic(path.join(studioHome, 'covers', 'default', 'c2.jpg'), 'jpg')
    await writeFileAtomic(path.join(studioHome, 'covers', 'default', 'ignore.txt'), 'not-an-image')
    await writeFileAtomic(path.join(studioHome, 'covers', 'by-account', 'wx-1', 'a1.webp'), 'webp')
    await writeFileAtomic(path.join(studioHome, 'covers', 'by-style', 'tech-deep-dive', 's1.jpeg'), 'jpeg')

    const result = (await handleStudioToolCall(
      'list_styles_and_materials',
      { workspaceDirs: [extraWorkspace] },
      studioHome,
    )) as {
      studioHome: string
      styles: Array<{ name: string; description?: string; source: string; path: string }>
      materials: Array<{ name: string; type: string; fileCount?: number }>
      covers: {
        total: number
        defaultCount: number
        byAccount: Record<string, number>
        byStyle: Record<string, number>
      }
    }

    expect(result.styles.map((s) => s.name)).toContain('tech-deep-dive')
    expect(result.styles.map((s) => s.name)).toContain('promo-micro')
    const techStyle = result.styles.find((s) => s.name === 'tech-deep-dive')!
    expect(techStyle.description).toBe('Technical deep dive essays')
    expect(techStyle.source).toBe('studio')
    const promoStyle = result.styles.find((s) => s.name === 'promo-micro')!
    expect(promoStyle.source).toBe('workspace')

    expect(result.materials.find((m) => m.name === 'product-docs')).toMatchObject({
      name: 'product-docs',
      type: 'directory',
      fileCount: 2,
    })
    expect(result.materials.find((m) => m.name === 'glossary.md')).toMatchObject({
      name: 'glossary.md',
      type: 'file',
    })

    expect(result.covers.defaultCount).toBe(2)
    expect(result.covers.byAccount).toEqual({ 'wx-1': 1 })
    expect(result.covers.byStyle).toEqual({ 'tech-deep-dive': 1 })
    expect(result.covers.total).toBe(4)
  })

  it('4. plan_batch_distribution returns dry-run plan including one-article-one-account errors and missing cover checks', async () => {
    await saveAccountsConfig(studioHome, [
      {
        id: 'wx-a',
        platform: 'weixin',
        displayName: 'WX A',
        channel: 'wechat-official-api',
        enabled: true,
        healthStatus: 'healthy',
      },
      {
        id: 'wx-b',
        platform: 'weixin',
        displayName: 'WX B',
        channel: 'wechat-official-api',
        enabled: true,
        healthStatus: 'healthy',
      },
    ])

    // Note: no cover images in covers/default -> triggers MISSING_COVER for wechat-official-api
    // And art-1 targets both wx-a and wx-b on same platform 'weixin' -> triggers DUPLICATE_ARTICLE_ON_PLATFORM
    await seedBatch(
      'batch-plan-err',
      {
        batchId: 'batch-plan-err',
        createdAt: '2026-11-26T00:00:00.000Z',
        style: 'default',
        articles: [
          {
            articleId: 'art-1',
            title: 'Duplicate Platform Test',
            sourcePath: 'art-1.md',
            targetAccounts: ['wx-a', 'wx-b'],
          },
        ],
        dispatches: [],
      },
      { 'art-1.md': '# Duplicate Platform Test\n\nContent.' },
    )

    const plan = (await handleStudioToolCall(
      'plan_batch_distribution',
      { batchId: 'batch-plan-err' },
      studioHome,
    )) as {
      batchId: string
      canExecute: boolean
      issues: Array<{ code: string; severity: string }>
    }

    expect(plan.batchId).toBe('batch-plan-err')
    expect(plan.canExecute).toBe(false)
    const codes = plan.issues.map((i) => i.code)
    expect(codes).toContain('DUPLICATE_ARTICLE_ON_PLATFORM')
    expect(codes).toContain('MISSING_COVER')
  })

  it('5. execute_batch_sync -> get_batch_status -> cancel_batch delegates cleanly to JobManager and returns jobId immediately', async () => {
    const spawnSpy = vi.fn(() => ({ pid: 98765, unref: vi.fn() }))
    const jobManager = new JobManager({ spawnImpl: spawnSpy })
    const deps: StudioToolDeps = { jobManager }

    const enqueued = (await handleStudioToolCall(
      'execute_batch_sync',
      {
        batchId: 'batch-async-1',
        routingOverrides: { 'art-1': ['zhihu-main'] },
        retryFailedOnly: true,
      },
      studioHome,
      deps,
    )) as {
      jobId: string
      batchId: string
      status: string
      pid?: number
      cancelRequested: boolean
    }

    expect(enqueued.jobId).toMatch(/^job-/)
    expect(enqueued.batchId).toBe('batch-async-1')
    expect(enqueued.status).toBe('queued')
    expect(enqueued.pid).toBe(98765)
    expect(enqueued.cancelRequested).toBe(false)
    expect(spawnSpy).toHaveBeenCalledTimes(1)

    // Query by jobId
    const statusByJob = (await handleStudioToolCall(
      'get_batch_status',
      { jobId: enqueued.jobId },
      studioHome,
      deps,
    )) as { jobId: string; status: string; cancelRequested: boolean }
    expect(statusByJob.jobId).toBe(enqueued.jobId)
    expect(statusByJob.status).toBe('queued')

    // Query by batchId
    const statusByBatch = (await handleStudioToolCall(
      'get_batch_status',
      { batchId: 'batch-async-1' },
      studioHome,
      deps,
    )) as { jobId: string }
    expect(statusByBatch.jobId).toBe(enqueued.jobId)

    // Cancel job
    const cancelled = (await handleStudioToolCall(
      'cancel_batch',
      { jobId: enqueued.jobId },
      studioHome,
      deps,
    )) as { jobId: string; cancelRequested: boolean }
    expect(cancelled.jobId).toBe(enqueued.jobId)
    expect(cancelled.cancelRequested).toBe(true)

    // Verify persisted cancelRequested flag via get_batch_status
    const afterCancel = (await handleStudioToolCall(
      'get_batch_status',
      { jobId: enqueued.jobId },
      studioHome,
      deps,
    )) as { cancelRequested: boolean }
    expect(afterCancel.cancelRequested).toBe(true)
  })

  it('6. manage_schedules supports list, upsert, pause, enable, sync, and run and persists schedules.yaml', async () => {
    const syncSpy = vi.fn(async () => ({ applied: ['daily-morning'], preview: '# crontab block' }))
    const runSpy = vi.fn(async () => ({
      scheduleId: 'daily-morning',
      mode: 'auto_draft' as const,
      status: 'completed' as const,
      phase1Invoked: true,
      phase2Invoked: true,
      batchId: 'batch-sched-1',
      logPath: path.join(studioHome, 'logs', 'schedule-daily-morning.md'),
      healthChecks: [],
      draftUrls: ['https://example.com/draft/1'],
    }))
    const deps: StudioToolDeps = {
      syncHostSchedulesImpl: syncSpy,
      runScheduledJobImpl: runSpy,
    }

    // list (initially empty)
    const initial = (await handleStudioToolCall(
      'manage_schedules',
      { action: 'list' },
      studioHome,
      deps,
    )) as { schedules: unknown[] }
    expect(initial.schedules).toEqual([])

    // upsert
    const upserted = (await handleStudioToolCall(
      'manage_schedules',
      {
        action: 'upsert',
        schedule: {
          id: 'daily-morning',
          name: 'Daily Morning Digest',
          cron: '0 8 * * *',
          accounts: ['zhihu-main'],
          style: 'tech-deep-dive',
          mode: 'auto_draft',
          jitterMinutes: 15,
          enabled: true,
        },
      },
      studioHome,
      deps,
    )) as { schedule: { id: string; enabled: boolean; cron: string } }
    expect(upserted.schedule.id).toBe('daily-morning')
    expect(upserted.schedule.enabled).toBe(true)

    // Verify persisted on disk
    let persisted = await loadSchedulesConfig(studioHome)
    expect(persisted).toHaveLength(1)
    expect(persisted[0].id).toBe('daily-morning')
    expect(persisted[0].enabled).toBe(true)

    // pause
    const paused = (await handleStudioToolCall(
      'manage_schedules',
      { action: 'pause', scheduleId: 'daily-morning' },
      studioHome,
      deps,
    )) as { schedule: { id: string; enabled: boolean } }
    expect(paused.schedule.enabled).toBe(false)
    persisted = await loadSchedulesConfig(studioHome)
    expect(persisted[0].enabled).toBe(false)

    // enable
    const enabled = (await handleStudioToolCall(
      'manage_schedules',
      { action: 'enable', scheduleId: 'daily-morning' },
      studioHome,
      deps,
    )) as { schedule: { id: string; enabled: boolean } }
    expect(enabled.schedule.enabled).toBe(true)
    persisted = await loadSchedulesConfig(studioHome)
    expect(persisted[0].enabled).toBe(true)

    // sync
    const synced = (await handleStudioToolCall(
      'manage_schedules',
      { action: 'sync', dryRun: true },
      studioHome,
      deps,
    )) as { applied: string[]; preview: string }
    expect(syncSpy).toHaveBeenCalledTimes(1)
    expect(synced.preview).toBe('# crontab block')

    // run
    const ran = (await handleStudioToolCall(
      'manage_schedules',
      { action: 'run', scheduleId: 'daily-morning', skipJitter: true },
      studioHome,
      deps,
    )) as { scheduleId: string; status: string; draftUrls: string[] }
    expect(runSpy).toHaveBeenCalledTimes(1)
    expect(ran.status).toBe('completed')
    expect(ran.draftUrls).toEqual(['https://example.com/draft/1'])
  })
})
