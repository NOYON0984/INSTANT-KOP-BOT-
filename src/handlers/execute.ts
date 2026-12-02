// src/handlers/execute.ts — Layer 4: JAGER One-Confirm Full Cycle preview, live execution,
// pre-summary BEP-20 payment wallet selection, and HTML one-click-copy admin payout notification.

import crypto from 'crypto';
import { Context } from 'telegraf';
import type { ReplyKeyboardMarkup } from 'telegraf/types';
import { ethers } from 'ethers';
import {
  isSessionConnected,
  isSessionConnectedDb,
  getSession,
  executeAdminUsdtTransfer,
} from '../wallet.js';
import {
  ADDR,
  REFERRER_NAME,
  TOKEN_DECIMALS,
  normalizeAddress,
  verifyAgentReferrerOnChain,
  checkWalletFreshness,
  checkInviteRewardsWithRetry,
  evaluateBonusReclaimEligibility,
} from '../bsc.js';
import {
  isUserLocked,
  isPreviewInProgress,
  isReclaimRunning,
  prepareCyclePreview,
  reserveExecutionFromPreview,
  releaseReservedExecutionLock,
  clearPendingPreview,
  runFullExecution,
  cancelAllNonAdminExecutions,
  getPendingBonusReclaimTarget,
  setPendingBonusReclaimTarget,
  clearPendingBonusReclaimTarget,
  reserveBonusReclaimLock,
  releaseReservedReclaimLock,
  runBonusReclaim,
  ALREADY_COMPLETED_MESSAGE,
  CLAIM_MAX_ATTEMPTS,
  ExecutionSuccess,
} from '../executor.js';
import { generateExecutionSummary } from '../gemini.js';
import {
  safeUpdateUser,
  hasCompletedCycleForAgent,
  hasClaimedStepEBonusForWallet,
  updateExecutionPayout,
  getPendingPayoutExecution,
  getWithdrawAmountUsdt,
  setEmergencyShutdown,
  hasClaimedRewardForAgent,
  reserveRewardClaim,
  finalizeRewardClaim,
  releaseRewardClaimOnSystemFailure,
  deductSlotOnCompletion,
  isSlotExhaustedShutdown,
  PayoutMode,
} from '../db.js';
import { invalidateUserStartCache } from '../startCache.js';
import {
  enqueueAndDeliverAdminNotifications,
} from '../notifications.js';
import { triggerSlotExhaustedBroadcast, SLOT_EXHAUSTED_BROADCAST_MESSAGE } from './admin.js';
import { BTN, KB } from '../keyboards.js';
import { config, isAdminId } from '../config.js';
import { logger } from '../logger.js';
import {
  safeAnswerCb,
  truncateForTelegram,
  escapeHtml,
  disconnectAndResetUserWallet,
} from './utils.js';

export { escapeHtml };

const ADMIN_EXEC_BLOCKED_MSG =
  '🛡️ Admin Role Isolation: Admin accounts cannot run regular user tasks, mint cycles, or reward claims.\n\n' +
  'Use /admin to manage the Admin Dashboard, Admin Agent Wallet, and Withdraw Amount.';

async function guardNonAdminUser(ctx: Context): Promise<boolean> {
  const userId = ctx.from?.id;
  if (isAdminId(userId)) {
    await safeAnswerCb(ctx, 'Admin accounts use Admin Dashboard');
    await ctx.reply(ADMIN_EXEC_BLOCKED_MSG, KB.adminMenu);
    return false;
  }
  return true;
}

const BEP20_ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;

/**
 * Strictly validates a BEP-20 (BSC / EVM) wallet address (`/^0x[a-fA-F0-9]{40}$/`),
 * rejects the zero address, and returns the canonical EIP-55 checksummed address.
 */
export function validateBep20Address(raw: string): string | null {
  const trimmed = raw.trim();
  if (!BEP20_ADDRESS_REGEX.test(trimmed)) return null;
  try {
    const normalized = normalizeAddress(trimmed, 'payout.bep20');
    if (normalized === ethers.ZeroAddress) return null;
    return normalized;
  } catch {
    return null;
  }
}

/**
 * Sends a message with a bottom Reply Keyboard (removing the temporary loading/status
 * message first when possible so chat stays clean), or edits in place when no keyboard
 * update is needed. Telegram's `editMessageText` only supports inline keyboards, so
 * Reply Keyboard updates must always be delivered via `sendMessage`.
 */
async function safeReplaceAndSend(
  ctx: Context,
  chatId: number,
  messageId: number,
  text: string,
  replyMarkup?: ReplyKeyboardMarkup,
): Promise<void> {
  const safeText = truncateForTelegram(text);
  if (replyMarkup) {
    if (messageId > 0) {
      await ctx.telegram.deleteMessage(chatId, messageId).catch(() => {});
    }
    try {
      await ctx.telegram.sendMessage(chatId, safeText, {
        reply_markup: replyMarkup,
      });
    } catch (sendErr) {
      logger.warn({ err: sendErr, chatId }, 'safeReplaceAndSend sendMessage failed');
    }
    return;
  }

  if (messageId > 0) {
    try {
      await ctx.telegram.editMessageText(chatId, messageId, undefined, safeText);
      return;
    } catch (err) {
      const msg = String((err as Error)?.message ?? err ?? '');
      if (/message is not modified/i.test(msg)) return;
    }
  }

  try {
    await ctx.telegram.sendMessage(chatId, safeText);
  } catch (sendErr) {
    logger.warn({ err: sendErr, chatId }, 'safeReplaceAndSend fallback sendMessage failed');
  }
}

// ─── Post-Cycle Two-Button Payment Choice & Auto-Payout State ────────────────

export type PendingPayoutStage =
  | 'awaiting_choice'
  | 'awaiting_bep20_address'
  | 'awaiting_claim';

interface PendingPayoutState {
  stage: PendingPayoutStage;
  userId: number;
  chatId: number;
  statusMessageId: number;
  promptMessageId: number | null;
  claimMessageId: number | null;
  userDisplayName: string;
  username: string | null;
  result: ExecutionSuccess;
  selectedPayoutWallet?: string;
  selectedPayoutMode?: PayoutMode;
  createdAt: number;
}

const PENDING_PAYOUT_MEM_TTL_MS = 24 * 60 * 60 * 1000;
const pendingPayouts = new Map<number, PendingPayoutState>();
const claimInFlightUsers = new Set<number>();

function pruneStalePendingPayouts(now: number): void {
  for (const [uid, s] of pendingPayouts.entries()) {
    if (now - s.createdAt > PENDING_PAYOUT_MEM_TTL_MS) {
      pendingPayouts.delete(uid);
    }
  }
}

export function isAwaitingPayoutWallet(userId: number): boolean {
  return pendingPayouts.has(userId);
}

/**
 * Checks BOTH in-memory state and PostgreSQL (`getPendingPayoutExecution`) so
 * a user cannot accidentally bypass a pending payout/claim across a bot restart.
 */
export async function hasPendingPayoutOrClaim(
  userId: number,
): Promise<PendingPayoutStage | null> {
  const inMem = pendingPayouts.get(userId);
  if (inMem) return inMem.stage;
  const dbPending = await getPendingPayoutExecution(userId);
  if (!dbPending) return null;
  return dbPending.step === 'awaiting_claim' ? 'awaiting_claim' : 'awaiting_choice';
}

export function clearPendingPayout(userId: number): void {
  pendingPayouts.delete(userId);
}

/**
 * Re-displays the active payment prompt for a user with an unpaid completed cycle
 * so tapping `🏠 Main Menu` or typing `cancel` never loses an earned payout.
 * Returns `true` if a pending payout was active and re-prompted.
 */
export async function promptPendingPayoutChoice(
  ctx: Context,
  userId: number,
  opts?: { resetToChoice?: boolean },
): Promise<boolean> {
  if (claimInFlightUsers.has(userId)) {
    await ctx.reply('⏳ Your payment is currently being processed. Please wait a few seconds.');
    return true;
  }

  const state = await recoverPendingPayoutState(ctx, userId);
  if (!state) return false;

  const amt = getWithdrawAmountUsdt();
  if (opts?.resetToChoice && state.stage === 'awaiting_bep20_address') {
    state.stage = 'awaiting_choice';
    pendingPayouts.set(userId, state);
  }

  if (state.stage === 'awaiting_claim' && state.selectedPayoutWallet && state.selectedPayoutMode) {
    await ctx.reply(
      buildClaimRewardPromptText({
        payoutWalletAddress: state.selectedPayoutWallet,
        payoutMode: state.selectedPayoutMode,
        amountUsdt: amt,
      }),
      KB.claimReward(amt),
    );
    return true;
  }

  if (state.stage === 'awaiting_bep20_address') {
    await ctx.reply(buildBep20AddressPrompt(amt), KB.payoutBep20Input);
    return true;
  }

  await ctx.reply(
    buildPayoutChoicePrompt(state.result.walletAddress, amt),
    KB.payoutChoice,
  );
  return true;
}

/**
 * Recovers a user's `PendingPayoutState` from PostgreSQL if the bot restarted while
 * the user was on the payment choice prompt, BEP-20 address input, or a pending reward claim.
 */
async function recoverPendingPayoutState(ctx: Context, userId: number): Promise<PendingPayoutState | null> {
  const inMem = pendingPayouts.get(userId);
  if (inMem) return inMem;

  const dbPending = await getPendingPayoutExecution(userId);
  if (!dbPending) return null;

  const e = dbPending.execution;
  const tx = e.tx_hashes ?? {};
  const walletAddr = e.wallet_address ?? e.agent_id_name ?? '';
  if (!walletAddr) return null;

  const mintCostUsdt = e.mint_cost_usdt ?? e.mint_cost_bnb ?? '0';
  const sellUsdt = e.sell_usdt ?? e.sell_bnb ?? '0';
  const netLoss = e.pnl_or_fee_usdt ?? e.pnl_or_fee ?? '0';
  const isClaimStage = dbPending.step === 'awaiting_claim' && Boolean(e.payout_wallet_address);
  const payoutMode: PayoutMode | undefined =
    e.payout_mode === 'AGENT_WALLET_SKIPPED'
      ? 'AGENT_WALLET_SKIPPED'
      : e.payout_wallet_address
        ? 'CUSTOM_BEP20'
        : undefined;

  const recovered: PendingPayoutState = {
    stage: isClaimStage ? 'awaiting_claim' : 'awaiting_choice',
    userId,
    chatId: ctx.chat?.id ?? userId,
    statusMessageId: ctx.callbackQuery?.message?.message_id ?? 0,
    promptMessageId: isClaimStage ? null : (ctx.callbackQuery?.message?.message_id ?? null),
    claimMessageId: isClaimStage ? (ctx.callbackQuery?.message?.message_id ?? null) : null,
    userDisplayName: ctx.from?.first_name ?? ctx.from?.username ?? String(userId),
    username: ctx.from?.username ?? null,
    selectedPayoutWallet: e.payout_wallet_address ?? undefined,
    selectedPayoutMode: payoutMode,
    result: {
      ok: true,
      runId: crypto.randomUUID(),
      executionId: e.id,
      summary: e.summary ?? '',
      agentId: e.agent_id_name ?? walletAddr,
      walletAddress: walletAddr,
      mintCostUsdt,
      tokensReceived: e.tokens_received ?? '0',
      sellUsdt,
      netLossOrFeeUsdt: netLoss,
      inviteRewardUsdt: e.invite_reward_usdt ?? undefined,
      approveTxHash: tx.approve ?? 'N/A',
      mintTxHash: tx.mint ?? 'N/A',
      sellApproveTxHash: tx.sell_approve,
      sellTxHash: tx.sell ?? 'N/A',
      revokeTxHash: tx.revoke ?? 'N/A',
      claimTxHash: tx.claim ?? 'N/A',
      claimAttempts: e.claim_attempts ?? 0,
      claimStatusNote: e.summary ?? undefined,
      completedCount: dbPending.completedCount,
    },
    createdAt: new Date(e.created_at).getTime(),
  };

  pendingPayouts.set(userId, recovered);
  logger.info(
    { userId, executionId: e.id, agentId: recovered.result.agentId, stage: recovered.stage },
    'Recovered pending payout/claim state from DB after restart',
  );
  return recovered;
}

