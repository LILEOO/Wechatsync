import fs from 'node:fs/promises'
import path from 'node:path'
import {
  JobManager,
  RiskControlStore,
  ScheduleConfigSchema,
  checkAccountsHealth,
  getStudioPaths,
  loadAccountsConfig,
  loadRiskControlConfig,
  loadSchedulesConfig,
  planBatchDistribution,
  resolveStudioHome,
  runScheduledJob,
  saveSchedulesConfig,
  syncHostSchedules,
  type ScheduleConfig,
} from '@wechatsync/studio-engine'

export interface McpToolDefinition {
  name: string
  description: string
  inputSchema: {
    type: 'object'
    properties: Record<string, unknown>
    required?: string[]
  }
}

export interface StudioToolDeps {
  jobManager?: JobManager
  checkAccountsHealthImpl?: typeof checkAccountsHealth
  runScheduledJobImpl?: typeof runScheduledJob
  syncHostSchedulesImpl?: typeof syncHostSchedules
}

const SUPPORTED_COVER_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp'])

export const STUDIO_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: 'list_accounts',
    description:
      '列出 Content Studio 已配置的多平台账号，合并实时风控健康状态与今日发布配额（todayCount / dailyLimit）。不暴露任何密钥或 Cookie。',
    inputSchema: {
      type: 'object',
      properties: {
        studioHome: {
          type: 'string',
          description: '可选，覆盖 CONTENT_STUDIO_HOME 路径',
        },
        platform: {
          type: 'string',
          description: '可选，按平台 ID 过滤（如 weixin、zhihu、juejin）',
        },
        enabledOnly: {
          type: 'boolean',
          description: '可选，仅返回 enabled=true 的账号',
        },
      },
    },
  },
  {
    name: 'check_accounts_health',
    description:
      '主动探测指定账号（或全部账号）的登录态与风控健康状态，不依赖 Chrome Extension。',
    inputSchema: {
      type: 'object',
      properties: {
        studioHome: {
          type: 'string',
          description: '可选，覆盖 CONTENT_STUDIO_HOME 路径',
        },
        accountIds: {
          type: 'array',
          items: { type: 'string' },
          description: '可选，要检测的账号 ID 列表；省略则检测所有账号',
        },
      },
    },
  },
  {
    name: 'list_styles_and_materials',
    description:
      '扫描 Content Studio 写作风格（styles/*/SKILL.md 及兼容工作区 skills）、素材库（materials/*）与封面图池数量统计。',
    inputSchema: {
      type: 'object',
      properties: {
        studioHome: {
          type: 'string',
          description: '可选，覆盖 CONTENT_STUDIO_HOME 路径',
        },
        workspaceDirs: {
          type: 'array',
          items: { type: 'string' },
          description: '可选，额外扫描 .agents/skills 与 .claude/skills 的工作区目录列表',
        },
      },
    },
  },
  {
    name: 'plan_batch_distribution',
    description:
      '对指定批次执行分发预演（dry-run），校验一文一号、每日配额、账号健康状态与封面图池，返回 DistributionPlan。',
    inputSchema: {
      type: 'object',
      properties: {
        studioHome: {
          type: 'string',
          description: '可选，覆盖 CONTENT_STUDIO_HOME 路径',
        },
        batchId: {
          type: 'string',
          description: '批次 ID（对应 batches/<batchId>/manifest.json）',
        },
        routingOverrides: {
          type: 'object',
          description: '可选，按 articleId 覆盖目标账号 ID 列表（Record<string, string[]>）',
          additionalProperties: {
            type: 'array',
            items: { type: 'string' },
          },
        },
        allowDuplicateOnSamePlatform: {
          type: 'boolean',
          description: '可选，是否允许同一篇文章分发到同平台多个账号，默认 false',
        },
        retryFailedOnly: {
          type: 'boolean',
          description: '可选，是否仅重试此前失败（或内容已变更）的分发项，默认 false',
        },
      },
      required: ['batchId'],
    },
  },
  {
    name: 'execute_batch_sync',
    description:
      '将批次分发任务入队并拉起后台独立 Worker 进程异步执行，立即返回 jobId 以便轮询进度（避免 MCP 超时）。',
    inputSchema: {
      type: 'object',
      properties: {
        studioHome: {
          type: 'string',
          description: '可选，覆盖 CONTENT_STUDIO_HOME 路径',
        },
        batchId: {
          type: 'string',
          description: '要执行的批次 ID',
        },
        routingOverrides: {
          type: 'object',
          description: '可选，按 articleId 覆盖目标账号 ID 列表',
          additionalProperties: {
            type: 'array',
            items: { type: 'string' },
          },
        },
        allowDuplicateOnSamePlatform: {
          type: 'boolean',
          description: '可选，是否允许同一篇文章分发到同平台多个账号，默认 false',
        },
        retryFailedOnly: {
          type: 'boolean',
          description: '可选，是否仅重试失败项，默认 false',
        },
      },
      required: ['batchId'],
    },
  },
  {
    name: 'get_batch_status',
    description:
      '按 jobId 或 batchId 查询后台批次任务状态与进度；两者均未提供时返回最近的任务列表。',
    inputSchema: {
      type: 'object',
      properties: {
        studioHome: {
          type: 'string',
          description: '可选，覆盖 CONTENT_STUDIO_HOME 路径',
        },
        jobId: {
          type: 'string',
          description: '任务 ID（如 job-20261126...）',
        },
        batchId: {
          type: 'string',
          description: '批次 ID（用于查找该批次最新的任务记录）',
        },
      },
    },
  },
  {
    name: 'cancel_batch',
    description: '请求取消正在运行或排队中的后台批次分发任务（设置 cancelRequested=true）。',
    inputSchema: {
      type: 'object',
      properties: {
        studioHome: {
          type: 'string',
          description: '可选，覆盖 CONTENT_STUDIO_HOME 路径',
        },
        jobId: {
          type: 'string',
          description: '要取消的任务 ID',
        },
      },
      required: ['jobId'],
    },
  },
  {
    name: 'manage_schedules',
    description:
      '管理定时创作与分发任务：支持 list / upsert / pause / enable / sync（同步宿主 crontab/launchd）/ run（立即执行），并持久化 schedules.yaml。',
    inputSchema: {
      type: 'object',
      properties: {
        studioHome: {
          type: 'string',
          description: '可选，覆盖 CONTENT_STUDIO_HOME 路径',
        },
        action: {
          type: 'string',
          enum: ['list', 'upsert', 'pause', 'enable', 'sync', 'run'],
          description: '操作类型',
        },
        scheduleId: {
          type: 'string',
          description: 'pause / enable / run 操作所需的定时任务 ID',
        },
        schedule: {
          type: 'object',
          description: 'upsert 操作所需的定时任务配置对象（包含 id、cron 等字段）',
        },
        dryRun: {
          type: 'boolean',
          description: 'sync 操作可选，是否仅预览生成的宿主配置而不实际写入',
        },
        skipJitter: {
          type: 'boolean',
          description: 'run 操作可选，是否跳过随机抖动延迟',
        },
        cliBinPath: {
          type: 'string',
          description: 'sync 操作可选，指定 wechatsync CLI 可执行文件路径',
        },
      },
      required: ['action'],
    },
  },
] as const

