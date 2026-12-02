// src/handlers/utils.ts
// Shared lightweight utilities for Telegram handlers: callback acks, HTML escaping,
// message truncation, async sleep, and concurrent wallet sign-out/reset.

import { Context } from 'telegraf';
import { clearSession } from '../wallet.js';
import { resetUserWalletBinding } from '../db.js';
import { invalidateUserStartCache } from '../startCache.js';

export const TELEGRAM_SAFE_MAX_LEN = 3900;

/** Safely acknowledges an inline callback query (no-op on text/command contexts). */
export async function safeAnswerCb(ctx: Context, text?: string): Promise<void> {
  try {
    if (ctx.callbackQuery) await ctx.answerCbQuery(text);
  } catch {
    // not a callback context or expired callback query — ignore
  }
}

/** Async sleep helper for gentle broadcast/worker pacing. */
export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Truncates outgoing Telegram messages safely beneath Telegram's 4096-char limit. */
export function truncateForTelegram(text: string): string {
  if (text.length <= TELEGRAM_SAFE_MAX_LEN) return text;
  return `${text.slice(0, TELEGRAM_SAFE_MAX_LEN - 16)}\n…(truncated)`;
}

/** Escapes HTML special characters for safe Telegram `parse_mode: 'HTML'` messages. */
export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Concurrently signs out the user's baw session, clears their DB wallet binding,
 * and invalidates their `/start` cache so they can immediately connect another wallet.
 */
export async function disconnectAndResetUserWallet(userId: number): Promise<void> {
  await Promise.all([
    clearSession(userId).catch(() => {}),
    resetUserWalletBinding(userId).catch(() => {}),
  ]);
  invalidateUserStartCache(userId);
}
