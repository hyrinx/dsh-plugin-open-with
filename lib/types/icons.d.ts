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
import type { Context } from '@deepseek-ai/cordis';
import type { OpenWithLogger } from './logger.ts';
/** Directory under the profile's `open-with/` that holds extracted icons. */
export declare const ICON_CACHE_DIRECTORY = "icons";
/** Only the logging methods the cache uses. */
type IconCacheLogger = Pick<OpenWithLogger, 'info' | 'warn'>;
/** Dependencies of one profile-scoped icon cache. */
export interface IconCacheOptions {
    /** Persistent cache directory, usually `<profile>/open-with/icons`. */
    cacheDir: string;
    /** Extract a launcher's icon; called only on a persistent-cache miss. */
    extract: (executable: string) => Promise<Buffer | null>;
    /** Optional logger for observable hits, misses, and cache-write failures. */
    logger?: IconCacheLogger;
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
export declare class IconCache {
    #private;
    constructor(options: IconCacheOptions);
    /**
     * Return a launcher's cached PNG, or extract and persist it on a miss.
     * Concurrent callers for the same executable share one promise. A null result
     * is memoized for this process but is never persisted, so a transient
     * extraction failure gets another chance after restart.
     * @param executable - absolute path of the resolved launcher.
     * @returns PNG bytes, or null when no icon could be extracted.
     */
    get(executable: string): Promise<Buffer | null>;
}
/**
 * Extract one executable's associated icon as PNG bytes.
 * @param ctx - host plugin context.
 * @param exePath - the resolved launcher (`.exe`, or any file the shell has an association for).
 * @param logger - plugin logger.
 * @returns the PNG bytes, or null when this host cannot extract one.
 */
export declare function extractIconPng(ctx: Context, exePath: string, logger: OpenWithLogger): Promise<Buffer | null>;
export {};
