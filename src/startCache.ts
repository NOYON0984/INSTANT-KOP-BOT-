// src/startCache.ts
// 10-minute TTL Start Cache (`স্টার্ট ক্যাশ`) for `/start` & Home welcome flow.
//
// Provides:
//   1. Per-user start state cache strictly scoped by `telegram_user_id` (TTL = 10 min / 600,000 ms)
//      so repeated `/start` / `🏠 মূল মেনু` calls avoid redundant DB round-trips.
//   2. Shared `/start` welcome photo `file_id` cache (TTL = 10 min / 600,000 ms) so Telegram
//      serves the welcome image instantaneously without re-fetching the remote URL every time.
//
// Security boundaries:
//   - Always keyed by exact numeric `telegram_user_id` (zero cross-user leakage).
//   - Callers MUST verify `isAdminId(userId)` live and never bypass global shutdown/slot gates.
//   - Invalidated immediately whenever a user's wallet connection/binding state changes.

export const START_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes (600,000 ms)
const MAX_USER_CACHE_ENTRIES    = 2_000;

export interface CachedUserStartData {
  telegramUserId: number;
  username: string | null;
  firstName: string | null;
  isAdmin: boolean;
  walletConnected: boolean;
  cachedAt: number;
  expiresAt: number;
}

interface CachedWelcomePhoto {
  photoUrl: string;
  fileId: string;
  cachedAt: number;
  expiresAt: number;
}

const userStartCache = new Map<number, CachedUserStartData>();
let welcomePhotoCache: CachedWelcomePhoto | null = null;

function pruneExpiredUserEntries(now: number): void {
  for (const [uid, entry] of userStartCache.entries()) {
    if (now >= entry.expiresAt) {
      userStartCache.delete(uid);
    }
  }
  // If still above soft cap after pruning expired entries, evict oldest entries (Map preserves insertion order)
  if (userStartCache.size > MAX_USER_CACHE_ENTRIES) {
    const excess = userStartCache.size - MAX_USER_CACHE_ENTRIES;
    let removed = 0;
    for (const uid of userStartCache.keys()) {
      userStartCache.delete(uid);
      removed++;
      if (removed >= excess) break;
    }
  }
}

/**
 * Returns a valid (non-expired) per-user `/start` cache entry strictly for `telegramUserId`
 * if live admin role and profile metadata still match; otherwise returns `null`.
 */
export function getCachedUserStart(
  telegramUserId: number,
  liveCheck: {
    isAdmin: boolean;
    username: string | null;
    firstName: string | null;
    liveSessionConnected: boolean;
  },
): CachedUserStartData | null {
  const entry = userStartCache.get(telegramUserId);
  if (!entry) return null;

  const now = Date.now();
  if (now >= entry.expiresAt) {
    userStartCache.delete(telegramUserId);
    return null;
  }

  // Never serve stale role, profile, or newly-connected session state
  if (
    entry.telegramUserId !== telegramUserId ||
    entry.isAdmin !== liveCheck.isAdmin ||
    entry.username !== liveCheck.username ||
    entry.firstName !== liveCheck.firstName ||
    (liveCheck.liveSessionConnected && !entry.walletConnected)
  ) {
    userStartCache.delete(telegramUserId);
    return null;
  }

  return entry;
}

/** Stores a per-user `/start` cache entry with a 10-minute TTL (`START_CACHE_TTL_MS`). */
export function setCachedUserStart(opts: {
  telegramUserId: number;
  username: string | null;
  firstName: string | null;
  isAdmin: boolean;
  walletConnected: boolean;
}): CachedUserStartData {
  const now = Date.now();
  if (userStartCache.size >= MAX_USER_CACHE_ENTRIES) {
    pruneExpiredUserEntries(now);
  }

  const entry: CachedUserStartData = {
    telegramUserId: opts.telegramUserId,
    username: opts.username,
    firstName: opts.firstName,
    isAdmin: opts.isAdmin,
    walletConnected: opts.walletConnected,
    cachedAt: now,
    expiresAt: now + START_CACHE_TTL_MS,
  };
  userStartCache.set(opts.telegramUserId, entry);
  return entry;
}

/** Immediately invalidates a single user's `/start` cache entry (e.g., on wallet connect/switch/cancel). */
export function invalidateUserStartCache(telegramUserId: number): void {
  userStartCache.delete(telegramUserId);
}

/** Returns the cached Telegram `file_id` for `photoUrl` if within the 10-minute TTL. */
export function getCachedWelcomePhotoFileId(photoUrl: string): string | null {
  if (!welcomePhotoCache) return null;
  if (welcomePhotoCache.photoUrl !== photoUrl || Date.now() >= welcomePhotoCache.expiresAt) {
    welcomePhotoCache = null;
    return null;
  }
  return welcomePhotoCache.fileId;
}

/** Caches Telegram's `file_id` for `photoUrl` for 10 minutes (`START_CACHE_TTL_MS`). */
export function setCachedWelcomePhotoFileId(photoUrl: string, fileId: string): void {
  if (!fileId.trim()) return;
  const now = Date.now();
  welcomePhotoCache = {
    photoUrl,
    fileId: fileId.trim(),
    cachedAt: now,
    expiresAt: now + START_CACHE_TTL_MS,
  };
}

/** Clears the cached welcome photo `file_id` (e.g., if Telegram rejects a stale file_id). */
export function invalidateWelcomePhotoCache(): void {
  welcomePhotoCache = null;
}
