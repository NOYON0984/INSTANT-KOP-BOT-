// src/handlers/wallet.ts — /connect flow with live QR, background verification,
// and immediate JAGER contract eligibility & 1-time-per-ID/wallet checks.

import { Context } from 'telegraf';
import {
  bawAvailable,
  generatePairingUri,
  verifyAndBindSession,
  syncAgentId,
} from '../wallet.js';
import {
  ADDR,
  checkWalletFreshness,
  checkInviteRewardsWithRetry,
  evaluateBonusReclaimEligibility,
  BonusReclaimEligibility,
  JAGER_ALREADY_COMPLETED_MESSAGE,
} from '../bsc.js';
import { generateQrBuffer } from '../qr.js';
import {
  safeUpdateUser,
  hasCompletedCycleForAgent,
  hasClaimedStepEBonusForWallet,
  getWithdrawAmountUsdt,
} from '../db.js';
import {
  isUserLocked,
  isReclaimRunning,
  setPendingBonusReclaimTarget,
  clearPendingBonusReclaimTarget,
} from '../executor.js';
import { hasPendingPayoutOrClaim } from './execute.js';
import { isAdminId } from '../config.js';
import { BTN, KB } from '../keyboards.js';
import { logger } from '../logger.js';
import { invalidateUserStartCache } from '../startCache.js';
import { safeAnswerCb, disconnectAndResetUserWallet } from './utils.js';

const ADMIN_USER_MODE_BLOCKED_MSG =
  '🛡️ Admin Role Isolation: Admin accounts cannot use regular user wallet pairing or task execution.\n\n' +
  'Use /admin → "💼 Connect Admin Wallet" (/admin_wallet) to manage the Admin Auto-Payment Treasury Wallet.';

function buildBonusReclaimNotice(bonus: BonusReclaimEligibility): string {
  if (!bonus.canReclaim) return '';
  const pendingDetail =
    bonus.pendingUsdt > 0
      ? ` (${bonus.pendingUsdt.toFixed(2)} USDT ready to claim)`
      : bonus.rewardsPaused
        ? ' (bonus payouts are temporarily paused — you can try again below)'
        : '';
  return (
    `\n\n🎁 $1 Referral Bonus Status: Not claimed yet${pendingDetail}.\n` +
    `Tap "${BTN.RECLAIM_BONUS}" below to claim your $1 referral bonus (up to 50 automatic attempts).`
  );
}

/**
 * Authoritative on-connect eligibility check scoped strictly to the current
 * JAGER Mint Contract (`0x3643A907f875fA9B740e1C0747E91b5aA5222aB8`):
 *   1. Checks PostgreSQL for a COMPLETED JAGER execution on this `.ai` ID / wallet
 *      (ignores legacy SPACE ID / BNB rows) → blocks with clear 1-time-per-ID limit message.
 *   2. Checks on-chain `JagentMintV2` (`registrar`, `mintedCount`, `quotaOf`, `paidOnce`, `paused`)
 *      + live `jager.live/api/agent/status` → immediately blocks ineligible wallets
 *      (`NO_AGENT_ID`, `ALREADY_MINTED`, `INSUFFICIENT_QUOTA`, `MINT_PAUSED`, `CHECK_UNAVAILABLE`)
 *      with a clear "Wallet Not Eligible" notification so users cannot enter a broken cycle.
 *   3. Concurrently checks whether the $1 referral bonus (Step E / invite-rewards) has
 *      already been claimed on this wallet so eligible users with an unclaimed $1 bonus
 *      are offered the "Reclaim Your $1 Bonus" button without altering existing warnings.
 */
async function checkConnectedWalletStatus(
  userId: number,
  walletAddress: string,
  agentIdName?: string,
): Promise<
  | {
      blocked: true;
      message: string;
      keyboard: typeof KB.start;
      keepSession?: boolean;
      resolvedAgentId?: string;
      bonusEligibility: BonusReclaimEligibility;
    }
  | {
      blocked: false;
      resolvedAgentId?: string;
      freshnessNote: string;
      bonusEligibility: BonusReclaimEligibility;
    }
