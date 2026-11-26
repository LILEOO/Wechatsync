import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  ensureStudioWorkspace,
  saveAccountsConfig,
  writeFileAtomic,
  writeManifestAtomic,
  readManifest,
} from '../workspace'
import { AccountVault } from '../vault'
import type { AccountDescriptor, BatchManifest } from '../types'
import { planBatchDistribution } from '../dispatch/planner'
import { BatchDispatcher } from '../dispatch/dispatcher'

const MASTER_KEY = 'e2e-studio-flow-test-master-key'

// Minimal valid 1x1 PNG bytes
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489' +
    '0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)

describe('End-to-End Studio Workflow', () => {
  let studioHome: string

  beforeEach(async () => {
    studioHome = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-e2e-flow-'))
  })

  afterEach(async () => {
    await fs.rm(studioHome, { recursive: true, force: true })
  })

  it('runs full multi-account batch flow with WeChat cover rotation, local image upload, isolated CSDN cookie, and idempotent re-plan', async () => {
    // 1. Bootstrap studioHome with 2 WeChat Official API accounts (wx-1, wx-2),
    //    1 NodeRuntime CSDN account (csdn-1), 2 default cover images, and 1 style skill.
    const paths = await ensureStudioWorkspace(studioHome)

    await writeFileAtomic(
      paths.riskControlConfigPath,
      [
        'minDelayMs: 0',
        'maxDelayMs: 0',
        'defaultDailyLimit: 5',
        'samePlatformConcurrency: 1',
        'crossPlatformConcurrency: 3',
        'maxRetries: 0',
      ].join('\n') + '\n',
    )

    const accounts: AccountDescriptor[] = [
      {
        id: 'wx-1',
        platform: 'weixin',
        displayName: '公众号一号',
        channel: 'wechat-official-api',
        enabled: true,
        healthStatus: 'healthy',
        defaultAuthor: 'Author One',
      },
      {
        id: 'wx-2',
        platform: 'weixin',
        displayName: '公众号二号',
        channel: 'wechat-official-api',
        enabled: true,
        healthStatus: 'healthy',
        defaultAuthor: 'Author Two',
      },
      {
        id: 'csdn-1',
        platform: 'csdn',
        displayName: 'CSDN 技术号',
        channel: 'node-cookie',
        enabled: true,
        healthStatus: 'healthy',
      },
    ]
    await saveAccountsConfig(studioHome, accounts)

    const vault = new AccountVault(paths.vaultDir, MASTER_KEY)
    await vault.save('wx-1', {
      type: 'official-api',
      appId: 'wx_app_1',
      appSecret: 'wx_secret_1',
    })
    await vault.save('wx-2', {
      type: 'official-api',
      appId: 'wx_app_2',
      appSecret: 'wx_secret_2',
    })
    await vault.save('csdn-1', {
      type: 'cookie',
      cookies: [
        { name: 'UserName', value: 'csdn_e2e_user', domain: '.csdn.net', path: '/' },
        { name: 'UserToken', value: 'isolated_csdn_token_xyz', domain: '.csdn.net', path: '/' },
      ],
      userAgent: 'Mozilla/5.0 E2E-CSDN-Agent',
    })

    // Add 2 default cover images for rotation
    await fs.writeFile(path.join(paths.defaultCoversDir, 'cover-a.png'), TINY_PNG)
    await fs.writeFile(path.join(paths.defaultCoversDir, 'cover-b.png'), TINY_PNG)

    // Add 1 style skill
    const styleDir = path.join(paths.stylesDir, 'tech-brief')
    await fs.mkdir(styleDir, { recursive: true })
    await fs.writeFile(
      path.join(styleDir, 'SKILL.md'),
      '---\nname: tech-brief\ndescription: Concise technical briefing style\n---\n\n# Tech Brief\n',
      'utf8',
    )

    // 2. Write 2 markdown articles into batches/batch-e2e/:
    //    - art-1: text-only relying on cover pool rotation -> [wx-1, csdn-1]
    //    - art-2: with local inline image, relying on cover pool rotation -> [wx-2]
    const batchId = 'batch-e2e'
    const batchDir = path.join(paths.batchesDir, batchId)
    const art1Dir = path.join(batchDir, 'art-1')
    const art2Dir = path.join(batchDir, 'art-2')
    const art2AssetsDir = path.join(art2Dir, 'assets')
    await fs.mkdir(art1Dir, { recursive: true })
    await fs.mkdir(art2AssetsDir, { recursive: true })

    await fs.writeFile(
      path.join(art1Dir, 'article.md'),
      '# Article One\n\nThis is a pure-text article distributed to wx-1 and csdn-1.\n',
      'utf8',
    )
    await fs.writeFile(path.join(art2AssetsDir, 'diagram.png'), TINY_PNG)
    await fs.writeFile(
      path.join(art2Dir, 'article.md'),
      '# Article Two\n\nHere is a local diagram:\n\n![Diagram](./assets/diagram.png)\n',
      'utf8',
    )

    const manifestPath = path.join(batchDir, 'manifest.json')
    const manifest: BatchManifest = {
      batchId,
      createdAt: '2026-11-26T14:00:00.000Z',
      style: 'tech-brief',
      articles: [
        {
          articleId: 'art-1',
          title: 'Article One',
          sourcePath: 'art-1/article.md',
          summary: 'Summary for article one',
          targetAccounts: ['wx-1', 'csdn-1'],
        },
        {
          articleId: 'art-2',
          title: 'Article Two',
          sourcePath: 'art-2/article.md',
          summary: 'Summary for article two',
          targetAccounts: ['wx-2'],
        },
      ],
      dispatches: [],
    }
    await writeManifestAtomic(manifestPath, manifest)

    // 3. Call planBatchDistribution -> passes one-article-one-account and cover pool checks
    const initialPlan = await planBatchDistribution({
      studioHome,
      batchId,
    })

    expect(initialPlan.canExecute).toBe(true)
    expect(initialPlan.issues).toEqual([])
    expect(initialPlan.tasks).toHaveLength(3)
    expect(initialPlan.skipped).toHaveLength(0)
    expect(initialPlan.perPlatformCounts).toEqual({ weixin: 2, csdn: 1 })

    // 4. Execute BatchDispatcher with mocked HTTP endpoints
    const wechatCoverUploadsByToken = new Map<string, string>()
    const wechatDraftsByToken = new Map<
      string,
      { title: string; thumb_media_id: string; content: string; author: string }
    >()
    let inlineImageUploadCount = 0
    const csdnRequests: Array<{
      url: string
      method: string
      cookieHeader: string | null
      userAgent: string | null
      origin: string | null
      body?: Record<string, unknown>
    }> = []

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const parsed = new URL(url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const headers = new Headers(init?.headers)

      // --- WeChat Official API endpoints ---
      if (parsed.hostname === 'api.weixin.qq.com') {
        if (parsed.pathname === '/cgi-bin/token') {
          const appId = parsed.searchParams.get('appid')
          return new Response(
            JSON.stringify({ access_token: `token_for_${appId}`, expires_in: 7200 }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }

        if (parsed.pathname === '/cgi-bin/material/add_material') {
          const token = parsed.searchParams.get('access_token') ?? ''
          const form = init?.body as FormData
          const media = form.get('media') as File
          const filename = media?.name ?? 'unknown'
          wechatCoverUploadsByToken.set(token, filename)
          return new Response(
            JSON.stringify({ media_id: `thumb_${token}_${filename}` }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }

        if (parsed.pathname === '/cgi-bin/media/uploadimg') {
          inlineImageUploadCount++
          return new Response(
            JSON.stringify({ url: `https://mmbiz.qpic.cn/e2e/inline-${inlineImageUploadCount}.png` }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }

        if (parsed.pathname === '/cgi-bin/draft/add') {
          const token = parsed.searchParams.get('access_token') ?? ''
          const payload = JSON.parse(String(init?.body)) as {
            articles: Array<{
              title: string
              thumb_media_id: string
              content: string
              author: string
            }>
          }
          wechatDraftsByToken.set(token, payload.articles[0])
          return new Response(
            JSON.stringify({ media_id: `draft_${token}` }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
      }

      // --- CSDN API endpoints (real CSDNAdapter via NodeRuntime) ---
      if (parsed.hostname === 'bizapi.csdn.net') {
        const bodyObj =
          typeof init?.body === 'string' && init.body.length > 0
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined

        csdnRequests.push({
          url,
          method,
          cookieHeader: headers.get('cookie'),
          userAgent: headers.get('user-agent'),
          origin: headers.get('origin'),
          body: bodyObj,
        })

        if (parsed.pathname === '/blog-console-api/v3/editor/getBaseInfo') {
          return new Response(
            JSON.stringify({
              code: 200,
              data: {
                name: 'csdn_e2e_user',
                nickname: 'CSDN E2E User',
                avatar: 'https://avatar.csdnimg.cn/e2e.png',
                blog_url: 'https://blog.csdn.net/csdn_e2e_user',
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }

        if (parsed.pathname === '/blog-console-api/v3/mdeditor/saveArticle') {
          return new Response(
            JSON.stringify({
              code: 200,
              data: { id: 'csdn_draft_9001' },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
      }

      throw new Error(`Unexpected HTTP request in E2E test: ${method} ${url}`)
    }

    const dispatcher = new BatchDispatcher({
      vaultMasterKey: MASTER_KEY,
      fetchImpl: mockFetch,
    })

    const summary = await dispatcher.execute({
      studioHome,
      batchId,
      plan: initialPlan,
      sleepImpl: async () => undefined,
    })

    expect(summary.total).toBe(3)
    expect(summary.synced).toBe(3)
    expect(summary.failed).toBe(0)
    expect(summary.skippedRiskControl).toBe(0)
    expect(summary.pausedAccounts).toEqual([])

    // Verify wx-1 and wx-2 received DIFFERENT rotated covers and both saved drafts
    const wx1Cover = wechatCoverUploadsByToken.get('token_for_wx_app_1')
    const wx2Cover = wechatCoverUploadsByToken.get('token_for_wx_app_2')
    expect(wx1Cover).toBeDefined()
    expect(wx2Cover).toBeDefined()
    expect(wx1Cover).not.toBe(wx2Cover)
    expect(new Set([wx1Cover, wx2Cover])).toEqual(new Set(['cover-a.png', 'cover-b.png']))

    const wx1Draft = wechatDraftsByToken.get('token_for_wx_app_1')
    const wx2Draft = wechatDraftsByToken.get('token_for_wx_app_2')
    expect(wx1Draft?.title).toBe('Article One')
    expect(wx1Draft?.author).toBe('Author One')
    expect(wx2Draft?.title).toBe('Article Two')
    expect(wx2Draft?.author).toBe('Author Two')
    expect(inlineImageUploadCount).toBe(1)
    expect(wx2Draft?.content).toContain('https://mmbiz.qpic.cn/e2e/inline-1.png')

    // Verify csdn-1 saved draft with isolated cookie and Origin header rule
    expect(csdnRequests.length).toBeGreaterThanOrEqual(2)
    for (const req of csdnRequests) {
      expect(req.cookieHeader).toContain('UserName=csdn_e2e_user')
      expect(req.cookieHeader).toContain('UserToken=isolated_csdn_token_xyz')
      expect(req.userAgent).toBe('Mozilla/5.0 E2E-CSDN-Agent')
      expect(req.origin).toBe('https://editor.csdn.net')
    }
    const saveReq = csdnRequests.find((r) => r.url.includes('/mdeditor/saveArticle'))
    expect(saveReq?.body?.title).toBe('Article One')
    expect(saveReq?.body?.pubStatus).toBe('draft')

    // Verify manifest persisted all 3 dispatches as synced
    const persistedManifest = await readManifest(manifestPath)
    expect(persistedManifest.dispatches).toHaveLength(3)
    expect(persistedManifest.dispatches.every((d) => d.status === 'synced')).toBe(true)

    // 5. Re-run planBatchDistribution on same batch -> 0 pending tasks (100% idempotent)
    const secondPlan = await planBatchDistribution({
      studioHome,
      batchId,
    })

    expect(secondPlan.canExecute).toBe(true)
    expect(secondPlan.issues).toEqual([])
    expect(secondPlan.tasks).toHaveLength(0)
    expect(secondPlan.skipped).toHaveLength(3)
    expect(secondPlan.skipped.every((s) => s.reason === 'already_synced')).toBe(true)
  })
})
