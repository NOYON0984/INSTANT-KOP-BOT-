// src/index.ts — Layer 4/5: Bot entry point, commands, health checks, graceful shutdown
import { Telegraf } from 'telegraf';
import http from 'http';
import { config, isAdminId } from './config.js';
import {
  initDb,
  isDbAvailable,
  isBotPaused,
  isEmergencyShutdown,
  getEmergencyShutdownReason,
  isSlotExhaustedShutdown,
  getSlotState,
  getInMemoryPendingAdminNotificationCount,
  pool,
} from './db.js';
import { BTN, KB } from './keyboards.js';
import {
  startAdminNotificationWorker,
  stopAdminNotificationWorker,
} from './notifications.js';
import { bawAvailable, getBawBinPath, restoreAdminWalletSessionOnStartup } from './wallet.js';
import { ADDR, REFERRER_NAME } from './bsc.js';
import { logger } from './logger.js';

import { handleStart, handleHome } from './handlers/start.js';
import { handleConnectWallet, handleSwitchWallet } from './handlers/wallet.js';
import {
  handleCompleteProcess,
  handleConfirmExecuteCycle,
  handleCancelPreview,
  handleChooseBep20Payout,
  handleChooseAgentWalletPayout,
  handleSkipPayoutWallet,
  handleClaimReward,
  handleReclaimBonus,
} from './handlers/execute.js';
import { handleMyJobs }        from './handlers/jobs.js';
import { handleCancel }        from './handlers/cancel.js';
import {
  handleAdminOverview,
  handleAdminUsers,
  handleAdminCompleted,
  handleAdminIncomplete,
  handleAdminBotStop,
  handleAdminBotStart,
  handleAdminResume,
  handleAdminConnectWallet,
  handleAdminDisconnectWallet,
  handleAdminAdjustWithdraw,
  handleAdminMintInfo,
  handleAdminAnnouncement,
  handleAdminSlots,
  SLOT_EXHAUSTED_BROADCAST_MESSAGE,
} from './handlers/admin.js';
import { handleMessage }       from './handlers/message.js';

const bot = new Telegraf(config.TELEGRAM_BOT_TOKEN);

const STATUS_CMD_RE = /^\/(status|my_jobs)(?:@\S+)?(?:\s|$)/i;

function isStatusOnlyRequest(ctx: { message?: unknown; callbackQuery?: unknown }): boolean {
  const text = (ctx.message as { text?: string } | undefined)?.text?.trim() ?? '';
  if (STATUS_CMD_RE.test(text)) return true;
  if (text === BTN.MY_JOBS) return true;
  const cbData = (ctx.callbackQuery as { data?: string } | undefined)?.data;
  if (cbData === 'my_jobs') return true;
  return false;
}

// ── Global Emergency Auto-Shutdown, Slot-End Shutdown & Admin Stop Gate ──────
// Runs before every command, action, and text handler.
// While shut down (slot exhaustion, admin stop, or emergency), normal users can ONLY
// check their own status (`📊 My Status & Jobs` / `/status` / `/my_jobs`); all other
// actions are blocked while configured ADMIN_ID(s) retain full admin panel access.
bot.use(async (ctx, next) => {
  const userId = ctx.from?.id;
  if (!isAdminId(userId)) {
    const emergency = isEmergencyShutdown();
    const slotEnded = isSlotExhaustedShutdown() || getSlotState().remaining <= 0;
    const paused    = isBotPaused();

    if (emergency || slotEnded || paused) {
      if (isStatusOnlyRequest(ctx)) {
        return next();
      }

      if (emergency) {
        try {
          if (ctx.callbackQuery) {
            await ctx.answerCbQuery('Bot is currently updating.');
          }
        } catch { /* ignore */ }
        try {
          await ctx.reply(
            `⚠️ Due to a temporary technical issue, the bot is currently being updated.\n\n` +
            `📊 You can still tap "${BTN.MY_JOBS}" below to view your completed account/cycle count.`,
            KB.shutdownStatusOnly,
          );
        } catch { /* ignore */ }
        return;
      }

      if (slotEnded) {
        try {
          if (ctx.callbackQuery) {
            await ctx.answerCbQuery('Slots are currently full!');
          }
        } catch { /* ignore */ }
        try {
          await ctx.reply(
            `⛔ ${SLOT_EXHAUSTED_BROADCAST_MESSAGE}\n\n` +
            `📊 You can still tap "${BTN.MY_JOBS}" below to view your completed account/cycle count.`,
            KB.shutdownStatusOnly,
          );
        } catch { /* ignore */ }
        return;
      }

      try {
        if (ctx.callbackQuery) {
          await ctx.answerCbQuery('Bot is currently paused.');
        }
      } catch { /* ignore */ }
      try {
        await ctx.reply(
          `⛔ The bot is temporarily paused by the administrator. Please try again later.\n\n` +
          `📊 You can still tap "${BTN.MY_JOBS}" below to view your completed account/cycle count.`,
          KB.shutdownStatusOnly,
        );
      } catch { /* ignore */ }
      return;
    }
  }
  return next();
});

