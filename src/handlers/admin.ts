// src/handlers/admin.ts
// Admin-only commands & inline dashboard views.
// Strictly restricted to configured ADMIN_ID(s) — never exposed to normal users.

import { Context } from 'telegraf';
import type { Telegram } from 'telegraf';
import { ethers } from 'ethers';
import {
  getAdminOverviewStats,
  getAllStartedUsers,
  getAllBroadcastUserIds,
  getAllCompletedExecutions,
  getIncompleteUsers,
  isBotPaused,
  setBotPaused,
  isEmergencyShutdown,
  getEmergencyShutdownReason,
  setEmergencyShutdown,
  getWithdrawAmountUsdt,
  setWithdrawAmountUsdt,
  getAdminWalletConfig,
  getSlotState,
  isSlotExhaustedShutdown,
  setSlotCount,
  addSlotCount,
  setSlotExhaustedShutdown,
  DEFAULT_SLOT_COUNT,
} from '../db.js';
import { enqueueAndDeliverAdminNotifications } from '../notifications.js';
import {
  bawAvailable,
  generateAdminWalletPairingUri,
  verifyAndBindAdminWalletSession,
  getAdminWalletStatus,
  disconnectAdminWallet,
} from '../wallet.js';
import {
  ADDR,
  REFERRER_NAME,
  PLATFORM_REF_URL,
  JAGER_STATS_API,
  JAGER_STATUS_API,
  JAGER_INVITE_API,
  MINT_SHARES,
  TOKEN_DECIMALS,
  fetchJagerLiveStats,
} from '../bsc.js';
import { generateQrBuffer } from '../qr.js';
import { cancelAllNonAdminExecutions, CLAIM_MAX_ATTEMPTS } from '../executor.js';
import { config, isAdminId } from '../config.js';
import { BTN, KB } from '../keyboards.js';
import { logger } from '../logger.js';
import { safeAnswerCb, sleepMs, TELEGRAM_SAFE_MAX_LEN } from './utils.js';

const TELEGRAM_MAX_LEN = TELEGRAM_SAFE_MAX_LEN;
const BROADCAST_PACE_MS = 60;          // ~16 msgs/sec: gentle pacing well inside Telegram limits
const BROADCAST_MAX_429_RETRIES = 2;   // retry per recipient if Telegram returns HTTP 429
const BROADCAST_MAX_RETRY_WAIT_MS = 60_000;
const MAX_SLOT_INPUT = 1_000_000;

// Precompiled regexes for admin commands & broadcast error matching
const WITHDRAW_ARG_RE       = /^\/admin_withdraw(?:@\S+)?\s+(.+)$/i;
const ANNOUNCEMENT_ARG_RE   = /^\/(?:admin_)?announcement(?:@\S+)?\s+([\s\S]+)$/i;
const SLOTS_ARG_RE          = /^\/(?:admin_)?slots(?:@\S+)?\s+(.+)$/i;
const SLOTS_ADD_RE          = /^(?:add\s+\+?|\+)(\d+)$/i;
const SLOTS_SET_RE          = /^(?:set\s+)?(\d+)$/i;
const CANCEL_WORD_RE        = /^cancel$/i;
const DIGITS_ONLY_RE        = /^\d+$/;
const RETRY_AFTER_RE        = /retry after (\d+)/i;
const PERMANENT_CHAT_ERR_RE =
  /bot was blocked by the user|user is deactivated|chat not found|have no rights to send|USER_IS_BLOCKED|PEER_ID_INVALID/i;

export const SLOT_EXHAUSTED_BROADCAST_MESSAGE = 'Slots are currently full. Please wait for the next slot!';

const awaitingWithdrawAmountAdmins = new Set<number>();
const awaitingAnnouncementAdmins   = new Set<number>();
const awaitingSlotInputAdmins      = new Map<number, 'set' | 'add'>();
let announcementBroadcastRunning   = false;
let slotBroadcastRunning           = false;

/** Clears any pending interactive Withdraw Amount prompt for an admin (e.g., on Home or navigation). */
export function clearAdminWithdrawPrompt(adminId: number): void {
  awaitingWithdrawAmountAdmins.delete(adminId);
}

/** Clears any pending interactive Announcement prompt for an admin (e.g., on Home or navigation). */
export function clearAdminAnnouncementPrompt(adminId: number): void {
  awaitingAnnouncementAdmins.delete(adminId);
}

/** Clears any pending interactive Slot input prompt for an admin (e.g., on Home or navigation). */
export function clearAdminSlotPrompt(adminId: number): void {
  awaitingSlotInputAdmins.delete(adminId);
}

async function guardAdmin(ctx: Context): Promise<boolean> {
  if (!isAdminId(ctx.from?.id)) {
    await safeAnswerCb(ctx, 'Unauthorized');
    await ctx.reply('⛔ Unauthorized. This command is restricted to bot administrators.');
    return false;
  }
  return true;
}

/** Sends plain text safely under Telegram's 4096-character limit with a context-specific bottom menu. */
async function replyChunked(
  ctx: Context,
  text: string,
  keyboard: ReturnType<typeof KB.adminWallet> | undefined = KB.adminMenu,
): Promise<void> {
  if (text.length <= TELEGRAM_MAX_LEN) {
    await ctx.reply(text, keyboard);
    return;
  }

  const lines = text.split('\n');
  const chunks: string[] = [];
  let current = '';

  for (const line of lines) {
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length > TELEGRAM_MAX_LEN && current) {
      chunks.push(current);
      current = line;
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);

  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    await ctx.reply(chunks[i], isLast ? keyboard : undefined);
  }
}

async function replyDbDegraded(ctx: Context, action: string, err: unknown): Promise<void> {
  logger.error({ err, action }, 'Admin query failed (DB degraded)');
  await ctx.reply(
    '⚠️ Database is currently unavailable (degraded mode).\n\n' +
    'Could not load admin analytics from Supabase/PostgreSQL. ' +
    'Verify SUPABASE_DB_URL and database connectivity in server logs.',
    KB.adminMenu,
  );
}

function formatUserLabel(u: { first_name: string | null; username: string | null; telegram_user_id: number }): string {
  const parts: string[] = [];
  if (u.first_name) parts.push(u.first_name);
  if (u.username) parts.push(`@${u.username}`);
  const label = parts.length > 0 ? parts.join(' ') : String(u.telegram_user_id);
  return `${label} (ID: ${u.telegram_user_id})`;
}

