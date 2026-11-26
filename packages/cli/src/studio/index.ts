import fs from 'node:fs/promises'
import path from 'node:path'
import type { Command } from 'commander'
import chalk from 'chalk'
import {
  AccountVault,
  RiskControlStore,
  SUPPORTED_NODE_PLATFORMS,
  checkAccountsHealth,
  ensureStudioWorkspace,
  loadAccountsConfig,
  resolveStudioHome,
  runScheduledJob,
  saveAccountsConfig,
  syncHostSchedules,
  type AccountDescriptor,
} from '@wechatsync/studio-engine'
import {
  captureSessionWithPlaywright,
  getPlatformLoginConfig,
} from './login-playwright'

const STARTER_FILES: ReadonlyArray<{
  key: 'accountsConfigPath' | 'riskControlConfigPath' | 'routingPresetsPath' | 'schedulesConfigPath'
  content: string
}> = [
  {
    key: 'accountsConfigPath',
    content: 'accounts: []\n',
  },
  {
    key: 'riskControlConfigPath',
    content: [
      'minDelayMs: 30000',
      'maxDelayMs: 180000',
      'defaultDailyLimit: 5',
      'samePlatformConcurrency: 1',
      'crossPlatformConcurrency: 3',
      'maxRetries: 2',
      'cooldownOnRiskControlMs: 3600000',
      '',
    ].join('\n'),
  },
  {
    key: 'routingPresetsPath',
    content: 'presets: {}\n',
  },
  {
    key: 'schedulesConfigPath',
    content: 'schedules: []\n',
  },
]

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath)
    return true
  } catch {
    return false
  }
}

async function writeIfMissing(filePath: string, content: string): Promise<boolean> {
  if (await pathExists(filePath)) {
    return false
  }
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, content, { encoding: 'utf8', flag: 'wx' }).catch((err) => {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw err
    }
  })
  return true
}

async function copyDirectoryNoOverwrite(
  srcDir: string,
  destDir: string,
): Promise<{ copied: number; skipped: number }> {
  await fs.mkdir(destDir, { recursive: true })
  const entries = await fs.readdir(srcDir, { withFileTypes: true })
  let copied = 0
  let skipped = 0

  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name)
    const destPath = path.join(destDir, entry.name)

    if (entry.isDirectory()) {
      const sub = await copyDirectoryNoOverwrite(srcPath, destPath)
      copied += sub.copied
      skipped += sub.skipped
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      if (await pathExists(destPath)) {
        skipped++
      } else {
        await fs.copyFile(srcPath, destPath)
        copied++
      }
    }
  }

  return { copied, skipped }
}

async function upsertAccountDescriptor(
  studioHome: string,
  descriptor: AccountDescriptor,
): Promise<void> {
  const accounts = await loadAccountsConfig(studioHome)
  const index = accounts.findIndex((a) => a.id === descriptor.id)
  if (index >= 0) {
    accounts[index] = {
      ...accounts[index],
      ...descriptor,
    }
  } else {
    accounts.push(descriptor)
  }
  await saveAccountsConfig(studioHome, accounts)
}

