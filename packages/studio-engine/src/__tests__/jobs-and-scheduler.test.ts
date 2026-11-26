import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  ensureStudioWorkspace,
  saveAccountsConfig,
  saveSchedulesConfig,
  writeManifestAtomic,
  readManifest,
} from '../workspace'
import { AccountVault } from '../vault'
import { RiskControlStore } from '../dispatch/risk-control'
import { BatchDispatcher } from '../dispatch/dispatcher'
import { JobManager } from '../jobs/job-manager'
import { runWorkerJob } from '../jobs/worker-entry'
import { runScheduledJob } from '../scheduler/runner'
import {
  renderLaunchdPlist,
  renderCrontabBlock,
  mergeCrontabContent,
  syncHostSchedules,
} from '../scheduler/host-sync'
import type { AccountDescriptor, BatchManifest, ScheduleConfig } from '../types'

describe('JobManager & Two-Phase Scheduler', () => {
  let tmpDir: string
  const vaultKey = 'test-vault-master-key-task5'

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-jobs-sched-'))
    await ensureStudioWorkspace(tmpDir)
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('1. enqueueBatchJob writes state/jobs/<jobId>.json with status=queued and returns immediately; getJobStatus retrieves by jobId or batchId; cancelJob sets cancelRequested=true', async () => {
    const unrefSpy = vi.fn()
    const spawnSpy = vi.fn(() => ({
      pid: 42424,
      unref: unrefSpy,
    }))

    const manager = new JobManager({
      spawnImpl: spawnSpy as any,
      workerEntryPath: '/fake/dist/worker-entry.js',
    })

    const job = await manager.enqueueBatchJob({
      studioHome: tmpDir,
      batchId: 'batch-2026-001',
    })

    expect(job.status).toBe('queued')
    expect(job.batchId).toBe('batch-2026-001')
    expect(job.cancelRequested).toBe(false)
    expect(job.pid).toBe(42424)
    expect(spawnSpy).toHaveBeenCalledTimes(1)
    expect(spawnSpy).toHaveBeenCalledWith(
      process.execPath,
      ['/fake/dist/worker-entry.js', '--studio-home', path.resolve(tmpDir), '--job-id', job.jobId],
      expect.objectContaining({
        detached: true,
        stdio: 'ignore',
      }),
    )
    expect(unrefSpy).toHaveBeenCalledTimes(1)

    const jobFilePath = path.join(tmpDir, 'state', 'jobs', `${job.jobId}.json`)
    const persisted = JSON.parse(await fs.readFile(jobFilePath, 'utf8'))
    expect(persisted.jobId).toBe(job.jobId)
    expect(persisted.status).toBe('queued')

    const byJobId = await manager.getJobStatus(tmpDir, job.jobId)
    expect(byJobId?.jobId).toBe(job.jobId)
    expect(byJobId?.batchId).toBe('batch-2026-001')

    const byBatchId = await manager.getJobStatus(tmpDir, 'batch-2026-001')
    expect(byBatchId?.jobId).toBe(job.jobId)

    const missing = await manager.getJobStatus(tmpDir, 'does-not-exist')
    expect(missing).toBeNull()

    const cancelled = await manager.cancelJob(tmpDir, job.jobId)
    expect(cancelled.cancelRequested).toBe(true)

    const sentinelPath = path.join(tmpDir, 'state', 'jobs', `${job.jobId}.cancel`)
    await expect(fs.stat(sentinelPath)).resolves.toBeDefined()

    const reRead = await manager.getJobStatus(tmpDir, job.jobId)
    expect(reRead?.cancelRequested).toBe(true)

    await expect(
      manager.enqueueBatchJob({ studioHome: tmpDir, batchId: '../unsafe' }),
    ).rejects.toThrow(/Invalid batchId/)
  })

  it('2. runScheduledJob pre-flight: when ALL target accounts are expired or paused_risk_control, invokeClaude is NEVER called (0 invocations), log report is written, and webhook receives alert', async () => {
    const accounts: AccountDescriptor[] = [
      {
        id: 'zhihu-a',
        platform: 'zhihu',
        displayName: '知乎A',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'expired',
      },
      {
        id: 'juejin-b',
        platform: 'juejin',
        displayName: '掘金B',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
      },
    ]
    await saveAccountsConfig(tmpDir, accounts)

    const riskStore = new RiskControlStore(tmpDir)
    await riskStore.markPaused('juejin-b', 'HTTP 429 rate limited')

    const schedules: ScheduleConfig[] = [
      {
        id: 'morning-news',
        cron: '0 9 * * *',
        accounts: ['zhihu-a', 'juejin-b'],
        style: 'tech-brief',
        mode: 'auto_draft',
        webhookUrl: 'https://hooks.example.com/studio',
        jitterMinutes: 15,
        enabled: true,
      },
    ]
    await saveSchedulesConfig(tmpDir, schedules)

    const invokeClaude = vi.fn(async () => ({ batchId: 'should-not-run', exitCode: 0 }))
    const notifyWebhook = vi.fn(async () => undefined)

    const result = await runScheduledJob({
      studioHome: tmpDir,
      scheduleId: 'morning-news',
      skipJitter: true,
      invokeClaude,
      notifyWebhook,
      vaultMasterKey: vaultKey,
    })

    expect(result.status).toBe('skipped_unhealthy')
    expect(result.phase1Invoked).toBe(false)
    expect(result.phase2Invoked).toBe(false)
    expect(invokeClaude).toHaveBeenCalledTimes(0)

    const logContent = await fs.readFile(result.logPath, 'utf8')
    expect(logContent).toContain('morning-news')
    expect(logContent).toContain('zhihu-a')
    expect(logContent).toContain('juejin-b')
    expect(logContent).toMatch(/paused_risk_control|expired/)

    expect(notifyWebhook).toHaveBeenCalledTimes(1)
    expect(notifyWebhook).toHaveBeenCalledWith(
      'https://hooks.example.com/studio',
      expect.objectContaining({
        scheduleId: 'morning-news',
        status: 'skipped_unhealthy',
      }),
    )
  })

  it('3. runScheduledJob with mode=generate_only invokes Phase 1 (claude -p), skips Phase 2 dispatch, and writes Markdown summary report to logs/', async () => {
    const accounts: AccountDescriptor[] = [
      {
        id: 'zhihu-main',
        platform: 'zhihu',
        displayName: '知乎主号',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
      },
    ]
    await saveAccountsConfig(tmpDir, accounts)

    const schedules: ScheduleConfig[] = [
      {
        id: 'weekly-ideas',
        cron: '0 8 * * 1',
        accounts: ['zhihu-main'],
        style: 'deep-essay',
        mode: 'generate_only',
        topicPrompt: 'AI engineering weekly roundup',
        jitterMinutes: 10,
        enabled: true,
      },
    ]
    await saveSchedulesConfig(tmpDir, schedules)

    const invokeClaude = vi.fn(async (prompt: string, cwd: string) => {
      expect(cwd).toBe(path.resolve(tmpDir))
      expect(prompt).toContain('deep-essay')
      expect(prompt).toContain('zhihu-main')
      expect(prompt).toContain('manifest.json')

      const batchId = 'batch-gen-only-001'
      const batchDir = path.join(tmpDir, 'batches', batchId)
      await fs.mkdir(batchDir, { recursive: true })
      await fs.writeFile(path.join(batchDir, 'art-1.md'), '# Weekly AI Roundup\n\nBody text.', 'utf8')
      const manifest: BatchManifest = {
        batchId,
        createdAt: new Date().toISOString(),
        style: 'deep-essay',
        articles: [
          {
            articleId: 'art-1',
            title: 'Weekly AI Roundup',
            sourcePath: 'art-1.md',
            targetAccounts: ['zhihu-main'],
          },
        ],
        dispatches: [],
      }
      await writeManifestAtomic(path.join(batchDir, 'manifest.json'), manifest)
      return { batchId, exitCode: 0 }
    })

    const publishSpy = vi.fn()
    const dispatcher = new BatchDispatcher({
      vaultMasterKey: vaultKey,
      createAdapterImpl: async () =>
        ({
          meta: { id: 'zhihu', name: 'Zhihu' },
          checkAuth: async () => ({ isAuthenticated: true }),
          publish: publishSpy,
        }) as any,
    })

    const result = await runScheduledJob({
      studioHome: tmpDir,
      scheduleId: 'weekly-ideas',
      skipJitter: true,
      invokeClaude,
      checkHealthImpl: async () => [
        { accountId: 'zhihu-main', platform: 'zhihu', status: 'healthy', username: 'leo' },
      ],
      dispatcher,
    })

    expect(result.status).toBe('completed')
    expect(result.mode).toBe('generate_only')
    expect(result.batchId).toBe('batch-gen-only-001')
    expect(result.phase1Invoked).toBe(true)
    expect(result.phase2Invoked).toBe(false)
    expect(invokeClaude).toHaveBeenCalledTimes(1)
    expect(publishSpy).not.toHaveBeenCalled()

    expect(result.logPath.startsWith(path.join(path.resolve(tmpDir), 'logs'))).toBe(true)
    const logContent = await fs.readFile(result.logPath, 'utf8')
    expect(logContent).toContain('weekly-ideas')
    expect(logContent).toContain('batch-gen-only-001')
    expect(logContent).toContain('Weekly AI Roundup')
    expect(logContent).toContain('generate_only')
  })

  it('4. runScheduledJob with mode=auto_draft invokes Phase 1 and then runs Phase 2 deterministic BatchDispatcher, writing draft URLs to logs/ and firing optional webhook', async () => {
    const accounts: AccountDescriptor[] = [
      {
        id: 'zhihu-main',
        platform: 'zhihu',
        displayName: '知乎主号',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
      },
    ]
    await saveAccountsConfig(tmpDir, accounts)

    const vault = new AccountVault(path.join(tmpDir, 'vault'), vaultKey)
    await vault.save('zhihu-main', {
      type: 'cookie',
      cookies: [{ name: 'z_c0', value: 'valid-token', domain: '.zhihu.com' }],
      userAgent: 'Mozilla/5.0 Test',
    })

    const schedules: ScheduleConfig[] = [
      {
        id: 'daily-auto-draft',
        cron: '0 10 * * *',
        accounts: ['zhihu-main'],
        style: 'minimal-tech',
        mode: 'auto_draft',
        webhookUrl: 'https://hooks.example.com/done',
        jitterMinutes: 20,
        enabled: true,
      },
    ]
    await saveSchedulesConfig(tmpDir, schedules)

    const callOrder: string[] = []

    const invokeClaude = vi.fn(async () => {
      callOrder.push('phase1')
      const batchId = 'batch-auto-draft-001'
      const batchDir = path.join(tmpDir, 'batches', batchId)
      await fs.mkdir(batchDir, { recursive: true })
      await fs.writeFile(path.join(batchDir, 'art-1.md'), '# Auto Draft Post\n\nContent.', 'utf8')
      const manifest: BatchManifest = {
        batchId,
        createdAt: new Date().toISOString(),
        style: 'minimal-tech',
        articles: [
          {
            articleId: 'art-1',
            title: 'Auto Draft Post',
            sourcePath: 'art-1.md',
            targetAccounts: ['zhihu-main'],
          },
        ],
        dispatches: [],
      }
      await writeManifestAtomic(path.join(batchDir, 'manifest.json'), manifest)
      return { batchId, exitCode: 0 }
    })

    const dispatcher = new BatchDispatcher({
      vaultMasterKey: vaultKey,
      createAdapterImpl: async () =>
        ({
          meta: { id: 'zhihu', name: 'Zhihu' },
          checkAuth: async () => ({ isAuthenticated: true }),
          publish: async () => {
            callOrder.push('phase2')
            return {
              platform: 'zhihu',
              success: true,
              postId: 'draft-999',
              postUrl: 'https://zhuanlan.zhihu.com/p/draft-999/edit',
              draftOnly: true,
              timestamp: Date.now(),
            }
          },
        }) as any,
    })

    const notifyWebhook = vi.fn(async () => undefined)

    const result = await runScheduledJob({
      studioHome: tmpDir,
      scheduleId: 'daily-auto-draft',
      skipJitter: true,
      invokeClaude,
      notifyWebhook,
      checkHealthImpl: async () => [
        { accountId: 'zhihu-main', platform: 'zhihu', status: 'healthy', username: 'leo' },
      ],
      dispatcher,
      dispatchSleepImpl: async () => undefined,
    })

    expect(callOrder).toEqual(['phase1', 'phase2'])
    expect(result.status).toBe('completed')
    expect(result.mode).toBe('auto_draft')
    expect(result.phase1Invoked).toBe(true)
    expect(result.phase2Invoked).toBe(true)
    expect(result.dispatchSummary?.synced).toBe(1)
    expect(result.draftUrls).toContain('https://zhuanlan.zhihu.com/p/draft-999/edit')

    const updatedManifest = await readManifest(
      path.join(tmpDir, 'batches', 'batch-auto-draft-001', 'manifest.json'),
    )
    expect(updatedManifest.dispatches[0].status).toBe('synced')

    const logContent = await fs.readFile(result.logPath, 'utf8')
    expect(logContent).toContain('https://zhuanlan.zhihu.com/p/draft-999/edit')
    expect(logContent).toContain('daily-auto-draft')

    expect(notifyWebhook).toHaveBeenCalledTimes(1)
    expect(notifyWebhook).toHaveBeenCalledWith(
      'https://hooks.example.com/done',
      expect.objectContaining({
        scheduleId: 'daily-auto-draft',
        batchId: 'batch-auto-draft-001',
        status: 'completed',
        draftUrls: ['https://zhuanlan.zhihu.com/p/draft-999/edit'],
      }),
    )
  })

  it('5. renderLaunchdPlist produces valid macOS LaunchAgent XML with StartCalendarInterval derived from cron expression and CONTENT_STUDIO_HOME env', () => {
    const schedule: ScheduleConfig = {
      id: 'weekday-morning',
      cron: '30 8 * * 1-5',
      jitterMinutes: 25,
      enabled: true,
    }

    const plist = renderLaunchdPlist(schedule, '/usr/local/bin/content-studio', '/Users/leo/.content-studio')

    expect(plist).toContain('<?xml version="1.0" encoding="UTF-8"?>')
    expect(plist).toContain('<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"')
    expect(plist).toContain('<key>Label</key>')
    expect(plist).toContain('<string>com.wechatsync.content-studio.weekday-morning</string>')
    expect(plist).toContain('<key>CONTENT_STUDIO_HOME</key>')
    expect(plist).toContain('<string>/Users/leo/.content-studio</string>')
    expect(plist).toContain('<string>/usr/local/bin/content-studio</string>')
    expect(plist).toContain('<string>studio</string>')
    expect(plist).toContain('<string>schedule</string>')
    expect(plist).toContain('<string>run</string>')
    expect(plist).toContain('<string>weekday-morning</string>')
    expect(plist.indexOf('<string>studio</string>')).toBeLessThan(
      plist.indexOf('<string>schedule</string>'),
    )
    expect(plist).toContain('<key>StartCalendarInterval</key>')
    expect(plist).toContain('<key>Hour</key>')
    expect(plist).toContain('<integer>8</integer>')
    expect(plist).toContain('<key>Minute</key>')
    expect(plist).toContain('<integer>30</integer>')
    expect(plist).toContain('<key>Weekday</key>')
    expect(plist).toContain('<integer>1</integer>')
    expect(plist).toContain('<integer>5</integer>')
  })

  it('6. renderCrontabBlock produces idempotent # BEGIN content-studio ... # END content-studio block containing only enabled schedules', async () => {
    const schedules: ScheduleConfig[] = [
      {
        id: 'enabled-daily',
        cron: '0 9 * * *',
        jitterMinutes: 25,
        enabled: true,
      },
      {
        id: 'disabled-weekly',
        cron: '0 10 * * 0',
        jitterMinutes: 25,
        enabled: false,
      },
      {
        id: 'enabled-evening',
        cron: '15 20 * * 1,3,5',
        jitterMinutes: 10,
        enabled: true,
      },
    ]

    const block = renderCrontabBlock(schedules, '/usr/local/bin/content-studio', '/home/user/.content-studio')

    expect(block.startsWith('# BEGIN content-studio\n')).toBe(true)
    expect(block.trimEnd().endsWith('# END content-studio')).toBe(true)
    expect(block).toContain('0 9 * * *')
    expect(block).toContain('studio schedule run "enabled-daily"')
    expect(block).toContain('15 20 * * 1,3,5')
    expect(block).toContain('studio schedule run "enabled-evening"')
    expect(block).not.toContain('disabled-weekly')

    // Idempotent merge into existing crontab
    const existing = '0 2 * * * /usr/bin/backup.sh\n'
    const mergedOnce = mergeCrontabContent(existing, block)
    const mergedTwice = mergeCrontabContent(mergedOnce, block)
    expect(mergedTwice).toBe(mergedOnce)
    expect(mergedTwice).toContain('/usr/bin/backup.sh')
    expect(mergedTwice.match(/# BEGIN content-studio/g)?.length).toBe(1)
    expect(mergedTwice.match(/# END content-studio/g)?.length).toBe(1)

    // dryRun syncHostSchedules preview on linux & darwin
    await saveSchedulesConfig(tmpDir, schedules)
    const linuxDry = await syncHostSchedules(tmpDir, '/usr/local/bin/content-studio', {
      dryRun: true,
      platform: 'linux',
    })
    expect(linuxDry.applied).toEqual([])
    expect(linuxDry.preview).toContain('# BEGIN content-studio')
    expect(linuxDry.preview).toContain('enabled-daily')
    expect(linuxDry.preview).not.toContain('disabled-weekly')

    const darwinDry = await syncHostSchedules(tmpDir, '/usr/local/bin/content-studio', {
      dryRun: true,
      platform: 'darwin',
    })
    expect(darwinDry.applied).toEqual([])
    expect(darwinDry.preview).toContain('com.wechatsync.content-studio.enabled-daily')
    expect(darwinDry.preview).not.toContain('disabled-weekly')
  })

  it('7. runWorkerJob marks job running, updates progress per item, honors cancelRequested between items, and marks cancelled', async () => {
    const accounts: AccountDescriptor[] = [
      {
        id: 'zhihu-main',
        platform: 'zhihu',
        displayName: '知乎主号',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
      },
    ]
    await saveAccountsConfig(tmpDir, accounts)

    const vault = new AccountVault(path.join(tmpDir, 'vault'), vaultKey)
    await vault.save('zhihu-main', {
      type: 'cookie',
      cookies: [{ name: 'z_c0', value: 'valid-token', domain: '.zhihu.com' }],
      userAgent: 'Mozilla/5.0 Test',
    })

    const batchId = 'batch-worker-cancel'
    const batchDir = path.join(tmpDir, 'batches', batchId)
    await fs.mkdir(batchDir, { recursive: true })
    await fs.writeFile(path.join(batchDir, 'art-1.md'), '# First\n\nBody 1.', 'utf8')
    await fs.writeFile(path.join(batchDir, 'art-2.md'), '# Second\n\nBody 2.', 'utf8')
    const manifest: BatchManifest = {
      batchId,
      createdAt: new Date().toISOString(),
      style: 'minimal-tech',
      articles: [
        { articleId: 'art-1', title: 'First', sourcePath: 'art-1.md', targetAccounts: ['zhihu-main'] },
        { articleId: 'art-2', title: 'Second', sourcePath: 'art-2.md', targetAccounts: ['zhihu-main'] },
      ],
      dispatches: [],
    }
    await writeManifestAtomic(path.join(batchDir, 'manifest.json'), manifest)

    const manager = new JobManager({
      spawnImpl: (() => ({ pid: 55555, unref: () => undefined })) as any,
      workerEntryPath: '/fake/worker-entry.js',
    })
    const job = await manager.enqueueBatchJob({ studioHome: tmpDir, batchId })

    const dispatcher = new BatchDispatcher({
      vaultMasterKey: vaultKey,
      createAdapterImpl: async () =>
        ({
          meta: { id: 'zhihu', name: 'Zhihu' },
          checkAuth: async () => ({ isAuthenticated: true }),
          publish: async () => {
            await manager.cancelJob(tmpDir, job.jobId)
            return {
              platform: 'zhihu',
              success: true,
              postId: 'draft-1',
              postUrl: 'https://zhuanlan.zhihu.com/p/draft-1/edit',
              draftOnly: true,
              timestamp: Date.now(),
            }
          },
        }) as any,
    })

    const finalJob = await runWorkerJob({
      studioHome: tmpDir,
      jobId: job.jobId,
      dispatcher,
      sleepImpl: async () => undefined,
    })

    expect(finalJob.status).toBe('cancelled')
    expect(finalJob.cancelRequested).toBe(true)
    expect(finalJob.progress.synced).toBe(1)
    expect(finalJob.progress.cancelled).toBe(1)
    expect(finalJob.completedAt).toBeTruthy()
  })

  it('8. webhook failure after Phase 2 completion does not overwrite completed report or flip status to failed', async () => {
    const accounts: AccountDescriptor[] = [
      {
        id: 'zhihu-main',
        platform: 'zhihu',
        displayName: '知乎主号',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
      },
    ]
    await saveAccountsConfig(tmpDir, accounts)

    const vault = new AccountVault(path.join(tmpDir, 'vault'), vaultKey)
    await vault.save('zhihu-main', {
      type: 'cookie',
      cookies: [{ name: 'z_c0', value: 'valid-token', domain: '.zhihu.com' }],
      userAgent: 'Mozilla/5.0 Test',
    })

    await saveSchedulesConfig(tmpDir, [
      {
        id: 'webhook-flaky',
        cron: '0 10 * * *',
        accounts: ['zhihu-main'],
        style: 'minimal-tech',
        mode: 'auto_draft',
        webhookUrl: 'https://hooks.example.com/down',
        jitterMinutes: 0,
        enabled: true,
      },
    ])

    const invokeClaude = vi.fn(async () => {
      const batchId = 'batch-webhook-flaky'
      const batchDir = path.join(tmpDir, 'batches', batchId)
      await fs.mkdir(batchDir, { recursive: true })
      await fs.writeFile(path.join(batchDir, 'art-1.md'), '# Post\n\nBody.', 'utf8')
      await writeManifestAtomic(path.join(batchDir, 'manifest.json'), {
        batchId,
        createdAt: new Date().toISOString(),
        style: 'minimal-tech',
        articles: [
          { articleId: 'art-1', title: 'Post', sourcePath: 'art-1.md', targetAccounts: ['zhihu-main'] },
        ],
        dispatches: [],
      })
      return { batchId, exitCode: 0 }
    })

    const dispatcher = new BatchDispatcher({
      vaultMasterKey: vaultKey,
      createAdapterImpl: async () =>
        ({
          meta: { id: 'zhihu', name: 'Zhihu' },
          checkAuth: async () => ({ isAuthenticated: true }),
          publish: async () => ({
            platform: 'zhihu',
            success: true,
            postId: 'draft-ok',
            postUrl: 'https://zhuanlan.zhihu.com/p/draft-ok/edit',
            draftOnly: true,
            timestamp: Date.now(),
          }),
        }) as any,
    })

    const notifyWebhook = vi.fn(async () => {
      throw new Error('webhook ECONNREFUSED')
    })

    const result = await runScheduledJob({
      studioHome: tmpDir,
      scheduleId: 'webhook-flaky',
      skipJitter: true,
      invokeClaude,
      notifyWebhook,
      checkHealthImpl: async () => [
        { accountId: 'zhihu-main', platform: 'zhihu', status: 'healthy', username: 'leo' },
      ],
      dispatcher,
      dispatchSleepImpl: async () => undefined,
    })

    expect(result.status).toBe('completed')
    expect(result.draftUrls).toEqual(['https://zhuanlan.zhihu.com/p/draft-ok/edit'])
    expect(result.webhookError).toContain('webhook ECONNREFUSED')

    const logContent = await fs.readFile(result.logPath, 'utf8')
    expect(logContent).toContain('- **Status:** `completed`')
    expect(logContent).toContain('https://zhuanlan.zhihu.com/p/draft-ok/edit')
    expect(logContent).not.toContain('- **Status:** `failed`')
  })

  it('9. invokeClaude rejection still writes a Markdown failure report and triggers webhook alert', async () => {
    await saveAccountsConfig(tmpDir, [
      {
        id: 'zhihu-main',
        platform: 'zhihu',
        displayName: '知乎主号',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
      },
    ])

    await saveSchedulesConfig(tmpDir, [
      {
        id: 'claude-missing',
        cron: '0 9 * * *',
        accounts: ['zhihu-main'],
        mode: 'auto_draft',
        webhookUrl: 'https://hooks.example.com/alerts',
        jitterMinutes: 0,
        enabled: true,
      },
    ])

    const invokeClaude = vi.fn(async () => {
      throw new Error('spawn claude ENOENT')
    })
    const notifyWebhook = vi.fn(async () => undefined)

    const result = await runScheduledJob({
      studioHome: tmpDir,
      scheduleId: 'claude-missing',
      skipJitter: true,
      invokeClaude,
      notifyWebhook,
      checkHealthImpl: async () => [
        { accountId: 'zhihu-main', platform: 'zhihu', status: 'healthy', username: 'leo' },
      ],
    })

    expect(result.status).toBe('failed')
    expect(result.phase1Invoked).toBe(true)
    expect(result.phase2Invoked).toBe(false)
    expect(result.error).toContain('spawn claude ENOENT')

    const logContent = await fs.readFile(result.logPath, 'utf8')
    expect(logContent).toContain('- **Status:** `failed`')
    expect(logContent).toContain('spawn claude ENOENT')

    expect(notifyWebhook).toHaveBeenCalledTimes(1)
    expect(notifyWebhook).toHaveBeenCalledWith(
      'https://hooks.example.com/alerts',
      expect.objectContaining({
        event: 'schedule_failed',
        scheduleId: 'claude-missing',
        status: 'failed',
      }),
    )
  })

  it('10. syncHostSchedules on darwin unloads and removes stale managed plists when schedules are disabled or deleted', async () => {
    const launchAgentsDir = path.join(tmpDir, 'mock-launch-agents')
    await fs.mkdir(launchAgentsDir, { recursive: true })

    // Pre-existing stale managed plists (one disabled, one deleted) + an unrelated third-party plist
    const staleDisabled = path.join(launchAgentsDir, 'com.wechatsync.content-studio.disabled-job.plist')
    const staleDeleted = path.join(launchAgentsDir, 'com.wechatsync.content-studio.deleted-job.plist')
    const unrelated = path.join(launchAgentsDir, 'com.example.other-agent.plist')
    await fs.writeFile(staleDisabled, '<plist/>', 'utf8')
    await fs.writeFile(staleDeleted, '<plist/>', 'utf8')
    await fs.writeFile(unrelated, '<plist/>', 'utf8')

    await saveSchedulesConfig(tmpDir, [
      { id: 'active-job', cron: '0 9 * * *', jitterMinutes: 25, enabled: true },
      { id: 'disabled-job', cron: '0 10 * * *', jitterMinutes: 25, enabled: false },
    ])

    const launchctlCalls: string[][] = []
    const execFileImpl = vi.fn(async (file: string, args: readonly string[]) => {
      launchctlCalls.push([file, ...args])
      return { stdout: '', stderr: '' }
    })

    const res = await syncHostSchedules(tmpDir, '/usr/local/bin/content-studio', {
      dryRun: false,
      platform: 'darwin',
      launchAgentsDir,
      execFileImpl,
    })

    expect(res.applied).toEqual(['active-job'])

    const remaining = (await fs.readdir(launchAgentsDir)).sort()
    expect(remaining).toEqual([
      'com.example.other-agent.plist',
      'com.wechatsync.content-studio.active-job.plist',
    ])

    expect(launchctlCalls).toContainEqual(['launchctl', 'unload', staleDisabled])
    expect(launchctlCalls).toContainEqual(['launchctl', 'unload', staleDeleted])
    expect(launchctlCalls).toContainEqual([
      'launchctl',
      'load',
      path.join(launchAgentsDir, 'com.wechatsync.content-studio.active-job.plist'),
    ])
  })
})