/** /admin — full overview across all users, completed Agent IDs, and incomplete/connected-only accounts */
export async function handleAdminOverview(ctx: Context): Promise<void> {
  if (!(await guardAdmin(ctx))) return;
  if (ctx.from?.id) {
    awaitingWithdrawAmountAdmins.delete(ctx.from.id);
    awaitingAnnouncementAdmins.delete(ctx.from.id);
    awaitingSlotInputAdmins.delete(ctx.from.id);
  }
  await safeAnswerCb(ctx, 'Loading admin overview…');

  const isExplicitRefresh =
    ((ctx.message as { text?: string } | undefined)?.text?.trim() ?? '') === BTN.ADMIN_REFRESH;

  try {
    const [stats, adminWallet] = await Promise.all([
      getAdminOverviewStats({ bypassCache: isExplicitRefresh }),
      getAdminWalletStatus().catch(() => null),
    ]);
    const incompleteRunsTotal =
      stats.stoppedRunsTotal + stats.failedRunsTotal + stats.cancelledRunsTotal;

    const previewAgents = stats.uniqueCompletedAgentIds.slice(0, 15);
    const agentSection =
      previewAgents.length > 0
        ? [
            `🤖 Completed Agent IDs (${stats.uniqueCompletedAgentIds.length} unique):`,
            ...previewAgents.map((a) => `  • ${a}`),
            ...(stats.uniqueCompletedAgentIds.length > previewAgents.length
              ? [`  … and ${stats.uniqueCompletedAgentIds.length - previewAgents.length} more (use /admin_completed)`]
              : []),
          ]
        : ['🤖 Completed Agent IDs: none yet'];

    const emergencyActive = isEmergencyShutdown();
    const emergencyReason = getEmergencyShutdownReason();
    const slotState = getSlotState();
    const botStatusLine = emergencyActive
      ? `🚨 EMERGENCY AUTO-SHUTDOWN (Users see maintenance notice)\n   Reason: ${emergencyReason ?? 'Auto-payment wallet issue'}`
      : slotState.exhaustedShutdown
        ? '🔴 SLOT END AUTO-SHUTDOWN (0 slots remaining — Status-Only Mode for users)'
        : isBotPaused()
          ? '🔴 STOPPED (Admin-Only / Status-Only Mode for users)'
          : '🟢 RUNNING (Active for all users)';

    const cachedAdminWallet = getAdminWalletConfig();
    const adminWalletLines = adminWallet?.connected && adminWallet.address
      ? [
          `💼 Admin Agent Wallet (Auto-Pay Treasury):`,
          `  • Status: 🟢 Connected`,
          `  • Address: ${adminWallet.address}`,
          `  • BEP-20 USDT Balance: ${adminWallet.balanceReadOk ? `${Number(ethers.formatUnits(adminWallet.usdtBalanceWei, adminWallet.usdtDecimals)).toFixed(4)} USDT` : 'RPC read failed'}`,
          `  • BNB Gas Balance: ${adminWallet.balanceReadOk ? `${Number(ethers.formatEther(adminWallet.bnbBalanceWei)).toFixed(6)} BNB` : 'RPC read failed'}`,
          `  • Dev Mode: ${adminWallet.devModeEnabled === true && !adminWallet.devModeExpired ? 'ON ✅' : adminWallet.devModeEnabled === false || adminWallet.devModeExpired ? 'OFF / Expired ⚠️' : 'Unknown'}`,
        ]
      : [
          `💼 Admin Agent Wallet (Auto-Pay Treasury):`,
          `  • Status: 🔴 ${adminWallet?.sessionExpired ? 'SESSION EXPIRED — reconnect now!' : 'NOT CONNECTED'}`,
          ...(cachedAdminWallet.address ? [`  • Last Address: ${cachedAdminWallet.address}`] : []),
          ...(adminWallet?.error ? [`  • Detail: ${adminWallet.error}`] : []),
        ];

    const lines = [
      `🛡️ Admin Dashboard Overview`,
      `Status: ${botStatusLine}`,
      `🎟️ Slots: ${slotState.remaining} remaining / ${slotState.total} total (default: ${DEFAULT_SLOT_COUNT})`,
      `💵 Withdraw Reward Amount: ${getWithdrawAmountUsdt()} USDT (BEP-20) per claim`,
      ``,
      ...adminWalletLines,
      ``,
      `👥 Users:`,
      `  • Total started: ${stats.totalUsers}`,
      `  • Wallet connected: ${stats.connectedUsers}`,
      `  • Completed full cycle: ${stats.completedUsersCount}`,
      `  • Connected only (0 completed): ${stats.connectedOnlyUsersCount}`,
      `  • Connected / Incomplete / Failed: ${stats.incompleteUsersCount}`,
      ``,
      `📈 Full Cycles (JAGER One-Confirm):`,
      `  • Total completed runs: ${stats.completedCyclesTotal}`,
      `  • Unique completed Agent IDs: ${stats.uniqueCompletedAgentIds.length}`,
      `  • Payouts (Custom BEP-20 / Skipped→Agent): ${stats.customPayoutCount} / ${stats.skippedPayoutCount}`,
      `  • Admin Alert Queue: ${stats.pendingAdminNotifications === 0 ? '0 pending ✅' : `${stats.pendingAdminNotifications} PENDING (auto-retrying)`}`,
      ``,
      `⚠️ Non-Completed Attempts (${incompleteRunsTotal} total):`,
      `  • Stopped (preflight / guard): ${stats.stoppedRunsTotal}`,
      `  • Failed (session expired / RPC / congestion): ${stats.failedRunsTotal}`,
      `  • Cancelled: ${stats.cancelledRunsTotal}`,
      ``,
      ...agentSection,
      ``,
      `Commands: /admin | /admin_slots | /admin_announcement | /admin_wallet | /admin_withdraw <USDT> | /admin_resume | /admin_completed | /admin_incomplete | /admin_users | /admin_stop`,
    ];

    await replyChunked(ctx, lines.join('\n'), KB.adminMenu);
  } catch (err) {
    await replyDbDegraded(ctx, 'admin_overview', err);
  }
}

function formatTimestampUtc(d: Date | string | null | undefined): string {
  if (!d) return 'unknown time';
  try {
    return `${new Date(d).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  } catch {
    return 'unknown time';
  }
}

/** /admin_completed — strictly admin-only full list of EVERY completed execution (never collapsed by Telegram user ID) */
export async function handleAdminCompleted(ctx: Context): Promise<void> {
  if (!(await guardAdmin(ctx))) return;
  await safeAnswerCb(ctx, 'Loading completed records…');

  try {
    const executions = await getAllCompletedExecutions();
    if (executions.length === 0) {
      await ctx.reply('🏆 Completed Full Cycles (0)\n\nNo Agent IDs have completed the full cycle yet.', KB.adminList);
      return;
    }

    const uniqueTelegramUsers = new Set<number>();
    const uniqueAgentIds = new Set<string>();
    let customPayoutCount = 0;
    let skippedPayoutCount = 0;

    const entries = executions.map((e, i) => {
      uniqueTelegramUsers.add(Number(e.telegram_user_id));
      const agentKey = (e.agent_id_name?.trim() || e.wallet_address?.trim() || '').toLowerCase();
      if (agentKey) uniqueAgentIds.add(agentKey);

      if (e.payout_mode === 'CUSTOM_BEP20') customPayoutCount += 1;
      else if (e.payout_mode === 'AGENT_WALLET_SKIPPED') skippedPayoutCount += 1;

      const userLabel = formatUserLabel({
        first_name: e.first_name,
        username: e.username,
        telegram_user_id: Number(e.telegram_user_id),
      });
      const agentDisplay = e.agent_id_name?.trim() || 'N/A';
      const walletDisplay = e.wallet_address?.trim() || 'N/A';

      const payoutLine = e.payout_wallet_address
        ? `\n    💸 Payout (${e.payout_mode ?? 'BEP-20'}): ${e.payout_wallet_address}`
        : `\n    💸 Payout: Pending user selection`;

      const claimStatusLine = e.claim_payout_status
        ? `\n    🎁 Auto-Pay Reward: ${e.claim_payout_amount_usdt ?? '?'} USDT — ${e.claim_payout_status}` +
          (e.claim_payout_tx_hash ? ` (TX: ${e.claim_payout_tx_hash})` : '')
        : '';

      const unit = e.currency === 'BNB' ? 'BNB' : 'USDT';
      const mintAmt = e.mint_cost_usdt ?? e.mint_cost_bnb;
      const sellAmt = e.sell_usdt ?? e.sell_bnb;
      const amountsPart = mintAmt || sellAmt
        ? `💰 ${mintAmt ?? '?'} → ${sellAmt ?? '?'} ${unit}`
        : `💰 ${unit}`;
      const rewardPart = e.invite_reward_usdt && Number(e.invite_reward_usdt) > 0
        ? ` | 🎁 +${e.invite_reward_usdt} USDT`
        : '';
      const claimPart = e.claim_attempts != null
        ? ` | Claim: ${e.claim_attempts}/50`
        : '';
      const alertLine = e.pending_admin_alerts > 0
        ? `\n    ⏳ Pending Admin Alert(s): ${e.pending_admin_alerts} (retrying)`
        : '';

      return (
        `${i + 1}. [Run #${e.execution_id}] ${formatTimestampUtc(e.created_at)}\n` +
        `    👤 ${userLabel}\n` +
        `    🤖 Agent ID: ${agentDisplay}\n` +
        `    💳 Agent Wallet: ${walletDisplay}` +
        payoutLine +
        claimStatusLine +
        `\n    ${amountsPart}${rewardPart}${claimPart}` +
        alertLine
      );
    });

    const header = [
      `🏆 Completed Full Cycles — All Records (Admin Only)`,
      ``,
      `• Total Completed Executions: ${executions.length}`,
      `• Unique Completed Agent IDs / Wallets: ${uniqueAgentIds.size}`,
      `• Distinct Telegram Users: ${uniqueTelegramUsers.size}`,
      `• Payouts (Custom BEP-20 / Skipped→Agent): ${customPayoutCount} / ${skippedPayoutCount}`,
      ``,
    ].join('\n');

    await replyChunked(ctx, header + entries.join('\n\n'), KB.adminList);
  } catch (err) {
    await replyDbDegraded(ctx, 'admin_completed', err);
  }
}

