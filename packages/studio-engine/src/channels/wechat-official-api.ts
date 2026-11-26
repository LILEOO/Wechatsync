import fs from 'node:fs/promises'
import path from 'node:path'
import { ProxyAgent } from 'undici'
import type { Article, AuthResult, SyncResult } from '@wechatsync/core'
import type { AccountDescriptor } from '../types'
import type { CoverPoolResolver } from './cover-pool'
import { renderWechatHtml } from './wechat-html'

const WECHAT_API_BASE = 'https://api.weixin.qq.com'

export interface WechatOfficialApiChannelOptions {
  account: AccountDescriptor
  appId: string
  appSecret: string
  coverResolver: CoverPoolResolver
  fetchImpl?: typeof fetch
  proxyUrl?: string
}

export interface WechatPublishContext {
  articleDir?: string
  style?: string
}

interface WechatApiResponse {
  errcode?: number
  errmsg?: string
  access_token?: string
  expires_in?: number
  media_id?: string
  url?: string
}

function getMimeType(filePathOrUrl: string): string {
  const clean = filePathOrUrl.split(/[?#]/, 1)[0]
  const ext = path.extname(clean).toLowerCase()
  switch (ext) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.png':
      return 'image/png'
    case '.webp':
      return 'image/webp'
    case '.gif':
      return 'image/gif'
    default:
      return 'application/octet-stream'
  }
}

export function mapWechatApiError(errcode: number, errmsg?: string): string {
  const detail = errmsg ? ` (${errmsg})` : ''
  switch (errcode) {
    case 40164:
      return `WeChat API error 40164: IP not in whitelist${detail}. Add your server/egress IP address to the IP whitelist in mp.weixin.qq.com (开发 -> 基本配置 -> IP白名单).`
    case 40001:
    case 40125:
      return `WeChat API error ${errcode}: invalid appId or appSecret credentials${detail}. Verify your Official Account credentials in mp.weixin.qq.com and update your vault.`
    case 45009:
      return `WeChat API error 45009: API daily quota limit reached${detail}. Wait for quota reset or check API quota in mp.weixin.qq.com.`
    default:
      return `WeChat API error ${errcode}: ${errmsg || 'Unknown error'}`
  }
}

function assertWechatResponse(data: WechatApiResponse, context: string): void {
  if (typeof data.errcode === 'number' && data.errcode !== 0) {
    throw new Error(`${context}: ${mapWechatApiError(data.errcode, data.errmsg)}`)
  }
}

function sanitizeUrlForError(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return rawUrl.split('?', 1)[0]
  }
}

function replaceImageSrcInHtml(html: string, rawSrc: string, uploadedUrl: string): string {
  const escapedAmp = rawSrc.replace(/&/g, '&amp;')
  let result = html
  result = result.replaceAll(`src="${rawSrc}"`, `src="${uploadedUrl}"`)
  result = result.replaceAll(`src='${rawSrc}'`, `src='${uploadedUrl}'`)
  if (escapedAmp !== rawSrc) {
    result = result.replaceAll(`src="${escapedAmp}"`, `src="${uploadedUrl}"`)
    result = result.replaceAll(`src='${escapedAmp}'`, `src='${uploadedUrl}'`)
  }
  return result
}

export class WechatOfficialApiChannel {
  private readonly account: AccountDescriptor
  private readonly appId: string
  private readonly appSecret: string
  private readonly coverResolver: CoverPoolResolver
  private readonly fetchImpl?: typeof fetch
  private readonly proxyUrl?: string
  private proxyAgent?: ProxyAgent
  private cachedToken: { value: string; expiresAtMs: number } | null = null

  constructor(options: WechatOfficialApiChannelOptions) {
    this.account = options.account
    this.appId = options.appId
    this.appSecret = options.appSecret
    this.coverResolver = options.coverResolver
    this.fetchImpl = options.fetchImpl
    this.proxyUrl = options.proxyUrl
  }

  private async request(url: string, init: RequestInit = {}): Promise<Response> {
    const fetchFn = this.fetchImpl ?? globalThis.fetch
    const requestInit: RequestInit & { dispatcher?: ProxyAgent } = { ...init }

    if (this.proxyUrl && !this.fetchImpl) {
      if (!this.proxyAgent) {
        this.proxyAgent = new ProxyAgent(this.proxyUrl)
      }
      requestInit.dispatcher = this.proxyAgent
    }

    const response = await fetchFn(url, requestInit)
    if (!response.ok) {
      throw new Error(
        `WeChat HTTP request failed (${response.status} ${response.statusText}) for ${sanitizeUrlForError(url)}`,
      )
    }
    return response
  }

  private async getAccessToken(): Promise<string> {
    const now = Date.now()
    if (this.cachedToken && this.cachedToken.expiresAtMs > now) {
      return this.cachedToken.value
    }

    const tokenUrl =
      `${WECHAT_API_BASE}/cgi-bin/token?grant_type=client_credential` +
      `&appid=${encodeURIComponent(this.appId)}` +
      `&secret=${encodeURIComponent(this.appSecret)}`

    const res = await this.request(tokenUrl, { method: 'GET' })
    const data = (await res.json()) as WechatApiResponse
    assertWechatResponse(data, 'Failed to obtain WeChat access_token')

    if (!data.access_token) {
      throw new Error('WeChat token API returned no access_token')
    }

    const expiresInSec = typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 7200
    const refreshMarginSec = Math.min(300, Math.floor(expiresInSec / 2))
    this.cachedToken = {
      value: data.access_token,
      expiresAtMs: now + Math.max(expiresInSec - refreshMarginSec, 30) * 1000,
    }
    return data.access_token
  }