function buildClaimRewardPromptText(opts: {
  payoutWalletAddress: string;
  payoutMode: PayoutMode;
  amountUsdt: string;
}): string {
  const modeText =
    opts.payoutMode === 'AGENT_WALLET_SKIPPED'
      ? 'Agent Wallet (Direct to Connected Agent Wallet)'
      : 'Custom BEP-20 USDT Wallet';
  return [
    `🎁 Claim Your Reward (BEP-20 USDT)`,
    ``,
    `✅ Your payout wallet is set:`,
    `• Payout Wallet (BEP-20): ${opts.payoutWalletAddress}`,
    `• Mode: ${modeText}`,
    ``,
    `💵 Reward Amount: ${opts.amountUsdt} USDT`,
    `🪙 Token: BEP-20 USDT (BSC)`,
    ``,
    `Tap "🎁 Claim Your Reward" below to receive your automatic payout.`,
  ].join('\n');
}

function buildPayoutChoicePrompt(agentWalletAddress: string, amountUsdt: string): string {
  return [
    `✅ All steps of your full cycle are complete!`,
    ``,
    `💵 Reward Amount: ${amountUsdt} USDT (BEP-20)`,
    `💳 Connected Agent Wallet: ${agentWalletAddress}`,
    ``,
    `Where would you like to receive your payment? Choose one of the two options below:`,
    `• "${BTN.PAYOUT_BEP20}" — Enter your own BEP-20 USDT wallet address`,
    `• "${BTN.PAYOUT_AGENT_WALLET}" — Receive payment directly in your connected Agent Wallet`,
  ].join('\n');
}

function buildBep20AddressPrompt(amountUsdt: string): string {
  return [
    `💳 Enter Your BEP-20 USDT Wallet Address`,
    ``,
    `Please paste and send your valid BEP-20 (BSC) USDT wallet address below (starts with 0x, 42 characters) to receive ${amountUsdt} USDT.`,
    ``,
    `Or tap "${BTN.PAYOUT_AGENT_WALLET}" below to receive payment directly in your connected Agent Wallet.`,
  ].join('\n');
}

function buildInvalidBep20Reply(): string {
  return [
    `❌ Invalid wallet address!`,
    ``,
    `Only a valid BEP-20 (BSC) wallet address (starting with 0x, 42 hex characters total) is accepted.`,
    `Please paste a valid BEP-20 USDT address, or tap "${BTN.PAYOUT_AGENT_WALLET}" below to receive payment in your connected Agent Wallet.`,
  ].join('\n');
}

/**
 * Step 1: Triggered by `/mint` or `🚀 Complete All Process`.
 * Runs silent preflight checks (fresh wallet, live jager.live/api/stats price,
 * USDT & BNB balances, Developer Mode ON, PancakeSwap V2 live sell estimate)
 * and presents ONE combined preview with `✅ Confirm & Execute Full Cycle` / `❌ Cancel`.
 */
export async function handleCompleteProcess(ctx: Context): Promise<void> {
  const userId = ctx.from?.id;
  if (!userId) return;
  if (!(await guardNonAdminUser(ctx))) return;

  if (isUserLocked(userId) || isReclaimRunning(userId)) {
    await safeAnswerCb(ctx, 'Job already running');
    await ctx.reply(
      isReclaimRunning(userId)
        ? '⏳ A $1 bonus reclaim is currently running. Please wait or tap Cancel.'
        : '⏳ A job is already running. Please wait or tap Cancel.',
      KB.cancelOnly,
    );
    return;
  }

  const awaitingPayout = await recoverPendingPayoutState(ctx, userId);
  if (awaitingPayout) {
    const amt = getWithdrawAmountUsdt();
    if (awaitingPayout.stage === 'awaiting_claim' && awaitingPayout.selectedPayoutWallet && awaitingPayout.selectedPayoutMode) {
      await safeAnswerCb(ctx, 'Please claim your reward');
      await ctx.reply(
        buildClaimRewardPromptText({
          payoutWalletAddress: awaitingPayout.selectedPayoutWallet,
          payoutMode: awaitingPayout.selectedPayoutMode,
          amountUsdt: amt,
        }),
        KB.claimReward(amt),
      );
      return;
    }
    if (awaitingPayout.stage === 'awaiting_bep20_address') {
      await safeAnswerCb(ctx, 'Please enter your BEP-20 USDT address');
      await ctx.reply(buildBep20AddressPrompt(amt), KB.payoutBep20Input);
      return;
    }
    await safeAnswerCb(ctx, 'Please choose a payment option');
    await ctx.reply(
      buildPayoutChoicePrompt(awaitingPayout.result.walletAddress, amt),
      KB.payoutChoice,
    );
    return;
  }

  if (isPreviewInProgress(userId)) {
    await safeAnswerCb(ctx, 'Already preparing preview…');
    return;
  }

  await safeAnswerCb(ctx, 'Preparing live preview…');

  // Guard 1: wallet must be connected
  const { connected, address, dbAgentId } = await isSessionConnectedDb(userId);
  if (!connected) {
    await ctx.reply(
      '⚠️ Wallet not connected.\n\n' +
      'Steps:\n1. Tap Connect Your Binance Wallet\n2. Scan the QR code in the Binance app\n' +
      '3. Wait for confirmation, then tap Complete All Process.',
      KB.start,
    );
    return;
  }

  // Guard 2: One-time completed lock strictly scoped to JAGER Mint Contract (Agent ID / Wallet)
  const memSession = getSession(userId);
  const knownAgentId = memSession?.agentIdName ?? dbAgentId ?? null;
  const completedCheck = await hasCompletedCycleForAgent({
    mintContract: ADDR.MINT_CONTRACT,
    agentIdName: knownAgentId,
    walletAddress: address ?? null,
  });
  if (completedCheck.completed) {
    logger.info(
      { userId, mintContract: ADDR.MINT_CONTRACT, matchedBy: completedCheck.matchedBy, knownAgentId, address: address ?? null },
      'Blocked Complete All Process: Agent ID / Wallet already completed JAGER full cycle',
    );
    // Auto-signout completed wallet concurrently so user can immediately connect a different .ai wallet
    await disconnectAndResetUserWallet(userId);
    await ctx.reply(
      `${ALREADY_COMPLETED_MESSAGE}\n\n` +
      `🔄 This completed wallet has been signed out automatically. Tap "🔗 Connect Your Binance Wallet" to connect another eligible .ai wallet.`,
      KB.start,
    );
    return;
  }

  const loadingMsg = await ctx.reply(
    '🔍 Running silent preflight checks & fetching live price…',
  );
  const chatId    = loadingMsg.chat.id;
  const messageId = loadingMsg.message_id;

  try {
    const previewRes = await prepareCyclePreview(userId);

    if (!previewRes.ok) {
      if (previewRes.alreadyCompleted) {
        await disconnectAndResetUserWallet(userId);
        await safeUpdateUser(userId, { current_step: 'completed' });
        await safeReplaceAndSend(
          ctx,
          chatId,
          messageId,
          `${ALREADY_COMPLETED_MESSAGE}\n\n🔄 This completed wallet has been signed out automatically. Tap "🔗 Connect Your Binance Wallet" to connect another eligible .ai wallet.`,
          KB.start.reply_markup,
        );
        return;
      }

      if (previewRes.notEligible) {
        await disconnectAndResetUserWallet(userId);
      }

      await safeUpdateUser(userId, { current_step: previewRes.isSessionExpired ? 'connecting' : 'failed' });
      const msg =
        (previewRes.notEligible
          ? `${previewRes.reason}\n\n🔄 Tap "🔗 Connect Your Binance Wallet" to connect a different eligible .ai wallet.`
          : `❌ Preflight stopped\n\n${previewRes.reason}`) +
        (previewRes.isSessionExpired ? '\n\nTap Connect Your Binance Wallet to reconnect.' : '');

      await safeReplaceAndSend(
        ctx,
        chatId,
        messageId,
        msg,
        (previewRes.isSessionExpired || previewRes.notEligible ? KB.start : KB.postExecution).reply_markup,
      );
      return;
    }

    await safeUpdateUser(userId, { current_step: 'previewing' });
    await safeReplaceAndSend(ctx, chatId, messageId, previewRes.text, KB.confirmCycle.reply_markup);
  } catch (err) {
    logger.error({ err, userId }, 'handleCompleteProcess preview error');
    await safeReplaceAndSend(
      ctx,
      chatId,
      messageId,
      `❌ Failed to prepare preview: ${(err as Error)?.message ?? String(err)}`,
      KB.postExecution.reply_markup,
    );
  }
}

/**
 * Cancels only the pending cycle preview without disconnecting the user's wallet.
 */
export async function handleCancelPreview(ctx: Context): Promise<void> {
  const userId = ctx.from?.id;
  if (!userId) return;
  if (!(await guardNonAdminUser(ctx))) return;
  await safeAnswerCb(ctx, 'Preview cancelled');
  clearPendingPreview(userId);
  await safeUpdateUser(userId, { current_step: 'connected' });

  const text = '❌ Full cycle cancelled before execution. Your wallet remains connected.\n\nTap Complete All Process anytime for a fresh live preview.';
  await ctx.reply(text, KB.afterConnect);
}