/** /admin_incomplete — connected-only wallets & users/Agent IDs that did not complete the cycle */
export async function handleAdminIncomplete(ctx: Context): Promise<void> {
  if (!(await guardAdmin(ctx))) return;
  await safeAnswerCb(ctx, 'Loading incomplete records…');

  try {
    const records = await getIncompleteUsers();
    if (records.length === 0) {
      await ctx.reply(
        '⚠️ Connected / Incomplete Accounts (0)\n\nNo connected-only or incomplete/failed accounts found.',
        KB.adminList,
      );
      return;
    }

    const connectedOnlyCount = records.filter((r) => r.is_wallet_connected && r.completed_count === 0).length;
    const withIncompleteRuns = records.filter((r) => r.incomplete_count > 0).length;

    const entries = records.map((r, i) => {
      const boundIds = new Set<string>();
      if (r.agent_id_name) boundIds.add(r.agent_id_name);
      for (const a of r.incomplete_agent_ids) boundIds.add(a);
      const agentDisplay = boundIds.size > 0
        ? [...boundIds].join(', ')
        : (r.wallet_address ?? 'not bound yet');

      const stateTag =
        r.is_wallet_connected && r.completed_count === 0 && r.incomplete_count === 0
          ? 'Connected only (no run started)'
          : `Step: ${r.current_step} | Wallet: ${r.is_wallet_connected ? 'connected' : 'not connected'}`;

      const breakdownParts: string[] = [];
      if (r.stopped_count > 0) breakdownParts.push(`stopped=${r.stopped_count}`);
      if (r.failed_count > 0) breakdownParts.push(`failed=${r.failed_count}`);
      if (r.cancelled_count > 0) breakdownParts.push(`cancelled=${r.cancelled_count}`);
      const breakdown = breakdownParts.length > 0 ? ` (${breakdownParts.join(', ')})` : '';

      const reasonLine = r.last_incomplete_reason
        ? `\n    📝 Last ${r.last_incomplete_status ?? 'INCOMPLETE'}: ${r.last_incomplete_reason.slice(0, 140)}`
        : '';

      const walletLine =
        r.wallet_address && r.wallet_address !== agentDisplay
          ? `\n    💳 Wallet: ${r.wallet_address}`
          : '';

      return (
        `${i + 1}. ${formatUserLabel(r)}\n` +
        `    🤖 Agent ID / Wallet: ${agentDisplay}${walletLine}\n` +
        `    📍 ${stateTag}\n` +
        `    ✅ Completed: ${r.completed_count} | ⚠️ Incomplete runs: ${r.incomplete_count}${breakdown}` +
        reasonLine
      );
    });

    const header = [
      `⚠️ Connected-Only & Incomplete Accounts`,
      ``,
      `• Total flagged accounts: ${records.length}`,
      `• Connected only (0 completed): ${connectedOnlyCount}`,
      `• Accounts with failed/stopped/cancelled runs: ${withIncompleteRuns}`,
      ``,
    ].join('\n');

    await replyChunked(ctx, header + entries.join('\n\n'), KB.adminList);
  } catch (err) {
    await replyDbDegraded(ctx, 'admin_incomplete', err);
  }
}

/** /admin_users — list all users who started the bot with connection & completion stats */
export async function handleAdminUsers(ctx: Context): Promise<void> {
  if (!(await guardAdmin(ctx))) return;
  await safeAnswerCb(ctx, 'Loading all users…');

  try {
    const users = await getAllStartedUsers();
    if (users.length === 0) {
      await ctx.reply('👥 All Users (0)\n\nNo users yet.', KB.adminList);
      return;
    }

    const lines = users.map((u, i) => {
      const date = new Date(u.started_at).toISOString().slice(0, 10);
      const conn = u.is_wallet_connected ? '🟢 connected' : '⚪ not connected';
      const agent = u.agent_id_name ?? (u.wallet_address ? `${u.wallet_address.slice(0, 8)}…` : 'no agent');
      return (
        `${i + 1}. ${formatUserLabel(u)}\n` +
        `    ${conn} | 🤖 ${agent} | step=${u.current_step}\n` +
        `    ✅ ${u.completed_count} completed | ⚠️ ${u.incomplete_count} incomplete | joined ${date}`
      );
    });

    await replyChunked(ctx, `👥 All Users (${users.length} total)\n\n${lines.join('\n\n')}`, KB.adminList);
  } catch (err) {
    await replyDbDegraded(ctx, 'admin_users', err);
  }
}

/** /admin_stop (and /stop_bot) — pauses bot for all normal users (Status-Only); admin retains full access */
export async function handleAdminBotStop(ctx: Context): Promise<void> {
  if (!(await guardAdmin(ctx))) return;
  await safeAnswerCb(ctx, 'Stopping bot for users…');

  const { persisted } = await setBotPaused(true);
  const cancelledActive = cancelAllNonAdminExecutions();
  const slots = getSlotState();

  await ctx.reply(
    `🔴 Bot STOPPED for all normal users (Status-Only Mode).\n\n` +
    `• Normal users: new connections/mints/executions are blocked; only "${BTN.MY_JOBS}" (/status) remains accessible.\n` +
    `• Remaining Slots (preserved): ${slots.remaining} / ${slots.total}\n` +
    `• Admin access: still fully active for configured ADMIN_ID(s).\n` +
    (cancelledActive > 0 ? `• Active non-admin jobs cancelled: ${cancelledActive}\n` : '') +
    `• Persistence: ${persisted ? 'Saved to database (survives restarts)' : 'Active in memory (DB degraded)'}\n\n` +
    `Use /admin_start or tap "${BTN.ADMIN_RESUME}" to re-enable the bot for everyone.`,
    KB.adminControl,
  );
}

/** /admin_start, /start_bot, /admin_resume — clears shutdown/pause & re-enables bot (requires remaining slots > 0) */
export async function handleAdminBotStart(ctx: Context): Promise<void> {
  return handleAdminResume(ctx);
}