const STUDIO_TOOL_NAME_SET = new Set<string>(STUDIO_TOOL_DEFINITIONS.map((tool) => tool.name))

export function isStudioTool(name: string): boolean {
  return STUDIO_TOOL_NAME_SET.has(name)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
}

function asRoutingOverrides(value: unknown): Record<string, string[]> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: Record<string, string[]> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (Array.isArray(v)) {
      out[k] = v.filter((item): item is string => typeof item === 'string')
    }
  }
  return out
}

interface DiscoveredStyle {
  name: string
  description?: string
  source: 'studio' | 'workspace'
  path: string
}

interface DiscoveredMaterial {
  name: string
  type: 'directory' | 'file'
  path: string
  fileCount?: number
}

function parseSkillMetadata(
  content: string,
  fallbackName: string,
): { name: string; description?: string } {
  let name = fallbackName
  let description: string | undefined

  const fmMatch = /^---\s*\r?\n([\s\S]*?)\r?\n---/.exec(content)
  if (fmMatch) {
    const frontmatter = fmMatch[1]
    const nameMatch = /^name:\s*["']?(.+?)["']?\s*$/m.exec(frontmatter)
    if (nameMatch?.[1]) {
      name = nameMatch[1].trim()
    }
    const descMatch = /^description:\s*["']?(.+?)["']?\s*$/m.exec(frontmatter)
    if (descMatch?.[1]) {
      description = descMatch[1].trim()
    }
  }

  if (!description) {
    const h1Match = /^#\s+(.+)$/m.exec(content)
    if (h1Match?.[1]) {
      description = h1Match[1].trim()
    }
  }

  return { name, ...(description ? { description } : {}) }
}

async function scanSkillsDir(
  dirPath: string,
  source: 'studio' | 'workspace',
  seenPaths: Set<string>,
): Promise<DiscoveredStyle[]> {
  let entries
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return []
    }
    throw err
  }

  const found: DiscoveredStyle[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    if (!entry.isDirectory()) continue

    const skillFile = path.resolve(dirPath, entry.name, 'SKILL.md')
    if (seenPaths.has(skillFile)) continue

    try {
      const content = await fs.readFile(skillFile, 'utf8')
      seenPaths.add(skillFile)
      const meta = parseSkillMetadata(content, entry.name)
      found.push({
        name: meta.name,
        ...(meta.description ? { description: meta.description } : {}),
        source,
        path: skillFile,
      })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err
      }
    }
  }

  found.sort((a, b) => a.name.localeCompare(b.name))
  return found
}