// ── Commands ─────────────────────────────────────────────────────────────────
bot.start(handleStart);
bot.command('home',             handleHome);            // Return to Main Menu
bot.command('menu',             handleHome);            // Main Menu alias
bot.command('connect',          handleConnectWallet);   // /connect alias
bot.command('switch_wallet',    handleSwitchWallet);    // Disconnect current wallet & pair next .ai ID
bot.command('mint',             handleCompleteProcess); // /mint alias
bot.command('reclaim',          handleReclaimBonus);    // Reclaim unclaimed $1 referral bonus
bot.command('status',           handleMyJobs);          // Personal status & incomplete/completed counts
bot.command('my_jobs',          handleMyJobs);          // Personal status alias

// Admin-only commands (strictly gated by config.ADMIN_IDS inside handlers)
bot.command('admin',                   handleAdminOverview);
bot.command('admin_slots',             handleAdminSlots);
bot.command('slots',                   handleAdminSlots);
bot.command('admin_announcement',      handleAdminAnnouncement);
bot.command('announcement',            handleAdminAnnouncement);
bot.command('admin_mint_info',         handleAdminMintInfo);
bot.command('admin_users',             handleAdminUsers);
bot.command('admin_completed',         handleAdminCompleted);
bot.command('admin_incomplete',        handleAdminIncomplete);
bot.command('admin_wallet',            handleAdminConnectWallet);
bot.command('admin_wallet_disconnect', handleAdminDisconnectWallet);
bot.command('admin_withdraw',          handleAdminAdjustWithdraw);
bot.command('admin_resume',            handleAdminResume);
bot.command('admin_stop',              handleAdminBotStop);
bot.command('stop_bot',                handleAdminBotStop);
bot.command('admin_start',             handleAdminBotStart);
bot.command('start_bot',               handleAdminBotStart);

// ── Inline button handlers ───────────────────────────────────────────────────
bot.action('connect_wallet',        handleConnectWallet);
bot.action('switch_wallet',         handleSwitchWallet);
bot.action('complete_process',      handleCompleteProcess);
bot.action('confirm_execute_cycle', handleConfirmExecuteCycle);
bot.action('cancel_preview',        handleCancelPreview);
bot.action('payout_bep20',          handleChooseBep20Payout);
bot.action('payout_agent_wallet',   handleChooseAgentWalletPayout);
bot.action('skip_payout_wallet',    handleSkipPayoutWallet);
bot.action('claim_reward',          handleClaimReward);
bot.action('reclaim_bonus',         handleReclaimBonus);
bot.action('retry_reclaim_bonus',   handleReclaimBonus);
bot.action('my_jobs',               handleMyJobs);
bot.action('cancel',                handleCancel);