export async function handleAdminResume(ctx: Context): Promise<void> {
  if (!(await guardAdmin(ctx))) return;
  await safeAnswerCb(ctx, 'Resuming bot operations…');

  const slots = getSlotState();
  if (slots.remaining <= 0) {
    await ctx.reply(
      `⚠️ Cannot resume the bot — remaining slots are currently 0!\n\n` +
      `• Remaining Slots: ${slots.remaining} / ${slots.total}\n` +
      `• First set or add new slots from "${BTN.ADMIN_SLOTS}" (/admin_slots), then tap "${BTN.ADMIN_RESUME}" again.`,
      KB.adminSlots,
    );
    return;
  }

  const wasEmergency = isEmergencyShutdown();
  const wasSlotShutdown = isSlotExhaustedShutdown();
  const prevReason = getEmergencyShutdownReason();
  const [slotRes, emergRes, pauseRes, walletHealth] = await Promise.all([
    setSlotExhaustedShutdown(false),
    setEmergencyShutdown(false),
    setBotPaused(false),
    getAdminWalletStatus().catch(() => null),
  ]);

  const persisted = slotRes.persisted && emergRes.persisted && pauseRes.persisted;
  const walletNote = walletHealth?.connected && walletHealth.address
    ? `• Admin Agent Wallet: 🟢 Connected (${walletHealth.address})\n` +
      `• Treasury Balance: ${walletHealth.balanceReadOk ? `${Number(ethers.formatUnits(walletHealth.usdtBalanceWei, walletHealth.usdtDecimals)).toFixed(4)} USDT | ${Number(ethers.formatEther(walletHealth.bnbBalanceWei)).toFixed(6)} BNB` : 'RPC read failed (check /admin)'}`
    : `• ⚠️ Warning: Admin Agent Wallet is currently NOT connected (${walletHealth?.error ?? 'run /admin_wallet to pair'}). Auto-payouts will trigger Emergency Shutdown if a claim occurs before connecting & funding it!`;

  await ctx.reply(
    `🟢 Bot RESUMED and active for everyone.\n\n` +
    (wasSlotShutdown ? `• Cleared Slot-End Auto-Shutdown lock.\n` : '') +
    (wasEmergency ? `• Cleared Emergency Auto-Shutdown (previous reason: ${prevReason ?? 'n/a'}).\n` : '') +
    `• Remaining Slots: ${slots.remaining} / ${slots.total}\n` +
    `• Normal users: all commands, executions, and reward claims are enabled.\n` +
    `• Withdraw Reward Amount: ${getWithdrawAmountUsdt()} USDT (BEP-20) per claim\n` +
    `${walletNote}\n` +
    `• Persistence: ${persisted ? 'Saved to database (survives restarts)' : 'Active in memory (DB degraded)'}`,
    KB.adminControl,
  );
}

/** /admin_wallet or "💼 Connect Admin Wallet" — pairs the dedicated Admin Agent Wallet (treasury) via baw */
export async function handleAdminConnectWallet(ctx: Context): Promise<void> {
  if (!(await guardAdmin(ctx))) return;
  await safeAnswerCb(ctx, 'Checking Admin Agent Wallet…');

  if (!bawAvailable()) {
    await ctx.reply(
      '❌ @binance/agentic-wallet CLI binary is not installed on this server. Run "npm ci" and restart.',
      KB.adminMenu,
    );
    return;
  }

  try {
    let session = await generateAdminWalletPairingUri();
    if (!session) {
      await ctx.reply('❌ Could not start Admin Agent Wallet pairing via baw CLI. Check server logs.', KB.adminMenu);
      return;
    }

    if (session.walletAddress) {
      const health = await getAdminWalletStatus();
      if (!health.connected || health.sessionExpired) {
        // Stale baw session — sign out cleanly and generate a fresh pairing QR immediately
        await disconnectAdminWallet();
        session = await generateAdminWalletPairingUri();
        if (!session) {
          await ctx.reply('❌ Previous Admin Agent Wallet session expired and could not generate a new QR. Try again.', KB.adminMenu);
          return;
        }
      } else {
        const usdtText = health.balanceReadOk
          ? `${Number(ethers.formatUnits(health.usdtBalanceWei, health.usdtDecimals)).toFixed(4)} USDT`
          : 'RPC read failed (retry /admin)';
        const bnbText = health.balanceReadOk
          ? `${Number(ethers.formatEther(health.bnbBalanceWei)).toFixed(6)} BNB`
          : 'RPC read failed (retry /admin)';
        const devText =
          health.devModeEnabled === true && !health.devModeExpired && !health.devModeBalanceExceeded && !health.quotaExhausted
            ? 'ON ✅'
            : '⚠️ Check Developer Mode / Quota in Binance App';
        await ctx.reply(
          `✅ Admin Agent Wallet is ALREADY connected!\n\n` +
          `• Address (BSC): ${session.walletAddress}\n` +
          `• BEP-20 USDT (${ADDR.USDT.slice(0, 10)}…): ${usdtText}\n` +
          `• BNB Gas: ${bnbText}\n` +
          `• Dev Mode: ${devText}\n` +
          `• Withdraw Amount: ${getWithdrawAmountUsdt()} USDT per claim\n\n` +
          `To switch to a different Admin Agent Wallet, run /admin_wallet_disconnect or tap "${BTN.ADMIN_DISCONNECT_WALLET}".`,
          KB.adminWallet(true),
        );
        return;
      }
    }

    const expiresMin = Math.max(1, Math.round((session.expireAt - Date.now()) / 60_000));
    try {
      const qrBuf = await generateQrBuffer(session.urlForWeb);
      await ctx.replyWithPhoto(
        { source: qrBuf, filename: 'admin_wallet_connect.png' },
        {
          caption:
            `💼 Connect Admin Agent Wallet (Auto-Payment Treasury)\n\n` +
            `Scan with the Admin Binance App (keep BEP-20 USDT + BNB for gas & Developer Mode ON).\n` +
            (session.pairingCode ? `Pairing code: ${session.pairingCode}\n` : '') +
            `Expires in: ${expiresMin} min\n\n` +
            `Or open: ${session.urlForWeb}\n\n` +
            `✅ Confirmation will arrive automatically once approved.`,
          ...KB.adminWallet(false),
        },
      );
    } catch {
      await ctx.reply(`💼 Open in Admin Binance app to connect Treasury Wallet:\n${session.urlForWeb}`, KB.adminWallet(false));
    }

    verifyAndBindAdminWalletSession(
      session.qrCodeId,
      async (connected) => {
        try {
          const health = await getAdminWalletStatus();
          await ctx.reply(
            `✅ Admin Agent Wallet Connected!\n\n` +
            `• Treasury Address (BSC): ${connected.walletAddress}\n` +
            `• BEP-20 USDT Balance: ${health.balanceReadOk ? `${Number(ethers.formatUnits(health.usdtBalanceWei, health.usdtDecimals)).toFixed(4)} USDT` : 'RPC read failed'}\n` +
            `• BNB Gas Balance: ${health.balanceReadOk ? `${Number(ethers.formatEther(health.bnbBalanceWei)).toFixed(6)} BNB` : 'RPC read failed'}\n` +
            `• Dev Mode: ${health.devModeEnabled === true && !health.devModeExpired ? 'ON ✅' : '⚠️ Ensure Developer Mode is ON in Binance App'}\n` +
            `• Current Withdraw Amount: ${getWithdrawAmountUsdt()} USDT per claim\n\n` +
            (isEmergencyShutdown() ? `⚠️ Emergency Auto-Shutdown is currently active. Tap "${BTN.ADMIN_RESUME}" or run /admin_resume to re-enable users.` : `Auto-payment system is ready.`),
            KB.adminWallet(true),
          );
        } catch (err) {
          logger.warn({ err }, 'Could not send admin wallet connected notice');
        }
      },
      async (reason) => {
        try {
          await ctx.reply(`❌ Admin Agent Wallet pairing failed:\n${reason}`, KB.adminWallet(false));
        } catch { /* ignore */ }
      },
    );
  } catch (err) {
    logger.error({ err }, 'handleAdminConnectWallet error');
    await ctx.reply('❌ Failed to start Admin Agent Wallet pairing.', KB.adminWallet(false));
  }
}

/** /admin_wallet_disconnect — signs out the Admin Agent Wallet so another treasury wallet can be paired */
export async function handleAdminDisconnectWallet(ctx: Context): Promise<void> {
  if (!(await guardAdmin(ctx))) return;
  await safeAnswerCb(ctx, 'Disconnecting Admin Wallet…');
  await disconnectAdminWallet();
  await ctx.reply(
    `🔌 Admin Agent Wallet disconnected.\n\nUse "${BTN.ADMIN_CONNECT_WALLET}" or /admin_wallet to pair a new treasury wallet before resuming auto-payments.`,
    KB.adminWallet(false),
  );
}

