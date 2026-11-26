import { parseHTML } from 'linkedom'
import { ProxyAgent } from 'undici'
import type { Cookie, HeaderRule, RuntimeInterface } from '@wechatsync/core'

export interface NodeRuntimeOptions {
  accountId: string
  cookies: Cookie[]
  userAgent: string
  acceptLanguage?: string
  proxyUrl?: string
  timeoutMs?: number
  onCookiesUpdated?: (cookies: Cookie[]) => Promise<void> | void
  fetchImpl?: typeof fetch
}

interface CompiledHeaderRule {
  rule: HeaderRule
  matches: (url: string) => boolean
}

const DEFAULT_TIMEOUT_MS = 30_000
const LOGIN_REDIRECT_PATTERN = /(?:login|signin|passport|auth)/i

function normalizeDomainForKey(domain: string): string {
  return domain.trim().toLowerCase().replace(/^\./, '')
}

function extractHost(domainOrUrl: string): string {
  const trimmed = domainOrUrl.trim()
  if (trimmed.includes('://')) {
    try {
      return new URL(trimmed).hostname.toLowerCase()
    } catch {
      return normalizeDomainForKey(trimmed)
    }
  }
  return normalizeDomainForKey(trimmed)
}

function matchesDomain(cookieDomain: string, targetHost: string): boolean {
  const normalizedTarget = normalizeDomainForKey(targetHost)
  const normalizedCookieDomain = normalizeDomainForKey(cookieDomain)
  if (!normalizedCookieDomain || !normalizedTarget) return false
  return (
    normalizedTarget === normalizedCookieDomain ||
    normalizedTarget.endsWith(`.${normalizedCookieDomain}`)
  )
}

function matchesPath(cookiePath: string | undefined, requestPath: string): boolean {
  const normalizedCookiePath = cookiePath && cookiePath.startsWith('/') ? cookiePath : '/'
  if (normalizedCookiePath === '/') return true
  if (requestPath === normalizedCookiePath) return true
  if (!requestPath.startsWith(normalizedCookiePath)) return false
  return (
    normalizedCookiePath.endsWith('/') ||
    requestPath[normalizedCookiePath.length] === '/'
  )
}

function isCookieExpired(cookie: Cookie, nowMs: number = Date.now()): boolean {
  if (cookie.expirationDate === undefined) return false
  const expiryMs =
    cookie.expirationDate > 1e12 ? cookie.expirationDate : cookie.expirationDate * 1000
  return expiryMs <= nowMs
}

