import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { ScheduleConfig } from '../types'
import { loadSchedulesConfig, resolveStudioHome, writeFileAtomic } from '../workspace'

const execFileAsync = promisify(execFile)

const CRONTAB_BEGIN = '# BEGIN content-studio'
const CRONTAB_END = '# END content-studio'

interface LaunchdCalendarInterval {
  Minute?: number
  Hour?: number
  Day?: number
  Month?: number
  Weekday?: number
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function sanitizeLabelSegment(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, '-')
}

function parseCronField(
  field: string,
  min: number,
  max: number,
  normalizeSunday = false,
): number[] | null {
  const trimmed = field.trim()
  if (trimmed === '*') {
    return null
  }

  const values = new Set<number>()
  for (const part of trimmed.split(',')) {
    const [rangePart, stepPart] = part.split('/')
    const step = stepPart !== undefined ? Number.parseInt(stepPart, 10) : 1
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step in field "${field}"`)
    }

    let start: number
    let end: number
    if (rangePart === '*') {
      start = min
      end = max
    } else if (rangePart.includes('-')) {
      const [rawStart, rawEnd] = rangePart.split('-')
      start = Number.parseInt(rawStart, 10)
      end = Number.parseInt(rawEnd, 10)
      if (!Number.isInteger(start) || !Number.isInteger(end) || start > end) {
        throw new Error(`Invalid cron range "${part}" in field "${field}"`)
      }
    } else {
      const single = Number.parseInt(rangePart, 10)
      if (!Number.isInteger(single)) {
        throw new Error(`Invalid cron value "${part}" in field "${field}"`)
      }
      start = single
      end = stepPart !== undefined ? max : single
    }

    if (start < min || end > max) {
      throw new Error(`Cron value out of bounds (${min}-${max}) in field "${field}"`)
    }

    for (let v = start; v <= end; v += step) {
      values.add(normalizeSunday && v === 7 ? 0 : v)
    }
  }

  return Array.from(values).sort((a, b) => a - b)
}

function parseCronToCalendarIntervals(cronExpr: string): LaunchdCalendarInterval[] {
  const fields = cronExpr.trim().split(/\s+/)
  if (fields.length !== 5) {
    throw new Error(`Expected 5-field cron expression, got "${cronExpr}"`)
  }

  const minutes = parseCronField(fields[0], 0, 59)
  const hours = parseCronField(fields[1], 0, 23)
  const days = parseCronField(fields[2], 1, 31)
  const months = parseCronField(fields[3], 1, 12)
  const weekdays = parseCronField(fields[4], 0, 7, true)

  const minuteList: Array<number | undefined> = minutes ?? [undefined]
  const hourList: Array<number | undefined> = hours ?? [undefined]
  const dayList: Array<number | undefined> = days ?? [undefined]
  const monthList: Array<number | undefined> = months ?? [undefined]
  const weekdayList: Array<number | undefined> = weekdays ?? [undefined]

  const intervals: LaunchdCalendarInterval[] = []
  for (const Month of monthList) {
    for (const Day of dayList) {
      for (const Weekday of weekdayList) {
        for (const Hour of hourList) {
          for (const Minute of minuteList) {
            const entry: LaunchdCalendarInterval = {}
            if (Month !== undefined) entry.Month = Month
            if (Day !== undefined) entry.Day = Day
            if (Weekday !== undefined) entry.Weekday = Weekday
            if (Hour !== undefined) entry.Hour = Hour
            if (Minute !== undefined) entry.Minute = Minute
            intervals.push(entry)
          }
        }
      }
    }
  }

  return intervals
}

function renderIntervalDict(interval: LaunchdCalendarInterval, indent: string): string {
  const lines = [`${indent}<dict>`]
  const orderedKeys: Array<keyof LaunchdCalendarInterval> = [
    'Month',
    'Day',
    'Weekday',
    'Hour',
    'Minute',
  ]
  for (const key of orderedKeys) {
    const value = interval[key]
    if (value !== undefined) {
      lines.push(`${indent}  <key>${key}</key>`)
      lines.push(`${indent}  <integer>${value}</integer>`)
    }
  }
  lines.push(`${indent}</dict>`)
  return lines.join('\n')
}

export function renderLaunchdPlist(
  schedule: ScheduleConfig,
  cliBinPath: string,
  studioHome: string,
): string {
  const label = `com.wechatsync.content-studio.${sanitizeLabelSegment(schedule.id)}`
  const intervals = parseCronToCalendarIntervals(schedule.cron)
  const resolvedHome = resolveStudioHome(studioHome)
  const safeLogId = sanitizeLabelSegment(schedule.id)
  const stdoutPath = path.join(resolvedHome, 'logs', `launchd-${safeLogId}.out.log`)
  const stderrPath = path.join(resolvedHome, 'logs', `launchd-${safeLogId}.err.log`)

  const calendarXml =
    intervals.length === 1
      ? renderIntervalDict(intervals[0], '  ')
      : [
          '  <array>',
          ...intervals.map((interval) => renderIntervalDict(interval, '    ')),
          '  </array>',
        ].join('\n')

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xmlEscape(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${xmlEscape(cliBinPath)}</string>`,
    '    <string>studio</string>',
    '    <string>schedule</string>',
    '    <string>run</string>',
    `    <string>${xmlEscape(schedule.id)}</string>`,
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>CONTENT_STUDIO_HOME</key>',
    `    <string>${xmlEscape(resolvedHome)}</string>`,
    '  </dict>',
    '  <key>StartCalendarInterval</key>',
    calendarXml,
    '  <key>StandardOutPath</key>',
    `  <string>${xmlEscape(stdoutPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xmlEscape(stderrPath)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
}

function shellQuote(value: string): string {
  return `"${value.replace(/(["\\$`])/g, '\\$1')}"`
}

export function renderCrontabBlock(
  schedules: ScheduleConfig[],
  cliBinPath: string,
  studioHome: string,
): string {
  const resolvedHome = resolveStudioHome(studioHome)
  const enabled = schedules.filter((s) => s.enabled)
  const lines: string[] = [CRONTAB_BEGIN]

  for (const schedule of enabled) {
    const safeLogId = sanitizeLabelSegment(schedule.id)
    const logFile = path.join(resolvedHome, 'logs', `cron-${safeLogId}.log`)
    lines.push(
      `${schedule.cron.trim()} CONTENT_STUDIO_HOME=${shellQuote(resolvedHome)} ${shellQuote(cliBinPath)} studio schedule run ${shellQuote(schedule.id)} >> ${shellQuote(logFile)} 2>&1`,
    )
  }

  lines.push(CRONTAB_END)
  return `${lines.join('\n')}\n`
}

export function mergeCrontabContent(existingCrontab: string, block: string): string {
  const normalizedBlock = block.trimEnd()
  const blockPattern = new RegExp(
    `${CRONTAB_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${CRONTAB_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
    'm',
  )

  if (blockPattern.test(existingCrontab)) {
    const replaced = existingCrontab.replace(blockPattern, normalizedBlock)
    return replaced.endsWith('\n') ? replaced : `${replaced}\n`
  }

  const trimmedExisting = existingCrontab.trimEnd()
  if (!trimmedExisting) {
    return `${normalizedBlock}\n`
  }
  return `${trimmedExisting}\n${normalizedBlock}\n`
}

async function readHostCrontab(): Promise<string> {
  try {
    const { stdout } = await execFileAsync('crontab', ['-l'])
    return stdout
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr ?? ''
    if (/no crontab/i.test(stderr)) {
      return ''
    }
    throw err
  }
}

async function writeHostCrontab(content: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn('crontab', ['-'], { stdio: ['pipe', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString()
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) {
        resolve()
      } else {
        reject(new Error(`crontab install failed (exit ${code}): ${stderr.trim()}`))
      }
    })
    child.stdin?.end(content, 'utf8')
  })
}

export interface SyncHostSchedulesOptions {
  dryRun?: boolean
  platform?: NodeJS.Platform
  launchAgentsDir?: string
  execFileImpl?: (file: string, args: readonly string[]) => Promise<{ stdout: string; stderr: string }>
}

const LAUNCHD_LABEL_PREFIX = 'com.wechatsync.content-studio.'

export async function syncHostSchedules(
  studioHome: string,
  cliBinPath: string,
  options: SyncHostSchedulesOptions = {},
): Promise<{ applied: string[]; preview: string }> {
  const resolvedHome = resolveStudioHome(studioHome)
  const schedules = await loadSchedulesConfig(resolvedHome)
  const enabledSchedules = schedules.filter((s) => s.enabled)
  const platform = options.platform ?? process.platform
  const dryRun = options.dryRun ?? false
  const runExecFile = options.execFileImpl ?? execFileAsync

  if (platform === 'darwin') {
    const renderedEntries = enabledSchedules.map((schedule) => ({
      schedule,
      label: `${LAUNCHD_LABEL_PREFIX}${sanitizeLabelSegment(schedule.id)}`,
      xml: renderLaunchdPlist(schedule, cliBinPath, resolvedHome),
    }))

    const preview = renderedEntries
      .map((entry) => `<!-- ${entry.label}.plist -->\n${entry.xml}`)
      .join('\n')

    if (dryRun) {
      return { applied: [], preview }
    }

    const launchAgentsDir =
      options.launchAgentsDir ?? path.join(os.homedir(), 'Library', 'LaunchAgents')
    await fs.mkdir(launchAgentsDir, { recursive: true })

    // Unload and remove stale managed plists for disabled or deleted schedules
    const expectedFilenames = new Set(renderedEntries.map((entry) => `${entry.label}.plist`))
    const existingFiles = await fs.readdir(launchAgentsDir)
    for (const file of existingFiles) {
      if (
        file.startsWith(LAUNCHD_LABEL_PREFIX) &&
        file.endsWith('.plist') &&
        !expectedFilenames.has(file)
      ) {
        const stalePath = path.join(launchAgentsDir, file)
        await runExecFile('launchctl', ['unload', stalePath]).catch(() => undefined)
        await fs.rm(stalePath, { force: true })
      }
    }

    const applied: string[] = []
    for (const entry of renderedEntries) {
      const plistPath = path.join(launchAgentsDir, `${entry.label}.plist`)
      await writeFileAtomic(plistPath, entry.xml)
      await runExecFile('launchctl', ['unload', plistPath]).catch(() => undefined)
      await runExecFile('launchctl', ['load', plistPath])
      applied.push(entry.schedule.id)
    }

    return { applied, preview }
  }

  const block = renderCrontabBlock(schedules, cliBinPath, resolvedHome)
  if (dryRun) {
    return { applied: [], preview: block }
  }

  const existing = await readHostCrontab()
  const merged = mergeCrontabContent(existing, block)
  await writeHostCrontab(merged)

  return {
    applied: enabledSchedules.map((s) => s.id),
    preview: block,
  }
}