/**
 * Step 2: Triggered ONCE when user clicks `✅ Confirm & Execute Full Cycle`.
 * Atomically reserves the preview & execution lock BEFORE any await to prevent
 * double-tap races, then runs Steps A → B → C → D → E back-to-back with zero further prompts.
 * Upon completion, pauses before final summary to ask for the user's BEP-20 payout wallet or Skip.
 */
export async function handleConfirmExecuteCycle(ctx: Context): Promise<void> {
  const userId = ctx.from?.id;
  if (!userId) return;
  if (!(await guardNonAdminUser(ctx))) return;

  // Synchronous atomic reservation before any await (prevents double-tap race)
  const reserved = reserveExecutionFromPreview(userId);
  if (!reserved.ok) {
    if (reserved.reason === 'locked') {
      await safeAnswerCb(ctx, 'Already running…');
      await ctx.reply(
        isReclaimRunning(userId)
          ? '⏳ A $1 bonus reclaim is currently running for your account. Please wait or tap Cancel.'
          : '⏳ Your JAGER full cycle is already running. Please wait or tap Cancel.',
        KB.cancelOnly,
      );
    } else {
      await safeAnswerCb(ctx, 'Preview expired');
      await ctx.reply(
        '⏰ That preview expired or was already used.\n\nTap Complete All Process to generate a fresh live preview.',
        KB.afterConnect,
      );
    }
    return;
  }

  let chatId: number;
  let messageId: number;

  try {
    await safeAnswerCb(ctx, 'Confirmed! Starting full cycle…');

    const initialText =
      '⚙️ Confirmed! Running 5-Step Flow (1. Approve → 2. Mint → 3. Sell → 4. Revoke → 5. Claim) back-to-back.\n\n' +
      '🔍 Re-verifying live price & preflight guards…';

    const m = await ctx.reply(initialText, KB.cancelOnly);
    chatId = m.chat.id;
    messageId = m.message_id;

    await safeUpdateUser(userId, { current_step: 'executing' });
  } catch (setupErr) {
    releaseReservedExecutionLock(userId);
    logger.error({ err: setupErr, userId }, 'handleConfirmExecuteCycle setup failed before runFullExecution');
    return;
  }

  /** Edits the single live-status message in place (no reply_markup so bottom Reply Keyboard stays intact) */
  const onStatus = async (text: string): Promise<void> => {
    try {
      await ctx.telegram.editMessageText(chatId, messageId, undefined, truncateForTelegram(text));
    } catch { /* message may already be deleted or identical — ignore */ }
  };

  // Capture user identity before async completion
  const userDisplayName = ctx.from?.first_name ?? ctx.from?.username ?? String(userId);
  const username        = ctx.from?.username ?? null;

  // Run asynchronously so the bot stays responsive to other users & Cancel button
  runFullExecution(userId, onStatus, reserved.preview)
    .then(async (result) => {
      if (result.ok) {
        // 0. Atomically deduct 1 slot immediately upon full-cycle COMPLETED
        //    (independent of whether user later submits/skips payout or claims reward).
        //    When remaining slots transition 1 → 0, DB + runtime auto-shutdown activates
        //    immediately and triggers the non-blocking Slot-End broadcast to all users.
        const slotRes = await deductSlotOnCompletion();
        if (slotRes.justExhausted) {
          triggerSlotExhaustedBroadcast(ctx.telegram);
        }

        // 1. Mark user as awaiting payment choice & send a FRESH two-button prompt message
        //    (fresh message triggers a real Telegram notification so user sees it immediately,
        //    while also updating the progress message cleanly).
        const payoutState: PendingPayoutState = {
          stage: 'awaiting_choice',
          userId,
          chatId,
          statusMessageId: messageId,
          promptMessageId: null,
          claimMessageId: null,
          userDisplayName,
          username,
          result,
          createdAt: Date.now(),
        };
        if (pendingPayouts.size > 200) {
          pruneStalePendingPayouts(Date.now());
        }
        pendingPayouts.set(userId, payoutState);

        const slotEndedNow = slotRes.justExhausted || isSlotExhaustedShutdown();
        const rewardAmt = getWithdrawAmountUsdt();
        const promptText = slotEndedNow
          ? `✅ All steps of your full cycle have been completed and your record has been saved!\n\n` +
            `⛔ ${SLOT_EXHAUSTED_BROADCAST_MESSAGE}\n\n` +
            `📊 You can view your completed work details anytime from "${BTN.MY_JOBS}". Once the next slot opens, you will be able to complete your payout.`
          : buildPayoutChoicePrompt(result.walletAddress, rewardAmt);
        const promptKeyboard = slotEndedNow ? KB.shutdownStatusOnly : KB.payoutChoice;

        await Promise.all([
          safeUpdateUser(userId, { current_step: 'awaiting_payout_wallet' }),
          // Immediately notify ALL configured admins the moment all steps finish (guaranteed durable queue)
          notifyAdminCompletionImmediate(ctx, payoutState),
          // Deliver ONE complete 5-step JAGER REMINT Final Report in place (removes Cancel button)
          // containing live price used, mint cost, sell proceeds, bonus claimed, gas, and all 5 TX hashes.
          ctx.telegram
            .editMessageText(
              chatId,
              messageId,
              undefined,
              truncateForTelegram(result.summary),
            )
            .catch(() => {}),
          // Send a brand-new two-button payment choice prompt (or clean Slot-End Status-Only notice on final slot)
          ctx.telegram
            .sendMessage(chatId, promptText, {
              reply_markup: promptKeyboard.reply_markup,
            })
            .then((sent) => {
              payoutState.promptMessageId = sent.message_id;
            })
            .catch(async (sendErr) => {
              logger.warn({ err: sendErr, userId, chatId }, 'Fresh payout prompt sendMessage failed — falling back to status replace');
              await safeReplaceAndSend(ctx, chatId, messageId, promptText, promptKeyboard.reply_markup);
            }),
        ]);
      } else if (result.alreadyCompleted) {
        await safeUpdateUser(userId, { current_step: 'completed' });
        await safeReplaceAndSend(ctx, chatId, messageId, ALREADY_COMPLETED_MESSAGE, KB.start.reply_markup);
      } else {
        await safeUpdateUser(userId, { current_step: result.isSessionExpired ? 'connecting' : 'failed' });

        const partialInfo = result.partialTxHashes
          ? Object.entries(result.partialTxHashes).map(([k, v]) => `  • ${k}: ${v}`).join('\n')
          : '';
        const msg =
          `❌ JAGER Cycle Stopped\n\n${result.reason}` +
          (partialInfo ? `\n\nBroadcast TXs:\n${partialInfo}` : '') +
          (result.isSessionExpired ? '\n\nTap Connect Your Binance Wallet to reconnect.' : '');

        await safeReplaceAndSend(
          ctx,
          chatId,
          messageId,
          msg,
          (result.isSessionExpired ? KB.start : KB.postExecution).reply_markup,
        );
      }
    })
    .catch(async (err: Error) => {
      logger.error({ err, userId }, 'Unexpected error in runFullExecution');
      await safeReplaceAndSend(
        ctx,
        chatId,
        messageId,
        `❌ Unexpected error: ${err.message}`,
        KB.postExecution.reply_markup,
      );
    });
}

// ─── Post-Cycle Two-Button Payment Choice & Auto-Payout Handlers ─────────────

/**
 * Option 1: Triggered when user taps `Get Payment in Bep20 USDT address`.
 * Prompts the user to paste/send their valid BEP-20 USDT address (`0x...`),
 * after which payment is processed immediately to that address.
 */
export async function handleChooseBep20Payout(ctx: Context): Promise<void> {
  const userId = ctx.from?.id;
  if (!userId) return;
  if (!(await guardNonAdminUser(ctx))) return;

  if (claimInFlightUsers.has(userId)) {
    await safeAnswerCb(ctx, 'Processing your payment…');
    return;
  }

  const state = await recoverPendingPayoutState(ctx, userId);
  if (!state) {
    await safeAnswerCb(ctx, 'No pending payout');
    await ctx.reply(
      'ℹ️ There is no pending payout for your account right now.',
      isSessionConnected(userId) ? KB.postExecution : KB.start,
    );
    return;
  }

  state.stage = 'awaiting_bep20_address';
  pendingPayouts.set(userId, state);

  const amountUsdt = getWithdrawAmountUsdt();
  await safeAnswerCb(ctx, 'Enter your BEP-20 USDT address');
  await ctx.reply(buildBep20AddressPrompt(amountUsdt), KB.payoutBep20Input);
}

/**
 * Option 2: Triggered when user taps `Get Payment in Agent wallet`.
 * Immediately processes and sends payment directly to the user's connected
 * Agent Wallet that just completed the cycle, with no address paste needed.
 */
export async function handleChooseAgentWalletPayout(ctx: Context): Promise<void> {
  const userId = ctx.from?.id;
  if (!userId) return;
  if (!(await guardNonAdminUser(ctx))) return;

  if (claimInFlightUsers.has(userId)) {
    await safeAnswerCb(ctx, 'Processing your payment…');
    return;
  }

  const state = await recoverPendingPayoutState(ctx, userId);
  if (!state) {
    await safeAnswerCb(ctx, 'No pending payout');
    await ctx.reply(
      'ℹ️ There is no pending payout for your account right now.',
      isSessionConnected(userId) ? KB.postExecution : KB.start,
    );
    return;
  }

  await safeAnswerCb(ctx, 'Processing payment to your Agent Wallet…');
  await processRewardClaimPayout(ctx, state, state.result.walletAddress, 'AGENT_WALLET_SKIPPED');
}

/**
 * Legacy callback compatibility alias for older Telegram buttons.
 */
export async function handleSkipPayoutWallet(ctx: Context): Promise<void> {
  return handleChooseAgentWalletPayout(ctx);
}

/**
 * Called in `handleMessage` before Gemini intent routing.
 * Returns `true` if this user has a pending payment choice, BEP-20 address input,
 * or legacy reward claim (consuming the message cleanly).
 */
export async function handlePayoutWalletInput(ctx: Context, rawText: string): Promise<boolean> {
  const userId = ctx.from?.id;
  if (!userId) return false;

  if (claimInFlightUsers.has(userId)) {
    await ctx.reply('⏳ Your payment is currently being processed. Please wait a few seconds.');
    return true;
  }

  const state = await recoverPendingPayoutState(ctx, userId);
  if (!state) return false;

  // Legacy DB recovery stage: prompt to tap Claim Your Reward
  if (state.stage === 'awaiting_claim' && state.selectedPayoutWallet && state.selectedPayoutMode) {
    const amt = getWithdrawAmountUsdt();
    await ctx.reply(
      buildClaimRewardPromptText({
        payoutWalletAddress: state.selectedPayoutWallet,
        payoutMode: state.selectedPayoutMode,
        amountUsdt: amt,
      }),
      KB.claimReward(amt),
    );
    return true;
  }

  // Waiting for user to choose between the two payment buttons first
  if (state.stage === 'awaiting_choice') {
    const amt = getWithdrawAmountUsdt();
    await ctx.reply(
      buildPayoutChoicePrompt(state.result.walletAddress, amt),
      KB.payoutChoice,
    );
    return true;
  }

  // Stage === 'awaiting_bep20_address': validate BEP-20 address and immediately pay
  const trimmed = rawText.trim();
  const validatedAddress = validateBep20Address(trimmed);
  if (!validatedAddress) {
    await ctx.reply(buildInvalidBep20Reply(), KB.payoutBep20Input);
    return true;
  }

  await processRewardClaimPayout(ctx, state, validatedAddress, 'CUSTOM_BEP20');
  return true;
}

