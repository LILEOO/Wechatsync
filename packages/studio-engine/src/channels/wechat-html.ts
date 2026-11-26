import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import juice from 'juice'
import { parseHTML } from 'linkedom'
import { marked } from 'marked'

export const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024

export interface RenderWechatHtmlOptions {
  footerMarkdown?: string
  articleDir?: string
  maxImageBytes?: number
}

export interface LocalImageRef {
  rawSrc: string
  absPath: string
}

export interface RenderWechatHtmlResult {
  html: string
  localImages: LocalImageRef[]
}

const WECHAT_CSS = `
.wechat-article {
  font-family: -apple-system, BlinkMacSystemFont, "Helvetica Neue", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  font-size: 16px;
  line-height: 1.75;
  color: #333333;
  word-wrap: break-word;
}
.wechat-article h1 {
  font-size: 22px;
  font-weight: 700;
  color: #1f2329;
  margin: 24px 0 12px;
  line-height: 1.4;
}
.wechat-article h2 {
  font-size: 19px;
  font-weight: 700;
  color: #1f2329;
  margin: 22px 0 10px;
  padding-left: 10px;
  border-left: 4px solid #07c160;
  line-height: 1.4;
}
.wechat-article h3 {
  font-size: 17px;
  font-weight: 600;
  color: #1f2329;
  margin: 18px 0 8px;
}
.wechat-article p {
  margin: 0 0 14px;
}
.wechat-article blockquote {
  margin: 16px 0;
  padding: 10px 14px;
  border-left: 4px solid #d0d7de;
  background-color: #f6f8fa;
  color: #57606a;
}
.wechat-article code {
  font-family: Menlo, Monaco, Consolas, "Courier New", monospace;
  font-size: 14px;
  background-color: #f4f5f7;
  padding: 2px 5px;
  border-radius: 3px;
}
.wechat-article pre {
  margin: 16px 0;
  padding: 12px 14px;
  background-color: #f6f8fa;
  border-radius: 6px;
  overflow-x: auto;
}
.wechat-article pre code {
  background-color: transparent;
  padding: 0;
}
.wechat-article ul, .wechat-article ol {
  margin: 0 0 14px;
  padding-left: 22px;
}
.wechat-article li {
  margin: 4px 0;
}
.wechat-article img {
  max-width: 100%;
  height: auto;
  display: block;
  margin: 14px auto;
}
.wechat-article hr {
  border: 0;
  border-top: 1px solid #e5e7eb;
  margin: 20px 0;
}
`

function isNonLocalSrc(src: string): boolean {
  return (
    !src ||
    /^https?:\/\//i.test(src) ||
    src.startsWith('//') ||
    /^data:/i.test(src) ||
    /^blob:/i.test(src)
  )
}

function resolveLocalImagePath(rawSrc: string, articleDir?: string): string {
  if (/^file:\/\//i.test(rawSrc)) {
    return fileURLToPath(rawSrc)
  }

  const withoutQueryOrHash = rawSrc.split(/[?#]/, 1)[0]
  let decoded = withoutQueryOrHash
  try {
    decoded = decodeURIComponent(withoutQueryOrHash)
  } catch {
    decoded = withoutQueryOrHash
  }

  if (path.isAbsolute(decoded)) {
    return decoded
  }
  return articleDir ? path.resolve(articleDir, decoded) : path.resolve(decoded)
}

export async function renderWechatHtml(
  markdown: string,
  options: RenderWechatHtmlOptions = {},
): Promise<RenderWechatHtmlResult> {
  const maxImageBytes = options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES
  const footer = options.footerMarkdown?.trim()
  const combinedMarkdown = footer
    ? `${markdown.trimEnd()}\n\n${footer}\n`
    : markdown

  const rawHtml = await marked.parse(combinedMarkdown)
  const { document } = parseHTML(`<section class="wechat-article">${rawHtml}</section>`)
  const imgElements = Array.from(document.querySelectorAll('img'))

  const seenRawSrc = new Set<string>()
  const localImages: LocalImageRef[] = []

  for (const img of imgElements) {
    const rawSrc = img.getAttribute('src')?.trim() ?? ''
    if (isNonLocalSrc(rawSrc) || seenRawSrc.has(rawSrc)) {
      continue
    }
    seenRawSrc.add(rawSrc)

    const absPath = resolveLocalImagePath(rawSrc, options.articleDir)

    let stat: Awaited<ReturnType<typeof fs.stat>>
    try {
      stat = await fs.stat(absPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(
          `Local markdown image not found: ${absPath} (referenced as "${rawSrc}"). Verify the image exists before publishing.`,
        )
      }
      throw new Error(
        `Failed to read local markdown image: ${absPath} (referenced as "${rawSrc}"): ${err instanceof Error ? err.message : String(err)}`,
      )
    }

    if (!stat.isFile()) {
      throw new Error(
        `Local markdown image path is not a file: ${absPath} (referenced as "${rawSrc}").`,
      )
    }

    if (stat.size > maxImageBytes) {
      const limitMb = (maxImageBytes / (1024 * 1024)).toFixed(0)
      throw new Error(
        `Local markdown image exceeds maximum size (${stat.size} bytes > ${maxImageBytes} bytes / ${limitMb}MB): ${absPath} (referenced as "${rawSrc}"). Compress or resize the image before publishing.`,
      )
    }

    localImages.push({ rawSrc, absPath })
  }

  const wrappedHtml = `<section class="wechat-article">${rawHtml}</section>`
  const html = juice.inlineContent(wrappedHtml, WECHAT_CSS)

  return { html, localImages }
}