> {
  const [localCompleted, freshness, inviteRewards, dbStepEClaim] = await Promise.all([
    hasCompletedCycleForAgent({
      mintContract: ADDR.MINT_CONTRACT,
      agentIdName: agentIdName ?? null,
      walletAddress,
    }),
    checkWalletFreshness(walletAddress),
    checkInviteRewardsWithRetry(walletAddress),
    hasClaimedStepEBonusForWallet({
      walletAddress,
      agentIdName: agentIdName ?? null,
    }),
  ]);

  const resolvedAgentId = freshness.agentId || agentIdName || undefined;
  if (resolvedAgentId && resolvedAgentId !== agentIdName) {
    await syncAgentId(userId, resolvedAgentId);
  }

  let isLocallyCompleted = localCompleted.completed;
  let matchedBy = localCompleted.matchedBy;
  let isDbBonusClaimed = dbStepEClaim.claimed;

  // Re-check DB locks using the on-chain resolved .ai Agent ID if not known before
  if (resolvedAgentId && resolvedAgentId !== agentIdName) {
    const [resolvedCompleted, resolvedBonusClaim] = await Promise.all([
      !isLocallyCompleted
        ? hasCompletedCycleForAgent({
            mintContract: ADDR.MINT_CONTRACT,
            agentIdName: resolvedAgentId,
            walletAddress,
          })
        : Promise.resolve({ completed: true, matchedBy }),
      !isDbBonusClaimed
        ? hasClaimedStepEBonusForWallet({
            walletAddress,
            agentIdName: resolvedAgentId,
          })
        : Promise.resolve({ claimed: true }),
    ]);

    if (resolvedCompleted.completed) {
      isLocallyCompleted = true;
      matchedBy = resolvedCompleted.matchedBy;
    }
    if (resolvedBonusClaim.claimed) {
      isDbBonusClaimed = true;
    }
  }

  const bonusEligibility = evaluateBonusReclaimEligibility({
    inviteRewards,
    freshness,
    localCompleted: isLocallyCompleted,
    dbBonusClaimed: isDbBonusClaimed,
  });

  logger.info(
    {
      userId,
      walletAddress,
      resolvedAgentId: resolvedAgentId ?? null,
      localCompleted: isLocallyCompleted,
      freshnessCode: freshness.reasonCode,
      bonusCanReclaim: bonusEligibility.canReclaim,
      bonusAlreadyClaimed: bonusEligibility.alreadyClaimed,
      bonusPendingUsdt: bonusEligibility.pendingUsdt,
      bonusPaidUsdt: bonusEligibility.paidUsdt,
    },
    'Evaluated wallet connect eligibility & $1 bonus reclaim status',
  );

  if (isLocallyCompleted) {
    logger.info(
      { userId, walletAddress, agentIdName: resolvedAgentId, matchedBy },
      'Wallet connect blocked: Agent ID / Wallet already completed JAGER full cycle (1-time limit)',
    );
    return {
      blocked: true,
      message: JAGER_ALREADY_COMPLETED_MESSAGE,
      keyboard: KB.start,
      resolvedAgentId,
      bonusEligibility,
    };
  }

  if (!freshness.fresh) {
    logger.info(
      {
        userId,
        walletAddress,
        mintContract: ADDR.MINT_CONTRACT,
        agentIdName: resolvedAgentId ?? null,
        reasonCode: freshness.reasonCode,
        minted: freshness.minted.toString(),
        remaining: freshness.remaining.toString(),
      },
      'Wallet connect blocked: wallet is not eligible on JAGER contract',
    );
    return {
      blocked: true,
      message: freshness.userMessage ?? `⛔ Wallet Not Eligible\n\n${freshness.reason ?? 'Wallet does not meet eligibility requirements.'}`,
      keyboard: KB.start,
      keepSession: freshness.reasonCode === 'MINT_PAUSED' || freshness.reasonCode === 'CHECK_UNAVAILABLE',
      resolvedAgentId,
      bonusEligibility,
    };
  }

  return {
    blocked: false,
    resolvedAgentId,
    freshnessNote: `Eligible ✅ (minted: ${freshness.minted.toString()}, remaining: ${freshness.remaining.toString()} | Limit: 1 cycle per ID/wallet)`,
    bonusEligibility,
  };
}