/**
 * Triggered for legacy/recovered `🎁 Claim Your Reward ($X.XX USDT)` buttons.
 * Delegates straight into `processRewardClaimPayout`.
 */
export async function handleClaimReward(ctx: Context): Promise<void> {
  const userId = ctx.from?.id;
  if (!userId) return;
  if (!(await guardNonAdminUser(ctx))) return;

  if (claimInFlightUsers.has(userId)) {
    await safeAnswerCb(ctx, 'Processing your reward…');
    return;
  }

  const state = await recoverPendingPayoutState(ctx, userId);
  if (!state || !state.selectedPayoutWallet || !state.selectedPayoutMode) {
    await safeAnswerCb(ctx, 'Already claimed');
    return;
  }

  await safeAnswerCb(ctx, 'Verifying and processing payout…');
  await processRewardClaimPayout(
    ctx,
    state,
    state.selectedPayoutWallet,
    state.selectedPayoutMode,
  );
}

/**
 * Shared auto-payout execution pipeline used by BOTH:
 *   - `Get Payment in Bep20 USDT address` (right after valid BEP-20 address submission)
 *   - `Get Payment in Agent wallet` (immediately to connected Agent Wallet)
 *   - Legacy recovered `Claim Your Reward` button taps
 *
 * Security & Reliability Guarantees:
 *   1. Persists `payout_wallet_address` + `payout_mode` (`CUSTOM_BEP20` or `AGENT_WALLET_SKIPPED`)
 *      and `current_step = 'awaiting_claim'` so emergency recovery preserves the user's choice.
 *   2. Enforces strict anti-abuse lock: same Agent ID or same Agent Wallet can NEVER
 *      be claimed/paid more than once (while allowing unlimited distinct Agent IDs per BEP-20 wallet).
 *   3. Runs strict on-chain + account-state referral verification confirming the Agent ID / Wallet
 *      worked under our hardcoded referrer (`noyonislam.ai` / `0x85377229b28515432cCF1e1c4999BB71C9AdBE11`).
 *      - On mismatch/failure -> blocks auto-payout, notifies user that manual payment review was
 *        requested, sends final summary, and alerts admins titled **`Manual Payment Review`**.
 *   4. Checks Admin Agent Wallet health & executes real BEP-20 USDT (`0x55d398...`) transfer on BSC:
 *      - On Admin Agent Wallet disconnect / expired session / low USDT / low BNB / transfer failure ->
 *        informs user to wait 10 minutes, activates Emergency Auto-Shutdown, and sends urgent alert to admins.
 *      - On success -> marks `reward_claims` PAID, delivers final summary to user, and sends
 *        guaranteed HTML admin alert with copyable `<code>0x...</code>`, USDT amount, and PAID status.
 */
async function processRewardClaimPayout(
  ctx: Context,
  state: PendingPayoutState,
  payoutWalletAddress: string,
  payoutMode: PayoutMode,
): Promise<void> {
  const userId = state.userId;
  if (claimInFlightUsers.has(userId)) {
    return;
  }

  claimInFlightUsers.add(userId);

  const r = state.result;
  const skippedToAgentWallet = payoutMode === 'AGENT_WALLET_SKIPPED';
  const amountUsdt = getWithdrawAmountUsdt();
  let processingMsgId = 0;

  let claimId: number | null = null;
  let lockReserved = false;
  let claimFinalized = false;
  let txBroadcasted = false;

  try {
    // 0. Persist selected payout destination & mode cleanly before verification/transfer
    state.stage = 'awaiting_claim';
    state.selectedPayoutWallet = payoutWalletAddress;
    state.selectedPayoutMode = payoutMode;
    pendingPayouts.set(userId, state);

    await Promise.all([
      updateExecutionPayout(r.executionId, payoutWalletAddress, payoutMode, {
        telegramUserId: userId,
        walletAddress: r.walletAddress,
        sellTxHash: r.sellTxHash,
      }),
      safeUpdateUser(userId, { current_step: 'awaiting_claim' }),
    ]);

    // 1. Strict Anti-Abuse Lock: check & atomically reserve (per Agent ID & per Agent Wallet ONLY)
    const priorClaim = await hasClaimedRewardForAgent({
      agentIdName: r.agentId,
      agentWalletAddress: r.walletAddress,
    });
    if (priorClaim.claimed) {
      pendingPayouts.delete(userId);
      await safeUpdateUser(userId, { current_step: 'completed' });
      const dupMsg =
        `⛔ A reward claim/payout has already been completed for this Agent ID (${r.agentId}) / Agent Wallet.\n` +
        `(The same Agent ID or Agent Wallet cannot claim rewards more than once. Connect a new eligible .ai Agent ID to earn again.)`;
      await ctx.reply(dupMsg, KB.postExecution);
      return;
    }

    const reservation = await reserveRewardClaim({
      executionId: r.executionId,
      telegramUserId: userId,
      agentIdName: r.agentId,
      agentWalletAddress: r.walletAddress,
      payoutWalletAddress,
      payoutMode,
      amountUsdt,
    });

    if (!reservation.reserved) {
      pendingPayouts.delete(userId);
      await safeUpdateUser(userId, { current_step: 'completed' });
      const blockedMsg =
        `⛔ Reward claim for this Agent ID (${r.agentId}) / Agent Wallet is already locked or completed.`;
      await ctx.reply(blockedMsg, KB.postExecution);
      return;
    }

    claimId = reservation.claimId;
    lockReserved = true;

    const destinationLabel = skippedToAgentWallet
      ? `your connected Agent Wallet (${payoutWalletAddress})`
      : `your BEP-20 USDT address (${payoutWalletAddress})`;
    const procMsg = await ctx.reply(
      `🔍 Verifying referral and processing your ${amountUsdt} USDT (BEP-20) automatic payment to ${destinationLabel}… Please wait a few seconds.`,
    );
    processingMsgId = procMsg.message_id;

    // 2. Strict On-Chain & Account-State Referral Verification (both custom BEP-20 & Agent Wallet)
    const refCheck = await verifyAgentReferrerOnChain({
      agentWalletAddress: r.walletAddress,
      agentIdName: r.agentId,
      mintTxHash: r.mintTxHash,
    });

    if (!refCheck.verified) {
      const failReason = refCheck.reason ?? `Agent ID / Wallet could not be verified under referrer ${REFERRER_NAME} (${ADDR.REFERRER}).`;
      logger.warn(
        {
          userId,
          executionId: r.executionId,
          agentId: r.agentId,
          agentWallet: r.walletAddress,
          payoutWalletAddress,
          payoutMode,
          failReason,
        },
        'Strict referral verification FAILED — blocking auto-payout and routing to Manual Payment Review',
      );

      pendingPayouts.delete(userId);
      claimFinalized = true;
      await Promise.all([
        finalizeRewardClaim({
          claimId,
          executionId: r.executionId,
          status: 'MANUAL_REVIEW',
          referralVerified: false,
          amountUsdt,
          failureReason: failReason,
          agentIdName: r.agentId,
          agentWalletAddress: r.walletAddress,
        }),
        safeUpdateUser(userId, { current_step: 'completed' }),
      ]);

      const finalSummary = await generateExecutionSummary({
        agentId: r.agentId,
        walletAddress: r.walletAddress,
        livePriceUsdt: r.livePriceUsdt,
        mintCostUsdt: r.mintCostUsdt,
        tokensReceived: r.tokensReceived,
        sellUsdt: r.sellUsdt,
        netLossOrFeeUsdt: r.netLossOrFeeUsdt,
        inviteRewardUsdt: r.inviteRewardUsdt,
        totalGasBnb: r.totalGasBnb,
        approveTxHash: r.approveTxHash,
        mintTxHash: r.mintTxHash,
        sellApproveTxHash: r.sellApproveTxHash,
        sellTxHash: r.sellTxHash,
        revokeTxHash: r.revokeTxHash,
        claimTxHash: r.claimTxHash,
        claimAttempts: r.claimAttempts,
        claimMaxAttempts: CLAIM_MAX_ATTEMPTS,
        claimStatusNote: r.claimStatusNote,
        payoutWalletAddress,
        payoutMode,
        skippedToAgentWallet,
        rewardClaimAmountUsdt: amountUsdt,
        rewardClaimStatus: 'MANUAL_REVIEW',
        status: 'COMPLETED',
      });

      const userNotice =
        `⚠️ An issue occurred during claim / referral verification.\n` +
        `Your payout has been sent to the administrator for Manual Payment Review. The admin will verify and send your payment manually.\n\n` +
        `${finalSummary}`;

      await Promise.all([
        safeReplaceAndSend(ctx, state.chatId, processingMsgId, userNotice, KB.postExecution.reply_markup),
        notifyAdminManualReview(ctx, state, {
          payoutWalletAddress,
          payoutMode,
          skippedToAgentWallet,
          amountUsdt,
          failureReason: failReason,
        }),
      ]);
      return;
    }

    // 3. Execute Real BEP-20 USDT Auto-Payment from Connected Admin Agent Wallet
    //    Passes exact canonical decimal string so executeAdminUsdtTransfer scales with verified on-chain decimals.
    const transferRes = await executeAdminUsdtTransfer(payoutWalletAddress, amountUsdt);

    if (!transferRes.ok) {
      txBroadcasted = transferRes.txBroadcasted;
      logger.error(
        {
          userId,
          executionId: r.executionId,
          failureCode: transferRes.failureCode,
          reason: transferRes.reason,
          txBroadcasted: transferRes.txBroadcasted,
          txHash: transferRes.txHash ?? null,
          adminWalletAddress: transferRes.adminWalletAddress,
          payoutWalletAddress,
          amountUsdt,
        },
        'Admin Agent Wallet auto-payment did not confirm cleanly',
      );

      if (transferRes.txBroadcasted) {
        // CRITICAL DOUBLE-SPEND PROTECTION: TX was already broadcast to BSC!
        // Keep the anti-abuse lock PERMANENTLY engaged as MANUAL_REVIEW so the user can NEVER double-claim.
        pendingPayouts.delete(userId);
        claimFinalized = true;
        await Promise.all([
          finalizeRewardClaim({
            claimId,
            executionId: r.executionId,
            status: 'MANUAL_REVIEW',
            referralVerified: true,
            amountUsdt,
            payoutTxHash: transferRes.txHash ?? null,
            failureReason: transferRes.reason,
            agentIdName: r.agentId,
            agentWalletAddress: r.walletAddress,
          }),
          safeUpdateUser(userId, { current_step: 'completed' }),
        ]);

        const finalSummary = await generateExecutionSummary({
          agentId: r.agentId,
          walletAddress: r.walletAddress,
          livePriceUsdt: r.livePriceUsdt,
          mintCostUsdt: r.mintCostUsdt,
          tokensReceived: r.tokensReceived,
          sellUsdt: r.sellUsdt,
          netLossOrFeeUsdt: r.netLossOrFeeUsdt,
          inviteRewardUsdt: r.inviteRewardUsdt,
          totalGasBnb: r.totalGasBnb,
          approveTxHash: r.approveTxHash,
          mintTxHash: r.mintTxHash,
          sellApproveTxHash: r.sellApproveTxHash,
          sellTxHash: r.sellTxHash,
          revokeTxHash: r.revokeTxHash,
          claimTxHash: r.claimTxHash,
          claimAttempts: r.claimAttempts,
          claimMaxAttempts: CLAIM_MAX_ATTEMPTS,
          claimStatusNote: r.claimStatusNote,
          payoutWalletAddress,
          payoutMode,
          skippedToAgentWallet,
          rewardClaimAmountUsdt: amountUsdt,
          rewardClaimStatus: 'MANUAL_REVIEW',
          rewardClaimTxHash: transferRes.txHash,
          status: 'COMPLETED',
        });

        const timeoutNotice =
          `⚠️ Your payment transaction was broadcast to the blockchain, but confirmation verification is delayed. Your payout has been routed to the administrator for Manual Payment Review.\n\n` +
          `${finalSummary}`;

        await Promise.all([
          safeReplaceAndSend(ctx, state.chatId, processingMsgId, timeoutNotice, KB.postExecution.reply_markup),
          notifyAdminManualReview(ctx, state, {
            payoutWalletAddress,
            payoutMode,
            skippedToAgentWallet,
            amountUsdt,
            failureReason: transferRes.reason,
          }),
        ]);
        return;
      }

      // Pre-broadcast failure (or on-chain revert with 0 USDT moved): safe to release claim lock
      claimFinalized = true;
      await releaseRewardClaimOnSystemFailure({
        claimId,
        executionId: r.executionId,
        amountUsdt,
        failureReason: transferRes.reason,
        agentIdName: r.agentId,
        agentWalletAddress: r.walletAddress,
      });

      // Immediately activate Emergency Auto-Shutdown & cancel running non-admin executions
      const cancelledJobs = cancelAllNonAdminExecutions();
      await setEmergencyShutdown(true, `[${transferRes.failureCode}] ${transferRes.reason}`);

      const userTroubleMsg = '⚠️ The auto-payment system encountered a temporary issue. Please wait 10 minutes.';
      await Promise.all([
        safeReplaceAndSend(ctx, state.chatId, processingMsgId, userTroubleMsg, KB.homeOnly.reply_markup),
        notifyAdminEmergencyShutdown(ctx, state, {
          payoutWalletAddress,
          payoutMode,
          amountUsdt,
          failureCode: transferRes.failureCode,
          failureReason: transferRes.reason,
          adminWalletAddress: transferRes.adminWalletAddress,
          usdtBalanceWei: transferRes.usdtBalanceWei,
          bnbBalanceWei: transferRes.bnbBalanceWei,
          cancelledJobs,
        }),
      ]);
      return;
    }

    // 4. Auto-Payment CONFIRMED on BSC — finalize DB, deliver fast final summary, and notify admins!
    pendingPayouts.delete(userId);
    claimFinalized = true;
    const [, , finalSummary] = await Promise.all([
      finalizeRewardClaim({
        claimId,
        executionId: r.executionId,
        status: 'PAID',
        referralVerified: true,
        amountUsdt,
        payoutTxHash: transferRes.txHash,
        agentIdName: r.agentId,
        agentWalletAddress: r.walletAddress,
      }),
      safeUpdateUser(userId, { current_step: 'completed' }),
      generateExecutionSummary({
        agentId: r.agentId,
        walletAddress: r.walletAddress,
        livePriceUsdt: r.livePriceUsdt,
        mintCostUsdt: r.mintCostUsdt,
        tokensReceived: r.tokensReceived,
        sellUsdt: r.sellUsdt,
        netLossOrFeeUsdt: r.netLossOrFeeUsdt,
        inviteRewardUsdt: r.inviteRewardUsdt,
        totalGasBnb: r.totalGasBnb,
        approveTxHash: r.approveTxHash,
        mintTxHash: r.mintTxHash,
        sellApproveTxHash: r.sellApproveTxHash,
        sellTxHash: r.sellTxHash,
        revokeTxHash: r.revokeTxHash,
        claimTxHash: r.claimTxHash,
        claimAttempts: r.claimAttempts,
        claimMaxAttempts: CLAIM_MAX_ATTEMPTS,
        claimStatusNote: r.claimStatusNote,
        payoutWalletAddress,
        payoutMode,
        skippedToAgentWallet,
        rewardClaimAmountUsdt: amountUsdt,
        rewardClaimStatus: 'PAID',
        rewardClaimTxHash: transferRes.txHash,
        status: 'COMPLETED',
      }),
    ]);

    await Promise.all([
      safeReplaceAndSend(ctx, state.chatId, processingMsgId, finalSummary, KB.postExecution.reply_markup),
      notifyAdminPayout(ctx, state, {
        payoutWalletAddress,
        payoutMode,
        skippedToAgentWallet,
        amountUsdt,
        claimStatus: 'PAID',
        payoutTxHash: transferRes.txHash,
      }),
    ]);
  } catch (err) {
    const errMsg = (err as Error)?.message ?? String(err);
    logger.error({ err: errMsg, userId, lockReserved, claimFinalized, txBroadcasted }, 'Unexpected error in processRewardClaimPayout');

    // Never leak a PROCESSING lock if an unexpected exception occurs before broadcast
    if (lockReserved && !claimFinalized && !txBroadcasted) {
      await releaseRewardClaimOnSystemFailure({
        claimId,
        executionId: r.executionId,
        amountUsdt,
        failureReason: `Unexpected claim handler error: ${errMsg.slice(0, 220)}`,
        agentIdName: r.agentId,
        agentWalletAddress: r.walletAddress,
      }).catch(() => {});
    }

    await safeReplaceAndSend(
      ctx,
      state.chatId,
      processingMsgId,
      '⚠️ The auto-payment system encountered a temporary issue. Please wait 10 minutes.',
      KB.homeOnly.reply_markup,
    );
  } finally {
    claimInFlightUsers.delete(userId);
  }
}