/** /admin_mint_info or "ℹ️ Mint Info" — strictly admin-only full mint source, URLs, contracts & live status */
export async function handleAdminMintInfo(ctx: Context): Promise<void> {
  if (!(await guardAdmin(ctx))) return;
  await safeAnswerCb(ctx, 'Loading Mint Info…');

  const [liveStats, adminWallet] = await Promise.all([
    fetchJagerLiveStats().catch(() => null),
    getAdminWalletStatus().catch(() => null),
  ]);

  const emergencyActive = isEmergencyShutdown();
  const botModeText = emergencyActive
    ? `🚨 EMERGENCY AUTO-SHUTDOWN (${getEmergencyShutdownReason() ?? 'wallet issue'})`
    : isBotPaused()
      ? '🔴 STOPPED (Admin-Only)'
      : '🟢 RUNNING (Active for all users)';

  const liveBlock = liveStats
    ? [
        `• Live Price / Share: ${liveStats.priceUsdtPerShare} USDT`,
        `• 10-Share Mint Cost: ${Number(ethers.formatUnits(liveStats.mintCostUsdtWei, TOKEN_DECIMALS)).toFixed(4)} USDT`,
        `• Exact Approve / maxCost (×1.02): ${Number(ethers.formatUnits(liveStats.maxCostUsdtWei, TOKEN_DECIMALS)).toFixed(4)} USDT`,
        `• Minting Status: ${liveStats.mintingOpen && !liveStats.paused ? '🟢 OPEN' : '🔴 PAUSED / CLOSED'}`,
        `• Total Minted (Platform): ${liveStats.totalMinted.toLocaleString('en-US')}`,
      ]
    : ['• Live Stats: ⚠️ Temporarily unreachable from jager.live/api/stats'];

  const treasuryBlock = adminWallet?.connected && adminWallet.address
    ? [
        `• Treasury Address: ${adminWallet.address}`,
        `• Treasury USDT: ${adminWallet.balanceReadOk ? `${Number(ethers.formatUnits(adminWallet.usdtBalanceWei, adminWallet.usdtDecimals)).toFixed(4)} USDT` : 'RPC read failed'}`,
        `• Treasury BNB Gas: ${adminWallet.balanceReadOk ? `${Number(ethers.formatEther(adminWallet.bnbBalanceWei)).toFixed(6)} BNB` : 'RPC read failed'}`,
      ]
    : [`• Treasury Wallet: 🔴 Not connected (${adminWallet?.error ?? 'run /admin_wallet'})`];

  const lines = [
    `ℹ️ Mint Info — Admin-Only Full Configuration`,
    `(Hidden from all regular users)`,
    ``,
    `🌐 Source Website & API Endpoints:`,
    `• Platform Website: https://jager.live`,
    `• Referral Link: ${PLATFORM_REF_URL}`,
    `• Live Price / Stats API: ${JAGER_STATS_API}`,
    `• Agent Status API: ${JAGER_STATUS_API}`,
    `• Invite Rewards API: ${JAGER_INVITE_API}`,
    ``,
    `📌 Hardcoded Referrer:`,
    `• Referrer ID: ${REFERRER_NAME}`,
    `• Referrer Wallet: ${ADDR.REFERRER}`,
    ``,
    `📜 BSC Mainnet Contracts (chainId: 56):`,
    `• Mint Contract (JagentMintV2): ${ADDR.MINT_CONTRACT}`,
    `• JAGENT Token (JagentTokenV2): ${ADDR.JAGENT_TOKEN}`,
    `• USDT (BEP-20): ${ADDR.USDT}`,
    `• PancakeSwap V2 Router: ${ADDR.PANCAKE_ROUTER}`,
    `• Liquidity Pair (JAGENT/USDT): ${ADDR.PAIR}`,
    `• WBNB: ${ADDR.WBNB}`,
    ``,
    `📈 Live Mint Stats (jager.live/api/stats):`,
    ...liveBlock,
    ``,
    `⚙️ Active 5-Step REMINT & Payout Rules:`,
    `• Shares / TX: ${MINT_SHARES.toString()} shares in 1 TX (never split; simulated first)`,
    `• USDT Approve: Exact live × 10 × 1.02 (NO unlimited approval) → Revoke to 0`,
    `• Sell Mode: Immediate 100% JAGENT → USDT (no loss-ratio block; 2% sell tax)`,
    `• Step 5 Invitee Bonus Claim: 1 USDT bonus, max ${CLAIM_MAX_ATTEMPTS} attempts`,
    `• Gas Mode: LOW / MEDIUM only | Limit: 1 cycle per .ai Agent ID / Wallet`,
    `• Withdraw Reward Amount: ${getWithdrawAmountUsdt()} USDT (BEP-20) per claim`,
    `• Bot Mode: ${botModeText}`,
    ...treasuryBlock,
  ];

  await replyChunked(ctx, lines.join('\n'), KB.adminMintInfo);
}

/**
 * /admin_withdraw [amount] or "💵 Adjust Withdraw Amount" button —
 * lets admin configure how many BEP-20 USDT ($) a user receives per completed claim.
 */
export async function handleAdminAdjustWithdraw(ctx: Context): Promise<void> {
  if (!(await guardAdmin(ctx))) return;
  const adminId = ctx.from?.id;
  if (!adminId) return;
  awaitingAnnouncementAdmins.delete(adminId);
  awaitingSlotInputAdmins.delete(adminId);

  // Check if called as `/admin_withdraw 1.5` with inline argument
  const rawText = (ctx.message as { text?: string } | undefined)?.text?.trim() ?? '';
  const argMatch = rawText.match(WITHDRAW_ARG_RE);
  if (argMatch && argMatch[1]) {
    awaitingWithdrawAmountAdmins.delete(adminId);
    const res = await setWithdrawAmountUsdt(argMatch[1]);
    if (!res.ok) {
      await ctx.reply(`❌ ${res.error}`, KB.adminMenu);
      return;
    }
    await ctx.reply(
      `✅ Withdraw Amount Updated!\n\n` +
      `• New Reward per Claim: ${res.amount} USDT (BEP-20)\n` +
      `• Persistence: ${res.persisted ? 'Saved to database (survives restarts)' : 'Saved in memory (DB degraded)'}`,
      KB.adminMenu,
    );
    return;
  }

  await safeAnswerCb(ctx, 'Enter new USDT reward amount');
  awaitingWithdrawAmountAdmins.add(adminId);

  await ctx.reply(
    `💵 Adjust Withdraw Amount\n\n` +
    `• Current Reward per Claim: ${getWithdrawAmountUsdt()} USDT (BEP-20)\n\n` +
    `Please reply with the new USDT reward amount per completed claim (e.g. 1, 1.5, 2.25), or tap "${BTN.CANCEL}" to abort.`,
    KB.adminWithdrawPrompt,
  );
}

/**
 * Intercepts admin text input while awaiting a new Withdraw Amount (BEP-20 USDT).
 * Returns `true` if consumed.
 */
export async function handleAdminWithdrawAmountInput(ctx: Context, rawText: string): Promise<boolean> {
  const adminId = ctx.from?.id;
  if (!adminId || !isAdminId(adminId) || !awaitingWithdrawAmountAdmins.has(adminId)) {
    return false;
  }

  const trimmed = rawText.trim();
  if (trimmed === BTN.CANCEL || CANCEL_WORD_RE.test(trimmed)) {
    awaitingWithdrawAmountAdmins.delete(adminId);
    await ctx.reply(
      `❌ Withdraw amount update cancelled. Current amount remains ${getWithdrawAmountUsdt()} USDT.`,
      KB.adminMenu,
    );
    return true;
  }

  const res = await setWithdrawAmountUsdt(trimmed);
  if (!res.ok) {
    await ctx.reply(`❌ ${res.error}\n\nTry again (e.g. 1.5) or tap "${BTN.CANCEL}".`, KB.adminWithdrawPrompt);
    return true;
  }

  awaitingWithdrawAmountAdmins.delete(adminId);
  await ctx.reply(
    `✅ Withdraw Amount Updated!\n\n` +
    `• New Reward per Claim: ${res.amount} USDT (BEP-20)\n` +
    `• Persistence: ${res.persisted ? 'Saved to database (survives restarts)' : 'Saved in memory (DB degraded)'}`,
    KB.adminMenu,
  );
  return true;
}