  private async loadImageAsset(
    source: string,
  ): Promise<{ bytes: ArrayBuffer; filename: string; mimeType: string }> {
    if (/^https?:\/\//i.test(source)) {
      const res = await this.request(source, { method: 'GET' })
      const bytes = await res.arrayBuffer()
      const contentType = res.headers.get('content-type')?.split(';', 1)[0]?.trim()
      const urlPathname = new URL(source).pathname
      const filename = path.basename(urlPathname) || 'cover.jpg'
      return {
        bytes,
        filename,
        mimeType: contentType || getMimeType(filename),
      }
    }

    const buffer = await fs.readFile(source)
    const bytes = new ArrayBuffer(buffer.byteLength)
    new Uint8Array(bytes).set(buffer)
    const filename = path.basename(source)
    return {
      bytes,
      filename,
      mimeType: getMimeType(source),
    }
  }

  private async uploadCoverMaterial(coverSource: string, accessToken: string): Promise<string> {
    const asset = await this.loadImageAsset(coverSource)
    const form = new FormData()
    form.append('media', new Blob([asset.bytes], { type: asset.mimeType }), asset.filename)

    const url = `${WECHAT_API_BASE}/cgi-bin/material/add_material?access_token=${encodeURIComponent(accessToken)}&type=image`
    const res = await this.request(url, { method: 'POST', body: form })
    const data = (await res.json()) as WechatApiResponse
    assertWechatResponse(data, 'Failed to upload cover material')

    if (!data.media_id) {
      throw new Error('WeChat material/add_material response missing media_id')
    }
    return data.media_id
  }

  private async uploadInlineImage(absPath: string, accessToken: string): Promise<string> {
    const asset = await this.loadImageAsset(absPath)
    const form = new FormData()
    form.append('media', new Blob([asset.bytes], { type: asset.mimeType }), asset.filename)

    const url = `${WECHAT_API_BASE}/cgi-bin/media/uploadimg?access_token=${encodeURIComponent(accessToken)}`
    const res = await this.request(url, { method: 'POST', body: form })
    const data = (await res.json()) as WechatApiResponse
    assertWechatResponse(data, `Failed to upload inline image ${absPath}`)

    if (!data.url) {
      throw new Error(`WeChat media/uploadimg response missing url for ${absPath}`)
    }
    return data.url
  }

  async checkAuth(): Promise<AuthResult> {
    try {
      await this.getAccessToken()
      return {
        isAuthenticated: true,
        username: this.account.displayName,
        userId: this.appId,
      }
    } catch (err) {
      return {
        isAuthenticated: false,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  async publishDraft(article: Article, ctx: WechatPublishContext = {}): Promise<SyncResult> {
    const platform = this.account.platform || 'wechat'
    try {
      // Validate markdown & local images BEFORE any API call (Review Focus #3)
      const rendered = await renderWechatHtml(article.markdown, {
        footerMarkdown: this.account.footerMarkdown,
        articleDir: ctx.articleDir,
      })

      // Resolve cover BEFORE making network requests
      const coverSource = await this.coverResolver.resolveCover({
        articleDir: ctx.articleDir,
        explicitCover: article.cover,
        accountId: this.account.id,
        style: ctx.style,
        coverPoolDir: this.account.coverPool,
      })

      const accessToken = await this.getAccessToken()
      const thumbMediaId = await this.uploadCoverMaterial(coverSource, accessToken)

      let finalHtml = rendered.html
      for (const localImg of rendered.localImages) {
        const uploadedUrl = await this.uploadInlineImage(localImg.absPath, accessToken)
        finalHtml = replaceImageSrcInHtml(finalHtml, localImg.rawSrc, uploadedUrl)
      }

      const draftUrl = `${WECHAT_API_BASE}/cgi-bin/draft/add?access_token=${encodeURIComponent(accessToken)}`
      const payload = {
        articles: [
          {
            title: article.title,
            author: this.account.defaultAuthor ?? '',
            digest: article.summary ?? '',
            content: finalHtml,
            thumb_media_id: thumbMediaId,
            need_open_comment: 0,
            only_fans_can_comment: 0,
          },
        ],
      }

      const res = await this.request(draftUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const data = (await res.json()) as WechatApiResponse
      assertWechatResponse(data, 'Failed to create WeChat draft')

      if (!data.media_id) {
        throw new Error('WeChat draft/add response missing media_id')
      }

      return {
        platform,
        success: true,
        draftOnly: true,
        postId: data.media_id,
        message: 'Draft saved to WeChat Official Account',
        timestamp: Date.now(),
      }
    } catch (err) {
      return {
        platform,
        success: false,
        error: err instanceof Error ? err.message : String(err),
        timestamp: Date.now(),
      }
    }
  }

  async close(): Promise<void> {
    if (this.proxyAgent) {
      const agent = this.proxyAgent
      this.proxyAgent = undefined
      await agent.close()
    }
  }
}