/**
 * Formats an HTML-safe immediate admin completion notification sent the instant
 * all required cycle steps finish (`COMPLETED`), BEFORE waiting for the user to
 * paste a payout wallet or tap Skip.
 */
export function buildAdminCompletionImmediateHtmlMessage(opts: {
  userId: number;
  userDisplayName: string;
  username: string | null;
  result: ExecutionSuccess;
}): string {
  const { userId, userDisplayName, username, result } = opts;
  const userTag = username ? `${escapeHtml(userDisplayName)} (@${escapeHtml(username)})` : escapeHtml(userDisplayName);

  const lines = [
    `<b>🎉 JAGER Full Cycle Completed (Immediate Alert)</b>`,
    ``,
    `<b>👤 User:</b> ${userTag} (ID: <code>${userId}</code>)`,
    `<b>🤖 Agent ID:</b> <code>${escapeHtml(result.agentId)}</code>`,
    `<b>💳 Connected Agent Wallet (tap to copy):</b>`,
    `<code>${escapeHtml(result.walletAddress)}</code>`,
    `<b>⏳ Payout Wallet Status:</b> Awaiting user payment choice (BEP-20 USDT address or Agent Wallet; follow-up alert will arrive automatically)`,
    ``,
    `<b>📊 Cycle Summary:</b>`,
    ...(result.livePriceUsdt ? [`• Live Price Used: ${escapeHtml(result.livePriceUsdt)} USDT / share`] : []),
    `• Mint Cost: ${escapeHtml(result.mintCostUsdt)} USDT`,
    `• Sell Proceeds: ${escapeHtml(result.sellUsdt)} USDT`,
    `• Net Loss / Fees: ${escapeHtml(result.netLossOrFeeUsdt)} USDT`,
    ...(result.inviteRewardUsdt ? [`• Invitee Bonus Claimed: +${escapeHtml(result.inviteRewardUsdt)} USDT`] : []),
    ...(result.totalGasBnb ? [`• Gas Spent (LOW/MEDIUM): ${escapeHtml(result.totalGasBnb)} BNB`] : []),
    `• Claim Attempts: ${result.claimAttempts}/${CLAIM_MAX_ATTEMPTS}` +
      (result.claimStatusNote ? ` (${escapeHtml(result.claimStatusNote)})` : ''),
    ``,
    `<b>🔗 TX Hashes:</b>`,
    `• approve: <code>${escapeHtml(result.approveTxHash)}</code>`,
    `• mint: <code>${escapeHtml(result.mintTxHash)}</code>`,
    ...(result.sellApproveTxHash ? [`• sell_approve: <code>${escapeHtml(result.sellApproveTxHash)}</code>`] : []),
    `• sell: <code>${escapeHtml(result.sellTxHash)}</code>`,
    `• revoke: <code>${escapeHtml(result.revokeTxHash)}</code>`,
    `• claim: <code>${escapeHtml(result.claimTxHash)}</code>`,
    ``,
    `<b>Total completed by user:</b> ${result.completedCount}`,
  ];

  return truncateForTelegram(lines.join('\n'));
}

