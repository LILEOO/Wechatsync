import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { BatchManifest, ScheduleConfig, ScheduleMode } from '../types'
import {
  assertSafeBatchId,
  ensureStudioWorkspace,
  loadAccountsConfig,
  loadRoutingPresets,
  loadSchedulesConfig,
  readManifest,
  saveSchedulesConfig,
  writeFileAtomic,
} from '../workspace'
import {
  checkAccountsHealth,
  type AccountHealthCheckResult,
} from '../dispatch/risk-control'
import { planBatchDistribution } from '../dispatch/planner'
import { BatchDispatcher, type BatchExecutionSummary } from '../dispatch/dispatcher'

export interface ClaudeInvocationResult {
  batchId: string
  exitCode: number
  stderr?: string
}

export interface RunScheduledJobParams {
  studioHome: string
  scheduleId: string
  skipJitter?: boolean
  invokeClaude?: (prompt: string, cwd: string) => Promise<ClaudeInvocationResult>
  notifyWebhook?: (url: string, payload: unknown) => Promise<void>
  sleepImpl?: (ms: number) => Promise<void>
  rngImpl?: () => number
  checkHealthImpl?: typeof checkAccountsHealth
  dispatcher?: BatchDispatcher
  dispatchSleepImpl?: (ms: number) => Promise<void>
  vaultMasterKey?: string
  fetchImpl?: typeof fetch
  now?: () => Date
}

export interface ScheduleRunResult {
  scheduleId: string
  mode: ScheduleMode
  status: 'completed' | 'skipped_unhealthy' | 'failed'
  phase1Invoked: boolean
  phase2Invoked: boolean
  batchId?: string
  logPath: string
  healthChecks: AccountHealthCheckResult[]
  dispatchSummary?: BatchExecutionSummary
  draftUrls: string[]
  error?: string
  webhookError?: string
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function formatTimestampForFilename(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-').replace(/Z$/, 'Z')
}

function sanitizeIdForFilename(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, '_')
}

async function listBatchDirs(batchesDir: string): Promise<Set<string>> {
  try {
    const entries = await fs.readdir(batchesDir, { withFileTypes: true })
    return new Set(entries.filter((e) => e.isDirectory()).map((e) => e.name))
  } catch {
    return new Set()
  }
}

const MAX_STDERR_TAIL_BYTES = 4096

async function defaultInvokeClaude(prompt: string, cwd: string): Promise<ClaudeInvocationResult> {
  const batchesDir = path.join(cwd, 'batches')
  const before = await listBatchDirs(batchesDir)

  const { exitCode, stdout, stderr } = await new Promise<{
    exitCode: number
    stdout: string
    stderr: string
  }>((resolve, reject) => {
    const child = spawn('claude', ['-p', prompt], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        CONTENT_STUDIO_HOME: cwd,
      },
    })

    let out = ''
    let errTail = ''
    child.stdout?.on('data', (chunk: Buffer | string) => {
      out += chunk.toString()
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      errTail += chunk.toString()
      if (errTail.length > MAX_STDERR_TAIL_BYTES) {
        errTail = errTail.slice(-MAX_STDERR_TAIL_BYTES)
      }
    })
    child.on('error', reject)
    child.on('close', (code) => {
      resolve({ exitCode: code ?? 1, stdout: out, stderr: errTail.trim() })
    })
  })

  const match = /BATCH_ID\s*[:=]\s*([a-zA-Z0-9._-]+)/i.exec(stdout)
  if (match?.[1]) {
    return { batchId: match[1], exitCode, ...(stderr ? { stderr } : {}) }
  }

  const after = await listBatchDirs(batchesDir)
  const created = Array.from(after)
    .filter((name) => !before.has(name))
    .sort()
  const batchId = created[created.length - 1] ?? ''
  return { batchId, exitCode, ...(stderr ? { stderr } : {}) }
}

