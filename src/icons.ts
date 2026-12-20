/**
 * Windows icon extraction for the icon route.
 *
 * The resolved launcher's associated icon is extracted as a PNG by a
 * generated PowerShell script run with `-File` and positional arguments, so
 * spaces, quotes, and non-ASCII characters in the executable path never enter
 * the command line's parsing. `ExtractAssociatedIcon` yields 32px, the most
 * the stock .NET surface gives without a native addon.
 *
 * Every failure resolves null and the route answers 404, which the browser
 * renders as the generic fallback glyph.
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { OpenWithLogger } from './logger.ts'

/** Icon-extraction script. Positional args keep the path out of the parser. */
const EXTRACT_ICON_PS1 = [
  'param([string]$Source, [string]$Target)',
  '$ErrorActionPreference = "Stop"',
  'Add-Type -AssemblyName System.Drawing',
  '$icon = [System.Drawing.Icon]::ExtractAssociatedIcon($Source)',
  'if ($null -eq $icon) { exit 1 }',
  '$bitmap = $icon.ToBitmap()',
  '$bitmap.Save($Target, [System.Drawing.Imaging.ImageFormat]::Png)',
  '',
].join('\n')

/** Per-command deadline for one PowerShell extraction. */
const EXTRACT_TIMEOUT_MS = 15_000

/** Collected-output ceiling; a PNG is far smaller, and stderr is short. */
const MAX_OUTPUT_BYTES = 1024 * 1024

/** Directory under the profile's `open-with/` that holds extracted icons. */
export const ICON_CACHE_DIRECTORY = 'icons'

/**
 * Bump when the cached representation or the extraction recipe changes.
 * It is part of every cache filename, so old entries simply become misses.
 */
const ICON_CACHE_VERSION = 1

/** The eight-byte PNG file signature. */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** Only the logging methods the cache uses. */
type IconCacheLogger = Pick<OpenWithLogger, 'info' | 'warn'>

/** Dependencies of one profile-scoped icon cache. */
export interface IconCacheOptions {
  /** Persistent cache directory, usually `<profile>/open-with/icons`. */
  cacheDir: string
  /** Extract a launcher's icon; called only on a persistent-cache miss. */
  extract: (executable: string) => Promise<Buffer | null>
  /** Optional logger for observable hits, misses, and cache-write failures. */
  logger?: IconCacheLogger
}

/** A short, stable hex digest of the supplied values. */
function digest(...values: readonly (string | number | bigint)[]): string {
  const hash = createHash('sha256')
  for (const value of values) hash.update(String(value)).update('\0')
  return hash.digest('hex').slice(0, 24)
}

/** True when the bytes start with the PNG signature. */
function isPng(bytes: Buffer): boolean {
  return bytes.length >= PNG_SIGNATURE.length
    && bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
}

/** A short diagnostic that never throws while handling another failure. */
function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Two-level icon cache: one in-flight/completed promise per executable for the
 * current Host process, backed by one PNG per executable version on disk.
 *
 * The persistent entry is keyed by the executable path plus its size,
 * modification time, change time, and file identity. Replacing or updating the
 * application therefore selects a new entry on the next request. A successful
 * refresh removes older versions for that same path, so updates do not grow the
 * cache without bound. Cache failures never prevent extraction: they are logged
 * and the freshly extracted bytes are still returned.
 */
export class IconCache {
  readonly #cacheDir: string
  readonly #extract: (executable: string) => Promise<Buffer | null>
  readonly #logger?: IconCacheLogger
  readonly #pending = new Map<string, Promise<Buffer | null>>()

  constructor(options: IconCacheOptions) {
    this.#cacheDir = options.cacheDir
    this.#extract = options.extract
    this.#logger = options.logger
  }

  /**
   * Return a launcher's cached PNG, or extract and persist it on a miss.
   * Concurrent callers for the same executable share one promise. A null result
   * is memoized for this process but is never persisted, so a transient
   * extraction failure gets another chance after restart.
   * @param executable - absolute path of the resolved launcher.
   * @returns PNG bytes, or null when no icon could be extracted.
   */
  get(executable: string): Promise<Buffer | null> {
    // Windows paths are case-insensitive. Normalizing the in-process key also
    // coalesces the same launcher configured with different path casing.
    const key = executable.toLowerCase()
    let pending = this.#pending.get(key)
    if (pending === undefined) {
      pending = this.#load(executable, key)
      this.#pending.set(key, pending)
    }
    return pending
  }