async function countFilesRecursive(dirPath: string): Promise<number> {
  let entries
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return 0
    }
    throw err
  }

  let count = 0
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    if (entry.isDirectory()) {
      count += await countFilesRecursive(path.join(dirPath, entry.name))
    } else if (entry.isFile()) {
      count += 1
    }
  }
  return count
}

async function scanMaterialsDir(materialsDir: string): Promise<DiscoveredMaterial[]> {
  let entries
  try {
    entries = await fs.readdir(materialsDir, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return []
    }
    throw err
  }

  const results: DiscoveredMaterial[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const fullPath = path.join(materialsDir, entry.name)
    if (entry.isDirectory()) {
      const fileCount = await countFilesRecursive(fullPath)
      results.push({
        name: entry.name,
        type: 'directory',
        path: fullPath,
        fileCount,
      })
    } else if (entry.isFile()) {
      results.push({
        name: entry.name,
        type: 'file',
        path: fullPath,
      })
    }
  }

  results.sort((a, b) => a.name.localeCompare(b.name))
  return results
}

async function countCoverImages(dirPath: string): Promise<number> {
  let entries
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return 0
    }
    throw err
  }

  let count = 0
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith('.')) continue
    const ext = path.extname(entry.name).toLowerCase()
    if (SUPPORTED_COVER_EXTENSIONS.has(ext)) {
      count += 1
    }
  }
  return count
}

async function countCoverSubdirs(parentDir: string): Promise<Record<string, number>> {
  let entries
  try {
    entries = await fs.readdir(parentDir, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return {}
    }
    throw err
  }

  const counts: Record<string, number> = {}
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const count = await countCoverImages(path.join(parentDir, entry.name))
    if (count > 0) {
      counts[entry.name] = count
    }
  }
  return counts
}

async function handleListAccounts(
  studioHome: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const platformFilter = asString(args.platform)?.toLowerCase()
  const enabledOnly = asBoolean(args.enabledOnly) ?? false

  const [accounts, riskConfig] = await Promise.all([
    loadAccountsConfig(studioHome),
    loadRiskControlConfig(studioHome),
  ])
  const riskStore = new RiskControlStore(studioHome)

  const filtered = accounts.filter((account) => {
    if (platformFilter && account.platform.toLowerCase() !== platformFilter) {
      return false
    }
    if (enabledOnly && !account.enabled) {
      return false
    }
    return true
  })

  const enriched = await Promise.all(
    filtered.map(async (account) => {
      const [riskState, todayCount] = await Promise.all([
        riskStore.getAccountState(account.id),
        riskStore.getTodayCount(account.id),
      ])
      const effectiveHealthStatus = riskState.updatedAt ? riskState.status : account.healthStatus
      const dailyLimit =
        account.dailyLimit ??
        riskConfig.platformDailyLimits?.[account.platform] ??
        riskConfig.defaultDailyLimit

      return {
        ...account,
        configuredHealthStatus: account.healthStatus,
        healthStatus: effectiveHealthStatus,
        effectiveHealthStatus,
        ...(riskState.reason ? { healthReason: riskState.reason } : {}),
        todayCount,
        dailyLimit,
      }
    }),
  )

  return {
    studioHome,
    count: enriched.length,
    accounts: enriched,
  }
}

async function handleCheckAccountsHealth(
  studioHome: string,
  args: Record<string, unknown>,
  deps?: StudioToolDeps,
): Promise<unknown> {
  const accountIds = asStringArray(args.accountIds)
  const checkImpl = deps?.checkAccountsHealthImpl ?? checkAccountsHealth
  const results = await checkImpl(studioHome, accountIds)

  return {
    studioHome,
    checkedCount: results.length,
    results,
  }
}