// Admin-only inline button callbacks (strictly gated inside handlers)
bot.action('admin_overview',        handleAdminOverview);
bot.action('admin_slots',           handleAdminSlots);
bot.action('admin_announcement',    handleAdminAnnouncement);
bot.action('admin_mint_info',       handleAdminMintInfo);
bot.action('admin_users',           handleAdminUsers);
bot.action('admin_completed',       handleAdminCompleted);
bot.action('admin_incomplete',      handleAdminIncomplete);
bot.action('admin_connect_wallet',  handleAdminConnectWallet);
bot.action('admin_adjust_withdraw', handleAdminAdjustWithdraw);
bot.action('admin_resume',          handleAdminResume);
bot.action('admin_bot_stop',        handleAdminBotStop);
bot.action('admin_bot_start',       handleAdminBotStart);

// ── Free-text NL routing (Gemini intent, free-tier-safe) ─────────────────────
bot.on('text', handleMessage);

// ── Global error handler ─────────────────────────────────────────────────────
bot.catch((err: unknown, ctx) => {
  logger.error({ err, updateType: ctx.updateType }, 'Telegraf error');
});

// ── Health check server (Railway / Render / Docker / local) ──────────────────
const healthServer = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/') {
    const slotState = getSlotState();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      botMode: isEmergencyShutdown()
        ? 'emergency_auto_shutdown'
        : slotState.exhaustedShutdown || slotState.remaining <= 0
          ? 'slot_exhausted_shutdown'
          : isBotPaused()
            ? 'stopped_admin_only'
            : 'running',
      emergencyShutdown: isEmergencyShutdown(),
      emergencyReason: getEmergencyShutdownReason(),
      slots: slotState,
      db: isDbAvailable() ? 'connected' : 'degraded',
      baw: bawAvailable() ? 'ready' : 'missing',
      pendingAdminAlertsMem: getInMemoryPendingAdminNotificationCount(),
      uptime: Math.floor(process.uptime()),
    }));
  } else {
    res.writeHead(404);
    res.end();
  }
});

// ── Startup ───────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  logger.info(
    {
      port: config.PORT,
      adminCount: config.ADMIN_IDS.length,
      bawReady: bawAvailable(),
      bawSessionRoot: config.BAW_SESSION_ROOT,
      referrer: `${REFERRER_NAME} (${ADDR.REFERRER})`,
    },
    'Starting BNB Telegram Bot…',
  );

  if (!bawAvailable()) {
    logger.warn(
      { expectedPath: getBawBinPath() },
      '@binance/agentic-wallet CLI binary not found — run "npm ci" before pairing/execution',
    );
  }

  // DB init is non-fatal — bot starts in degraded mode if Supabase is unreachable
  try {
    await initDb();
    await restoreAdminWalletSessionOnStartup();
  } catch (err) {
    const e = err as Error;
    logger.error(
      { msg: e.message, stack: e.stack, cause: (e as NodeJS.ErrnoException).code },
      'DB init failed — starting in degraded mode (no DB persistence until reconnected)',
    );
  }

  healthServer.listen(config.PORT, () =>
    logger.info({ port: config.PORT }, 'Health server listening'),
  );
  await bot.launch({ allowedUpdates: ['message', 'callback_query'] });
  startAdminNotificationWorker(bot.telegram);
  logger.info('Bot running (long polling)');
}

function shutdown(signal: string): void {
  logger.info({ signal }, 'Shutting down…');
  stopAdminNotificationWorker();
  bot.stop(signal);
  healthServer.close(() =>
    pool.end().then(() => {
      logger.info('DB closed. Bye.');
      process.exit(0);
    }),
  );
}

process.once('SIGINT',  () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
main().catch((err) => {
  const e = err as Error;
  console.error('FATAL STARTUP ERROR:', e?.message ?? e);
  console.error('Stack:', e?.stack);
  console.error('Cause:', (e as NodeJS.ErrnoException)?.code ?? (e as Error & { cause?: unknown })?.cause);
  process.exit(1);
});