async function notifyAdminCompletionImmediate(
  ctx: Context,
  state: PendingPayoutState,
): Promise<void> {
  const r = state.result;
  const htmlText = buildAdminCompletionImmediateHtmlMessage({
    userId: state.userId,
    userDisplayName: state.userDisplayName,
    username: state.username,
    result: r,
  });

  const plainFallback =
    `🎉 JAGER Full Cycle Completed (Immediate Alert)\n\n` +
    `User: ${state.userDisplayName}${state.username ? ` (@${state.username})` : ''} (ID: ${state.userId})\n` +
    `Agent ID: ${r.agentId}\n` +
    `Agent Wallet: ${r.walletAddress}\n` +
    `Payout Wallet Status: Awaiting user payment choice (BEP-20 USDT address or Agent Wallet)\n` +
    `Mint: ${r.mintCostUsdt} USDT | Sell: ${r.sellUsdt} USDT | Net: ${r.netLossOrFeeUsdt} USDT\n` +
    `Claim Attempts: ${r.claimAttempts}/${CLAIM_MAX_ATTEMPTS}\n` +
    `TXs: approve=${r.approveTxHash} | mint=${r.mintTxHash} | sell=${r.sellTxHash} | revoke=${r.revokeTxHash} | claim=${r.claimTxHash}`;

  const anchor = r.executionId != null
    ? `exec_${r.executionId}`
    : `run_${r.runId}`;

  const structuredPayload: Record<string, unknown> = {
    event: 'CYCLE_COMPLETED_IMMEDIATE',
    telegramUserId: state.userId,
    userDisplayName: state.userDisplayName,
    username: state.username,
    agentId: r.agentId,
    agentWalletAddress: r.walletAddress,
    payoutStatus: 'AWAITING_USER_SELECTION',
    mintCostUsdt: r.mintCostUsdt,
    sellUsdt: r.sellUsdt,
    netLossOrFeeUsdt: r.netLossOrFeeUsdt,
    inviteRewardUsdt: r.inviteRewardUsdt ?? null,
    claimAttempts: r.claimAttempts,
    claimMaxAttempts: CLAIM_MAX_ATTEMPTS,
    claimStatusNote: r.claimStatusNote ?? null,
    txHashes: {
      approve: r.approveTxHash,
      mint: r.mintTxHash,
      ...(r.sellApproveTxHash ? { sell_approve: r.sellApproveTxHash } : {}),
      sell: r.sellTxHash,
      revoke: r.revokeTxHash,
      claim: r.claimTxHash,
    },
    completedCount: r.completedCount,
  };

  try {
    await enqueueAndDeliverAdminNotifications(
      ctx.telegram,
      config.ADMIN_IDS.map((adminId) => ({
        dedupeKey: `jager_complete:${anchor}:${adminId}`,
        adminId,
        telegramUserId: state.userId,
        executionId: r.executionId,
        htmlMessage: htmlText,
        plainMessage: plainFallback,
        payload: structuredPayload,
      })),
    );
  } catch (err) {
    logger.error(
      { err: (err as Error)?.message, userId: state.userId, executionId: r.executionId, anchor },
      'notifyAdminCompletionImmediate unexpected error (background worker will continue retrying)',
    );
  }
}

/**
 * Formats an HTML-safe admin payout/claim notification showing user info,
 * one-click copyable `<code>0x...</code>` wallet address, how much BEP-20 USDT
 * the user claimed, and whether the auto-payment succeeded or failed.
 */
export function buildAdminPayoutHtmlMessage(opts: {
  userId: number;
  userDisplayName: string;
  username: string | null;
  result: ExecutionSuccess;
  payoutWalletAddress: string;
  payoutMode: PayoutMode;
  skippedToAgentWallet: boolean;
  amountUsdt?: string;
  claimStatus?: 'PAID' | 'FAILED_SYSTEM' | 'MANUAL_REVIEW';
  payoutTxHash?: string;
}): string {
  const {
    userId,
    userDisplayName,
    username,
    result,
    payoutWalletAddress,
    payoutMode,
    skippedToAgentWallet,
    amountUsdt,
    claimStatus = 'PAID',
    payoutTxHash,
  } = opts;
  const userTag = username ? `${escapeHtml(userDisplayName)} (@${escapeHtml(username)})` : escapeHtml(userDisplayName);
  const modeDisplay = skippedToAgentWallet
    ? '💼 Agent Wallet (<code>AGENT_WALLET_SKIPPED</code>)'
    : '✅ Custom BEP-20 Submitted (<code>CUSTOM_BEP20</code>)';
  const statusDisplay =
    claimStatus === 'PAID'
      ? '✅ <b>SUCCEEDED (BEP-20 USDT Auto-Paid)</b>'
      : claimStatus === 'MANUAL_REVIEW'
        ? '⚠️ <b>Manual Payment Review Required</b>'
        : '❌ <b>FAILED (Auto-Payment System Error)</b>';

  const lines = [
    `<b>✅ JAGER Claim &amp; Auto-Payment Report</b>`,
    ``,
    `<b>👤 User:</b> ${userTag} (ID: <code>${userId}</code>)`,
    `<b>🤖 Agent ID:</b> <code>${escapeHtml(result.agentId)}</code>`,
    `<b>💳 Agent Wallet:</b> <code>${escapeHtml(result.walletAddress)}</code>`,
    ``,
    `<b>💸 Payout Mode:</b> ${modeDisplay}`,
    `<b>📋 Payout Address (BEP-20 — tap to copy):</b>`,
    `<code>${escapeHtml(payoutWalletAddress)}</code>`,
    `<b>💵 Claimed Reward Amount:</b> <b>${escapeHtml(amountUsdt ?? getWithdrawAmountUsdt())} USDT</b> (BEP-20)`,
    `<b>📌 Claim / Payment Status:</b> ${statusDisplay}`,
    ...(payoutTxHash ? [`<b>🔗 Auto-Payout TX:</b> <code>${escapeHtml(payoutTxHash)}</code>`] : []),
    ``,
    `<b>📊 Cycle Summary:</b>`,
    ...(result.livePriceUsdt ? [`• Live Price Used: ${escapeHtml(result.livePriceUsdt)} USDT / share`] : []),
    `• Mint Cost: ${escapeHtml(result.mintCostUsdt)} USDT`,
    `• Sell Proceeds: ${escapeHtml(result.sellUsdt)} USDT`,
    `• Net Loss / Fees: ${escapeHtml(result.netLossOrFeeUsdt)} USDT`,
    ...(result.inviteRewardUsdt ? [`• Invitee Bonus Claimed: +${escapeHtml(result.inviteRewardUsdt)} USDT`] : []),
    ...(result.totalGasBnb ? [`• Gas Spent (LOW/MEDIUM): ${escapeHtml(result.totalGasBnb)} BNB`] : []),
    `• Claim Attempts: ${result.claimAttempts}/${CLAIM_MAX_ATTEMPTS}` +
      (result.claimStatusNote ? ` (${escapeHtml(result.claimStatusNote)})` : ''),
    ``,
    `<b>🔗 Cycle TX Hashes:</b>`,
    `• approve: <code>${escapeHtml(result.approveTxHash)}</code>`,
    `• mint: <code>${escapeHtml(result.mintTxHash)}</code>`,
    ...(result.sellApproveTxHash ? [`• sell_approve: <code>${escapeHtml(result.sellApproveTxHash)}</code>`] : []),
    `• sell: <code>${escapeHtml(result.sellTxHash)}</code>`,
    `• revoke: <code>${escapeHtml(result.revokeTxHash)}</code>`,
    `• claim: <code>${escapeHtml(result.claimTxHash)}</code>`,
    ``,
    `<b>Total completed by user:</b> ${result.completedCount}`,
  ];

  return truncateForTelegram(lines.join('\n'));
}

/**
 * Formats an HTML-safe admin notification titled **`Manual Payment Review Required`**
 * when strict referral verification fails for a user's payout request.
 */
export function buildAdminManualReviewHtmlMessage(opts: {
  userId: number;
  userDisplayName: string;
  username: string | null;
  result: ExecutionSuccess;
  payoutWalletAddress: string;
  payoutMode: PayoutMode;
  skippedToAgentWallet: boolean;
  amountUsdt: string;
  failureReason: string;
}): string {
  const {
    userId,
    userDisplayName,
    username,
    result,
    payoutWalletAddress,
    payoutMode,
    skippedToAgentWallet,
    amountUsdt,
    failureReason,
  } = opts;
  const userTag = username ? `${escapeHtml(userDisplayName)} (@${escapeHtml(username)})` : escapeHtml(userDisplayName);
  const modeDisplay = skippedToAgentWallet
    ? '💼 Agent Wallet (<code>AGENT_WALLET_SKIPPED</code>)'
    : '✅ Custom BEP-20 Submitted (<code>CUSTOM_BEP20</code>)';

  const lines = [
    `<b>🚨 Manual Payment Review Required</b>`,
    ``,
    `<b>⚠️ Reason:</b> Referral verification under <code>${escapeHtml(REFERRER_NAME)}</code> failed:`,
    `<code>${escapeHtml(failureReason)}</code>`,
    ``,
    `<b>👤 User:</b> ${userTag} (ID: <code>${userId}</code>)`,
    `<b>🤖 Agent ID:</b> <code>${escapeHtml(result.agentId)}</code>`,
    `<b>💳 Connected Agent Wallet (tap to copy):</b>`,
    `<code>${escapeHtml(result.walletAddress)}</code>`,
    ``,
    `<b>💸 Payout Mode:</b> ${modeDisplay}`,
    `<b>📋 Payout Address (BEP-20 — tap to copy):</b>`,
    `<code>${escapeHtml(payoutWalletAddress)}</code>`,
    `<b>💵 Requested Reward Amount:</b> <b>${escapeHtml(amountUsdt)} USDT</b> (BEP-20)`,
    `<b>📌 Claim / Payment Status:</b> ⚠️ Blocked Auto-Pay → <b>Manual Payment Review</b>`,
    ``,
    `<b>📊 Cycle Summary:</b>`,
    `• Mint Cost: ${escapeHtml(result.mintCostUsdt)} USDT | Sell: ${escapeHtml(result.sellUsdt)} USDT`,
    `• mint TX: <code>${escapeHtml(result.mintTxHash)}</code>`,
    `• sell TX: <code>${escapeHtml(result.sellTxHash)}</code>`,
    `• Payout Mode: ${escapeHtml(payoutMode)}`,
  ];

  return truncateForTelegram(lines.join('\n'));
}

/**
 * Formats a strong, urgent admin alert when the Admin Agent Wallet fails
 * (disconnected, session expired, insufficient BEP-20 USDT, or insufficient BNB gas)
 * and triggers Emergency Auto-Shutdown.
 */