async function handleListStylesAndMaterials(
  studioHome: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const paths = getStudioPaths(studioHome)
  const seenSkillPaths = new Set<string>()

  const studioStyles = await scanSkillsDir(paths.stylesDir, 'studio', seenSkillPaths)

  const workspaceRoots = new Set<string>([paths.root])
  const extraWorkspaces = asStringArray(args.workspaceDirs) ?? []
  for (const dir of extraWorkspaces) {
    workspaceRoots.add(path.resolve(dir))
  }

  const workspaceStyles: DiscoveredStyle[] = []
  for (const root of workspaceRoots) {
    for (const rel of [path.join('.agents', 'skills'), path.join('.claude', 'skills')]) {
      const discovered = await scanSkillsDir(path.join(root, rel), 'workspace', seenSkillPaths)
      workspaceStyles.push(...discovered)
    }
  }

  const [materials, defaultCount, byAccount, byStyle] = await Promise.all([
    scanMaterialsDir(paths.materialsDir),
    countCoverImages(paths.defaultCoversDir),
    countCoverSubdirs(path.join(paths.coversDir, 'by-account')),
    countCoverSubdirs(path.join(paths.coversDir, 'by-style')),
  ])

  const totalCovers =
    defaultCount +
    Object.values(byAccount).reduce((sum, n) => sum + n, 0) +
    Object.values(byStyle).reduce((sum, n) => sum + n, 0)

  return {
    studioHome: paths.root,
    styles: [...studioStyles, ...workspaceStyles],
    materials,
    covers: {
      total: totalCovers,
      defaultCount,
      byAccount,
      byStyle,
    },
  }
}

async function handlePlanBatchDistribution(
  studioHome: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const batchId = asString(args.batchId)
  if (!batchId) {
    throw new Error('plan_batch_distribution requires a non-empty "batchId" argument')
  }

  return planBatchDistribution({
    studioHome,
    batchId,
    routingOverrides: asRoutingOverrides(args.routingOverrides),
    allowDuplicateOnSamePlatform: asBoolean(args.allowDuplicateOnSamePlatform),
    retryFailedOnly: asBoolean(args.retryFailedOnly),
  })
}

async function handleExecuteBatchSync(
  studioHome: string,
  args: Record<string, unknown>,
  deps?: StudioToolDeps,
): Promise<unknown> {
  const batchId = asString(args.batchId)
  if (!batchId) {
    throw new Error('execute_batch_sync requires a non-empty "batchId" argument')
  }

  const jobManager = deps?.jobManager ?? new JobManager()
  return jobManager.enqueueBatchJob({
    studioHome,
    batchId,
    routingOverrides: asRoutingOverrides(args.routingOverrides),
    allowDuplicateOnSamePlatform: asBoolean(args.allowDuplicateOnSamePlatform),
    retryFailedOnly: asBoolean(args.retryFailedOnly),
  })
}

async function handleGetBatchStatus(
  studioHome: string,
  args: Record<string, unknown>,
  deps?: StudioToolDeps,
): Promise<unknown> {
  const jobManager = deps?.jobManager ?? new JobManager()
  const lookupId = asString(args.jobId) ?? asString(args.batchId)

  if (!lookupId) {
    const jobs = await jobManager.listJobs(studioHome)
    return { studioHome, count: jobs.length, jobs }
  }

  const record = await jobManager.getJobStatus(studioHome, lookupId)
  if (!record) {
    throw new Error(`Batch job "${lookupId}" not found in "${studioHome}"`)
  }
  return record
}

async function handleCancelBatch(
  studioHome: string,
  args: Record<string, unknown>,
  deps?: StudioToolDeps,
): Promise<unknown> {
  const jobId = asString(args.jobId)
  if (!jobId) {
    throw new Error('cancel_batch requires a non-empty "jobId" argument')
  }

  const jobManager = deps?.jobManager ?? new JobManager()
  return jobManager.cancelJob(studioHome, jobId)
}