export function registerStudioCommands(program: Command): void {
  const studio = program
    .command('studio')
    .description('管理 Content Studio 多账号内容工坊')

  // ============ studio init ============
  studio
    .command('init')
    .description('初始化 Content Studio 工作目录和默认配置')
    .option('--home <dir>', '指定 CONTENT_STUDIO_HOME 目录')
    .option('--import-skills <dir>', '从已有目录导入写作风格技能（不覆盖已有文件）')
    .action(async (options: { home?: string; importSkills?: string }) => {
      const studioHome = resolveStudioHome(options.home)
      const paths = await ensureStudioWorkspace(studioHome)

      let createdConfigs = 0
      for (const starter of STARTER_FILES) {
        const created = await writeIfMissing(paths[starter.key], starter.content)
        if (created) createdConfigs++
      }

      let importedCount = 0
      let skippedCount = 0
      if (options.importSkills) {
        const importSrc = path.resolve(options.importSkills)
        const stat = await fs.stat(importSrc)
        if (stat.isDirectory()) {
          const result = await copyDirectoryNoOverwrite(importSrc, paths.stylesDir)
          importedCount = result.copied
          skippedCount = result.skipped
        } else if (stat.isFile()) {
          const destPath = path.join(paths.stylesDir, path.basename(importSrc))
          if (await pathExists(destPath)) {
            skippedCount = 1
          } else {
            await fs.copyFile(importSrc, destPath)
            importedCount = 1
          }
        }
      }

      console.log(chalk.green(`✓ Content Studio 工作目录已就绪: ${paths.root}`))
      console.log(`  新建默认配置: ${createdConfigs} 个`)
      if (options.importSkills) {
        console.log(`  导入风格文件: ${importedCount} 个 (跳过已存在: ${skippedCount} 个)`)
      }
    })

  // ============ studio auth ============
  const authCmd = studio
    .command('auth')
    .description('管理多账号加密凭证、健康检查与风控恢复')

  authCmd
    .command('add-official <account-id>')
    .description('注册微信公众号官方 API 账号（AppID/AppSecret 加密存储于 Vault）')
    .requiredOption('--alias <name>', '账号显示名称')
    .requiredOption('--app-id <id>', '微信公众号 AppID')
    .requiredOption('--app-secret <secret>', '微信公众号 AppSecret')
    .option('--proxy <url>', '可选 HTTP/SOCKS 代理地址')
    .option('--home <dir>', '指定 CONTENT_STUDIO_HOME 目录')
    .action(
      async (
        accountId: string,
        options: {
          alias: string
          appId: string
          appSecret: string
          proxy?: string
          home?: string
        },
      ) => {
        const studioHome = resolveStudioHome(options.home)
        const paths = await ensureStudioWorkspace(studioHome)
        const vault = new AccountVault(paths.vaultDir)

        await vault.save(accountId, {
          type: 'official-api',
          appId: options.appId,
          appSecret: options.appSecret,
          ...(options.proxy ? { proxyUrl: options.proxy } : {}),
        })

        await upsertAccountDescriptor(studioHome, {
          id: accountId,
          platform: 'weixin',
          displayName: options.alias,
          channel: 'wechat-official-api',
          enabled: true,
          healthStatus: 'healthy',
        })

        const riskStore = new RiskControlStore(studioHome)
        await riskStore.resumeAccount(accountId)

        console.log(
          chalk.green(
            `✓ 已保存官方 API 账号 "${accountId}" (${options.alias}, channel=wechat-official-api)`,
          ),
        )
      },
    )

  authCmd
    .command('login <account-id>')
    .description('通过 Playwright 可视化浏览器登录并加密保存 Cookie + User-Agent')
    .requiredOption('-p, --platform <platform>', '平台 ID（如 zhihu, juejin, csdn）')
    .option('--alias <name>', '账号显示名称')
    .option('--proxy <url>', '可选代理地址')
    .option('--home <dir>', '指定 CONTENT_STUDIO_HOME 目录')
    .action(
      async (
        accountId: string,
        options: {
          platform: string
          alias?: string
          proxy?: string
          home?: string
        },
      ) => {
        const platform = options.platform.trim().toLowerCase()
        const loginConfig = getPlatformLoginConfig(platform)
        if (!loginConfig) {
          throw new Error(
            `Unsupported platform "${platform}". Supported platforms: ${SUPPORTED_NODE_PLATFORMS.join(', ')}`,
          )
        }

        const studioHome = resolveStudioHome(options.home)
        const paths = await ensureStudioWorkspace(studioHome)

        console.log(chalk.cyan(`正在打开 ${platform} 登录页面: ${loginConfig.loginUrl}`))
        const session = await captureSessionWithPlaywright({
          loginUrl: loginConfig.loginUrl,
          domains: loginConfig.domains,
          proxyUrl: options.proxy,
        })

        const vault = new AccountVault(paths.vaultDir)
        await vault.save(accountId, {
          type: 'cookie',
          cookies: session.cookies,
          userAgent: session.userAgent,
          ...(options.proxy ? { proxyUrl: options.proxy } : {}),
        })

        await upsertAccountDescriptor(studioHome, {
          id: accountId,
          platform,
          displayName: options.alias || accountId,
          channel: 'node-cookie',
          enabled: true,
          healthStatus: 'healthy',
        })

        const riskStore = new RiskControlStore(studioHome)
        await riskStore.resumeAccount(accountId)

        console.log(
          chalk.green(
            `✓ 已保存 "${accountId}" (${platform}) 登录态，共捕获 ${session.cookies.length} 条 Cookie`,
          ),
        )
      },
    )

  authCmd
    .command('export <account-id>')
    .description('将账号凭证导出为口令加密迁移包')
    .requiredOption('-o, --out <file>', '导出文件路径')
    .requiredOption('--passphrase <pass>', '加密迁移口令')
    .option('--home <dir>', '指定 CONTENT_STUDIO_HOME 目录')
    .action(
      async (
        accountId: string,
        options: { out: string; passphrase: string; home?: string },
      ) => {
        const studioHome = resolveStudioHome(options.home)
        const paths = await ensureStudioWorkspace(studioHome)
        const vault = new AccountVault(paths.vaultDir)
        const bundleJson = await vault.exportEncryptedBundle(accountId, options.passphrase)

        const outPath = path.resolve(options.out)
        await fs.mkdir(path.dirname(outPath), { recursive: true })
        await fs.writeFile(outPath, `${bundleJson}\n`, { encoding: 'utf8', mode: 0o600 })
        await fs.chmod(outPath, 0o600)

        console.log(chalk.green(`✓ 已导出加密凭证包: ${outPath}`))
      },
    )

  authCmd
    .command('import <file>')
    .description('从口令加密迁移包导入账号凭证到当前 Vault')
    .requiredOption('--passphrase <pass>', '解密迁移口令')
    .option('--home <dir>', '指定 CONTENT_STUDIO_HOME 目录')
    .action(async (file: string, options: { passphrase: string; home?: string }) => {
      const studioHome = resolveStudioHome(options.home)
      const paths = await ensureStudioWorkspace(studioHome)
      const vault = new AccountVault(paths.vaultDir)

      const bundlePath = path.resolve(file)
      const bundleJson = await fs.readFile(bundlePath, 'utf8')
      const accountId = await vault.importEncryptedBundle(bundleJson, options.passphrase)

      const riskStore = new RiskControlStore(studioHome)
      await riskStore.resumeAccount(accountId)

      console.log(chalk.green(`✓ 已导入账号凭证 "${accountId}" 到 ${paths.vaultDir}`))
    })

  authCmd
    .command('health')
    .description('检查账号登录态与风控健康状态')
    .option('--account <id>', '仅检查指定账号 ID')
    .option('--home <dir>', '指定 CONTENT_STUDIO_HOME 目录')
    .action(async (options: { account?: string; home?: string }) => {
      const studioHome = resolveStudioHome(options.home)
      const results = await checkAccountsHealth(
        studioHome,
        options.account ? [options.account] : undefined,
      )

      if (results.length === 0) {
        console.log(chalk.yellow('未找到匹配的账号配置'))
        return
      }

      for (const item of results) {
        const color =
          item.status === 'healthy'
            ? chalk.green
            : item.status === 'expiring_soon'
              ? chalk.yellow
              : chalk.red
        const extra = item.username
          ? ` (${item.username})`
          : item.reason
            ? ` — ${item.reason}`
            : ''
        console.log(
          `  ${chalk.cyan(item.accountId.padEnd(20))} ${item.platform.padEnd(12)} ${color(item.status)}${extra}`,
        )
      }
    })

  authCmd
    .command('resume <account-id>')
    .description('手动恢复因风控暂停的账号')
    .option('--home <dir>', '指定 CONTENT_STUDIO_HOME 目录')
    .action(async (accountId: string, options: { home?: string }) => {
      const studioHome = resolveStudioHome(options.home)
      await ensureStudioWorkspace(studioHome)

      const riskStore = new RiskControlStore(studioHome)
      await riskStore.resumeAccount(accountId)

      const accounts = await loadAccountsConfig(studioHome)
      let modified = false
      const updated = accounts.map((account) => {
        if (account.id === accountId && account.healthStatus !== 'healthy') {
          modified = true
          return { ...account, healthStatus: 'healthy' as const }
        }
        return account
      })
      if (modified) {
        await saveAccountsConfig(studioHome, updated)
      }

      console.log(chalk.green(`✓ 已恢复账号 "${accountId}" 为 healthy 状态`))
    })

  // ============ studio schedule ============
  const scheduleCmd = studio
    .command('schedule')
    .description('管理定时任务同步与执行')

  scheduleCmd
    .command('sync')
    .description('将 schedules.yaml 同步到宿主定时系统（macOS launchd / Linux crontab）')
    .option('--dry-run', '仅预览生成的配置，不实际写入宿主系统')
    .option('--home <dir>', '指定 CONTENT_STUDIO_HOME 目录')
    .action(async (options: { dryRun?: boolean; home?: string }) => {
      const studioHome = resolveStudioHome(options.home)
      const cliBinPath =
        process.env.WECHATSYNC_CLI_BIN || (process.argv[1] ? path.resolve(process.argv[1]) : 'wechatsync')
      const result = await syncHostSchedules(studioHome, cliBinPath, {
        dryRun: Boolean(options.dryRun),
      })

      if (options.dryRun) {
        console.log(chalk.yellow('(dry-run 模式，以下为预览内容)'))
        console.log(result.preview || '(无启用的定时任务)')
      } else {
        console.log(
          chalk.green(
            `✓ 已同步 ${result.applied.length} 个定时任务${result.applied.length > 0 ? `: ${result.applied.join(', ')}` : ''}`,
          ),
        )
      }
    })

  scheduleCmd
    .command('run <schedule-id>')
    .description('立即执行指定的定时任务')
    .option('--no-jitter', '跳过随机抖动延迟')
    .option('--home <dir>', '指定 CONTENT_STUDIO_HOME 目录')
    .action(async (scheduleId: string, options: { jitter?: boolean; home?: string }) => {
      const studioHome = resolveStudioHome(options.home)
      const result = await runScheduledJob({
        studioHome,
        scheduleId,
        skipJitter: options.jitter === false,
      })

      console.log(`任务 ${result.scheduleId}: ${result.status} (mode=${result.mode})`)
      if (result.batchId) {
        console.log(`  Batch ID: ${result.batchId}`)
      }
      console.log(`  运行报告: ${result.logPath}`)
      if (result.draftUrls.length > 0) {
        console.log('  草稿链接:')
        for (const url of result.draftUrls) {
          console.log(`    - ${url}`)
        }
      }
      if (result.error) {
        console.error(chalk.red(`  错误: ${result.error}`))
      }
      if (result.status === 'failed') {
        process.exitCode = 1
      }
    })
}
