import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  resolveStudioHome,
  ensureStudioWorkspace,
  loadAccountsConfig,
  saveAccountsConfig,
  loadRiskControlConfig,
  loadRoutingPresets,
  loadSchedulesConfig,
  saveSchedulesConfig,
  readManifest,
  writeManifestAtomic,
} from '../workspace'
import { AccountVault, VaultError } from '../vault'
import type { AccountDescriptor, AccountSecret, BatchManifest, ScheduleConfig } from '../types'

describe('workspace & AccountVault', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-engine-test-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('1. ensureStudioWorkspace creates required directory layout and resolveStudioHome resolves override', async () => {
    const resolved = resolveStudioHome(tmpDir)
    expect(resolved).toBe(path.resolve(tmpDir))

    const paths = await ensureStudioWorkspace(tmpDir)
    expect(paths.root).toBe(path.resolve(tmpDir))

    const expectedDirs = [
      'styles',
      'materials',
      'covers/default',
      'config',
      'vault',
      'state/locks',
      'state/jobs',
      'batches',
      'logs',
    ]

    for (const rel of expectedDirs) {
      const fullPath = path.join(paths.root, rel)
      const stat = await fs.stat(fullPath)
      expect(stat.isDirectory(), `${rel} should be a directory`).toBe(true)
    }
  })

  it('2. loadRiskControlConfig returns spec defaults when file missing', async () => {
    await ensureStudioWorkspace(tmpDir)
    const config = await loadRiskControlConfig(tmpDir)

    expect(config).toMatchObject({
      minDelayMs: 30000,
      maxDelayMs: 180000,
      defaultDailyLimit: 5,
      samePlatformConcurrency: 1,
      crossPlatformConcurrency: 3,
    })

    const presets = await loadRoutingPresets(tmpDir)
    expect(presets).toEqual({})
  })

  it('3. saveAccountsConfig + loadAccountsConfig preserves optional fields and schedules round-trip', async () => {
    await ensureStudioWorkspace(tmpDir)
    const accounts: AccountDescriptor[] = [
      {
        id: 'wechat-main',
        platform: 'weixin',
        displayName: '主号',
        channel: 'wechat-official-api',
        enabled: true,
        healthStatus: 'healthy',
        dailyLimit: 3,
        defaultAuthor: 'Leo',
        footerMarkdown: '\n---\n关注获取更多更新',
        coverPool: 'covers/default',
        proxyRef: 'proxy-cn-1',
      },
      {
        id: 'zhihu-tech',
        platform: 'zhihu',
        displayName: '知乎技术号',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'expiring_soon',
      },
    ]

    await saveAccountsConfig(tmpDir, accounts)
    const loaded = await loadAccountsConfig(tmpDir)
    expect(loaded).toEqual(accounts)
    expect(loaded[0].defaultAuthor).toBe('Leo')
    expect(loaded[0].footerMarkdown).toBe('\n---\n关注获取更多更新')
    expect(loaded[0].coverPool).toBe('covers/default')
    expect(loaded[0].proxyRef).toBe('proxy-cn-1')

    const schedules: ScheduleConfig[] = [
      {
        id: 'daily-morning',
        cron: '0 9 * * *',
        preset: 'tech-matrix',
        jitterMinutes: 10,
        enabled: true,
      },
    ]
    await saveSchedulesConfig(tmpDir, schedules)
    const loadedSchedules = await loadSchedulesConfig(tmpDir)
    expect(loadedSchedules).toEqual(schedules)
    expect(loadedSchedules[0].jitterMinutes).toBe(10)

    // Verify jitterMinutes defaults to 25 when omitted in schedules.yaml
    await fs.writeFile(
      path.join(tmpDir, 'config', 'schedules.yaml'),
      'schedules:\n  - id: default-jitter\n    cron: "0 10 * * *"\n    enabled: true\n',
      'utf8',
    )
    const defaultJitterSchedules = await loadSchedulesConfig(tmpDir)
    expect(defaultJitterSchedules).toHaveLength(1)
    expect(defaultJitterSchedules[0].jitterMinutes).toBe(25)
  })

  it('4. AccountVault.save + load round-trips official-api and cookie secrets with 0o600 permissions', async () => {
    const paths = await ensureStudioWorkspace(tmpDir)
    const vault = new AccountVault(paths.vaultDir, 'test-master-key-very-secret')

    const officialSecret: AccountSecret = {
      type: 'official-api',
      appId: 'wx1234567890abcdef',
      appSecret: 'super-secret-value-123',
      proxyUrl: 'http://127.0.0.1:7890',
    }
    await vault.save('wechat-main', officialSecret)

    const cookieSecret: AccountSecret = {
      type: 'cookie',
      cookies: [
        {
          name: 'z_c0',
          value: 'token-abc',
          domain: '.zhihu.com',
          path: '/',
          secure: true,
          httpOnly: true,
        },
      ],
      userAgent: 'Mozilla/5.0 TestAgent',
      acceptLanguage: 'zh-CN,zh;q=0.9',
    }
    await vault.save('zhihu-tech', cookieSecret)

    expect(await vault.load('wechat-main')).toEqual(officialSecret)
    expect(await vault.load('zhihu-tech')).toEqual(cookieSecret)
    expect(await vault.load('nonexistent')).toBeNull()

    const vaultFile = path.join(paths.vaultDir, 'wechat-main.enc.json')
    const stat = await fs.stat(vaultFile)
    expect(stat.mode & 0o777).toBe(0o600)
  })

  it('5. missing CONTENT_STUDIO_VAULT_KEY and corrupted ciphertext throw actionable VaultError', async () => {
    const paths = await ensureStudioWorkspace(tmpDir)

    const emptyKeyVault = new AccountVault(paths.vaultDir, '')
    await expect(
      emptyKeyVault.save('acc-1', {
        type: 'official-api',
        appId: 'wx1',
        appSecret: 'sec1',
      }),
    ).rejects.toThrowError(VaultError)
    await expect(
      emptyKeyVault.save('acc-1', {
        type: 'official-api',
        appId: 'wx1',
        appSecret: 'sec1',
      }),
    ).rejects.toThrow(/CONTENT_STUDIO_VAULT_KEY/)

    const vault = new AccountVault(paths.vaultDir, 'valid-master-key')
    await vault.save('acc-corrupt', {
      type: 'official-api',
      appId: 'wx-corrupt',
      appSecret: 'secret-corrupt',
    })

    const corruptFile = path.join(paths.vaultDir, 'acc-corrupt.enc.json')
    const raw = JSON.parse(await fs.readFile(corruptFile, 'utf8'))
    raw.ciphertext = Buffer.from('corrupted-bytes-here').toString('base64')
    await fs.writeFile(corruptFile, JSON.stringify(raw), 'utf8')

    try {
      await vault.load('acc-corrupt')
      expect.fail('Expected vault.load to throw VaultError on corrupted ciphertext')
    } catch (err) {
      expect(err).toBeInstanceOf(VaultError)
      const message = (err as Error).message
      expect(message).toContain(corruptFile)
      expect(message).not.toMatch(/Unsupported state or unable to authenticate data/)
    }
  })

  it('6. exportEncryptedBundle + importEncryptedBundle transfers secret with passphrase and rejects wrong passphrase', async () => {
    const paths = await ensureStudioWorkspace(tmpDir)
    const vaultA = new AccountVault(paths.vaultDir, 'master-key-a')
    const secret: AccountSecret = {
      type: 'cookie',
      cookies: [{ name: 'sid', value: 'v123', domain: '.juejin.cn' }],
      userAgent: 'Mozilla/5.0 Studio',
    }
    await vaultA.save('juejin-1', secret)

    const bundle = await vaultA.exportEncryptedBundle('juejin-1', 'transfer-passphrase-99')
    expect(bundle).not.toContain('v123')

    const vaultBDir = path.join(tmpDir, 'vault-b')
    await fs.mkdir(vaultBDir, { recursive: true })
    const vaultB = new AccountVault(vaultBDir, 'master-key-b')

    await expect(
      vaultB.importEncryptedBundle(bundle, 'wrong-passphrase'),
    ).rejects.toThrowError(VaultError)

    const importedId = await vaultB.importEncryptedBundle(bundle, 'transfer-passphrase-99')
    expect(importedId).toBe('juejin-1')
    expect(await vaultB.load('juejin-1')).toEqual(secret)
  })

  it('7. writeManifestAtomic + readManifest round-trips BatchManifest with dispatch entries', async () => {
    const paths = await ensureStudioWorkspace(tmpDir)
    const manifestPath = path.join(paths.batchesDir, 'batch-001', 'manifest.json')
    const manifest: BatchManifest = {
      batchId: 'batch-001',
      createdAt: '2026-11-26T12:00:00.000Z',
      style: 'minimal-tech',
      articles: [
        {
          articleId: 'art-1',
          title: 'Multi-Account Publishing Guide',
          sourcePath: 'articles/art-1.md',
          summary: 'A concise guide',
          tags: ['ai', 'publishing'],
        },
      ],
      dispatches: [
        {
          dispatchId: 'disp-1',
          articleId: 'art-1',
          accountId: 'wechat-main',
          platform: 'weixin',
          status: 'pending',
          attempts: 0,
        },
      ],
    }

    await writeManifestAtomic(manifestPath, manifest)
    const loaded = await readManifest(manifestPath)
    expect(loaded).toEqual(manifest)

    const files = await fs.readdir(path.dirname(manifestPath))
    expect(files).toEqual(['manifest.json'])
  })
})