export function buildAdminEmergencyShutdownHtmlMessage(opts: {
  userId: number;
  userDisplayName: string;
  username: string | null;
  result: ExecutionSuccess;
  payoutWalletAddress: string;
  payoutMode: PayoutMode;
  amountUsdt: string;
  failureCode: string;
  failureReason: string;
  adminWalletAddress: string | null;
  usdtBalanceWei?: bigint;
  bnbBalanceWei?: bigint;
  cancelledJobs: number;
}): string {
  const userTag = opts.username
    ? `${escapeHtml(opts.userDisplayName)} (@${escapeHtml(opts.username)})`
    : escapeHtml(opts.userDisplayName);
  const usdtBalStr = opts.usdtBalanceWei != null
    ? `${Number(ethers.formatUnits(opts.usdtBalanceWei, TOKEN_DECIMALS)).toFixed(4)} USDT`
    : 'Unknown';
  const bnbBalStr = opts.bnbBalanceWei != null
    ? `${Number(ethers.formatEther(opts.bnbBalanceWei)).toFixed(6)} BNB`
    : 'Unknown';

  const lines = [
    `<b>⚠️ Urgent Alert — Auto-Payment / Bot Auto-Shutdown</b>`,
    ``,
    `<b>🚨 BOT AUTO-SHUTDOWN ACTIVATED (User operations locked!)</b>`,
    `All normal users now see: <i>"Due to a temporary technical issue, the bot is currently being updated."</i>`,
    ``,
    `<b>❌ Failure Code:</b> <code>${escapeHtml(opts.failureCode)}</code>`,
    `<b>❌ Exact Failure Reason:</b> ${escapeHtml(opts.failureReason)}`,
    ``,
    `<b>💼 Admin Agent Wallet Status:</b>`,
    `• Address: ${opts.adminWalletAddress ? `<code>${escapeHtml(opts.adminWalletAddress)}</code>` : 'NOT CONNECTED'}`,
    `• BEP-20 USDT Balance: ${escapeHtml(usdtBalStr)}`,
    `• BNB Gas Balance: ${escapeHtml(bnbBalStr)}`,
    ...(opts.cancelledJobs > 0 ? [`• Cancelled Active User Jobs: ${opts.cancelledJobs}`] : []),
    ``,
    `<b>👤 Affected User &amp; Failed Auto-Payout:</b>`,
    `• User: ${userTag} (ID: <code>${opts.userId}</code>)`,
    `• Agent ID: <code>${escapeHtml(opts.result.agentId)}</code>`,
    `• Payout Address (BEP-20 — tap to copy):`,
    `<code>${escapeHtml(opts.payoutWalletAddress)}</code>`,
    `• Claimed Amount: <b>${escapeHtml(opts.amountUsdt)} USDT</b> | Status: ❌ <b>FAILED (Auto-Pay Halted)</b>`,
    ``,
    `<b>🛠️ Action Required:</b>`,
    `1. Reconnect/fund the Admin Agent Wallet (/admin_wallet) with BEP-20 USDT + BNB gas & ensure Developer Mode is ON.`,
    `2. Run /admin_resume (or tap "✅ Resume / Start Bot" in /admin) to re-enable the bot for users.`,
  ];

  return truncateForTelegram(lines.join('\n'));
}

async function notifyAdminPayout(
  ctx: Context,
  state: PendingPayoutState,
  opts: {
    payoutWalletAddress: string;
    payoutMode: PayoutMode;
    skippedToAgentWallet: boolean;
    amountUsdt: string;
    claimStatus: 'PAID' | 'FAILED_SYSTEM' | 'MANUAL_REVIEW';
    payoutTxHash?: string;
  },
): Promise<void> {
  const { payoutWalletAddress, payoutMode, skippedToAgentWallet, amountUsdt, claimStatus, payoutTxHash } = opts;
  const htmlText = buildAdminPayoutHtmlMessage({
    userId: state.userId,
    userDisplayName: state.userDisplayName,
    username: state.username,
    result: state.result,
    payoutWalletAddress,
    payoutMode,
    skippedToAgentWallet,
    amountUsdt,
    claimStatus,
    payoutTxHash,
  });

  const plainFallback =
    `✅ JAGER Claim & Auto-Payment Report\n\n` +
    `User: ${state.userDisplayName}${state.username ? ` (@${state.username})` : ''} (ID: ${state.userId})\n` +
    `Agent ID: ${state.result.agentId}\n` +
    `Agent Wallet: ${state.result.walletAddress}\n` +
    `Payout Mode: ${payoutMode}\n` +
    `Payout Wallet (BEP-20): ${payoutWalletAddress}\n` +
    `Claimed Reward: ${amountUsdt} USDT | Status: ${claimStatus}\n` +
    (payoutTxHash ? `Auto-Payout TX: ${payoutTxHash}\n` : '') +
    `Mint: ${state.result.mintCostUsdt} USDT | Sell: ${state.result.sellUsdt} USDT | Net: ${state.result.netLossOrFeeUsdt} USDT`;

  const r = state.result;
  const anchor = r.executionId != null
    ? `exec_${r.executionId}`
    : `run_${r.runId}`;

  const structuredPayload: Record<string, unknown> = {
    event: 'CLAIM_PAYOUT_COMPLETED',
    telegramUserId: state.userId,
    userDisplayName: state.userDisplayName,
    username: state.username,
    agentId: r.agentId,
    agentWalletAddress: r.walletAddress,
    payoutWalletAddress,
    payoutMode,
    skippedToAgentWallet,
    claimedUsdt: amountUsdt,
    claimStatus,
    payoutTxHash: payoutTxHash ?? null,
    completedCount: r.completedCount,
  };

  try {
    await enqueueAndDeliverAdminNotifications(
      ctx.telegram,
      config.ADMIN_IDS.map((adminId) => ({
        dedupeKey: `jager_payout:${anchor}:${adminId}`,
        adminId,
        telegramUserId: state.userId,
        executionId: r.executionId,
        htmlMessage: htmlText,
        plainMessage: plainFallback,
        payload: structuredPayload,
      })),
    );
  } catch (err) {
    logger.error(
      { err: (err as Error)?.message, userId: state.userId, executionId: r.executionId, anchor },
      'notifyAdminPayout unexpected error (background worker will continue retrying)',
    );
  }
}

async function notifyAdminManualReview(
  ctx: Context,
  state: PendingPayoutState,
  opts: {
    payoutWalletAddress: string;
    payoutMode: PayoutMode;
    skippedToAgentWallet: boolean;
    amountUsdt: string;
    failureReason: string;
  },
): Promise<void> {
  const r = state.result;
  const htmlText = buildAdminManualReviewHtmlMessage({
    userId: state.userId,
    userDisplayName: state.userDisplayName,
    username: state.username,
    result: r,
    ...opts,
  });

  const plainFallback =
    `🚨 Manual Payment Review Required\n\n` +
    `Reason: ${opts.failureReason}\n` +
    `User: ${state.userDisplayName}${state.username ? ` (@${state.username})` : ''} (ID: ${state.userId})\n` +
    `Agent ID: ${r.agentId}\n` +
    `Agent Wallet: ${r.walletAddress}\n` +
    `Payout Wallet (BEP-20): ${opts.payoutWalletAddress} (${opts.payoutMode})\n` +
    `Requested Reward: ${opts.amountUsdt} USDT | Status: Manual Payment Review`;

  const anchor = r.executionId != null ? `exec_${r.executionId}` : `run_${r.runId}`;

  try {
    await enqueueAndDeliverAdminNotifications(
      ctx.telegram,
      config.ADMIN_IDS.map((adminId) => ({
        dedupeKey: `jager_manual_review:${anchor}:${adminId}`,
        adminId,
        telegramUserId: state.userId,
        executionId: r.executionId,
        htmlMessage: htmlText,
        plainMessage: plainFallback,
        payload: {
          event: 'MANUAL_REVIEW_REQUIRED',
          title: 'Manual Payment Review Required',
          telegramUserId: state.userId,
          agentId: r.agentId,
          agentWalletAddress: r.walletAddress,
          payoutWalletAddress: opts.payoutWalletAddress,
          payoutMode: opts.payoutMode,
          amountUsdt: opts.amountUsdt,
          failureReason: opts.failureReason,
        },
      })),
    );
  } catch (err) {
    logger.error({ err: (err as Error)?.message, userId: state.userId }, 'notifyAdminManualReview unexpected error');
  }
}

async function notifyAdminEmergencyShutdown(
  ctx: Context,
  state: PendingPayoutState,
  opts: {
    payoutWalletAddress: string;
    payoutMode: PayoutMode;
    amountUsdt: string;
    failureCode: string;
    failureReason: string;
    adminWalletAddress: string | null;
    usdtBalanceWei?: bigint;
    bnbBalanceWei?: bigint;
    cancelledJobs: number;
  },
): Promise<void> {
  const r = state.result;
  const htmlText = buildAdminEmergencyShutdownHtmlMessage({
    userId: state.userId,
    userDisplayName: state.userDisplayName,
    username: state.username,
    result: r,
    ...opts,
  });

  const plainFallback =
    `⚠️ Urgent Alert — Auto-Payment / Bot Auto-Shutdown\n\n` +
    `Failure [${opts.failureCode}]: ${opts.failureReason}\n` +
    `Admin Wallet: ${opts.adminWalletAddress ?? 'NOT CONNECTED'}\n` +
    `Affected User: ${state.userDisplayName} (ID: ${state.userId}) | Agent ID: ${r.agentId}\n` +
    `Payout Address: ${opts.payoutWalletAddress} | Amount: ${opts.amountUsdt} USDT (FAILED)\n` +
    `Fix the Admin Agent Wallet and run /admin_resume to re-enable the bot.`;

  const anchor = r.executionId != null ? `exec_${r.executionId}` : `run_${r.runId}`;
  const eventStamp = Date.now();

  try {
    await enqueueAndDeliverAdminNotifications(
      ctx.telegram,
      config.ADMIN_IDS.map((adminId) => ({
        dedupeKey: `jager_emergency:${anchor}:${eventStamp}:${adminId}`,
        adminId,
        telegramUserId: state.userId,
        executionId: r.executionId,
        htmlMessage: htmlText,
        plainMessage: plainFallback,
        payload: {
          event: 'EMERGENCY_AUTO_SHUTDOWN',
          failureCode: opts.failureCode,
          failureReason: opts.failureReason,
          adminWalletAddress: opts.adminWalletAddress,
          payoutWalletAddress: opts.payoutWalletAddress,
          amountUsdt: opts.amountUsdt,
        },
      })),
    );
  } catch (err) {
    logger.error({ err: (err as Error)?.message, userId: state.userId }, 'notifyAdminEmergencyShutdown unexpected error');
  }
}

// ─── Standalone $1 Referral Bonus Reclaim Handler (Up to 50 Attempts + Retry) ─

const FULL_TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

/**
 * Triggered by `Reclaim Your $1 Bonus`, `🔄 Retry`, `/reclaim`, or inline callback.
 * Retries the $1 referral bonus claim (Step E / jager.live invite-rewards) up to
 * 50 attempts with adaptive backoff. On failure after 50 attempts, reports the
 * exact error cleanly in English and attaches a `🔄 Retry` button so the user can
 * try again safely without getting stuck in a broken state.
 */