// ─── Strict Admin-Only Announcement Broadcast (Non-Blocking) ─────────────────

function extractTelegramRetryAfterSec(err: unknown): number | null {
  const e = err as {
    response?: { error_code?: number; parameters?: { retry_after?: number } };
    parameters?: { retry_after?: number };
    message?: string;
  };
  const paramVal = e?.response?.parameters?.retry_after ?? e?.parameters?.retry_after;
  if (typeof paramVal === 'number' && Number.isFinite(paramVal) && paramVal > 0) {
    return Math.ceil(paramVal);
  }
  const msgMatch = String(e?.message ?? '').match(RETRY_AFTER_RE);
  if (msgMatch) {
    const parsed = Number(msgMatch[1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function isPermanentUnreachableChatError(err: unknown): boolean {
  const e = err as { response?: { error_code?: number }; message?: string };
  const code = e?.response?.error_code;
  const msg  = String(e?.message ?? err ?? '');
  return code === 403 || PERMANENT_CHAT_ERR_RE.test(msg);
}

async function sendAnnouncementToUser(
  telegram: Telegram,
  targetUserId: number,
  announcementBody: string,
): Promise<'sent' | 'blocked' | 'failed'> {
  for (let attempt = 0; attempt <= BROADCAST_MAX_429_RETRIES; attempt++) {
    try {
      // Plain text with NO reply_markup so active user keyboards, wallet pairing,
      // Steps A–E execution, and BEP-20 payout prompts are NEVER disrupted.
      await telegram.sendMessage(targetUserId, announcementBody);
      return 'sent';
    } catch (err) {
      if (isPermanentUnreachableChatError(err)) {
        return 'blocked';
      }
      const retryAfterSec = extractTelegramRetryAfterSec(err);
      if (retryAfterSec != null && attempt < BROADCAST_MAX_429_RETRIES) {
        const waitMs = Math.min(BROADCAST_MAX_RETRY_WAIT_MS, (retryAfterSec + 1) * 1000);
        logger.warn(
          { targetUserId, attempt: attempt + 1, retryAfterSec, waitMs },
          'Announcement broadcast hit Telegram 429 — pacing and retrying',
        );
        await sleepMs(waitMs);
        continue;
      }
      logger.warn(
        { targetUserId, err: String((err as Error)?.message ?? err).slice(0, 180) },
        'Announcement delivery failed for user',
      );
      return 'failed';
    }
  }
  return 'failed';
}

async function runAnnouncementBroadcastWorker(
  telegram: Telegram,
  adminChatId: number,
  adminId: number,
  recipients: number[],
  rawMessage: string,
): Promise<void> {
  const startedAt = Date.now();
  const announcementBody = `📢 Announcement\n\n${rawMessage}`;
  let sentCount = 0;
  let blockedCount = 0;
  let failedCount = 0;

  logger.info(
    { adminId, recipientCount: recipients.length, messageLength: rawMessage.length },
    'Starting non-blocking admin announcement broadcast',
  );

  try {
    for (let i = 0; i < recipients.length; i++) {
      const outcome = await sendAnnouncementToUser(telegram, recipients[i], announcementBody);
      if (outcome === 'sent') sentCount++;
      else if (outcome === 'blocked') blockedCount++;
      else failedCount++;

      // Yield to event loop & pace sends gently so other bot handlers never lag
      if (i < recipients.length - 1) {
        await sleepMs(BROADCAST_PACE_MS);
      }
    }

    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    logger.info(
      {
        adminId,
        total: recipients.length,
        sentCount,
        blockedCount,
        failedCount,
        elapsedSec,
      },
      'Admin announcement broadcast finished',
    );

    const reportText = [
      `✅ Announcement Broadcast Completed!`,
      ``,
      `• Total Targeted Users: ${recipients.length}`,
      `• Delivered Successfully: ${sentCount}`,
      `• Blocked / Deactivated / Unreachable: ${blockedCount}`,
      `• Other Errors (Failed): ${failedCount}`,
      `• Elapsed Time: ${elapsedSec}s`,
    ].join('\n');

    await telegram.sendMessage(adminChatId, reportText, KB.adminMenu).catch((err) => {
      logger.warn({ err: (err as Error)?.message, adminId }, 'Could not send broadcast completion summary to admin');
    });
  } catch (err) {
    logger.error({ err, adminId }, 'Unexpected error in runAnnouncementBroadcastWorker');
    await telegram
      .sendMessage(
        adminChatId,
        `⚠️ An unexpected error occurred during the announcement broadcast (sent: ${sentCount}/${recipients.length}).`,
        KB.adminMenu,
      )
      .catch(() => {});
  } finally {
    announcementBroadcastRunning = false;
  }
}

async function launchAnnouncementBroadcast(
  ctx: Context,
  adminId: number,
  messageText: string,
): Promise<void> {
  if (announcementBroadcastRunning) {
    await ctx.reply(
      '⏳ An announcement broadcast is already running. Please wait until it finishes.',
      KB.adminMenu,
    );
    return;
  }

  let allUserIds: number[];
  try {
    allUserIds = await getAllBroadcastUserIds();
  } catch (err) {
    await replyDbDegraded(ctx, 'admin_announcement', err);
    return;
  }

  // Target all registered non-admin users in `users`
  const recipients = allUserIds.filter((id) => !isAdminId(id));
  if (recipients.length === 0) {
    await ctx.reply(
      'ℹ️ No registered normal users were found. Announcement was not sent.',
      KB.adminMenu,
    );
    return;
  }

  announcementBroadcastRunning = true;
  const adminChatId = ctx.chat?.id ?? adminId;

  await ctx.reply(
    `🚀 Announcement broadcast started!\n\n` +
    `• Total Targeted Users: ${recipients.length}\n` +
    `• Status: Sending in the background… (active user operations will not be disrupted)\n` +
    `• A full delivery report will be sent here as soon as it finishes.`,
    KB.adminMenu,
  );

  // Fire-and-forget background worker so the Telegram update handler returns immediately
  void runAnnouncementBroadcastWorker(ctx.telegram, adminChatId, adminId, recipients, messageText);
}

/**
 * /admin_announcement [message], /announcement [message], or "📢 Announcement" button —
 * strictly restricted to configured ADMIN_ID(s).
 */
export async function handleAdminAnnouncement(ctx: Context): Promise<void> {
  if (!(await guardAdmin(ctx))) return;
  const adminId = ctx.from?.id;
  if (!adminId) return;

  awaitingWithdrawAmountAdmins.delete(adminId);
  awaitingSlotInputAdmins.delete(adminId);

  if (announcementBroadcastRunning) {
    await safeAnswerCb(ctx, 'Broadcast already running');
    await ctx.reply(
      '⏳ An announcement broadcast is already running. Please wait until it finishes.',
      KB.adminMenu,
    );
    return;
  }

  // Support optional inline message argument: `/admin_announcement <text>` or `/announcement <text>`
  const rawText = (ctx.message as { text?: string } | undefined)?.text?.trim() ?? '';
  const argMatch = rawText.match(ANNOUNCEMENT_ARG_RE);
  if (argMatch && argMatch[1]?.trim()) {
    const inlineMsg = argMatch[1].trim();
    awaitingAnnouncementAdmins.delete(adminId);
    if (inlineMsg.length > TELEGRAM_MAX_LEN) {
      await ctx.reply(
        `❌ Message is too long (${inlineMsg.length} characters). Please keep it within ${TELEGRAM_MAX_LEN} characters and try again.`,
        KB.adminMenu,
      );
      return;
    }
    await launchAnnouncementBroadcast(ctx, adminId, inlineMsg);
    return;
  }

  await safeAnswerCb(ctx, 'Enter announcement message');
  awaitingAnnouncementAdmins.add(adminId);

  await ctx.reply(
    `📢 Broadcast Announcement\n\n` +
    `Type and send the announcement message below to broadcast it to all registered users.\n\n` +
    `• The broadcast runs in the background and will not interrupt active wallet connections, cycles, or payout prompts.\n` +
    `• Tap "${BTN.CANCEL}" or "${BTN.HOME}" to cancel.`,
    KB.adminAnnouncementPrompt,
  );
}

/**
 * Intercepts authorized admin text input while awaiting an announcement broadcast message.
 * Returns `true` if consumed. Strictly ignores all non-admin users.
 */
export async function handleAdminAnnouncementInput(ctx: Context, rawText: string): Promise<boolean> {
  const adminId = ctx.from?.id;
  if (!adminId || !isAdminId(adminId) || !awaitingAnnouncementAdmins.has(adminId)) {
    return false;
  }

  const trimmed = rawText.trim();
  if (trimmed === BTN.CANCEL || CANCEL_WORD_RE.test(trimmed)) {
    awaitingAnnouncementAdmins.delete(adminId);
    await ctx.reply('❌ Announcement cancelled.', KB.adminMenu);
    return true;
  }

  if (!trimmed) {
    await ctx.reply(
      `❌ Cannot send an empty message. Please type your announcement text or tap "${BTN.CANCEL}".`,
      KB.adminAnnouncementPrompt,
    );
    return true;
  }

  if (trimmed.length > TELEGRAM_MAX_LEN) {
    await ctx.reply(
      `❌ Message is too long (${trimmed.length} characters). Please shorten it to at most ${TELEGRAM_MAX_LEN} characters or tap "${BTN.CANCEL}".`,
      KB.adminAnnouncementPrompt,
    );
    return true;
  }

  awaitingAnnouncementAdmins.delete(adminId);
  await launchAnnouncementBroadcast(ctx, adminId, trimmed);
  return true;
}

// ─── Strict Admin-Only Slot System Controls & Automatic Slot-End Broadcast ───

function formatSlotPanelText(): string {
  const slots = getSlotState();
  const used = Math.max(0, slots.total - slots.remaining);
  const botModeText = isEmergencyShutdown()
    ? '🚨 EMERGENCY AUTO-SHUTDOWN'
    : slots.exhaustedShutdown
      ? '🔴 SLOT END AUTO-SHUTDOWN (Status-Only Mode)'
      : isBotPaused()
        ? '🔴 STOPPED BY ADMIN (Status-Only Mode)'
        : '🟢 RUNNING (Active for all users)';

  return [
    `🎟️ Slot System (Admin Slot Control)`,
    ``,
    `• Remaining Slots: ${slots.remaining}`,
    `• Total Configured Slots: ${slots.total} (default: ${DEFAULT_SLOT_COUNT})`,
    `• Used Slots: ${used}`,
    `• Slot Shutdown Status: ${slots.exhaustedShutdown ? '🔴 Slot End Active (0 remaining)' : '🟢 Normal'}`,
    `• Bot Status: ${botModeText}`,
    ``,
    `📌 Rule: 1 slot is deducted automatically upon every completed full cycle (COMPLETED). When remaining slots reach 0, all users are automatically notified and the bot enters Status-Only shutdown mode.`,
    ``,
    `⚡ Quick Commands: /admin_slots set 225 | /admin_slots add 50`,
    `After setting or adding new slots, tap "${BTN.ADMIN_RESUME}" to resume the bot.`,
  ].join('\n');
}

/**
 * /admin_slots [set <n> | add <n> | <n>], /slots, or "🎟️ Slot System" button —
 * strictly restricted to configured ADMIN_ID(s).
 */
export async function handleAdminSlots(ctx: Context): Promise<void> {
  if (!(await guardAdmin(ctx))) return;
  const adminId = ctx.from?.id;
  if (!adminId) return;

  awaitingWithdrawAmountAdmins.delete(adminId);
  awaitingAnnouncementAdmins.delete(adminId);
  awaitingSlotInputAdmins.delete(adminId);

  const rawText = (ctx.message as { text?: string } | undefined)?.text?.trim() ?? '';
  const argMatch = rawText.match(SLOTS_ARG_RE);
  if (argMatch && argMatch[1]) {
    const arg = argMatch[1].trim();
    const addMatch = arg.match(SLOTS_ADD_RE);
    const setMatch = arg.match(SLOTS_SET_RE);

    if (addMatch) {
      const delta = Number.parseInt(addMatch[1], 10);
      if (!Number.isSafeInteger(delta) || delta <= 0 || delta > MAX_SLOT_INPUT) {
        await ctx.reply(`❌ Please enter a whole number between 1 and ${MAX_SLOT_INPUT} to add slots.`, KB.adminSlots);
        return;
      }
      const res = await addSlotCount(delta);
      const needsResume = isBotPaused() || isSlotExhaustedShutdown();
      await ctx.reply(
        `✅ Added +${delta} new slots!\n\n` +
        `• Remaining Slots: ${res.remaining}\n` +
        `• Total Slots: ${res.total}\n` +
        `• Persistence: ${res.persisted ? 'Saved to database (survives restarts)' : 'Saved in memory (DB degraded)'}\n` +
        (needsResume ? `\n▶️ The bot is currently paused/shut down. Tap "${BTN.ADMIN_RESUME}" (/admin_start) to re-enable it for users.` : ''),
        KB.adminSlots,
      );
      return;
    }

    if (setMatch) {
      const target = Number.parseInt(setMatch[1], 10);
      if (!Number.isSafeInteger(target) || target < 0 || target > MAX_SLOT_INPUT) {
        await ctx.reply(`❌ Please enter a whole number between 0 and ${MAX_SLOT_INPUT} to set slots.`, KB.adminSlots);
        return;
      }
      const res = await setSlotCount(target);
      const needsResume = res.remaining > 0 && (isBotPaused() || isSlotExhaustedShutdown());
      await ctx.reply(
        `✅ Slot count updated!\n\n` +
        `• Remaining Slots: ${res.remaining}\n` +
        `• Total Slots: ${res.total}\n` +
        `• Persistence: ${res.persisted ? 'Saved to database (survives restarts)' : 'Saved in memory (DB degraded)'}\n` +
        (res.remaining === 0
          ? `\n🔴 Slots are 0, so the bot has been placed in Status-Only shutdown mode.`
          : needsResume
            ? `\n▶️ The bot is currently paused/shut down. Tap "${BTN.ADMIN_RESUME}" (/admin_start) to re-enable it for users.`
            : ''),
        KB.adminSlots,
      );
      return;
    }

    await ctx.reply(
      `❌ Invalid format! Examples:\n• /admin_slots set 225\n• /admin_slots add 50`,
      KB.adminSlots,
    );
    return;
  }

  await safeAnswerCb(ctx, 'Loading Slot System…');
  await ctx.reply(formatSlotPanelText(), KB.adminSlots);
}

/** Prompt admin to SET exact remaining/total slots */
export async function handleAdminSlotsSetPrompt(ctx: Context): Promise<void> {
  if (!(await guardAdmin(ctx))) return;
  const adminId = ctx.from?.id;
  if (!adminId) return;

  awaitingWithdrawAmountAdmins.delete(adminId);
  awaitingAnnouncementAdmins.delete(adminId);
  awaitingSlotInputAdmins.set(adminId, 'set');

  const slots = getSlotState();
  await ctx.reply(
    `✏️ Set Total & Remaining Slots\n\n` +
    `• Current Remaining Slots: ${slots.remaining} / ${slots.total}\n\n` +
    `Enter the new slot count (e.g. 225, 100, 50) or tap "${BTN.CANCEL}" / "${BTN.HOME}" to abort.`,
    KB.adminSlotsPrompt,
  );
}

/** Prompt admin to ADD slots on top of current remaining slots */
export async function handleAdminSlotsAddPrompt(ctx: Context): Promise<void> {
  if (!(await guardAdmin(ctx))) return;
  const adminId = ctx.from?.id;
  if (!adminId) return;

  awaitingWithdrawAmountAdmins.delete(adminId);
  awaitingAnnouncementAdmins.delete(adminId);
  awaitingSlotInputAdmins.set(adminId, 'add');

  const slots = getSlotState();
  await ctx.reply(
    `➕ Add Additional Slots\n\n` +
    `• Current Remaining Slots: ${slots.remaining} / ${slots.total}\n\n` +
    `Enter how many additional slots you want to add (e.g. 50, 100, 225) or tap "${BTN.CANCEL}" / "${BTN.HOME}" to abort.`,
    KB.adminSlotsPrompt,
  );
}

/**
 * Intercepts authorized admin numeric input while setting or adding slots.
 * Returns `true` if consumed. Strictly ignores all non-admin users.
 */
export async function handleAdminSlotInput(ctx: Context, rawText: string): Promise<boolean> {
  const adminId = ctx.from?.id;
  if (!adminId || !isAdminId(adminId)) return false;

  const mode = awaitingSlotInputAdmins.get(adminId);
  if (!mode) return false;

  const trimmed = rawText.trim();
  if (trimmed === BTN.CANCEL || CANCEL_WORD_RE.test(trimmed)) {
    awaitingSlotInputAdmins.delete(adminId);
    await ctx.reply(`❌ Slot update cancelled.\n\n${formatSlotPanelText()}`, KB.adminSlots);
    return true;
  }

  const normalized = mode === 'add' ? trimmed.replace(/^\+\s*/, '') : trimmed;
  if (!DIGITS_ONLY_RE.test(normalized)) {
    await ctx.reply(
      `❌ Invalid number! Please enter a valid whole number (e.g. ${mode === 'add' ? '50' : '225'}) or tap "${BTN.CANCEL}".`,
      KB.adminSlotsPrompt,
    );
    return true;
  }

  const num = Number.parseInt(normalized, 10);
  if (mode === 'add') {
    if (!Number.isSafeInteger(num) || num <= 0 || num > MAX_SLOT_INPUT) {
      await ctx.reply(
        `❌ The number of slots to add must be between 1 and ${MAX_SLOT_INPUT}. Try again or tap "${BTN.CANCEL}".`,
        KB.adminSlotsPrompt,
      );
      return true;
    }
    awaitingSlotInputAdmins.delete(adminId);
    const res = await addSlotCount(num);
    const needsResume = isBotPaused() || isSlotExhaustedShutdown();
    await ctx.reply(
      `✅ Added +${num} new slots!\n\n` +
      `• Remaining Slots: ${res.remaining}\n` +
      `• Total Slots: ${res.total}\n` +
      `• Persistence: ${res.persisted ? 'Saved to database (survives restarts)' : 'Saved in memory (DB degraded)'}\n` +
      (needsResume ? `\n▶️ The bot is currently paused/shut down. Tap "${BTN.ADMIN_RESUME}" (/admin_start) to re-enable it for users.` : ''),
      KB.adminSlots,
    );
    return true;
  }

  if (!Number.isSafeInteger(num) || num < 0 || num > MAX_SLOT_INPUT) {
    await ctx.reply(
      `❌ The slot count must be between 0 and ${MAX_SLOT_INPUT}. Try again or tap "${BTN.CANCEL}".`,
      KB.adminSlotsPrompt,
    );
    return true;
  }

  awaitingSlotInputAdmins.delete(adminId);
  const res = await setSlotCount(num);
  const needsResume = res.remaining > 0 && (isBotPaused() || isSlotExhaustedShutdown());
  await ctx.reply(
    `✅ Slot count set to ${res.remaining}!\n\n` +
    `• Remaining Slots: ${res.remaining}\n` +
    `• Total Slots: ${res.total}\n` +
    `• Persistence: ${res.persisted ? 'Saved to database (survives restarts)' : 'Saved in memory (DB degraded)'}\n` +
    (res.remaining === 0
      ? `\n🔴 Slots are 0, so the bot has been placed in Status-Only shutdown mode.`
      : needsResume
        ? `\n▶️ The bot is currently paused/shut down. Tap "${BTN.ADMIN_RESUME}" (/admin_start) to re-enable it for users.`
        : ''),
    KB.adminSlots,
  );
  return true;
}

/**
 * Automatic, non-blocking background broadcast triggered strictly once when
 * `remaining_slots` reaches `0` upon a full-cycle completion (`COMPLETED`).
 * Sends the Slot-End notice to all registered non-admin users with
 * gentle pacing & 429 retry handling, and alerts all admins durably.
 */
export function triggerSlotExhaustedBroadcast(telegram: Telegram): void {
  if (slotBroadcastRunning) {
    logger.warn('Slot-End broadcast already running — skipping duplicate trigger');
    return;
  }
  slotBroadcastRunning = true;

  void (async () => {
    const startedAt = Date.now();
    let totalRecipients = 0;
    let sentCount = 0;
    let blockedCount = 0;
    let failedCount = 0;

    try {
      const allUserIds = await getAllBroadcastUserIds();
      const recipients = allUserIds.filter((id) => !isAdminId(id));
      totalRecipients = recipients.length;

      logger.warn(
        { totalRecipients },
        'Slots reached 0 — starting automatic non-blocking Slot-End broadcast to all users',
      );

      for (let i = 0; i < recipients.length; i++) {
        const outcome = await sendAnnouncementToUser(
          telegram,
          recipients[i],
          SLOT_EXHAUSTED_BROADCAST_MESSAGE,
        );
        if (outcome === 'sent') sentCount++;
        else if (outcome === 'blocked') blockedCount++;
        else failedCount++;

        if (i < recipients.length - 1) {
          await sleepMs(BROADCAST_PACE_MS);
        }
      }
    } catch (err) {
      logger.error({ err: (err as Error)?.message }, 'triggerSlotExhaustedBroadcast failed while broadcasting');
    } finally {
      slotBroadcastRunning = false;
    }

    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    const slots = getSlotState();
    const stamp = Date.now();

    const adminHtml = [
      `<b>🔴 Slot End — Automatic Bot Shutdown Activated!</b>`,
      ``,
      `• Remaining Slots: <b>${slots.remaining}</b> / ${slots.total}`,
      `• Bot Mode: <b>Status-Only Shutdown</b> (new connections/mints/executions blocked; only My Status remains open)`,
      ``,
      `<b>📢 Auto-Broadcast Summary:</b>`,
      `• Message: <i>${SLOT_EXHAUSTED_BROADCAST_MESSAGE}</i>`,
      `• Targeted: ${totalRecipients} | Sent: ${sentCount} | Blocked: ${blockedCount} | Failed: ${failedCount} (${elapsedSec}s)`,
      ``,
      `<b>🛠️ Next Steps:</b>`,
      `1. Add or set new slots from <code>/admin_slots</code> (or "${BTN.ADMIN_SLOTS}").`,
      `2. Run <code>/admin_start</code> (or tap "${BTN.ADMIN_RESUME}") to resume the bot.`,
    ].join('\n');

    const adminPlain =
      `🔴 Slot End — Auto-Shutdown Activated!\n\n` +
      `Remaining Slots: ${slots.remaining} / ${slots.total}\n` +
      `Auto-Broadcast ("${SLOT_EXHAUSTED_BROADCAST_MESSAGE}"): Targeted=${totalRecipients}, Sent=${sentCount}, Blocked=${blockedCount}, Failed=${failedCount} (${elapsedSec}s)\n` +
      `Add new slots via /admin_slots and run /admin_start to resume the bot.`;

    try {
      await enqueueAndDeliverAdminNotifications(
        telegram,
        config.ADMIN_IDS.map((adminId) => ({
          dedupeKey: `slot_exhausted:${stamp}:${adminId}`,
          adminId,
          telegramUserId: adminId,
          executionId: null,
          htmlMessage: adminHtml,
          plainMessage: adminPlain,
          payload: {
            event: 'SLOT_EXHAUSTED_SHUTDOWN',
            remaining: slots.remaining,
            total: slots.total,
            totalRecipients,
            sentCount,
            blockedCount,
            failedCount,
          },
        })),
      );
    } catch (err) {
      logger.warn({ err: (err as Error)?.message }, 'Failed to enqueue slot-exhausted admin notification');
    }
  })();
}