async function handleManageSchedules(
  studioHome: string,
  args: Record<string, unknown>,
  deps?: StudioToolDeps,
): Promise<unknown> {
  const action = asString(args.action)
  if (!action) {
    throw new Error('manage_schedules requires an "action" argument')
  }

  switch (action) {
    case 'list': {
      const schedules = await loadSchedulesConfig(studioHome)
      return { studioHome, count: schedules.length, schedules }
    }

    case 'upsert': {
      const rawSchedule = args.schedule
      if (!rawSchedule || typeof rawSchedule !== 'object' || Array.isArray(rawSchedule)) {
        throw new Error('manage_schedules action "upsert" requires a "schedule" object')
      }
      const schedules = await loadSchedulesConfig(studioHome)
      const incoming = rawSchedule as Record<string, unknown>
      const incomingId = asString(incoming.id) ?? asString(args.scheduleId)
      const existingIndex = incomingId ? schedules.findIndex((s) => s.id === incomingId) : -1
      const mergedInput =
        existingIndex >= 0
          ? { ...schedules[existingIndex], ...incoming, id: incomingId }
          : { ...incoming, ...(incomingId ? { id: incomingId } : {}) }

      const validated: ScheduleConfig = ScheduleConfigSchema.parse(mergedInput)
      const nextSchedules = [...schedules]
      if (existingIndex >= 0) {
        nextSchedules[existingIndex] = validated
      } else {
        nextSchedules.push(validated)
      }
      await saveSchedulesConfig(studioHome, nextSchedules)
      return {
        studioHome,
        schedule: validated,
        schedules: nextSchedules,
      }
    }

    case 'pause':
    case 'enable': {
      const scheduleId = asString(args.scheduleId)
      if (!scheduleId) {
        throw new Error(`manage_schedules action "${action}" requires a "scheduleId" argument`)
      }
      const schedules = await loadSchedulesConfig(studioHome)
      const index = schedules.findIndex((s) => s.id === scheduleId)
      if (index < 0) {
        throw new Error(`Schedule "${scheduleId}" not found in "${studioHome}"`)
      }
      const updatedSchedule: ScheduleConfig = {
        ...schedules[index],
        enabled: action === 'enable',
      }
      const nextSchedules = [...schedules]
      nextSchedules[index] = updatedSchedule
      await saveSchedulesConfig(studioHome, nextSchedules)
      return {
        studioHome,
        schedule: updatedSchedule,
        schedules: nextSchedules,
      }
    }

    case 'sync': {
      const dryRun = asBoolean(args.dryRun) ?? false
      const cliBinPath =
        asString(args.cliBinPath) ?? process.env.WECHATSYNC_CLI_BIN ?? 'wechatsync'
      const syncImpl = deps?.syncHostSchedulesImpl ?? syncHostSchedules
      const result = await syncImpl(studioHome, cliBinPath, { dryRun })
      return {
        studioHome,
        dryRun,
        ...result,
      }
    }

    case 'run': {
      const scheduleId = asString(args.scheduleId)
      if (!scheduleId) {
        throw new Error('manage_schedules action "run" requires a "scheduleId" argument')
      }
      const skipJitter = asBoolean(args.skipJitter) ?? false
      const runImpl = deps?.runScheduledJobImpl ?? runScheduledJob
      return runImpl({
        studioHome,
        scheduleId,
        skipJitter,
      })
    }

    default:
      throw new Error(
        `Unsupported manage_schedules action "${action}". Expected one of: list, upsert, pause, enable, sync, run`,
      )
  }
}

export async function handleStudioToolCall(
  name: string,
  args: Record<string, unknown>,
  studioHome?: string,
  deps?: StudioToolDeps,
): Promise<unknown> {
  const safeArgs = args ?? {}
  const resolvedHome = resolveStudioHome(asString(safeArgs.studioHome) ?? studioHome)

  switch (name) {
    case 'list_accounts':
      return handleListAccounts(resolvedHome, safeArgs)
    case 'check_accounts_health':
      return handleCheckAccountsHealth(resolvedHome, safeArgs, deps)
    case 'list_styles_and_materials':
      return handleListStylesAndMaterials(resolvedHome, safeArgs)
    case 'plan_batch_distribution':
      return handlePlanBatchDistribution(resolvedHome, safeArgs)
    case 'execute_batch_sync':
      return handleExecuteBatchSync(resolvedHome, safeArgs, deps)
    case 'get_batch_status':
      return handleGetBatchStatus(resolvedHome, safeArgs, deps)
    case 'cancel_batch':
      return handleCancelBatch(resolvedHome, safeArgs, deps)
    case 'manage_schedules':
      return handleManageSchedules(resolvedHome, safeArgs, deps)
    default:
      throw new Error(`Unknown studio tool: ${name}`)
  }
}