export async function handleReclaimBonus(ctx: Context): Promise<void> {
  const userId = ctx.from?.id;
  if (!userId) return;
  if (!(await guardNonAdminUser(ctx))) return;

  if (isUserLocked(userId)) {
    await safeAnswerCb(ctx, 'Job already running');
    await ctx.reply('⏳ A full cycle is currently running for your account. Please wait or tap Cancel.', KB.cancelOnly);
    return;
  }

  if (isReclaimRunning(userId)) {
    await safeAnswerCb(ctx, 'Reclaim already running');
    await ctx.reply('⏳ A $1 bonus reclaim is already running for your account. Please wait or tap Cancel.', KB.cancelOnly);
    return;
  }

  if (isPreviewInProgress(userId)) {
    await safeAnswerCb(ctx, 'Preview in progress');
    await ctx.reply('⏳ A preview is currently being prepared for your account. Please wait a moment.', KB.homeOnly);
    return;
  }

  const pendingPayoutStage = await hasPendingPayoutOrClaim(userId);
  if (pendingPayoutStage) {
    await safeAnswerCb(ctx, 'Complete your pending payout first');
    await promptPendingPayoutChoice(ctx, userId);
    return;
  }

  // Resolve target wallet: prefer the pending reclaim target captured on wallet connect/retry;
  // otherwise inspect the currently connected wallet live.
  let target = getPendingBonusReclaimTarget(userId);

  if (!target) {
    const { connected, address, dbAgentId } = await isSessionConnectedDb(userId);
    if (!connected || !address) {
      await safeAnswerCb(ctx, 'Connect wallet first');
      await ctx.reply(
        'ℹ️ No wallet with an unclaimed $1 bonus is currently active.\n\n' +
        'Tap "🔗 Connect Your Binance Wallet" to connect your wallet and automatically check $1 bonus eligibility.',
        KB.start,
      );
      return;
    }

    const memSession = getSession(userId);
    const knownAgentId = memSession?.agentIdName ?? dbAgentId ?? undefined;

    let walletAddress: string;
    try {
      walletAddress = normalizeAddress(address, 'handleReclaimBonus.wallet');
    } catch {
      await safeAnswerCb(ctx, 'Invalid wallet address');
      await ctx.reply('❌ Could not read a valid BSC wallet address. Please reconnect your wallet.', KB.start);
      return;
    }

    const [localCompleted, freshness, inviteRewards, dbStepEClaim] = await Promise.all([
      hasCompletedCycleForAgent({
        mintContract: ADDR.MINT_CONTRACT,
        agentIdName: knownAgentId ?? null,
        walletAddress,
      }),
      checkWalletFreshness(walletAddress),
      checkInviteRewardsWithRetry(walletAddress),
      hasClaimedStepEBonusForWallet({
        walletAddress,
        agentIdName: knownAgentId ?? null,
      }),
    ]);

    const resolvedAgentId = freshness.agentId || knownAgentId;
    let isLocallyCompleted = localCompleted.completed;
    let isDbBonusClaimed = dbStepEClaim.claimed;
    if (resolvedAgentId && resolvedAgentId !== knownAgentId) {
      const [resolvedCompleted, resolvedBonusClaim] = await Promise.all([
        !isLocallyCompleted
          ? hasCompletedCycleForAgent({
              mintContract: ADDR.MINT_CONTRACT,
              agentIdName: resolvedAgentId,
              walletAddress,
            })
          : Promise.resolve({ completed: true }),
        !isDbBonusClaimed
          ? hasClaimedStepEBonusForWallet({
              walletAddress,
              agentIdName: resolvedAgentId,
            })
          : Promise.resolve({ claimed: true }),
      ]);
      if (resolvedCompleted.completed) isLocallyCompleted = true;
      if (resolvedBonusClaim.claimed) isDbBonusClaimed = true;
    }

    const bonusCheck = evaluateBonusReclaimEligibility({
      inviteRewards,
      freshness,
      localCompleted: isLocallyCompleted,
      dbBonusClaimed: isDbBonusClaimed,
    });

    if (bonusCheck.alreadyClaimed) {
      await safeAnswerCb(ctx, 'Bonus already claimed');
      await ctx.reply(
        `✅ The $1 referral bonus for this wallet (${walletAddress}) has already been claimed.\n\n` +
        `No further reclaim is needed.`,
        KB.afterConnect,
      );
      return;
    }

    if (!bonusCheck.canReclaim) {
      await safeAnswerCb(ctx, 'No unclaimed bonus found');
      await ctx.reply(
        `ℹ️ No unclaimed $1 referral bonus is currently available to reclaim for this wallet (${walletAddress}).`,
        KB.afterConnect,
      );
      return;
    }

    target = setPendingBonusReclaimTarget(userId, {
      walletAddress,
      agentId: resolvedAgentId,
      keepSessionConnected: true,
    });
  }

  // Synchronously acquire per-user AND per-wallet locks BEFORE any async sendMessage (prevents double-tap races)
  const reserved = reserveBonusReclaimLock(userId, target.walletAddress);
  if (!reserved.ok) {
    await safeAnswerCb(ctx, 'Reclaim already in progress');
    if (reserved.reason === 'wallet_locked') {
      await ctx.reply(
        '⏳ A $1 bonus reclaim is already in progress for this wallet. Please wait a moment.',
        isSessionConnected(userId) ? KB.afterConnect : KB.start,
      );
    } else if (reserved.reason === 'user_locked') {
      await ctx.reply(
        '⏳ A job or $1 bonus reclaim is already running for your account. Please wait or tap Cancel.',
        KB.cancelOnly,
      );
    } else {
      clearPendingBonusReclaimTarget(userId);
      await ctx.reply('❌ Invalid wallet address for bonus reclaim. Please reconnect your wallet.', KB.start);
    }
    return;
  }

  let chatId: number;
  let messageId: number;

  try {
    await safeAnswerCb(ctx, 'Starting $1 bonus reclaim…');
    const initialMsg = await ctx.reply(
      `🎁 Starting $1 Referral Bonus Reclaim (up to ${CLAIM_MAX_ATTEMPTS} attempts)…\n` +
      `💳 Wallet: ${reserved.walletAddress}\n` +
      (target.agentId ? `🤖 Agent ID: ${target.agentId}\n` : '') +
      `\nChecking live reward status…`,
      KB.cancelOnly,
    );
    chatId = initialMsg.chat.id;
    messageId = initialMsg.message_id;
  } catch (setupErr) {
    releaseReservedReclaimLock(userId, reserved.walletAddress);
    logger.error({ err: setupErr, userId }, 'handleReclaimBonus failed before starting runBonusReclaim');
    return;
  }

  const onStatus = async (text: string): Promise<void> => {
    try {
      await ctx.telegram.editMessageText(chatId, messageId, undefined, truncateForTelegram(text));
    } catch { /* message deleted or unchanged — ignore */ }
  };

  const targetWallet = reserved.walletAddress;
  const targetAgentId = target.agentId;
  const keepSessionConnected = target.keepSessionConnected;

  // Run asynchronously so the bot stays responsive to Cancel and all other users
  runBonusReclaim({
    userId,
    walletAddress: targetWallet,
    agentId: targetAgentId,
    onStatus,
    lockAlreadyReserved: true,
  })
    .then(async (res) => {
      const stillConnected = isSessionConnected(userId);

      if (res.ok) {
        clearPendingBonusReclaimTarget(userId);
        invalidateUserStartCache(userId);

        const doneKeyboard = stillConnected ? KB.afterConnect : KB.start;
        const hasRealTxHash = FULL_TX_HASH_RE.test(res.txHash);

        const successLines = res.alreadyClaimed
          ? [
              `✅ $1 Referral Bonus Already Claimed`,
              ``,
              `💳 Wallet: ${res.walletAddress}`,
              ...(res.agentId ? [`🤖 Agent ID: ${res.agentId}`] : []),
              `💵 Paid Amount: ${res.paidUsdt} USDT`,
              ...(hasRealTxHash ? [`🔗 TX Hash: ${res.txHash}`] : []),
              ``,
              `This wallet has already received its $1 referral bonus. No further reclaim is needed.`,
            ]
          : [
              `✅ $1 Referral Bonus Reclaimed Successfully!`,
              ``,
              `💳 Wallet: ${res.walletAddress}`,
              ...(res.agentId ? [`🤖 Agent ID: ${res.agentId}`] : []),
              `💵 Bonus Claimed: +${res.paidUsdt} USDT (BEP-20)`,
              `🔁 Attempts: ${res.attempts}/${res.maxAttempts}`,
              `🔗 TX Hash: ${res.txHash}`,
              ``,
              `The $1 referral bonus has been confirmed on BSC and credited directly to your wallet.`,
            ];

        await safeReplaceAndSend(
          ctx,
          chatId,
          messageId,
          successLines.join('\n'),
          doneKeyboard.reply_markup,
        );
        return;
      }

      if (res.cancelled) {
        const cancelKeyboard = stillConnected ? KB.afterConnect : KB.start;
        await safeReplaceAndSend(
          ctx,
          chatId,
          messageId,
          `⚠️ $1 Referral Bonus Reclaim Cancelled\n\n` +
          `💳 Wallet: ${res.walletAddress}\n` +
          `🔁 Attempts: ${res.attempts}/${res.maxAttempts}\n` +
          `Reason: ${res.reason}`,
          cancelKeyboard.reply_markup,
        );
        return;
      }

      // Failed cleanly after up to 50 attempts — preserve target with fresh TTL & show Retry option
      setPendingBonusReclaimTarget(userId, {
        walletAddress: targetWallet,
        agentId: targetAgentId,
        keepSessionConnected: keepSessionConnected || stillConnected,
      });

      const failLines = [
        `❌ $1 Referral Bonus Reclaim Failed`,
        ``,
        `💳 Wallet: ${res.walletAddress}`,
        ...(res.agentId ? [`🤖 Agent ID: ${res.agentId}`] : []),
        `🔁 Attempts: ${res.attempts}/${res.maxAttempts}`,
        `⚠️ Reason: ${res.reason}`,
        ``,
        `The $1 referral bonus could not be confirmed within ${res.maxAttempts} attempts.`,
        `Tap "${BTN.RETRY_RECLAIM_BONUS}" below to try again safely, or connect a different wallet.`,
      ];

      await safeReplaceAndSend(
        ctx,
        chatId,
        messageId,
        failLines.join('\n'),
        KB.reclaimRetry(stillConnected).reply_markup,
      );
    })
    .catch(async (err: Error) => {
      logger.error({ err: err?.message ?? String(err), userId, targetWallet }, 'Unexpected error in handleReclaimBonus');
      const stillConnected = isSessionConnected(userId);
      setPendingBonusReclaimTarget(userId, {
        walletAddress: targetWallet,
        agentId: targetAgentId,
        keepSessionConnected: keepSessionConnected || stillConnected,
      });
      await safeReplaceAndSend(
        ctx,
        chatId,
        messageId,
        `❌ $1 Referral Bonus Reclaim Failed\n\n` +
        `Unexpected error: ${err?.message ?? String(err)}\n\n` +
        `Tap "${BTN.RETRY_RECLAIM_BONUS}" below to try again safely.`,
        KB.reclaimRetry(stillConnected).reply_markup,
      );
    });
}