async function sendWebhookNotificationSafe(
  url: string | undefined,
  payload: unknown,
  notifyWebhook?: (url: string, payload: unknown) => Promise<void>,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  if (!url) return undefined
  try {
    if (notifyWebhook) {
      await notifyWebhook(url, payload)
      return undefined
    }
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (!res.ok) {
      return `Webhook POST to ${url} failed with HTTP ${res.status}`
    }
    return undefined
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

function buildPhase1Prompt(params: {
  studioHome: string
  schedule: ScheduleConfig
  style: string
  healthyAccountIds: string[]
}): string {
  const { studioHome, schedule, style, healthyAccountIds } = params
  const lines = [
    'Use the content-studio workflow to execute a scheduled content creation batch.',
    `- Studio workspace: ${studioHome}`,
    `- Schedule ID: ${schedule.id}`,
    `- Style profile: ${style}`,
    `- Target accounts: ${healthyAccountIds.join(', ') || '(auto)'}`,
  ]

  if (schedule.articleCount !== undefined) {
    lines.push(`- Article count: ${schedule.articleCount}`)
  }
  if (schedule.topicPrompt) {
    lines.push(`- Topic / brief: ${schedule.topicPrompt}`)
  }

  lines.push(
    '',
    'Requirements:',
    '1. Generate the articles according to the selected style profile and run self-check.',
    '2. Write the generated articles and batch metadata to `batches/<batchId>/manifest.json`.',
    '3. Do NOT run publishing or dispatch yourself; output `BATCH_ID=<batchId>` on its own line and exit immediately.',
  )

  return lines.join('\n')
}

async function updateScheduleLastRun(
  studioHome: string,
  scheduleId: string,
  isoTimestamp: string,
): Promise<void> {
  const schedules = await loadSchedulesConfig(studioHome)
  const updated = schedules.map((item) =>
    item.id === scheduleId ? { ...item, lastRunAt: isoTimestamp } : item,
  )
  await saveSchedulesConfig(studioHome, updated)
}

function buildMarkdownReport(params: {
  schedule: ScheduleConfig
  mode: ScheduleMode
  status: ScheduleRunResult['status']
  timestamp: string
  healthChecks: AccountHealthCheckResult[]
  batchId?: string
  manifest?: BatchManifest | null
  dispatchSummary?: BatchExecutionSummary
  draftUrls: string[]
  error?: string
}): string {
  const {
    schedule,
    mode,
    status,
    timestamp,
    healthChecks,
    batchId,
    manifest,
    dispatchSummary,
    draftUrls,
    error,
  } = params

  const lines: string[] = [
    `# Scheduled Run Report: ${schedule.id}`,
    '',
    `- **Timestamp:** ${timestamp}`,
    `- **Mode:** \`${mode}\``,
    `- **Status:** \`${status}\``,
  ]

  if (batchId) {
    lines.push(`- **Batch ID:** \`${batchId}\``)
  }
  if (error) {
    lines.push(`- **Error:** ${error}`)
  }

  if (healthChecks.length > 0) {
    lines.push('', '## Pre-flight Account Health', '')
    for (const check of healthChecks) {
      const detail = check.reason ? ` — ${check.reason}` : ''
      lines.push(`- \`${check.accountId}\` (${check.platform}): **${check.status}**${detail}`)
    }
  }

  if (manifest && manifest.articles.length > 0) {
    lines.push('', '## Generated Articles', '')
    for (const article of manifest.articles) {
      lines.push(`- \`${article.articleId}\`: ${article.title} (\`${article.sourcePath}\`)`)
    }
  }

  if (dispatchSummary) {
    lines.push(
      '',
      '## Phase 2 Dispatch Summary',
      '',
      `- Total: ${dispatchSummary.total}`,
      `- Synced: ${dispatchSummary.synced}`,
      `- Failed: ${dispatchSummary.failed}`,
      `- Skipped: ${dispatchSummary.skipped}`,
      `- Skipped (Risk Control): ${dispatchSummary.skippedRiskControl}`,
      `- Cancelled: ${dispatchSummary.cancelled}`,
    )
    if (dispatchSummary.pausedAccounts.length > 0) {
      lines.push(`- Paused Accounts: ${dispatchSummary.pausedAccounts.join(', ')}`)
    }
  }

  if (draftUrls.length > 0) {
    lines.push('', '## Draft URLs', '')
    for (const url of draftUrls) {
      lines.push(`- ${url}`)
    }
  }

  lines.push('')
  return lines.join('\n')
}

export async function runScheduledJob(params: RunScheduledJobParams): Promise<ScheduleRunResult> {
  const {
    studioHome,
    scheduleId,
    skipJitter = false,
    invokeClaude = defaultInvokeClaude,
    notifyWebhook,
    sleepImpl = defaultSleep,
    rngImpl = Math.random,
    checkHealthImpl = checkAccountsHealth,
    dispatchSleepImpl,
    vaultMasterKey,
    fetchImpl,
    now = () => new Date(),
  } = params

  const paths = await ensureStudioWorkspace(studioHome)
  const schedules = await loadSchedulesConfig(paths.root)
  const schedule = schedules.find((s) => s.id === scheduleId)
  if (!schedule) {
    throw new Error(`Schedule "${scheduleId}" not found in "${paths.schedulesConfigPath}"`)
  }

  const mode: ScheduleMode = schedule.mode ?? 'auto_draft'
  const presets = await loadRoutingPresets(paths.root)
  const preset = schedule.preset ? presets[schedule.preset] : undefined

  let targetAccountIds: string[]
  if (schedule.accounts && schedule.accounts.length > 0) {
    targetAccountIds = schedule.accounts
  } else if (preset && preset.accounts.length > 0) {
    targetAccountIds = preset.accounts
  } else {
    const allAccounts = await loadAccountsConfig(paths.root)
    targetAccountIds = allAccounts.filter((a) => a.enabled).map((a) => a.id)
  }

  if (!skipJitter && schedule.jitterMinutes > 0) {
    const jitterMs = Math.round(Math.min(1, Math.max(0, rngImpl())) * schedule.jitterMinutes * 60 * 1000)
    if (jitterMs > 0) {
      await sleepImpl(jitterMs)
    }
  }

  const runDate = now()
  const timestamp = runDate.toISOString()
  const logFilename = `schedule-${sanitizeIdForFilename(schedule.id)}-${formatTimestampForFilename(runDate)}.md`
  const logPath = path.join(paths.logsDir, logFilename)

  // Pre-flight health check before spending LLM tokens on Phase 1
  const healthChecks =
    targetAccountIds.length > 0
      ? await checkHealthImpl(paths.root, targetAccountIds, {
          vaultMasterKey,
          fetchImpl,
        })
      : []

  const healthyAccounts = healthChecks.filter(
    (c) => c.status === 'healthy' || c.status === 'expiring_soon',
  )

  if (targetAccountIds.length > 0 && healthyAccounts.length === 0) {
    const report = buildMarkdownReport({
      schedule,
      mode,
      status: 'skipped_unhealthy',
      timestamp,
      healthChecks,
      draftUrls: [],
      error: 'All target accounts are expired or paused_risk_control; Phase 1 skipped.',
    })
    await writeFileAtomic(logPath, report)

    const webhookError = await sendWebhookNotificationSafe(
      schedule.webhookUrl,
      {
        event: 'schedule_skipped_unhealthy',
        scheduleId: schedule.id,
        mode,
        status: 'skipped_unhealthy',
        timestamp,
        logPath,
        unhealthyAccounts: healthChecks,
      },
      notifyWebhook,
      fetchImpl,
    )

    return {
      scheduleId: schedule.id,
      mode,
      status: 'skipped_unhealthy',
      phase1Invoked: false,
      phase2Invoked: false,
      logPath,
      healthChecks,
      draftUrls: [],
      error: 'All target accounts are expired or paused_risk_control',
      ...(webhookError ? { webhookError } : {}),
    }
  }

  // Phase 1: Creative generation via `claude -p`
  const style = schedule.style ?? preset?.style ?? 'default'
  const prompt = buildPhase1Prompt({
    studioHome: paths.root,
    schedule,
    style,
    healthyAccountIds: healthyAccounts.map((a) => a.accountId),
  })

  let claudeResult: ClaudeInvocationResult
  try {
    claudeResult = await invokeClaude(prompt, paths.root)
  } catch (err) {
    const error = `Phase 1 claude invocation failed: ${err instanceof Error ? err.message : String(err)}`
    const report = buildMarkdownReport({
      schedule,
      mode,
      status: 'failed',
      timestamp,
      healthChecks,
      draftUrls: [],
      error,
    })
    await writeFileAtomic(logPath, report)

    const webhookError = await sendWebhookNotificationSafe(
      schedule.webhookUrl,
      {
        event: 'schedule_failed',
        scheduleId: schedule.id,
        mode,
        status: 'failed',
        timestamp,
        logPath,
        error,
      },
      notifyWebhook,
      fetchImpl,
    )

    return {
      scheduleId: schedule.id,
      mode,
      status: 'failed',
      phase1Invoked: true,
      phase2Invoked: false,
      logPath,
      healthChecks,
      draftUrls: [],
      error,
      ...(webhookError ? { webhookError } : {}),
    }
  }

  if (claudeResult.exitCode !== 0 || !claudeResult.batchId) {
    const stderrSuffix = claudeResult.stderr ? `: ${claudeResult.stderr}` : ''
    const error =
      claudeResult.exitCode !== 0
        ? `Phase 1 claude exited with code ${claudeResult.exitCode}${stderrSuffix}`
        : 'Phase 1 claude did not produce a batchId'
    const report = buildMarkdownReport({
      schedule,
      mode,
      status: 'failed',
      timestamp,
      healthChecks,
      batchId: claudeResult.batchId || undefined,
      draftUrls: [],
      error,
    })
    await writeFileAtomic(logPath, report)

    const webhookError = await sendWebhookNotificationSafe(
      schedule.webhookUrl,
      {
        event: 'schedule_failed',
        scheduleId: schedule.id,
        mode,
        status: 'failed',
        batchId: claudeResult.batchId || undefined,
        timestamp,
        logPath,
        error,
      },
      notifyWebhook,
      fetchImpl,
    )

    return {
      scheduleId: schedule.id,
      mode,
      status: 'failed',
      phase1Invoked: true,
      phase2Invoked: false,
      batchId: claudeResult.batchId || undefined,
      logPath,
      healthChecks,
      draftUrls: [],
      error,
      ...(webhookError ? { webhookError } : {}),
    }
  }

  const batchId = assertSafeBatchId(claudeResult.batchId)
  const manifestPath = path.join(paths.batchesDir, batchId, 'manifest.json')

  if (mode === 'generate_only') {
    let manifest: BatchManifest | null = null
    try {
      manifest = await readManifest(manifestPath)
    } catch {
      manifest = null
    }

    const report = buildMarkdownReport({
      schedule,
      mode,
      status: 'completed',
      timestamp,
      healthChecks,
      batchId,
      manifest,
      draftUrls: [],
    })
    await writeFileAtomic(logPath, report)
    await updateScheduleLastRun(paths.root, schedule.id, timestamp)

    const webhookError = await sendWebhookNotificationSafe(
      schedule.webhookUrl,
      {
        event: 'schedule_completed',
        scheduleId: schedule.id,
        mode,
        status: 'completed',
        batchId,
        timestamp,
        logPath,
        draftUrls: [],
      },
      notifyWebhook,
      fetchImpl,
    )

    return {
      scheduleId: schedule.id,
      mode,
      status: 'completed',
      phase1Invoked: true,
      phase2Invoked: false,
      batchId,
      logPath,
      healthChecks,
      draftUrls: [],
      ...(webhookError ? { webhookError } : {}),
    }
  }

  // Phase 2: Deterministic dispatch via BatchDispatcher
  let dispatchSummary: BatchExecutionSummary
  let draftUrls: string[]
  try {
    const plan = await planBatchDistribution({
      studioHome: paths.root,
      batchId,
    })
    const dispatcher =
      params.dispatcher ??
      new BatchDispatcher({
        vaultMasterKey,
        fetchImpl,
      })

    dispatchSummary = await dispatcher.execute({
      studioHome: paths.root,
      batchId,
      plan,
      sleepImpl: dispatchSleepImpl,
    })

    const updatedManifest = await readManifest(manifestPath)
    draftUrls = updatedManifest.dispatches
      .map((d) => d.postUrl)
      .filter((url): url is string => typeof url === 'string' && url.length > 0)

    const report = buildMarkdownReport({
      schedule,
      mode,
      status: 'completed',
      timestamp,
      healthChecks,
      batchId,
      manifest: updatedManifest,
      dispatchSummary,
      draftUrls,
    })
    await writeFileAtomic(logPath, report)
    await updateScheduleLastRun(paths.root, schedule.id, timestamp)
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    let manifest: BatchManifest | null = null
    try {
      manifest = await readManifest(manifestPath)
    } catch {
      manifest = null
    }

    const report = buildMarkdownReport({
      schedule,
      mode,
      status: 'failed',
      timestamp,
      healthChecks,
      batchId,
      manifest,
      draftUrls: [],
      error,
    })
    await writeFileAtomic(logPath, report)

    const webhookError = await sendWebhookNotificationSafe(
      schedule.webhookUrl,
      {
        event: 'schedule_failed',
        scheduleId: schedule.id,
        mode,
        status: 'failed',
        batchId,
        timestamp,
        logPath,
        error,
      },
      notifyWebhook,
      fetchImpl,
    )

    return {
      scheduleId: schedule.id,
      mode,
      status: 'failed',
      phase1Invoked: true,
      phase2Invoked: true,
      batchId,
      logPath,
      healthChecks,
      draftUrls: [],
      error,
      ...(webhookError ? { webhookError } : {}),
    }
  }

  // Deliver completion webhook outside Phase 2 try/catch so notification failures
  // never overwrite an already-completed run report or flip status to failed.
  const webhookError = await sendWebhookNotificationSafe(
    schedule.webhookUrl,
    {
      event: 'schedule_completed',
      scheduleId: schedule.id,
      mode,
      status: 'completed',
      batchId,
      timestamp,
      logPath,
      summary: dispatchSummary,
      draftUrls,
    },
    notifyWebhook,
    fetchImpl,
  )

  return {
    scheduleId: schedule.id,
    mode,
    status: 'completed',
    phase1Invoked: true,
    phase2Invoked: true,
    batchId,
    logPath,
    healthChecks,
    dispatchSummary,
    draftUrls,
    ...(webhookError ? { webhookError } : {}),
  }
}
