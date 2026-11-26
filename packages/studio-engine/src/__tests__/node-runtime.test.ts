import { describe, expect, it, vi } from 'vitest'
import type { Cookie } from '@wechatsync/core'
import { NodeRuntime } from '../runtime/node-runtime'
import {
  SUPPORTED_NODE_PLATFORMS,
  createNodeAdapter,
} from '../runtime/adapter-factory'

function createMockResponse(
  body = '{}',
  init: { status?: number; headers?: HeadersInit; setCookies?: string[] } = {},
): Response {
  const headers = new Headers(init.headers)
  if (init.setCookies) {
    for (const sc of init.setCookies) {
      headers.append('set-cookie', sc)
    }
  }
  return new Response(body, {
    status: init.status ?? 200,
    headers,
  })
}

function getHeaderCaseInsensitive(headers: HeadersInit | undefined, name: string): string | null {
  if (!headers) return null
  return new Headers(headers).get(name)
}

describe('NodeRuntime & adapter-factory', () => {
  it('isolates cookies across two concurrent NodeRuntime instances and matches subdomains while filtering expired cookies', async () => {
    const capturedA: Array<{ url: string; cookie: string | null; ua: string | null }> = []
    const capturedB: Array<{ url: string; cookie: string | null; ua: string | null }> = []

    const fetchA: typeof fetch = vi.fn(async (input, init) => {
      capturedA.push({
        url: String(input),
        cookie: getHeaderCaseInsensitive(init?.headers, 'cookie'),
        ua: getHeaderCaseInsensitive(init?.headers, 'user-agent'),
      })
      return createMockResponse(JSON.stringify({ account: 'a' }))
    })

    const fetchB: typeof fetch = vi.fn(async (input, init) => {
      capturedB.push({
        url: String(input),
        cookie: getHeaderCaseInsensitive(init?.headers, 'cookie'),
        ua: getHeaderCaseInsensitive(init?.headers, 'user-agent'),
      })
      return createMockResponse(JSON.stringify({ account: 'b' }))
    })

    const futureSec = Math.floor(Date.now() / 1000) + 3600
    const pastSec = Math.floor(Date.now() / 1000) - 60

    const runtimeA = new NodeRuntime({
      accountId: 'acct-a',
      userAgent: 'UA-Account-A/1.0',
      cookies: [
        { name: 'z_c0', value: 'token-a', domain: '.zhihu.com', path: '/', expirationDate: futureSec },
        { name: 'expired_tok', value: 'old', domain: '.zhihu.com', path: '/', expirationDate: pastSec },
        { name: 'other_site', value: 'nope', domain: '.juejin.cn', path: '/' },
      ],
      fetchImpl: fetchA,
    })

    const runtimeB = new NodeRuntime({
      accountId: 'acct-b',
      userAgent: 'UA-Account-B/2.0',
      cookies: [
        { name: 'z_c0', value: 'token-b', domain: '.zhihu.com', path: '/', expirationDate: futureSec },
        { name: 'd_c0', value: 'device-b', domain: 'zhuanlan.zhihu.com', path: '/api' },
      ],
      fetchImpl: fetchB,
    })

    await Promise.all([
      runtimeA.fetch('https://zhuanlan.zhihu.com/api/articles/drafts'),
      runtimeB.fetch('https://zhuanlan.zhihu.com/api/articles/drafts'),
      runtimeA.fetch('https://www.zhihu.com/api/v4/me'),
      runtimeB.fetch('https://www.zhihu.com/api/v4/me'),
    ])

    expect(runtimeA.type).toBe('node')
    expect(runtimeB.type).toBe('node')

    expect(capturedA).toHaveLength(2)
    for (const req of capturedA) {
      expect(req.cookie).toBe('z_c0=token-a')
      expect(req.cookie).not.toContain('token-b')
      expect(req.cookie).not.toContain('expired_tok')
      expect(req.cookie).not.toContain('other_site')
      expect(req.ua).toBe('UA-Account-A/1.0')
    }

    expect(capturedB).toHaveLength(2)
    const zhuanlanReqB = capturedB.find((r) => r.url.includes('zhuanlan.zhihu.com'))
    const wwwReqB = capturedB.find((r) => r.url.includes('www.zhihu.com'))
    expect(zhuanlanReqB?.cookie).toContain('z_c0=token-b')
    expect(zhuanlanReqB?.cookie).toContain('d_c0=device-b')
    expect(zhuanlanReqB?.cookie).not.toContain('token-a')
    expect(wwwReqB?.cookie).toBe('z_c0=token-b')
    expect(wwwReqB?.ua).toBe('UA-Account-B/2.0')
  })

  it('captures Set-Cookie into only that runtime jar, overwrites matching cookie, and invokes onCookiesUpdated', async () => {
    const updatedA: Cookie[][] = []
    const updatedB: Cookie[][] = []

    const fetchA: typeof fetch = vi.fn(async () =>
      createMockResponse('{}', {
        setCookies: [
          'z_c0=refreshed-a; Domain=.zhihu.com; Path=/; HttpOnly; Secure; Max-Age=7200',
          'xsrf=csrf-123; Path=/; Secure',
        ],
      }),
    )
    const fetchB: typeof fetch = vi.fn(async () => createMockResponse('{}'))

    const runtimeA = new NodeRuntime({
      accountId: 'acct-a',
      userAgent: 'UA-A',
      cookies: [
        { name: 'z_c0', value: 'initial-a', domain: '.zhihu.com', path: '/' },
      ],
      onCookiesUpdated: (cookies) => {
        updatedA.push(cookies)
      },
      fetchImpl: fetchA,
    })

    const runtimeB = new NodeRuntime({
      accountId: 'acct-b',
      userAgent: 'UA-B',
      cookies: [
        { name: 'z_c0', value: 'initial-b', domain: '.zhihu.com', path: '/' },
      ],
      onCookiesUpdated: (cookies) => {
        updatedB.push(cookies)
      },
      fetchImpl: fetchB,
    })

    await runtimeA.fetch('https://www.zhihu.com/api/v4/me')

    expect(updatedA).toHaveLength(1)
    expect(updatedB).toHaveLength(0)

    const exportedA = runtimeA.exportCookies()
    const zc0A = exportedA.find((c) => c.name === 'z_c0')
    const xsrfA = exportedA.find((c) => c.name === 'xsrf')

    expect(zc0A).toBeDefined()
    expect(zc0A?.value).toBe('refreshed-a')
    expect(zc0A?.domain).toBe('.zhihu.com')
    expect(zc0A?.httpOnly).toBe(true)
    expect(zc0A?.secure).toBe(true)
    expect(typeof zc0A?.expirationDate).toBe('number')
    expect(exportedA.filter((c) => c.name === 'z_c0')).toHaveLength(1)

    expect(xsrfA).toBeDefined()
    expect(xsrfA?.value).toBe('csrf-123')
    expect(xsrfA?.domain).toBe('www.zhihu.com')

    // runtimeB remains completely untouched
    expect(await runtimeB.getCookie('zhihu.com', 'z_c0')).toBe('initial-b')
    expect(await runtimeB.getCookie('www.zhihu.com', 'xsrf')).toBeNull()
  })

  it('applies headerRules only to matching URLs, preserves userAgent & explicit headers, and stops after remove', async () => {
    const requests: Array<{ url: string; headers: Headers }> = []

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      requests.push({
        url: String(input),
        headers: new Headers(init?.headers),
      })
      return createMockResponse('{}')
    })

    const runtime = new NodeRuntime({
      accountId: 'acct-headers',
      userAgent: 'Pinned-UA/99.0',
      acceptLanguage: 'zh-CN,zh;q=0.9',
      cookies: [],
      fetchImpl: fetchMock,
    })

    const ruleId = await runtime.headerRules.add({
      urlFilter: '*://zhuanlan.zhihu.com/*',
      headers: {
        Origin: 'https://zhuanlan.zhihu.com',
        Referer: 'https://zhuanlan.zhihu.com/',
        'X-Custom-Rule': 'from-rule',
      },
    })

    const adblockRuleId = await runtime.headerRules.add({
      urlFilter: '||example.com/api/',
      headers: {
        'X-Example': 'matched',
      },
    })

    // 1. Matching URL with an explicit adapter header that must not be clobbered
    await runtime.fetch('https://zhuanlan.zhihu.com/api/articles/drafts', {
      headers: {
        'X-Custom-Rule': 'explicit-adapter-value',
      },
    })

    // 2. Non-matching URL
    await runtime.fetch('https://www.zhihu.com/api/v4/me')

    // 3. Adblock-style ||domain/ matching URL
    await runtime.fetch('https://sub.example.com/api/v1/posts')

    // 4. Remove rule and fetch again
    await runtime.headerRules.remove(ruleId)
    await runtime.headerRules.remove(adblockRuleId)
    await runtime.fetch('https://zhuanlan.zhihu.com/api/articles/drafts')

    expect(requests).toHaveLength(4)

    // Request 1: rule applied, explicit header preserved, pinned UA & Accept-Language preserved
    expect(requests[0].headers.get('origin')).toBe('https://zhuanlan.zhihu.com')
    expect(requests[0].headers.get('referer')).toBe('https://zhuanlan.zhihu.com/')
    expect(requests[0].headers.get('x-custom-rule')).toBe('explicit-adapter-value')
    expect(requests[0].headers.get('user-agent')).toBe('Pinned-UA/99.0')
    expect(requests[0].headers.get('accept-language')).toBe('zh-CN,zh;q=0.9')

    // Request 2: non-matching URL has no rule headers, still has pinned UA
    expect(requests[1].headers.get('origin')).toBeNull()
    expect(requests[1].headers.get('referer')).toBeNull()
    expect(requests[1].headers.get('user-agent')).toBe('Pinned-UA/99.0')

    // Request 3: ||example.com/api/ matched sub.example.com/api/v1/posts
    expect(requests[2].headers.get('x-example')).toBe('matched')

    // Request 4: rule removed -> no longer injected
    expect(requests[3].headers.get('origin')).toBeNull()
    expect(requests[3].headers.get('referer')).toBeNull()
    expect(requests[3].headers.get('user-agent')).toBe('Pinned-UA/99.0')
  })

  it('provides linkedom DOM helpers and isolated per-instance storage/session/cookies APIs', async () => {
    const runtimeA = new NodeRuntime({
      accountId: 'dom-a',
      userAgent: 'UA-A',
      cookies: [],
      fetchImpl: vi.fn(async () => createMockResponse('{}')),
    })
    const runtimeB = new NodeRuntime({
      accountId: 'dom-b',
      userAgent: 'UA-B',
      cookies: [],
      fetchImpl: vi.fn(async () => createMockResponse('{}')),
    })

    const doc = await runtimeA.dom.parseHTML(
      '<div class="article"><h1>Hello Studio</h1><p class="item">One</p><p class="item"><b>Two</b></p></div>',
    )

    const heading = runtimeA.dom.querySelector(doc, 'h1')
    expect(heading).not.toBeNull()
    expect(runtimeA.dom.getTextContent(heading!)).toBe('Hello Studio')

    const items = runtimeA.dom.querySelectorAll(doc, 'p.item')
    expect(items).toHaveLength(2)
    expect(runtimeA.dom.getTextContent(items[0])).toBe('One')
    expect(runtimeA.dom.getInnerHTML(items[1])).toBe('<b>Two</b>')

    // Isolated storage & session
    await runtimeA.storage.set('token', { value: 'a-secret' })
    await runtimeA.session.set('draftId', '123')
    expect(await runtimeA.storage.get<{ value: string }>('token')).toEqual({ value: 'a-secret' })
    expect(await runtimeB.storage.get('token')).toBeNull()
    expect(await runtimeA.session.get<string>('draftId')).toBe('123')
    expect(await runtimeB.session.get('draftId')).toBeNull()
    await runtimeA.storage.remove('token')
    expect(await runtimeA.storage.get('token')).toBeNull()

    // Cookies API set/get/remove
    await runtimeA.cookies.set({ name: 'sid', value: 's1', domain: '.csdn.net', path: '/' })
    expect(await runtimeA.getCookie('csdn.net', 'sid')).toBe('s1')
    expect((await runtimeA.cookies.get('blog.csdn.net')).map((c) => c.name)).toEqual(['sid'])
    await runtimeA.cookies.remove('sid', '.csdn.net')
    expect(await runtimeA.getCookie('csdn.net', 'sid')).toBeNull()
  })

  it('instantiates and initializes all 19 open-source platform adapters and rejects unsupported IDs', async () => {
    const expectedPlatforms = [
      'weixin',
      'zhihu',
      'juejin',
      'csdn',
      'weibo',
      'bilibili',
      'baijiahao',
      'yuque',
      'douban',
      'sohu',
      'xueqiu',
      'woshipm',
      '51cto',
      'imooc',
      'oschina',
      'segmentfault',
      'cnblogs',
      'eastmoney',
      'aliyun',
    ] as const

    expect(SUPPORTED_NODE_PLATFORMS).toHaveLength(19)
    expect([...SUPPORTED_NODE_PLATFORMS].sort()).toEqual([...expectedPlatforms].sort())

    const runtime = new NodeRuntime({
      accountId: 'adapter-test',
      userAgent: 'UA-Test',
      cookies: [],
      fetchImpl: vi.fn(async () => createMockResponse('{}')),
    })

    for (const platformId of expectedPlatforms) {
      const adapter = await createNodeAdapter(platformId, runtime)
      expect(adapter.meta.id).toBe(platformId)
      expect(typeof adapter.checkAuth).toBe('function')
      expect(typeof adapter.publish).toBe('function')
    }

    await expect(createNodeAdapter('zip-download', runtime)).rejects.toThrow(/unsupported/i)
    await expect(createNodeAdapter('nonexistent-platform', runtime)).rejects.toThrow(/unsupported/i)
  })

  it('rejects cross-domain and single-label Set-Cookie attributes, attributes redirects via response.url, and supports close()', async () => {
    const onCookiesUpdated = vi.fn()

    const fetchMock: typeof fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.includes('cdn.thirdparty.net')) {
        return createMockResponse('image-bytes', {
          setCookies: [
            'z_c0=hijacked; Domain=.zhihu.com; Path=/',
            'evil_tld=1; Domain=.com; Path=/',
            'evil_single=1; Domain=com; Path=/',
          ],
        })
      }
      const redirectedRes = createMockResponse('{}', {
        setCookies: ['redir_tok=ok; Path=/'],
      })
      Object.defineProperty(redirectedRes, 'url', {
        value: 'https://zhuanlan.zhihu.com/p/123',
      })
      return redirectedRes
    })

    const runtime = new NodeRuntime({
      accountId: 'acct-sec',
      userAgent: 'UA-Sec',
      cookies: [{ name: 'z_c0', value: 'legit-token', domain: '.zhihu.com', path: '/' }],
      onCookiesUpdated,
      fetchImpl: fetchMock,
    })

    // Third-party CDN cannot overwrite .zhihu.com or set single-label TLD cookies
    await runtime.fetch('https://cdn.thirdparty.net/assets/cover.png')
    expect(await runtime.getCookie('zhihu.com', 'z_c0')).toBe('legit-token')
    expect(runtime.exportCookies().map((c) => c.name)).toEqual(['z_c0'])
    expect(onCookiesUpdated).not.toHaveBeenCalled()

    // Redirected response attributes Set-Cookie to response.url host
    await runtime.fetch('https://short.example.com/go')
    expect(await runtime.getCookie('zhuanlan.zhihu.com', 'redir_tok')).toBe('ok')
    expect(await runtime.getCookie('short.example.com', 'redir_tok')).toBeNull()
    expect(onCookiesUpdated).toHaveBeenCalledTimes(1)

    // close() is safe and idempotent
    await expect(runtime.close()).resolves.toBeUndefined()
    await expect(runtime.close()).resolves.toBeUndefined()
  })
})