export async function handleConnectWallet(ctx: Context): Promise<void> {
  const userId = ctx.from?.id;
  if (!userId) return;

  if (isAdminId(userId)) {
    await safeAnswerCb(ctx, 'Admin accounts use Admin Dashboard');
    await ctx.reply(ADMIN_USER_MODE_BLOCKED_MSG, KB.adminMenu);
    return;
  }

  if (isUserLocked(userId) || isReclaimRunning(userId)) {
    await safeAnswerCb(ctx, 'Job currently running');
    await ctx.reply(
      isReclaimRunning(userId)
        ? '⏳ A $1 bonus reclaim is currently running. Please wait for it to finish or tap Cancel first.'
        : '⏳ A job is already running. Please wait for it to finish or tap Cancel first.',
      KB.cancelOnly,
    );
    return;
  }

  const pendingStage = await hasPendingPayoutOrClaim(userId);
  if (pendingStage) {
    if (pendingStage === 'awaiting_claim') {
      const amt = getWithdrawAmountUsdt();
      await safeAnswerCb(ctx, 'Please claim your reward first');
      await ctx.reply(
        `🎁 Before connecting a new wallet, please claim your reward (${amt} USDT) for your completed cycle.`,
        KB.claimReward(amt),
      );
      return;
    }
    if (pendingStage === 'awaiting_bep20_address') {
      await safeAnswerCb(ctx, 'Please enter your BEP-20 USDT address');
      await ctx.reply(
        '💳 Before connecting a new wallet, please enter your valid BEP-20 USDT address (0x...) or tap "Get Payment in Agent wallet" below.',
        KB.payoutBep20Input,
      );
      return;
    }
    await safeAnswerCb(ctx, 'Please choose a payment option first');
    await ctx.reply(
      '💳 Before connecting a new wallet, please choose how you want to receive payment for your completed cycle using one of the two buttons below.',
      KB.payoutChoice,
    );
    return;
  }

  await safeAnswerCb(ctx, 'Starting pairing…');

  if (!bawAvailable()) {
    await ctx.reply(
      '❌ Binance Agentic Wallet CLI (@binance/agentic-wallet) is not installed on this server.\n\n' +
      'Ask the bot operator to run "npm ci" and restart the service.',
      KB.start,
    );
    return;
  }

  try {
    clearPendingBonusReclaimTarget(userId);
    const session = await generatePairingUri(userId);

    if (!session) {
      await ctx.reply(
        '❌ Failed to start Binance Wallet pairing.\n\n' +
        'The @binance/agentic-wallet CLI could not create a pairing session.\n' +
        'Check server logs and ensure the deployment has outbound internet access.',
        KB.start,
      );
      return;
    }

    // Handle already-connected case — run immediate JAGER eligibility, 1-time limit & $1 bonus check
    if (session.walletAddress) {
      const status = await checkConnectedWalletStatus(userId, session.walletAddress, session.agentIdName);
      const displayAgent = status.resolvedAgentId ?? session.agentIdName;
      const bonusNotice = buildBonusReclaimNotice(status.bonusEligibility);

      if (status.blocked) {
        if (status.keepSession) {
          if (status.bonusEligibility.canReclaim) {
            setPendingBonusReclaimTarget(userId, {
              walletAddress: session.walletAddress,
              agentId: displayAgent,
              keepSessionConnected: true,
            });
          } else {
            clearPendingBonusReclaimTarget(userId);
          }
          await ctx.reply(
            `${status.message}${bonusNotice}`,
            status.bonusEligibility.canReclaim ? KB.afterConnectWithReclaim : KB.afterConnect,
          );
          return;
        }
        // Automatically sign out the completed/ineligible wallet concurrently so the user can immediately
        // pair a different eligible .ai Agent ID / wallet on their next tap.
        await disconnectAndResetUserWallet(userId);
        if (status.bonusEligibility.canReclaim) {
          setPendingBonusReclaimTarget(userId, {
            walletAddress: session.walletAddress,
            agentId: displayAgent,
            keepSessionConnected: false,
          });
        } else {
          clearPendingBonusReclaimTarget(userId);
        }
        await ctx.reply(
          `${status.message}\n\n` +
          `🔄 This wallet has been signed out automatically. Tap "🔗 Connect Your Binance Wallet" to connect a different eligible .ai wallet.` +
          bonusNotice,
          status.bonusEligibility.canReclaim ? KB.startWithReclaim : status.keyboard,
        );
        return;
      }

      if (status.bonusEligibility.canReclaim) {
        setPendingBonusReclaimTarget(userId, {
          walletAddress: session.walletAddress,
          agentId: displayAgent,
          keepSessionConnected: true,
        });
      } else {
        clearPendingBonusReclaimTarget(userId);
      }

      await ctx.reply(
        `✅ Already connected!\n\n` +
        `Address: ${session.walletAddress}\n` +
        (displayAgent ? `Agent ID: ${displayAgent}\n` : '') +
        `${status.freshnessNote}\n\n` +
        `Tap Complete All Process to run silent preflight checks and review the single combined 5-step preview.` +
        bonusNotice,
        status.bonusEligibility.canReclaim ? KB.afterConnectWithReclaim : KB.afterConnect,
      );
      return;
    }

    await safeUpdateUser(userId, { session_link: session.urlForWeb, current_step: 'connecting' });

    const expiresMin = Math.max(1, Math.round((session.expireAt - Date.now()) / 60000));

    // Generate QR image immediately
    const qrCaption = `🔗 Open in Binance app:\n${session.urlForWeb}`;
    try {
      const qrBuf = await generateQrBuffer(session.urlForWeb);
      await ctx.replyWithPhoto(
        { source: qrBuf, filename: 'connect.png' },
        {
          caption:
            `📱 Scan with your Binance app to connect.\n\n` +
            (session.pairingCode ? `Pairing code: ${session.pairingCode}\n` : '') +
            `Expires in: ${expiresMin} min\n\n` +
            `Or open: ${session.urlForWeb}\n\n` +
            `✅ This message will update automatically when connected.`,
          ...KB.connecting,
        },
      );
    } catch {
      await ctx.reply(qrCaption, KB.connecting);
    }

    // Background verification — immediately checks JAGER eligibility & $1 bonus status upon binding
    verifyAndBindSession(
      userId,
      session.qrCodeId,
      async (connected) => {
        try {
          if (!connected.walletAddress) {
            await ctx.reply('❌ Connected but wallet address could not be read. Tap Connect Wallet to try again.', KB.start);
            return;
          }

          const status = await checkConnectedWalletStatus(
            userId,
            connected.walletAddress,
            connected.agentIdName,
          );
          const displayAgent = status.resolvedAgentId ?? connected.agentIdName;
          const bonusNotice = buildBonusReclaimNotice(status.bonusEligibility);

          if (status.blocked) {
            if (status.keepSession) {
              if (status.bonusEligibility.canReclaim) {
                setPendingBonusReclaimTarget(userId, {
                  walletAddress: connected.walletAddress,
                  agentId: displayAgent,
                  keepSessionConnected: true,
                });
              } else {
                clearPendingBonusReclaimTarget(userId);
              }
              await ctx.reply(
                `${status.message}${bonusNotice}`,
                status.bonusEligibility.canReclaim ? KB.afterConnectWithReclaim : KB.afterConnect,
              );
              return;
            }
            // Automatically clear blocked/already-completed wallet concurrently so user can pair a fresh .ai wallet right away
            await disconnectAndResetUserWallet(userId);
            if (status.bonusEligibility.canReclaim) {
              setPendingBonusReclaimTarget(userId, {
                walletAddress: connected.walletAddress,
                agentId: displayAgent,
                keepSessionConnected: false,
              });
            } else {
              clearPendingBonusReclaimTarget(userId);
            }
            await ctx.reply(
              `${status.message}\n\n` +
              `🔄 This wallet has been signed out automatically. Tap "🔗 Connect Your Binance Wallet" to connect a different eligible .ai wallet.` +
              bonusNotice,
              status.bonusEligibility.canReclaim ? KB.startWithReclaim : status.keyboard,
            );
            return;
          }

          invalidateUserStartCache(userId);
          if (status.bonusEligibility.canReclaim) {
            setPendingBonusReclaimTarget(userId, {
              walletAddress: connected.walletAddress,
              agentId: displayAgent,
              keepSessionConnected: true,
            });
          } else {
            clearPendingBonusReclaimTarget(userId);
          }

          await ctx.reply(
            `✅ Wallet connected!\n\n` +
            `Address: ${connected.walletAddress}\n` +
            (displayAgent ? `Agent ID: ${displayAgent}\n` : '') +
            `${status.freshnessNote}\n\n` +
            `Tap Complete All Process to run silent preflight checks and view the one-confirm 5-step preview.` +
            bonusNotice,
            status.bonusEligibility.canReclaim ? KB.afterConnectWithReclaim : KB.afterConnect,
          );
        } catch (e) { logger.warn({ e, userId }, 'Could not send connected message'); }
      },
      async (reason) => {
        try {
          await ctx.reply(`❌ Pairing failed:\n${reason}\n\nTap Connect Wallet to try again.`, KB.start);
        } catch (e) { logger.warn({ e, userId }, 'Could not send failed message'); }
      },
    );
  } catch (err) {
    logger.error({ err, userId }, 'handleConnectWallet error');
    await ctx.reply('❌ Failed to start pairing. Please try again.', KB.start);
  }
}

