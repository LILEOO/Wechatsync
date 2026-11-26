import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Command } from 'commander'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AccountVault,
  RiskControlStore,
  getStudioPaths,
  loadAccountsConfig,
  saveAccountsConfig,
} from '@wechatsync/studio-engine'
import { registerStudioCommands } from '../studio/index'
import { captureSessionWithPlaywright } from '../studio/login-playwright'

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix))
}

async function runCli(args: string[]): Promise<{ stdout: string; stderr: string }> {
  const stdoutChunks: string[] = []
  const stderrChunks: string[] = []
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
    stdoutChunks.push(parts.map(String).join(' '))
  })
  const errSpy = vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
    stderrChunks.push(parts.map(String).join(' '))
  })

  try {
    const program = new Command()
    program.exitOverride()
    registerStudioCommands(program)
    await program.parseAsync(args, { from: 'user' })
    return {
      stdout: stdoutChunks.join('\n'),
      stderr: stderrChunks.join('\n'),
    }
  } finally {
    logSpy.mockRestore()
    errSpy.mockRestore()
  }
}

describe('wechatsync studio CLI', () => {
  const tempDirs: string[] = []
  const originalVaultKey = process.env.CONTENT_STUDIO_VAULT_KEY
  const originalStudioHome = process.env.CONTENT_STUDIO_HOME

  beforeEach(() => {
    process.env.CONTENT_STUDIO_VAULT_KEY = 'test-master-key-for-studio-cli-32bytes!'
    delete process.env.CONTENT_STUDIO_HOME
  })

  afterEach(async () => {
    if (originalVaultKey === undefined) {
      delete process.env.CONTENT_STUDIO_VAULT_KEY
    } else {
      process.env.CONTENT_STUDIO_VAULT_KEY = originalVaultKey
    }
    if (originalStudioHome === undefined) {
      delete process.env.CONTENT_STUDIO_HOME
    } else {
      process.env.CONTENT_STUDIO_HOME = originalStudioHome
    }
    await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
  })

  it('studio init creates workspace directories, starter YAML files, and imports skills without overwriting existing configs', async () => {
    const studioHome = await makeTempDir('studio-cli-init-')
    const skillsSrc = await makeTempDir('studio-cli-skills-')
    tempDirs.push(studioHome, skillsSrc)

    // Populate source skills directory with nested skill files
    const nestedSkillDir = path.join(skillsSrc, 'tech-deep-dive')
    await fs.mkdir(nestedSkillDir, { recursive: true })
    await fs.writeFile(path.join(nestedSkillDir, 'SKILL.md'), '# Tech Deep Dive Skill\n', 'utf8')
    await fs.writeFile(path.join(skillsSrc, 'tone-guide.md'), '# Tone Guide\n', 'utf8')

    // Pre-create an existing accounts.yaml and an existing skill file to verify no overwrite
    const paths = getStudioPaths(studioHome)
    await fs.mkdir(paths.configDir, { recursive: true })
    await fs.mkdir(paths.stylesDir, { recursive: true })
    const customAccountsYaml = 'accounts:\n  - id: keep-me\n    platform: zhihu\n    displayName: Keep Me\n    channel: node-cookie\n'
    await fs.writeFile(paths.accountsConfigPath, customAccountsYaml, 'utf8')
    await fs.writeFile(path.join(paths.stylesDir, 'tone-guide.md'), '# Custom Existing Tone Guide\n', 'utf8')

    await runCli(['studio', 'init', '--home', studioHome, '--import-skills', skillsSrc])

    // Verify directories exist
    for (const dir of [
      paths.stylesDir,
      paths.materialsDir,
      paths.defaultCoversDir,
      paths.configDir,
      paths.vaultDir,
      paths.locksDir,
      paths.jobsDir,
      paths.batchesDir,
      paths.logsDir,
    ]) {
      const stat = await fs.stat(dir)
      expect(stat.isDirectory()).toBe(true)
    }

    // Verify starter YAML files created where missing
    for (const cfgPath of [
      paths.riskControlConfigPath,
      paths.routingPresetsPath,
      paths.schedulesConfigPath,
    ]) {
      const content = await fs.readFile(cfgPath, 'utf8')
      expect(content.trim().length).toBeGreaterThan(0)
    }

    // Verify existing accounts.yaml was NOT overwritten
    const preservedAccounts = await fs.readFile(paths.accountsConfigPath, 'utf8')
    expect(preservedAccounts).toBe(customAccountsYaml)

    // Verify new skill was imported and existing skill file was NOT overwritten
    const importedSkill = await fs.readFile(
      path.join(paths.stylesDir, 'tech-deep-dive', 'SKILL.md'),
      'utf8',
    )
    expect(importedSkill).toBe('# Tech Deep Dive Skill\n')

    const preservedSkill = await fs.readFile(path.join(paths.stylesDir, 'tone-guide.md'), 'utf8')
    expect(preservedSkill).toBe('# Custom Existing Tone Guide\n')
  })

  it('auth add-official stores encrypted AppID/AppSecret in vault and registers account with channel=wechat-official-api without plaintext secrets in YAML or stdout', async () => {
    const studioHome = await makeTempDir('studio-cli-official-')
    tempDirs.push(studioHome)
    process.env.CONTENT_STUDIO_HOME = studioHome

    const appId = 'wx1234567890abcdef'
    const appSecret = 'super-secret-wechat-key-99999'

    const { stdout } = await runCli([
      'studio',
      'auth',
      'add-official',
      'wx-tech-main',
      '--alias',
      '技术主号',
      '--app-id',
      appId,
      '--app-secret',
      appSecret,
    ])

    // No plaintext secret in stdout
    expect(stdout).not.toContain(appSecret)
    expect(stdout).not.toContain(appId)

    // Verify accounts.yaml metadata & absence of plaintext secret
    const paths = getStudioPaths(studioHome)
    const rawYaml = await fs.readFile(paths.accountsConfigPath, 'utf8')
    expect(rawYaml).not.toContain(appSecret)
    expect(rawYaml).not.toContain(appId)

    const accounts = await loadAccountsConfig(studioHome)
    expect(accounts).toHaveLength(1)
    expect(accounts[0]).toMatchObject({
      id: 'wx-tech-main',
      platform: 'weixin',
      displayName: '技术主号',
      channel: 'wechat-official-api',
      enabled: true,
      healthStatus: 'healthy',
    })

    // Verify vault contains encrypted credentials
    const vault = new AccountVault(paths.vaultDir, process.env.CONTENT_STUDIO_VAULT_KEY)
    const secret = await vault.load('wx-tech-main')
    expect(secret).toEqual({
      type: 'official-api',
      appId,
      appSecret,
    })
  })

  it('captureSessionWithPlaywright uses visible browser context, waits for confirmation, extracts matching domain cookies + userAgent, and closes browser cleanly', async () => {
    const events: string[] = []
    let receivedHeadless: boolean | undefined

    const mockPage = {
      goto: vi.fn(async (url: string) => {
        events.push(`goto:${url}`)
      }),
      evaluate: vi.fn(async () => {
        events.push('evaluate')
        return 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) TestUA/1.0'
      }),
    }

    const mockContext = {
      newPage: vi.fn(async () => {
        events.push('newPage')
        return mockPage
      }),
      cookies: vi.fn(async () => {
        events.push('cookies')
        return [
          {
            name: 'z_c0',
            value: 'secret-zhihu-cookie',
            domain: '.zhihu.com',
            path: '/',
            secure: true,
            httpOnly: true,
            expires: 1893456000,
          },
          {
            name: 'other_site',
            value: 'should-be-filtered',
            domain: '.example.org',
            path: '/',
            secure: false,
            httpOnly: false,
            expires: -1,
          },
        ]
      }),
    }

    const mockBrowser = {
      newContext: vi.fn(async () => {
        events.push('newContext')
        return mockContext
      }),
      close: vi.fn(async () => {
        events.push('close')
      }),
    }

    const result = await captureSessionWithPlaywright({
      loginUrl: 'https://www.zhihu.com/signin',
      domains: ['zhihu.com'],
      launchBrowser: async (opts) => {
        receivedHeadless = opts.headless
        events.push('launch')
        return mockBrowser
      },
      waitForConfirmation: async () => {
        events.push('confirmed')
      },
    })

    expect(receivedHeadless).toBe(false)
    expect(mockPage.goto).toHaveBeenCalledWith('https://www.zhihu.com/signin', {
      waitUntil: 'domcontentloaded',
    })
    expect(mockBrowser.close).toHaveBeenCalledTimes(1)
    expect(events).toEqual([
      'launch',
      'newContext',
      'newPage',
      'goto:https://www.zhihu.com/signin',
      'confirmed',
      'cookies',
      'evaluate',
      'close',
    ])

    expect(result.userAgent).toBe('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) TestUA/1.0')
    expect(result.cookies).toEqual([
      {
        name: 'z_c0',
        value: 'secret-zhihu-cookie',
        domain: '.zhihu.com',
        path: '/',
        secure: true,
        httpOnly: true,
        expirationDate: 1893456000,
      },
    ])
  })

  it('auth export -> auth import transfers encrypted credentials cleanly into a second studioHome', async () => {
    const homeA = await makeTempDir('studio-cli-homeA-')
    const homeB = await makeTempDir('studio-cli-homeB-')
    const bundleDir = await makeTempDir('studio-cli-bundle-')
    tempDirs.push(homeA, homeB, bundleDir)

    const bundlePath = path.join(bundleDir, 'wx-a.bundle.json')
    const passphrase = 'transfer-passphrase-2026!'
    const appSecret = 'top-secret-for-transfer-12345'

    // Save in homeA
    process.env.CONTENT_STUDIO_HOME = homeA
    await runCli([
      'studio',
      'auth',
      'add-official',
      'wx-transfer',
      '--alias',
      'Transfer Account',
      '--app-id',
      'wx_transfer_id',
      '--app-secret',
      appSecret,
    ])

    // Pre-create bundlePath with looser 0o644 permissions to verify export tightens to 0o600
    await fs.writeFile(bundlePath, 'old-content', { encoding: 'utf8', mode: 0o644 })
    await fs.chmod(bundlePath, 0o644)

    // Export from homeA
    const exportOut = await runCli([
      'studio',
      'auth',
      'export',
      'wx-transfer',
      '--out',
      bundlePath,
      '--passphrase',
      passphrase,
    ])
    expect(exportOut.stdout).not.toContain(appSecret)
    expect(exportOut.stdout).not.toContain(passphrase)

    const bundleStat = await fs.stat(bundlePath)
    expect(bundleStat.mode & 0o777).toBe(0o600)

    const bundleRaw = await fs.readFile(bundlePath, 'utf8')
    expect(bundleRaw).not.toContain(appSecret)

    // Import into homeB (with a different master key and pre-existing expired state to prove recovery)
    process.env.CONTENT_STUDIO_HOME = homeB
    process.env.CONTENT_STUDIO_VAULT_KEY = 'second-studio-master-key-different!'
    const riskStoreB = new RiskControlStore(homeB)
    await riskStoreB.markExpired('wx-transfer', 'Previously expired')

    const importOut = await runCli([
      'studio',
      'auth',
      'import',
      bundlePath,
      '--passphrase',
      passphrase,
    ])
    expect(importOut.stdout).toContain('wx-transfer')
    expect(importOut.stdout).not.toContain(appSecret)
    expect(importOut.stdout).not.toContain(passphrase)
    expect((await riskStoreB.getAccountState('wx-transfer')).status).toBe('healthy')

    const vaultB = new AccountVault(getStudioPaths(homeB).vaultDir, process.env.CONTENT_STUDIO_VAULT_KEY)
    const loaded = await vaultB.load('wx-transfer')
    expect(loaded).toEqual({
      type: 'official-api',
      appId: 'wx_transfer_id',
      appSecret,
    })
  })

  it('auth resume clears paused_risk_control state for the target account', async () => {
    const studioHome = await makeTempDir('studio-cli-resume-')
    tempDirs.push(studioHome)
    process.env.CONTENT_STUDIO_HOME = studioHome

    await saveAccountsConfig(studioHome, [
      {
        id: 'zhihu-main',
        platform: 'zhihu',
        displayName: '知乎主号',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'paused_risk_control',
      },
    ])

    const riskStore = new RiskControlStore(studioHome)
    await riskStore.markPaused('zhihu-main', 'HTTP 429 rate limited')

    const beforeState = await riskStore.getAccountState('zhihu-main')
    expect(beforeState.status).toBe('paused_risk_control')

    await runCli(['studio', 'auth', 'resume', 'zhihu-main'])

    const afterState = await riskStore.getAccountState('zhihu-main')
    expect(afterState.status).toBe('healthy')

    const accounts = await loadAccountsConfig(studioHome)
    expect(accounts[0]?.healthStatus).toBe('healthy')
  })
})
