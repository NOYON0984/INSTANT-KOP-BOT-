// src/handlers/cancel.ts
// "Cancel" callback handler — resets user state safely.

import { Context } from 'telegraf';
import { cancelUser } from '../db.js';
import { clearSession } from '../wallet.js';
import {
  isUserLocked,
  isReclaimRunning,
  requestCancelExecution,
  requestCancelReclaim,
  clearPendingPreview,
  clearPendingBonusReclaimTarget,
} from '../executor.js';
import { promptPendingPayoutChoice } from './execute.js';
import { isAdminId } from '../config.js';
import { KB } from '../keyboards.js';
import { logger } from '../logger.js';
import { invalidateUserStartCache } from '../startCache.js';
import { safeAnswerCb } from './utils.js';

export async function handleCancel(ctx: Context): Promise<void> {
  const userId = ctx.from?.id;
  if (!userId) return;

  if (isAdminId(userId)) {
    await safeAnswerCb(ctx, 'Admin Dashboard active');
    await ctx.reply('🛡️ Admin accounts use Admin Dashboard controls (/admin).', KB.adminMenu);
    return;
  }

  const wasRunning        = isUserLocked(userId);
  const wasReclaimRunning = isReclaimRunning(userId);
  if (!wasRunning && !wasReclaimRunning && (await promptPendingPayoutChoice(ctx, userId, { resetToChoice: true }))) {
    await safeAnswerCb(ctx, 'Please choose a payment option');
    return;
  }

  await safeAnswerCb(ctx, 'Cancelling…');

  clearPendingPreview(userId);
  clearPendingBonusReclaimTarget(userId);
  if (wasRunning) {
    requestCancelExecution(userId);
  }
  if (wasReclaimRunning) {
    requestCancelReclaim(userId);
  }

  await Promise.all([
    cancelUser(userId).catch((err) => {
      logger.error({ err, userId }, 'handleCancel: DB cancel failed (continuing session cleanup)');
    }),
    clearSession(userId).catch((err) => {
      logger.error({ err, userId }, 'handleCancel: clearSession failed');
    }),
  ]);
  invalidateUserStartCache(userId);

  const msg = wasRunning
    ? '⚠️ Cancellation requested. The running job will stop at the next safe checkpoint.\n\n' +
      'Note: If a transaction was already broadcast, it cannot be recalled.'
    : wasReclaimRunning
      ? '⚠️ Cancellation requested. The $1 bonus reclaim will stop at the next safe checkpoint.\n\n' +
        'Note: If a claim transaction was already broadcast, it cannot be recalled.'
      : '✅ Session cancelled and reset. Use /start to begin again.';

  await ctx.reply(msg, KB.start);
}
