import { z } from 'zod'
import type { AuthResult, Cookie, SyncResult } from '@wechatsync/core'

export type { AuthResult, Cookie, SyncResult }

export const AccountChannelSchema = z.enum([
  'wechat-official-api',
  'node-cookie',
  'extension-bridge',
])
export type AccountChannel = z.infer<typeof AccountChannelSchema>

export const AccountHealthStatusSchema = z.enum([
  'healthy',
  'expiring_soon',
  'expired',
  'paused_risk_control',
])
export type AccountHealthStatus = z.infer<typeof AccountHealthStatusSchema>

export const AccountDescriptorSchema = z.object({
  id: z.string().min(1),
  platform: z.string().min(1),
  displayName: z.string().min(1),
  channel: AccountChannelSchema,
  enabled: z.boolean().default(true),
  healthStatus: AccountHealthStatusSchema.default('healthy'),
  dailyLimit: z.number().int().positive().optional(),
  defaultAuthor: z.string().optional(),
  footerMarkdown: z.string().optional(),
  coverPool: z.string().optional(),
  proxyRef: z.string().optional(),
  lastCheckedAt: z.string().optional(),
  lastPublishedAt: z.string().optional(),
  notes: z.string().optional(),
})
export type AccountDescriptor = z.infer<typeof AccountDescriptorSchema>

export const CookieSchema: z.ZodType<Cookie> = z.object({
  name: z.string().min(1),
  value: z.string(),
  domain: z.string().min(1),
  path: z.string().optional(),
  secure: z.boolean().optional(),
  httpOnly: z.boolean().optional(),
  expirationDate: z.number().optional(),
})

export const OfficialApiSecretSchema = z.object({
  type: z.literal('official-api'),
  appId: z.string().min(1),
  appSecret: z.string().min(1),
  proxyUrl: z.string().optional(),
})

export const CookieAccountSecretSchema = z.object({
  type: z.literal('cookie'),
  cookies: z.array(CookieSchema),
  userAgent: z.string().min(1),
  acceptLanguage: z.string().optional(),
  proxyUrl: z.string().optional(),
})

export const AccountSecretSchema = z.discriminatedUnion('type', [
  OfficialApiSecretSchema,
  CookieAccountSecretSchema,
])
export type AccountSecret = z.infer<typeof AccountSecretSchema>

export const RiskControlConfigSchema = z.object({
  minDelayMs: z.number().int().nonnegative().default(30000),
  maxDelayMs: z.number().int().nonnegative().default(180000),
  defaultDailyLimit: z.number().int().positive().default(5),
  samePlatformConcurrency: z.number().int().positive().default(1),
  crossPlatformConcurrency: z.number().int().positive().default(3),
  maxRetries: z.number().int().nonnegative().default(2),
  cooldownOnRiskControlMs: z.number().int().nonnegative().default(3600000),
  platformDailyLimits: z.record(z.string(), z.number().int().positive()).optional(),
})
export type RiskControlConfig = z.infer<typeof RiskControlConfigSchema>

export const RoutingPresetSchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  accounts: z.array(z.string().min(1)),
  style: z.string().optional(),
  draftOnly: z.boolean().optional(),
  tags: z.array(z.string()).optional(),
})
export type RoutingPreset = z.infer<typeof RoutingPresetSchema>

export const ScheduleModeSchema = z.enum(['generate_only', 'auto_draft'])
export type ScheduleMode = z.infer<typeof ScheduleModeSchema>

export const ScheduleConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  cron: z.string().min(1),
  preset: z.string().optional(),
  accounts: z.array(z.string().min(1)).optional(),
  style: z.string().optional(),
  mode: ScheduleModeSchema.optional(),
  topicPrompt: z.string().optional(),
  articleCount: z.number().int().positive().optional(),
  webhookUrl: z.string().optional(),
  jitterMinutes: z.number().int().min(0).max(1440).default(25),
  enabled: z.boolean().default(true),
  lastRunAt: z.string().optional(),
  notes: z.string().optional(),
})
export type ScheduleConfig = z.infer<typeof ScheduleConfigSchema>

export const ManifestArticleSchema = z.object({
  articleId: z.string().min(1),
  title: z.string().min(1),
  sourcePath: z.string().min(1),
  renderedPath: z.string().optional(),
  summary: z.string().optional(),
  cover: z.string().optional(),
  tags: z.array(z.string()).optional(),
  author: z.string().optional(),
  targetAccounts: z.array(z.string().min(1)).optional(),
})
export type ManifestArticle = z.infer<typeof ManifestArticleSchema>

export const ManifestDispatchStatusSchema = z.enum([
  'pending',
  'running',
  'synced',
  'succeeded',
  'failed',
  'skipped',
  'skipped_risk_control',
  'paused_risk_control',
  'cancelled',
])
export type ManifestDispatchStatus = z.infer<typeof ManifestDispatchStatusSchema>

export const SyncResultSchema: z.ZodType<SyncResult> = z.object({
  platform: z.string(),
  success: z.boolean(),
  postId: z.string().optional(),
  postUrl: z.string().optional(),
  draftOnly: z.boolean().optional(),
  error: z.string().optional(),
  message: z.string().optional(),
  timestamp: z.number(),
})

export const ManifestDispatchEntrySchema = z.object({
  dispatchId: z.string().min(1),
  articleId: z.string().min(1),
  accountId: z.string().min(1),
  platform: z.string().min(1),
  status: ManifestDispatchStatusSchema,
  attempts: z.number().int().nonnegative().default(0),
  contentHash: z.string().optional(),
  scheduledAt: z.string().optional(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  postId: z.string().optional(),
  postUrl: z.string().optional(),
  draftOnly: z.boolean().optional(),
  error: z.string().optional(),
  result: SyncResultSchema.optional(),
})
export type ManifestDispatchEntry = z.infer<typeof ManifestDispatchEntrySchema>

export const BatchManifestSchema = z.object({
  batchId: z.string().min(1),
  createdAt: z.string().min(1),
  updatedAt: z.string().optional(),
  style: z.string().min(1),
  articles: z.array(ManifestArticleSchema),
  dispatches: z.array(ManifestDispatchEntrySchema),
})
export type BatchManifest = z.infer<typeof BatchManifestSchema>

export interface StudioPaths {
  root: string
  stylesDir: string
  materialsDir: string
  coversDir: string
  defaultCoversDir: string
  configDir: string
  vaultDir: string
  stateDir: string
  locksDir: string
  jobsDir: string
  batchesDir: string
  logsDir: string
  accountsConfigPath: string
  riskControlConfigPath: string
  routingPresetsPath: string
  schedulesConfigPath: string
}