/**
 * Cleanly disconnects the current wallet binding (without touching historical completions)
 * and immediately opens a fresh pairing QR so the same Telegram user can run another
 * distinct `.ai` Agent ID / Binance wallet.
 */
export async function handleSwitchWallet(ctx: Context): Promise<void> {
  const userId = ctx.from?.id;
  if (!userId) return;

  if (isAdminId(userId)) {
    await safeAnswerCb(ctx, 'Admin accounts use Admin Dashboard');
    await ctx.reply(ADMIN_USER_MODE_BLOCKED_MSG, KB.adminMenu);
    return;
  }

  if (isUserLocked(userId) || isReclaimRunning(userId)) {
    await safeAnswerCb(ctx, 'Job currently running');
    await ctx.reply(
      isReclaimRunning(userId)
        ? '⏳ A $1 bonus reclaim is currently running. Please wait for it to finish or tap Cancel first.'
        : '⏳ A job is currently running. Please wait for it to finish or tap Cancel first.',
      KB.cancelOnly,
    );
    return;
  }

  const pendingStage = await hasPendingPayoutOrClaim(userId);
  if (pendingStage) {
    if (pendingStage === 'awaiting_claim') {
      const amt = getWithdrawAmountUsdt();
      await safeAnswerCb(ctx, 'Please claim your reward first');
      await ctx.reply(
        `🎁 Before connecting a new wallet, please claim your reward (${amt} USDT) for your completed cycle.`,
        KB.claimReward(amt),
      );
      return;
    }
    if (pendingStage === 'awaiting_bep20_address') {
      await safeAnswerCb(ctx, 'Please enter your BEP-20 USDT address');
      await ctx.reply(
        '💳 Before connecting a new wallet, please enter your valid BEP-20 USDT address (0x...) or tap "Get Payment in Agent wallet" below.',
        KB.payoutBep20Input,
      );
      return;
    }
    await safeAnswerCb(ctx, 'Please choose a payment option first');
    await ctx.reply(
      '💳 Before connecting a new wallet, please choose how you want to receive payment for your completed cycle using one of the two buttons below.',
      KB.payoutChoice,
    );
    return;
  }

  await safeAnswerCb(ctx, 'Switching to a new wallet…');

  clearPendingBonusReclaimTarget(userId);
  await disconnectAndResetUserWallet(userId);

  await handleConnectWallet(ctx);
}