  async #load(executable: string, normalizedPath: string): Promise<Buffer | null> {
    let cachePath: string
    let pathKey: string
    try {
      const info = await stat(executable, { bigint: true })
      // Keep the path key stable across cache-format versions so bumping the
      // version below creates a new variant that prunes the previous one.
      pathKey = digest('path', normalizedPath)
      const variant = digest(
        'variant', ICON_CACHE_VERSION, normalizedPath,
        info.size, info.mtimeNs, info.ctimeNs, info.ino,
      )
      cachePath = join(this.#cacheDir, `${pathKey}-${variant}.png`)
      const cached = await this.#read(cachePath)
      if (cached !== null) {
        this.#logger?.info('icon cache hit', { executable, bytes: cached.length })
        return cached
      }
      this.#logger?.info('icon cache miss', { executable })
    } catch (err) {
      // A bare command that never resolved to a file has no stable identity.
      // Keep the old extraction attempt (and its null fallback), just uncached.
      this.#logger?.info('icon cache bypassed', { executable, reason: reasonOf(err) })
      return this.#extract(executable)
    }

    const bytes = await this.#extract(executable)
    if (bytes === null || bytes.length === 0) return null
    if (!isPng(bytes)) {
      // Preserve the old behaviour for an unexpected non-PNG result, without
      // poisoning the persistent cache with it.
      this.#logger?.warn('icon extraction did not return PNG; not cached', { executable, bytes: bytes.length })
      return bytes
    }
    if (await this.#write(cachePath, pathKey, bytes)) {
      this.#logger?.info('icon cached', { executable, bytes: bytes.length })
    }
    return bytes
  }

  async #read(cachePath: string): Promise<Buffer | null> {
    let bytes: Buffer
    try {
      bytes = await readFile(cachePath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.#logger?.warn('icon cache read failed', { cachePath, reason: reasonOf(err) })
      }
      return null
    }
    if (isPng(bytes)) return bytes
    this.#logger?.warn('icon cache entry invalid; discarding', { cachePath })
    try {
      await rm(cachePath, { force: true })
    } catch (err) {
      this.#logger?.warn('icon cache entry could not be removed', { cachePath, reason: reasonOf(err) })
    }
    return null
  }

  async #write(cachePath: string, pathKey: string, bytes: Buffer): Promise<boolean> {
    const temporary = `${cachePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    try {
      await mkdir(this.#cacheDir, { recursive: true })
      await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 })
      await rename(temporary, cachePath)
    } catch (err) {
      await rm(temporary, { force: true }).catch(() => undefined)
      this.#logger?.warn('icon cache write failed', { cachePath, reason: reasonOf(err) })
      return false
    }
    // Once the new version is durable, drop variants left by older versions of
    // the same executable. Different launchers have different pathKeys.
    try {
      for (const name of await readdir(this.#cacheDir)) {
        if (name.startsWith(`${pathKey}-`) && name.endsWith('.png') && join(this.#cacheDir, name) !== cachePath) {
          await rm(join(this.#cacheDir, name), { force: true })
        }
      }
    } catch (err) {
      this.#logger?.warn('icon cache pruning failed', { cacheDir: this.#cacheDir, reason: reasonOf(err) })
    }
    return true
  }
}

/**
 * Extract one executable's associated icon as PNG bytes.
 * @param ctx - host plugin context.
 * @param exePath - the resolved launcher (`.exe`, or any file the shell has an association for).
 * @param logger - plugin logger.
 * @returns the PNG bytes, or null when this host cannot extract one.
 */
export async function extractIconPng(
  ctx: Context,
  exePath: string,
  logger: OpenWithLogger,
): Promise<Buffer | null> {
  const workDir = await mkdtemp(join(tmpdir(), 'dsh-open-with-'))
  try {
    const script = join(workDir, 'extract-icon.ps1')
    const outPng = join(workDir, 'icon.png')
    await writeFile(script, EXTRACT_ICON_PS1, 'utf8')
    const handle = ctx.subprocess.spawn({
      argv: [
        'powershell.exe', '-NoProfile', '-NonInteractive',
        '-ExecutionPolicy', 'Bypass', '-File', script, exePath, outPng,
      ],
      cwd: workDir,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: MAX_OUTPUT_BYTES },
        stderr: { maxBytes: MAX_OUTPUT_BYTES },
      },
      graceMs: EXTRACT_TIMEOUT_MS,
    })
    const outcome = await handle.done
    const stderr = handle.collected.stderr?.readFrom(0).text.trim() ?? ''
    if (outcome.exitCode !== 0) {
      logger.warn('icon extraction failed', { exePath, exitCode: outcome.exitCode, stderr })
      return null
    }
    try {
      return await readFile(outPng)
    } catch {
      // Swallows a script run that exited 0 without writing the output file.
      return null
    }
  } catch (err) {
    logger.error('icon extraction threw', err)
    return null
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}