function makeCookieKey(cookie: Pick<Cookie, 'domain' | 'path' | 'name'>): string {
  const domainKey = normalizeDomainForKey(cookie.domain)
  const pathKey = cookie.path && cookie.path.startsWith('/') ? cookie.path : '/'
  return `${domainKey}|${pathKey}|${cookie.name}`
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function compileUrlFilter(urlFilter: string): (url: string) => boolean {
  const trimmed = urlFilter.trim()
  if (!trimmed || trimmed === '*') {
    return () => true
  }

  // Adblock-style domain anchor: ||example.com/path
  if (trimmed.startsWith('||')) {
    const body = trimmed.slice(2)
    const pattern = body
      .split('*')
      .map((segment) =>
        segment
          .split('^')
          .map(escapeRegExp)
          .join('(?:[^a-zA-Z0-9_.%-]|$)'),
      )
      .join('.*')
    const regex = new RegExp(`^https?:\\/\\/(?:[^\\/]+\\.)?${pattern}`, 'i')
    return (url: string) => regex.test(url)
  }

  // Chrome-style wildcard pattern: *://*.example.com/* or *://zhuanlan.zhihu.com/*
  let pattern = trimmed
    .split('*')
    .map(escapeRegExp)
    .join('.*')

  // Allow *://*.example.com/ to match both apex and subdomains
  pattern = pattern.replace(/:\/\/\.\*\\\./g, '://(?:[^/]+\\.)?')

  const regex = new RegExp(`^${pattern}$`, 'i')
  return (url: string) => regex.test(url)
}

interface ParsedSetCookie {
  cookie: Cookie
  deleteCookie: boolean
}

function parseSetCookieHeader(
  headerValue: string,
  requestUrl: URL,
  nowMs: number = Date.now(),
): ParsedSetCookie | null {
  const parts = headerValue.split(';').map((p) => p.trim()).filter(Boolean)
  if (parts.length === 0) return null

  const firstEq = parts[0].indexOf('=')
  if (firstEq <= 0) return null

  const name = parts[0].slice(0, firstEq).trim()
  const value = parts[0].slice(firstEq + 1).trim()
  if (!name) return null

  let domain = requestUrl.hostname.toLowerCase()
  let explicitDomain: string | undefined
  let cookiePath = '/'
  let secure = false
  let httpOnly = false
  let expirationDate: number | undefined
  let deleteCookie = false

  for (let i = 1; i < parts.length; i++) {
    const attr = parts[i]
    const eqIdx = attr.indexOf('=')
    const attrName = (eqIdx === -1 ? attr : attr.slice(0, eqIdx)).trim().toLowerCase()
    const attrVal = eqIdx === -1 ? '' : attr.slice(eqIdx + 1).trim()

    switch (attrName) {
      case 'domain':
        if (attrVal) {
          explicitDomain = attrVal.toLowerCase()
        }
        break
      case 'path':
        if (attrVal && attrVal.startsWith('/')) {
          cookiePath = attrVal
        }
        break
      case 'secure':
        secure = true
        break
      case 'httponly':
        httpOnly = true
        break
      case 'max-age': {
        const seconds = Number.parseInt(attrVal, 10)
        if (!Number.isNaN(seconds)) {
          if (seconds <= 0) {
            deleteCookie = true
            expirationDate = Math.floor(nowMs / 1000) - 1
          } else {
            expirationDate = Math.floor(nowMs / 1000) + seconds
          }
        }
        break
      }
      case 'expires': {
        if (expirationDate === undefined && !deleteCookie) {
          const parsedMs = Date.parse(attrVal)
          if (!Number.isNaN(parsedMs)) {
            if (parsedMs <= nowMs) {
              deleteCookie = true
            }
            expirationDate = Math.floor(parsedMs / 1000)
          }
        }
        break
      }
      default:
        break
    }
  }

  if (explicitDomain !== undefined) {
    const normalizedExplicit = normalizeDomainForKey(explicitDomain)
    const labels = normalizedExplicit.split('.')
    const isSingleLabel = labels.length < 2
    const hasEmptyLabel = labels.some((label) => label.length === 0)
    if (
      !normalizedExplicit ||
      isSingleLabel ||
      hasEmptyLabel ||
      !matchesDomain(normalizedExplicit, requestUrl.hostname)
    ) {
      return null
    }
    domain = explicitDomain
  }

  return {
    cookie: {
      name,
      value,
      domain,
      path: cookiePath,
      ...(secure ? { secure: true } : {}),
      ...(httpOnly ? { httpOnly: true } : {}),
      ...(expirationDate !== undefined ? { expirationDate } : {}),
    },
    deleteCookie,
  }
}

function extractSetCookieHeaders(headers: Headers): string[] {
  if (typeof headers.getSetCookie === 'function') {
    return headers.getSetCookie()
  }
  const single = headers.get('set-cookie')
  return single ? [single] : []
}

export class NodeRuntime implements RuntimeInterface {
  readonly type = 'node' as const
  readonly accountId: string
  lastRiskHttpStatus?: number
  lastLoginRedirectUrl?: string

  private readonly userAgent: string
  private readonly acceptLanguage?: string
  private readonly proxyUrl?: string
  private readonly timeoutMs: number
  private readonly onCookiesUpdated?: (cookies: Cookie[]) => Promise<void> | void
  private readonly customFetch?: typeof fetch
  private proxyAgent?: ProxyAgent

  private readonly cookieJar = new Map<string, Cookie>()
  private readonly rules = new Map<string, CompiledHeaderRule>()
  private readonly storageMap = new Map<string, unknown>()
  private readonly sessionMap = new Map<string, unknown>()
  private ruleSeq = 0

  constructor(options: NodeRuntimeOptions) {
    this.accountId = options.accountId
    this.userAgent = options.userAgent
    this.acceptLanguage = options.acceptLanguage
    this.proxyUrl = options.proxyUrl
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.onCookiesUpdated = options.onCookiesUpdated
    this.customFetch = options.fetchImpl

    const nowMs = Date.now()
    for (const cookie of options.cookies) {
      if (!isCookieExpired(cookie, nowMs)) {
        this.cookieJar.set(makeCookieKey(cookie), {
          ...cookie,
          path: cookie.path && cookie.path.startsWith('/') ? cookie.path : '/',
        })
      }
    }
  }

  resetRiskObservation(): void {
    this.lastRiskHttpStatus = undefined
    this.lastLoginRedirectUrl = undefined
  }

  private observeRiskResponse(response: Response, requestUrl: URL, effectiveUrl: URL): void {
    const status = response.status
    if (status === 403 || status === 429) {
      this.lastRiskHttpStatus = status
    } else if (status === 401 && this.lastRiskHttpStatus !== 403 && this.lastRiskHttpStatus !== 429) {
      this.lastRiskHttpStatus = 401
    }

    if (response.url && effectiveUrl.href !== requestUrl.href) {
      const targetTarget = `${effectiveUrl.hostname}${effectiveUrl.pathname}`
      const initialTarget = `${requestUrl.hostname}${requestUrl.pathname}`
      if (LOGIN_REDIRECT_PATTERN.test(targetTarget) && !LOGIN_REDIRECT_PATTERN.test(initialTarget)) {
        this.lastLoginRedirectUrl = effectiveUrl.href
      }
    }
  }

  exportCookies(): Cookie[] {
    const nowMs = Date.now()
    const result: Cookie[] = []
    for (const [key, cookie] of this.cookieJar.entries()) {
      if (isCookieExpired(cookie, nowMs)) {
        this.cookieJar.delete(key)
        continue
      }
      result.push({ ...cookie })
    }
    return result
  }

  private getCookiesForUrl(parsedUrl: URL): Cookie[] {
    const nowMs = Date.now()
    const host = parsedUrl.hostname.toLowerCase()
    const reqPath = parsedUrl.pathname || '/'
    const isHttps = parsedUrl.protocol === 'https:'
    const matched: Cookie[] = []

    for (const [key, cookie] of this.cookieJar.entries()) {
      if (isCookieExpired(cookie, nowMs)) {
        this.cookieJar.delete(key)
        continue
      }
      if (cookie.secure && !isHttps) continue
      if (!matchesDomain(cookie.domain, host)) continue
      if (!matchesPath(cookie.path, reqPath)) continue
      matched.push(cookie)
    }

    // More specific paths first (RFC 6265)
    matched.sort((a, b) => (b.path?.length ?? 1) - (a.path?.length ?? 1))
    return matched
  }

  private async captureSetCookies(response: Response, requestUrl: URL): Promise<void> {
    const setCookies = extractSetCookieHeaders(response.headers)
    if (setCookies.length === 0) return

    const nowMs = Date.now()
    let changed = false

    for (const rawHeader of setCookies) {
      const parsed = parseSetCookieHeader(rawHeader, requestUrl, nowMs)
      if (!parsed) continue

      const key = makeCookieKey(parsed.cookie)
      if (parsed.deleteCookie) {
        if (this.cookieJar.delete(key)) {
          changed = true
        }
      } else {
        this.cookieJar.set(key, parsed.cookie)
        changed = true
      }
    }

    if (changed && this.onCookiesUpdated) {
      await this.onCookiesUpdated(this.exportCookies())
    }
  }

  async fetch(url: string, options: RequestInit = {}): Promise<Response> {
    const parsedUrl = new URL(url)
    const explicitHeaders = new Headers(options.headers)
    const mergedHeaders = new Headers()

    // 1. Account-pinned defaults
    mergedHeaders.set('User-Agent', this.userAgent)
    if (this.acceptLanguage) {
      mergedHeaders.set('Accept-Language', this.acceptLanguage)
    }

    // 2. Matching header rules
    for (const entry of this.rules.values()) {
      if (entry.matches(url)) {
        for (const [headerName, headerValue] of Object.entries(entry.rule.headers)) {
          mergedHeaders.set(headerName, headerValue)
        }
      }
    }

    // 3. Account-isolated Cookie jar
    if (!explicitHeaders.has('cookie')) {
      const cookies = this.getCookiesForUrl(parsedUrl)
      if (cookies.length > 0) {
        mergedHeaders.set(
          'Cookie',
          cookies.map((c) => `${c.name}=${c.value}`).join('; '),
        )
      }
    }

    // 4. Explicit adapter headers win (never clobbered)
    explicitHeaders.forEach((value, key) => {
      mergedHeaders.set(key, value)
    })

    // 5. Timeout via AbortController (combining with caller signal if present)
    const controller = new AbortController()
    const callerSignal = options.signal
    let onCallerAbort: (() => void) | undefined

    if (callerSignal) {
      if (callerSignal.aborted) {
        controller.abort(callerSignal.reason)
      } else {
        onCallerAbort = () => controller.abort(callerSignal.reason)
        callerSignal.addEventListener('abort', onCallerAbort, { once: true })
      }
    }

    const timeoutHandle = setTimeout(() => {
      controller.abort(new Error(`Request timed out after ${this.timeoutMs}ms: ${url}`))
    }, this.timeoutMs)

    const fetchFn = this.customFetch ?? globalThis.fetch
    const requestInit: RequestInit & { dispatcher?: ProxyAgent } = {
      ...options,
      headers: mergedHeaders,
      signal: controller.signal,
    }

    if (this.proxyUrl && !this.customFetch) {
      if (!this.proxyAgent) {
        this.proxyAgent = new ProxyAgent(this.proxyUrl)
      }
      requestInit.dispatcher = this.proxyAgent
    }

    try {
      const response = await fetchFn(url, requestInit)
      let effectiveUrl = parsedUrl
      if (response.url) {
        try {
          effectiveUrl = new URL(response.url)
        } catch {
          effectiveUrl = parsedUrl
        }
      }
      await this.captureSetCookies(response, effectiveUrl)
      this.observeRiskResponse(response, parsedUrl, effectiveUrl)
      return response
    } finally {
      clearTimeout(timeoutHandle)
      if (callerSignal && onCallerAbort) {
        callerSignal.removeEventListener('abort', onCallerAbort)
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

  readonly cookies = {
    get: async (domain: string): Promise<Cookie[]> => {
      const host = extractHost(domain)
      const nowMs = Date.now()
      const matched: Cookie[] = []
      for (const [key, cookie] of this.cookieJar.entries()) {
        if (isCookieExpired(cookie, nowMs)) {
          this.cookieJar.delete(key)
          continue
        }
        if (matchesDomain(cookie.domain, host)) {
          matched.push({ ...cookie })
        }
      }
      return matched
    },
    set: async (cookie: Cookie): Promise<void> => {
      const normalized: Cookie = {
        ...cookie,
        path: cookie.path && cookie.path.startsWith('/') ? cookie.path : '/',
      }
      this.cookieJar.set(makeCookieKey(normalized), normalized)
      if (this.onCookiesUpdated) {
        await this.onCookiesUpdated(this.exportCookies())
      }
    },
    remove: async (name: string, domain: string): Promise<void> => {
      const targetDomain = normalizeDomainForKey(domain)
      let changed = false
      for (const [key, cookie] of this.cookieJar.entries()) {
        if (
          cookie.name === name &&
          normalizeDomainForKey(cookie.domain) === targetDomain
        ) {
          this.cookieJar.delete(key)
          changed = true
        }
      }
      if (changed && this.onCookiesUpdated) {
        await this.onCookiesUpdated(this.exportCookies())
      }
    },
  }

  async getCookie(domain: string, name: string): Promise<string | null> {
    const cookies = await this.cookies.get(domain)
    const found = cookies.find((c) => c.name === name)
    return found ? found.value : null
  }

  readonly storage = {
    get: async <T>(key: string): Promise<T | null> => {
      if (!this.storageMap.has(key)) return null
      return this.storageMap.get(key) as T
    },
    set: async <T>(key: string, value: T): Promise<void> => {
      this.storageMap.set(key, value)
    },
    remove: async (key: string): Promise<void> => {
      this.storageMap.delete(key)
    },
  }

  readonly session = {
    get: async <T>(key: string): Promise<T | null> => {
      if (!this.sessionMap.has(key)) return null
      return this.sessionMap.get(key) as T
    },
    set: async <T>(key: string, value: T): Promise<void> => {
      this.sessionMap.set(key, value)
    },
  }

  readonly headerRules = {
    add: async (rule: HeaderRule): Promise<string> => {
      const id = rule.id ?? `node-rule-${++this.ruleSeq}`
      this.rules.set(id, {
        rule: { ...rule, id },
        matches: compileUrlFilter(rule.urlFilter),
      })
      return id
    },
    remove: async (ruleId: string): Promise<void> => {
      this.rules.delete(ruleId)
    },
    clear: async (): Promise<void> => {
      this.rules.clear()
    },
  }

  readonly dom = {
    parseHTML: async (html: string): Promise<Document> => {
      const { document } = parseHTML(html)
      return document as unknown as Document
    },
    querySelector: (doc: Document, selector: string): Element | null => {
      return doc.querySelector(selector)
    },
    querySelectorAll: (doc: Document, selector: string): Element[] => {
      return Array.from(doc.querySelectorAll(selector))
    },
    getTextContent: (element: Element): string => {
      return element.textContent ?? ''
    },
    getInnerHTML: (element: Element): string => {
      return element.innerHTML ?? ''
    },
  }
}
