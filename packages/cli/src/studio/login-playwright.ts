import readline from 'node:readline'
import type { Cookie } from '@wechatsync/studio-engine'

export interface PlaywrightCookieLike {
  name: string
  value: string
  domain: string
  path?: string
  secure?: boolean
  httpOnly?: boolean
  expires?: number
}

export interface PlaywrightPageLike {
  goto(url: string, options?: { waitUntil?: string }): Promise<unknown>
  evaluate<T>(fn: () => T): Promise<T>
}

export interface PlaywrightBrowserContextLike {
  newPage(): Promise<PlaywrightPageLike>
  cookies(urls?: string | string[]): Promise<PlaywrightCookieLike[]>
}

export interface PlaywrightBrowserLike {
  newContext(options?: { proxy?: { server: string } }): Promise<PlaywrightBrowserContextLike>
  close(): Promise<void>
}

export interface CaptureSessionOptions {
  loginUrl: string
  domains: string[]
  proxyUrl?: string
  waitForConfirmation?: () => Promise<void>
  launchBrowser?: (options: {
    headless: boolean
    proxy?: { server: string }
  }) => Promise<PlaywrightBrowserLike>
}

export interface CapturedSession {
  cookies: Cookie[]
  userAgent: string
}

export interface PlatformLoginConfig {
  loginUrl: string
  domains: string[]
}

export const PLATFORM_LOGIN_CONFIGS: Readonly<Record<string, PlatformLoginConfig>> = {
  weixin: {
    loginUrl: 'https://mp.weixin.qq.com/',
    domains: ['mp.weixin.qq.com', 'weixin.qq.com'],
  },
  zhihu: {
    loginUrl: 'https://www.zhihu.com/signin',
    domains: ['zhihu.com'],
  },
  juejin: {
    loginUrl: 'https://juejin.cn/',
    domains: ['juejin.cn'],
  },
  csdn: {
    loginUrl: 'https://passport.csdn.net/login',
    domains: ['csdn.net'],
  },
  weibo: {
    loginUrl: 'https://weibo.com/newlogin',
    domains: ['weibo.com', 'sina.com.cn'],
  },
  bilibili: {
    loginUrl: 'https://passport.bilibili.com/login',
    domains: ['bilibili.com'],
  },
  baijiahao: {
    loginUrl: 'https://baijiahao.baidu.com/',
    domains: ['baijiahao.baidu.com', 'baidu.com'],
  },
  yuque: {
    loginUrl: 'https://www.yuque.com/login',
    domains: ['yuque.com'],
  },
  douban: {
    loginUrl: 'https://accounts.douban.com/passport/login',
    domains: ['douban.com'],
  },
  sohu: {
    loginUrl: 'https://mp.sohu.com/',
    domains: ['sohu.com'],
  },
  xueqiu: {
    loginUrl: 'https://xueqiu.com/',
    domains: ['xueqiu.com'],
  },
  woshipm: {
    loginUrl: 'https://www.woshipm.com/',
    domains: ['woshipm.com'],
  },
  '51cto': {
    loginUrl: 'https://home.51cto.com/index',
    domains: ['51cto.com'],
  },
  imooc: {
    loginUrl: 'https://www.imooc.com/user/newlogin',
    domains: ['imooc.com'],
  },
  oschina: {
    loginUrl: 'https://www.oschina.net/home/login',
    domains: ['oschina.net'],
  },
  segmentfault: {
    loginUrl: 'https://segmentfault.com/user/login',
    domains: ['segmentfault.com'],
  },
  cnblogs: {
    loginUrl: 'https://account.cnblogs.com/signin',
    domains: ['cnblogs.com'],
  },
  eastmoney: {
    loginUrl: 'https://passport2.eastmoney.com/pub/login',
    domains: ['eastmoney.com'],
  },
  aliyun: {
    loginUrl: 'https://developer.aliyun.com/',
    domains: ['aliyun.com'],
  },
}

export function getPlatformLoginConfig(platform: string): PlatformLoginConfig | undefined {
  return PLATFORM_LOGIN_CONFIGS[platform.toLowerCase()]
}

function normalizeDomain(domain: string): string {
  return domain.trim().replace(/^\.+/, '').toLowerCase()
}

function cookieMatchesDomains(cookieDomain: string, domains: string[]): boolean {
  if (domains.length === 0) {
    return true
  }
  const normalizedCookie = normalizeDomain(cookieDomain)
  return domains.some((target) => {
    const normalizedTarget = normalizeDomain(target)
    return (
      normalizedCookie === normalizedTarget ||
      normalizedCookie.endsWith(`.${normalizedTarget}`)
    )
  })
}

async function defaultWaitForConfirmation(): Promise<void> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  })
  await new Promise<void>((resolve) => {
    rl.question('完成浏览器登录后，请按 Enter 键继续提取登录态...', () => {
      rl.close()
      resolve()
    })
  })
}

async function defaultLaunchBrowser(options: {
  headless: boolean
  proxy?: { server: string }
}): Promise<PlaywrightBrowserLike> {
  const moduleName = 'playwright'
  let playwrightMod: {
    chromium?: {
      launch(opts: { headless: boolean; proxy?: { server: string } }): Promise<PlaywrightBrowserLike>
    }
  }
  try {
    playwrightMod = (await import(moduleName)) as typeof playwrightMod
  } catch {
    throw new Error(
      'Playwright is not installed. Install it first and download Chromium:\n' +
        '  npm install playwright && npx playwright install chromium',
    )
  }

  if (!playwrightMod?.chromium?.launch) {
    throw new Error(
      'Playwright chromium launcher is unavailable. Run: npx playwright install chromium',
    )
  }

  return playwrightMod.chromium.launch(options)
}

export async function captureSessionWithPlaywright(
  options: CaptureSessionOptions,
): Promise<CapturedSession> {
  const {
    loginUrl,
    domains,
    proxyUrl,
    waitForConfirmation = defaultWaitForConfirmation,
    launchBrowser = defaultLaunchBrowser,
  } = options

  const launchOptions: { headless: boolean; proxy?: { server: string } } = {
    headless: false,
    ...(proxyUrl ? { proxy: { server: proxyUrl } } : {}),
  }

  const browser = await launchBrowser(launchOptions)

  try {
    const context = await browser.newContext(
      proxyUrl ? { proxy: { server: proxyUrl } } : undefined,
    )
    const page = await context.newPage()
    await page.goto(loginUrl, { waitUntil: 'domcontentloaded' })

    await waitForConfirmation()

    const rawCookies = await context.cookies()
    const userAgent = await page.evaluate(() => navigator.userAgent)

    const cookies: Cookie[] = rawCookies
      .filter((c) => cookieMatchesDomains(c.domain, domains))
      .map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        ...(c.path !== undefined ? { path: c.path } : {}),
        ...(c.secure !== undefined ? { secure: c.secure } : {}),
        ...(c.httpOnly !== undefined ? { httpOnly: c.httpOnly } : {}),
        ...(typeof c.expires === 'number' && c.expires > 0
          ? { expirationDate: c.expires }
          : {}),
      }))

    return {
      cookies,
      userAgent,
    }
  } finally {
    await browser.close()
  }
}
