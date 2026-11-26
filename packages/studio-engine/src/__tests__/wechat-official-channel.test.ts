import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Article } from '@wechatsync/core'
import { ensureStudioWorkspace } from '../workspace'
import type { AccountDescriptor } from '../types'
import { CoverPoolResolver } from '../channels/cover-pool'
import { renderWechatHtml } from '../channels/wechat-html'
import { WechatOfficialApiChannel } from '../channels/wechat-official-api'

const tempDirs: string[] = []

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeDummyImage(filePath: string, bytes: Buffer = Buffer.from([0x89, 0x50, 0x4e, 0x47])): Promise<string> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, bytes)
  return filePath
}

function makeAccount(overrides: Partial<AccountDescriptor> = {}): AccountDescriptor {
  return {
    id: 'wx-main',
    platform: 'wechat',
    displayName: 'Main WeChat OA',
    channel: 'wechat-official-api',
    enabled: true,
    healthStatus: 'healthy',
    defaultAuthor: 'Editorial Desk',
    footerMarkdown: '---\n*Follow us for more updates.*',
    ...overrides,
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('CoverPoolResolver & WechatOfficialApiChannel', () => {
  it('resolves covers by priority: explicitCover > articleDir/cover.png > by-account > by-style > default', async () => {
    const studioHome = await createTempDir('studio-cover-prio-')
    const paths = await ensureStudioWorkspace(studioHome)
    const articleDir = await createTempDir('studio-article-')

    const defaultCover = await writeDummyImage(path.join(paths.defaultCoversDir, '01-default.jpg'))
    const styleCover = await writeDummyImage(path.join(paths.coversDir, 'by-style', 'tech', '01-style.png'))
    const accountCover = await writeDummyImage(path.join(paths.coversDir, 'by-account', 'wx-main', '01-account.webp'))
    const articleCover = await writeDummyImage(path.join(articleDir, 'cover.png'))
    const explicitCover = await writeDummyImage(path.join(articleDir, 'custom-explicit.jpeg'))

    const resolver = new CoverPoolResolver(paths)

    // 1. explicitCover wins over everything
    expect(
      await resolver.resolveCover({
        articleDir,
        explicitCover,
        accountId: 'wx-main',
        style: 'tech',
      }),
    ).toBe(explicitCover)

    // 2. articleDir/cover.png wins when explicitCover is absent
    expect(
      await resolver.resolveCover({
        articleDir,
        accountId: 'wx-main',
        style: 'tech',
      }),
    ).toBe(articleCover)

    // Remove articleDir/cover.png -> 3. by-account/<id>/ wins
    await fs.rm(articleCover)
    expect(
      await resolver.resolveCover({
        articleDir,
        accountId: 'wx-main',
        style: 'tech',
      }),
    ).toBe(accountCover)

    // Remove by-account -> 4. by-style/<style>/ wins
    await fs.rm(accountCover)
    expect(
      await resolver.resolveCover({
        articleDir,
        accountId: 'wx-main',
        style: 'tech',
      }),
    ).toBe(styleCover)

    // Remove by-style -> 5. default/ wins
    await fs.rm(styleCover)
    expect(
      await resolver.resolveCover({
        articleDir,
        accountId: 'wx-main',
        style: 'tech',
      }),
    ).toBe(defaultCover)
  })

  it('persists rotation cursor across instances, wraps around, and peekOnly=true does not advance cursor', async () => {
    const studioHome = await createTempDir('studio-cover-rot-')
    const paths = await ensureStudioWorkspace(studioHome)

    const img1 = await writeDummyImage(path.join(paths.defaultCoversDir, 'img1.jpg'))
    const img2 = await writeDummyImage(path.join(paths.defaultCoversDir, 'img2.png'))
    // Unsupported file should be ignored
    await fs.writeFile(path.join(paths.defaultCoversDir, 'notes.txt'), 'ignore me')

    const resolver1 = new CoverPoolResolver(paths)

    // peekOnly returns img1 without advancing cursor
    expect(await resolver1.resolveCover({ accountId: 'wx-main', peekOnly: true })).toBe(img1)
    expect(await resolver1.resolveCover({ accountId: 'wx-main', peekOnly: true })).toBe(img1)

    // Real resolve advances from img1 -> img2
    expect(await resolver1.resolveCover({ accountId: 'wx-main' })).toBe(img1)

    // New instance reads persisted cursor from state/cover-cursors.json and gets img2
    const resolver2 = new CoverPoolResolver(paths)
    expect(await resolver2.resolveCover({ accountId: 'wx-main', peekOnly: true })).toBe(img2)
    expect(await resolver2.resolveCover({ accountId: 'wx-main' })).toBe(img2)

    // Wraps back around to img1
    const resolver3 = new CoverPoolResolver(paths)
    expect(await resolver3.resolveCover({ accountId: 'wx-main' })).toBe(img1)

    const cursorFile = path.join(paths.stateDir, 'cover-cursors.json')
    const raw = await fs.readFile(cursorFile, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, number>
    expect(Object.keys(parsed).length).toBe(1)
  })

  it('throws an actionable error mentioning covers/default/ when cover pool is empty', async () => {
    const studioHome = await createTempDir('studio-cover-empty-')
    const paths = await ensureStudioWorkspace(studioHome)
    const resolver = new CoverPoolResolver(paths)

    await expect(
      resolver.resolveCover({ accountId: 'wx-empty', style: 'finance' }),
    ).rejects.toThrow(/covers\/default\//)
  })

  it('throws actionable error naming exact path when local markdown image is missing or exceeds 10MB, before any API call', async () => {
    const studioHome = await createTempDir('studio-img-val-')
    const paths = await ensureStudioWorkspace(studioHome)
    await writeDummyImage(path.join(paths.defaultCoversDir, 'cover.png'))
    const articleDir = await createTempDir('studio-article-img-')

    // Case A: missing local image
    const missingRel = './images/missing-chart.png'
    const missingAbs = path.resolve(articleDir, missingRel)
    await expect(
      renderWechatHtml(`# Title\n\n![chart](${missingRel})`, { articleDir }),
    ).rejects.toThrow(missingAbs)

    // Case B: local image exceeding 10MB (10 * 1024 * 1024)
    const hugePath = path.join(articleDir, 'huge.png')
    await fs.writeFile(hugePath, Buffer.alloc(10 * 1024 * 1024 + 1, 0x01))

    await expect(
      renderWechatHtml('# Title\n\n![huge](./huge.png)', { articleDir }),
    ).rejects.toThrow(hugePath)

    // Case C: WechatOfficialApiChannel.publishDraft fails BEFORE any fetch/API call
    const mockFetch = vi.fn()
    const channel = new WechatOfficialApiChannel({
      account: makeAccount(),
      appId: 'wx_app_id',
      appSecret: 'wx_app_secret',
      coverResolver: new CoverPoolResolver(paths),
      fetchImpl: mockFetch as unknown as typeof fetch,
    })

    const resMissing = await channel.publishDraft(
      { title: 'Broken Missing', markdown: `![chart](${missingRel})` },
      { articleDir },
    )
    expect(resMissing.success).toBe(false)
    expect(resMissing.error).toContain(missingAbs)
    expect(mockFetch).not.toHaveBeenCalled()

    const resHuge = await channel.publishDraft(
      { title: 'Broken Huge', markdown: '![huge](./huge.png)' },
      { articleDir },
    )
    expect(resHuge.success).toBe(false)
    expect(resHuge.error).toContain(hugePath)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('caches access_token, uploads cover and inline image, appends footer, sets author, and creates draft', async () => {
    const studioHome = await createTempDir('studio-wx-ok-')
    const paths = await ensureStudioWorkspace(studioHome)
    await writeDummyImage(path.join(paths.defaultCoversDir, 'cover.jpg'))
    const articleDir = await createTempDir('studio-wx-article-')
    await writeDummyImage(path.join(articleDir, 'diagram.png'))

    let tokenCalls = 0
    let coverUploadCalls = 0
    let inlineUploadCalls = 0
    let draftPayloads: Array<{ articles: Array<Record<string, unknown>> }> = []

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url

      if (url.startsWith('https://api.weixin.qq.com/cgi-bin/token')) {
        tokenCalls++
        return new Response(
          JSON.stringify({ access_token: 'tok_cached_123', expires_in: 7200 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      if (url.startsWith('https://api.weixin.qq.com/cgi-bin/material/add_material')) {
        coverUploadCalls++
        expect(url).toContain('access_token=tok_cached_123')
        expect(url).toContain('type=image')
        expect(init?.body).toBeInstanceOf(FormData)
        return new Response(
          JSON.stringify({ media_id: 'thumb_media_999', url: 'https://mmbiz.qpic.cn/cover' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      if (url.startsWith('https://api.weixin.qq.com/cgi-bin/media/uploadimg')) {
        inlineUploadCalls++
        expect(url).toContain('access_token=tok_cached_123')
        expect(init?.body).toBeInstanceOf(FormData)
        return new Response(
          JSON.stringify({ url: 'https://mmbiz.qpic.cn/inline-diagram.png' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      if (url.startsWith('https://api.weixin.qq.com/cgi-bin/draft/add')) {
        expect(url).toContain('access_token=tok_cached_123')
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          articles: Array<Record<string, unknown>>
        }
        draftPayloads.push(body)
        return new Response(
          JSON.stringify({ media_id: `draft_media_${draftPayloads.length}` }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      throw new Error(`Unexpected URL: ${url}`)
    })

    const channel = new WechatOfficialApiChannel({
      account: makeAccount({
        defaultAuthor: 'Studio Editor',
        footerMarkdown: '---\nFollow **Content Studio** on WeChat!',
      }),
      appId: 'wx_app_123',
      appSecret: 'wx_secret_456',
      coverResolver: new CoverPoolResolver(paths),
      fetchImpl: mockFetch as unknown as typeof fetch,
    })

    const auth = await channel.checkAuth()
    expect(auth.isAuthenticated).toBe(true)
    expect(tokenCalls).toBe(1)

    const article: Article = {
      title: 'Deep Dive into Content Studio',
      summary: 'A concise digest.',
      markdown: '# Heading\n\nBody paragraph.\n\n![diagram](./diagram.png)',
    }

    const result1 = await channel.publishDraft(article, { articleDir })
    expect(result1).toMatchObject({
      platform: 'wechat',
      success: true,
      draftOnly: true,
      postId: 'draft_media_1',
    })

    // Second publish should reuse cached access_token
    const result2 = await channel.publishDraft(article, { articleDir })
    expect(result2).toMatchObject({
      platform: 'wechat',
      success: true,
      draftOnly: true,
      postId: 'draft_media_2',
    })

    expect(tokenCalls).toBe(1)
    expect(coverUploadCalls).toBe(2)
    expect(inlineUploadCalls).toBe(2)
    expect(draftPayloads).toHaveLength(2)

    const sentArticle = draftPayloads[0].articles[0]
    expect(sentArticle.title).toBe('Deep Dive into Content Studio')
    expect(sentArticle.author).toBe('Studio Editor')
    expect(sentArticle.digest).toBe('A concise digest.')
    expect(sentArticle.thumb_media_id).toBe('thumb_media_999')
    expect(String(sentArticle.content)).toContain('https://mmbiz.qpic.cn/inline-diagram.png')
    expect(String(sentArticle.content)).not.toContain('./diagram.png')
    expect(String(sentArticle.content)).toContain('Content Studio')
  })

  it('maps WeChat errcode 40164 to a clear IP whitelist error mentioning mp.weixin.qq.com', async () => {
    const studioHome = await createTempDir('studio-wx-40164-')
    const paths = await ensureStudioWorkspace(studioHome)
    await writeDummyImage(path.join(paths.defaultCoversDir, 'cover.jpg'))

    const mockFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          errcode: 40164,
          errmsg: 'invalid ip 203.0.113.42, not in whitelist rid: abc123',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const channel = new WechatOfficialApiChannel({
      account: makeAccount(),
      appId: 'wx_app_123',
      appSecret: 'wx_secret_456',
      coverResolver: new CoverPoolResolver(paths),
      fetchImpl: mockFetch as unknown as typeof fetch,
    })

    const auth = await channel.checkAuth()
    expect(auth.isAuthenticated).toBe(false)
    expect(auth.error).toContain('40164')
    expect(auth.error).toContain('mp.weixin.qq.com')
    expect(auth.error).toMatch(/whitelist/i)

    const draftResult = await channel.publishDraft(
      { title: 'Blocked by IP', markdown: 'Hello world' },
      {},
    )
    expect(draftResult.success).toBe(false)
    expect(draftResult.error).toContain('40164')
    expect(draftResult.error).toContain('mp.weixin.qq.com')
    expect(draftResult.error).toMatch(/whitelist/i)
  })

  it('redacts appSecret and access_token from non-2xx HTTP error messages', async () => {
    const studioHome = await createTempDir('studio-wx-redact-')
    const paths = await ensureStudioWorkspace(studioHome)
    await writeDummyImage(path.join(paths.defaultCoversDir, 'cover.jpg'))

    const secretValue = 'super_secret_app_key_98765'
    const tokenValue = 'live_access_token_xyz987'

    // Case 1: non-2xx on token endpoint must not leak appSecret
    const tokenFailFetch = vi.fn(async () => {
      return new Response('Bad Gateway', { status: 502, statusText: 'Bad Gateway' })
    })
    const channelTokenFail = new WechatOfficialApiChannel({
      account: makeAccount(),
      appId: 'wx_app_123',
      appSecret: secretValue,
      coverResolver: new CoverPoolResolver(paths),
      fetchImpl: tokenFailFetch as unknown as typeof fetch,
    })

    const auth = await channelTokenFail.checkAuth()
    expect(auth.isAuthenticated).toBe(false)
    expect(auth.error).toContain('502')
    expect(auth.error).toContain('https://api.weixin.qq.com/cgi-bin/token')
    expect(auth.error).not.toContain(secretValue)
    expect(auth.error).not.toContain('secret=')

    // Case 2: non-2xx on material/draft API must not leak access_token
    const apiFailFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.startsWith('https://api.weixin.qq.com/cgi-bin/token')) {
        return new Response(
          JSON.stringify({ access_token: tokenValue, expires_in: 7200 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('Service Unavailable', { status: 503, statusText: 'Service Unavailable' })
    })
    const channelApiFail = new WechatOfficialApiChannel({
      account: makeAccount(),
      appId: 'wx_app_123',
      appSecret: secretValue,
      coverResolver: new CoverPoolResolver(paths),
      fetchImpl: apiFailFetch as unknown as typeof fetch,
    })

    const draftResult = await channelApiFail.publishDraft(
      { title: 'Server Down', markdown: 'Hello world' },
      {},
    )
    expect(draftResult.success).toBe(false)
    expect(draftResult.error).toContain('503')
    expect(draftResult.error).toContain('https://api.weixin.qq.com/cgi-bin/material/add_material')
    expect(draftResult.error).not.toContain(tokenValue)
    expect(draftResult.error).not.toContain('access_token=')
    expect(draftResult.error).not.toContain(secretValue)
  })
})
