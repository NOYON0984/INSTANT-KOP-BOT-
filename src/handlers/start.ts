// src/handlers/start.ts
// /start & Home (🏠 Main Menu) command handlers — role-aware bottom Reply Keyboard main menu.

import { Context } from 'telegraf';
import { getUser, safeUpdateUser, upsertUser } from '../db.js';
import { isSessionConnected } from '../wallet.js';
import {
  clearPendingPreview,
  isUserLocked,
  isReclaimRunning,
  clearPendingBonusReclaimTarget,
} from '../executor.js';
import { promptPendingPayoutChoice } from './execute.js';
import {
  clearAdminWithdrawPrompt,
  clearAdminAnnouncementPrompt,
  clearAdminSlotPrompt,
} from './admin.js';
import { isAdminId } from '../config.js';
import { BTN, KB } from '../keyboards.js';
import { logger } from '../logger.js';
import {
  getCachedUserStart,
  setCachedUserStart,
  getCachedWelcomePhotoFileId,
  setCachedWelcomePhotoFileId,
  invalidateWelcomePhotoCache,
} from '../startCache.js';

const WELCOME_PHOTO_URL =
  'https://res.cloudinary.com/wzoksi4r/image/upload/f_auto,q_auto/noyon_2026-11-30_00-13-54';

const WELCOME_CAPTION_HTML = [
  `👋 Welcome to INSTANT KOP BOT!`,
  ``,
  `Welcome to INSTANT KOP BOT! Complete tasks and earn instant rewards.`,
  ``,
  `📢 Join our channel: <a href="https://t.me/basicearningg">CLICK HERE</a>`,
  ``,
  `🆘 Support: @NOYON0984`,
].join('\n');

export async function handleStart(ctx: Context): Promise<void> {
  const user = ctx.from;
  if (!user) return;

  const username = user.username ?? null;
  const firstName = user.first_name ?? null;
  const admin = isAdminId(user.id);
  const liveSessionConnected = isSessionConnected(user.id);

  // Per-user 10-minute TTL Start Cache (strictly keyed by telegram_user_id + live role check)
  const cached = getCachedUserStart(user.id, {
    isAdmin: admin,
    username,
    firstName,
    liveSessionConnected,
  });

  let walletConnected = liveSessionConnected;
  if (cached) {
    walletConnected = cached.walletConnected || liveSessionConnected;
  } else {
    let dbConnected = false;
    let dbPersisted = false;
    try {
      const dbUser = await upsertUser(user.id, username, firstName);
      dbConnected = Boolean(dbUser?.is_wallet_connected);
      dbPersisted = true;
    } catch (err) {
      logger.error({ err, userId: user.id }, 'handleStart: DB upsert failed (continuing)');
    }

    walletConnected = dbConnected || liveSessionConnected;
    if (dbPersisted) {
      setCachedUserStart({
        telegramUserId: user.id,
        username,
        firstName,
        isAdmin: admin,
        walletConnected,
      });
    }
  }

  const name = firstName ?? username ?? 'there';

  // Strict Admin Role Isolation: Admins see ONLY the Admin Control Center & Treasury menu
  if (admin) {
    const adminWelcome = [
      `🛡️ Welcome, Admin ${name}!`,
      ``,
      `Admin accounts are strictly isolated to the Admin Dashboard, Auto-Payment Treasury Wallet, Withdraw Amount configuration, and Bot Control commands.`,
      `(Regular user task/execution flows are disabled for admin accounts to keep treasury & user operations separated.)`,
      ``,
      `Commands: /admin | /admin_slots | /admin_announcement | /admin_wallet | /admin_withdraw <USDT> | /admin_resume | /admin_completed | /admin_incomplete | /admin_users | /admin_stop`,
    ].join('\n');
    await ctx.reply(adminWelcome, KB.startForAdmin);
    return;
  }

  const keyboard = walletConnected ? KB.startConnected : KB.start;

  // Reuse 10-minute cached Telegram photo file_id for instant delivery; fall back cleanly to URL → text
  const cachedFileId = getCachedWelcomePhotoFileId(WELCOME_PHOTO_URL);
  if (cachedFileId) {
    try {
      await ctx.replyWithPhoto(cachedFileId, {
        caption: WELCOME_CAPTION_HTML,
        parse_mode: 'HTML',
        ...keyboard,
      });
      return;
    } catch (cachedErr) {
      logger.warn(
        { err: (cachedErr as Error)?.message, userId: user.id },
        'handleStart: cached welcome photo file_id failed — refreshing from URL',
      );
      invalidateWelcomePhotoCache();
    }
  }

  try {
    const sent = await ctx.replyWithPhoto(WELCOME_PHOTO_URL, {
      caption: WELCOME_CAPTION_HTML,
      parse_mode: 'HTML',
      ...keyboard,
    });
    const bestPhoto = sent.photo?.[sent.photo.length - 1];
    if (bestPhoto?.file_id) {
      setCachedWelcomePhotoFileId(WELCOME_PHOTO_URL, bestPhoto.file_id);
    }
  } catch (err) {
    logger.warn(
      { err: (err as Error)?.message, userId: user.id },
      'handleStart: sendPhoto failed — falling back to HTML text reply',
    );
    await ctx.reply(WELCOME_CAPTION_HTML, {
      parse_mode: 'HTML',
      ...keyboard,
    });
  }
}

/**
 * Global Home / Main Menu (`🏠 Main Menu`, `/home`, `/menu`) handler.
 * Works from any screen/state, cleanly resetting transient prompt/awaiting states
 * without corrupting active running executions or completed execution/claim records.
 */
export async function handleHome(ctx: Context): Promise<void> {
  const user = ctx.from;
  if (!user) return;
  const userId = user.id;

  if (isAdminId(userId)) {
    clearAdminWithdrawPrompt(userId);
    clearAdminAnnouncementPrompt(userId);
    clearAdminSlotPrompt(userId);
    await handleStart(ctx);
    return;
  }

  // Clear transient preview state without touching active job locks or unpaid completed payouts
  clearPendingPreview(userId);

  const running = isUserLocked(userId);
  const reclaiming = isReclaimRunning(userId);
  if (running || reclaiming) {
    await ctx.reply(
      `🏠 Main Menu\n\n` +
      (reclaiming
        ? `⏳ A $1 bonus reclaim is currently running in the background for your account. Tap "${BTN.CANCEL_JOB}" to stop it or wait until it finishes.`
        : `⏳ A cycle is currently running in the background for your account. Tap "${BTN.CANCEL_JOB}" to stop it or wait until it finishes.`),
      KB.cancelOnly,
    );
    return;
  }

  clearPendingBonusReclaimTarget(userId);

  // Never discard an earned unpaid payout if the user accidentally taps Home
  if (await promptPendingPayoutChoice(ctx, userId, { resetToChoice: true })) {
    return;
  }

  let isConnected = isSessionConnected(userId);

  try {
    const dbUser = await getUser(userId);
    if (dbUser) {
      isConnected = isConnected || dbUser.is_wallet_connected;
      if (dbUser.current_step === 'previewing') {
        await safeUpdateUser(userId, {
          current_step: isConnected ? 'connected' : 'start',
        });
      }
    }
  } catch (err) {
    logger.warn({ err, userId }, 'handleHome: DB state check/reset failed (continuing)');
  }

  await handleStart(ctx);
}

/** Escape MarkdownV2 special characters (retained for utility compatibility) */
export function escMd(text: string): string {
  return text.replace(/[_*[\]()~`>#+=|{}.!\\-]/g, '\\$&');
}
