import fs from 'node:fs/promises'
import path from 'node:path'
import type { StudioPaths } from '../types'
import { getStudioPaths, withFileLock, writeFileAtomic } from '../workspace'

const SUPPORTED_COVER_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp'])
const ARTICLE_COVER_CANDIDATES = ['cover.png', 'cover.jpg', 'cover.jpeg', 'cover.webp']
const COVER_CURSOR_LOCK_TIMEOUT_MS = 15_000

export interface ResolveCoverParams {
  articleDir?: string
  explicitCover?: string
  accountId: string
  style?: string
  coverPoolDir?: string
  peekOnly?: boolean
}

function isRemoteUrl(value: string): boolean {
  return /^https?:\/\//i.test(value)
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath)
    return stat.isFile()
  } catch {
    return false
  }
}

async function listPoolImages(dirPath: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true })
    const names = entries
      .filter((entry) => {
        if (!entry.isFile() || entry.name.startsWith('.')) {
          return false
        }
        const ext = path.extname(entry.name).toLowerCase()
        return SUPPORTED_COVER_EXTENSIONS.has(ext)
      })
      .map((entry) => entry.name)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

    return names.map((name) => path.join(dirPath, name))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return []
    }
    throw err
  }
}

export class CoverPoolResolver {
  private readonly paths: StudioPaths
  private readonly cursorFilePath: string

  constructor(studioPaths: StudioPaths | string) {
    this.paths = typeof studioPaths === 'string' ? getStudioPaths(studioPaths) : studioPaths
    this.cursorFilePath = path.join(this.paths.stateDir, 'cover-cursors.json')
  }

  private async readCursors(): Promise<Record<string, number>> {
    try {
      const raw = await fs.readFile(this.cursorFilePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {}
      }
      const result: Record<string, number> = {}
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
          result[key] = value
        }
      }
      return result
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return {}
      }
      throw err
    }
  }

  async resolveCover(params: ResolveCoverParams): Promise<string> {
    // 1. Explicit cover (URL or local file path)
    const explicit = params.explicitCover?.trim()
    if (explicit) {
      if (isRemoteUrl(explicit)) {
        return explicit
      }
      const resolvedExplicit = path.isAbsolute(explicit)
        ? explicit
        : params.articleDir
          ? path.resolve(params.articleDir, explicit)
          : path.resolve(explicit)
      if (await isRegularFile(resolvedExplicit)) {
        return resolvedExplicit
      }
      throw new Error(
        `Explicit cover image not found: ${resolvedExplicit}. Provide a valid cover path or remove explicitCover to use the cover pool.`,
      )
    }

    // 2. Article-local cover file (cover.png > cover.jpg > cover.jpeg > cover.webp)
    if (params.articleDir) {
      for (const filename of ARTICLE_COVER_CANDIDATES) {
        const candidate = path.join(params.articleDir, filename)
        if (await isRegularFile(candidate)) {
          return path.resolve(candidate)
        }
      }
    }

    // 3. Rotating pool directories in priority order
    const rawPoolDirs: string[] = []
    const customPoolDir = params.coverPoolDir?.trim()
    if (customPoolDir) {
      rawPoolDirs.push(
        path.isAbsolute(customPoolDir)
          ? customPoolDir
          : path.resolve(this.paths.coversDir, customPoolDir),
      )
    }
    rawPoolDirs.push(path.join(this.paths.coversDir, 'by-account', params.accountId))
    if (params.style?.trim()) {
      rawPoolDirs.push(path.join(this.paths.coversDir, 'by-style', params.style.trim()))
    }
    rawPoolDirs.push(this.paths.defaultCoversDir)

    const seen = new Set<string>()
    const candidateDirs: string[] = []
    for (const dir of rawPoolDirs) {
      const normalized = path.resolve(dir)
      if (!seen.has(normalized)) {
        seen.add(normalized)
        candidateDirs.push(normalized)
      }
    }

    for (const dir of candidateDirs) {
      const images = await listPoolImages(dir)
      if (images.length === 0) {
        continue
      }

      if (params.peekOnly) {
        const cursors = await this.readCursors()
        const current = cursors[dir] ?? 0
        const index = current % images.length
        return images[index]
      }

      return withFileLock(
        this.paths.locksDir,
        '_state_covers',
        async () => {
          const cursors = await this.readCursors()
          const current = cursors[dir] ?? 0
          const index = current % images.length
          const selected = images[index]
          cursors[dir] = (index + 1) % images.length
          await writeFileAtomic(this.cursorFilePath, `${JSON.stringify(cursors, null, 2)}\n`)
          return selected
        },
        { timeoutMs: COVER_CURSOR_LOCK_TIMEOUT_MS },
      )
    }

    throw new Error(
      `No cover images found in any cover pool (searched: ${candidateDirs.join(', ')}). Add at least one .jpg, .jpeg, .png, or .webp image to covers/default/ (${this.paths.defaultCoversDir}) or pass an explicit cover.`,
    )
  }
}
