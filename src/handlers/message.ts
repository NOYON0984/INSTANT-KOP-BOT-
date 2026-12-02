// src/handlers/message.ts
// Bottom Reply Keyboard button router + free-text NL routing through Gemini intent classifier.

import { Context } from 'telegraf';
import { routeIntent } from '../gemini.js';
import { handleHome } from './start.js';
import { handleConnectWallet, handleSwitchWallet } from './wallet.js';
import {
  handleCompleteProcess,
  handleConfirmExecuteCycle,
  handleCancelPreview,
  handleChooseBep20Payout,
  handleChooseAgentWalletPayout,
  handleClaimReward,
  handlePayoutWalletInput,
  handleReclaimBonus,
} from './execute.js';
import { handleMyJobs } from './jobs.js';
import { handleCancel } from './cancel.js';
import {
  handleAdminOverview,
  handleAdminMintInfo,
  handleAdminCompleted,
  handleAdminIncomplete,
  handleAdminUsers,
  handleAdminConnectWallet,
  handleAdminDisconnectWallet,
  handleAdminAdjustWithdraw,
  handleAdminBotStop,
  handleAdminResume,
  handleAdminAnnouncement,
  handleAdminSlots,
  handleAdminSlotsSetPrompt,
  handleAdminSlotsAddPrompt,
  handleAdminWithdrawAmountInput,
  handleAdminAnnouncementInput,
  handleAdminSlotInput,
  clearAdminWithdrawPrompt,
  clearAdminAnnouncementPrompt,
  clearAdminSlotPrompt,
} from './admin.js';
import { isSessionConnected } from '../wallet.js';
import { BTN, KB, isClaimRewardButtonText } from '../keyboards.js';
import { isAdminId } from '../config.js';

const ADMIN_RESTRICTED_BTNS = new Set<string>([
  BTN.ADMIN_ANNOUNCEMENT,
  BTN.ADMIN_SLOTS,
  BTN.ADMIN_SLOTS_SET,
  BTN.ADMIN_SLOTS_ADD,
]);

export async function handleMessage(ctx: Context): Promise<void> {
  const text = (ctx.message as { text?: string })?.text;
  if (!text) return;

  // Skip slash commands — they have dedicated handlers
  if (text.startsWith('/')) return;

  const trimmed = text.trim();
  const userId  = ctx.from?.id;

  // 1. Global Home / Main Menu button works from every function/screen/state
  if (trimmed === BTN.HOME) {
    return handleHome(ctx);
  }

  // 2. Strict Admin Role Isolation & Admin Bottom Keyboard Routing
  if (isAdminId(userId)) {
    const clearPrompts = () => {
      if (userId) {
        clearAdminWithdrawPrompt(userId);
        clearAdminAnnouncementPrompt(userId);
        clearAdminSlotPrompt(userId);
      }
    };

    switch (trimmed) {
      case BTN.ADMIN_OVERVIEW:
      case BTN.ADMIN_REFRESH:
        clearPrompts();
        return handleAdminOverview(ctx);
      case BTN.ADMIN_MINT_INFO:
        clearPrompts();
        return handleAdminMintInfo(ctx);
      case BTN.ADMIN_COMPLETED:
        clearPrompts();
        return handleAdminCompleted(ctx);
      case BTN.ADMIN_INCOMPLETE:
        clearPrompts();
        return handleAdminIncomplete(ctx);
      case BTN.ADMIN_USERS:
        clearPrompts();
        return handleAdminUsers(ctx);
      case BTN.ADMIN_ANNOUNCEMENT:
        if (userId) {
          clearAdminWithdrawPrompt(userId);
          clearAdminSlotPrompt(userId);
        }
        return handleAdminAnnouncement(ctx);
      case BTN.ADMIN_SLOTS:
        clearPrompts();
        return handleAdminSlots(ctx);
      case BTN.ADMIN_SLOTS_SET:
        return handleAdminSlotsSetPrompt(ctx);
      case BTN.ADMIN_SLOTS_ADD:
        return handleAdminSlotsAddPrompt(ctx);
      case BTN.ADMIN_CONNECT_WALLET:
        clearPrompts();
        return handleAdminConnectWallet(ctx);
      case BTN.ADMIN_DISCONNECT_WALLET:
        clearPrompts();
        return handleAdminDisconnectWallet(ctx);
      case BTN.ADMIN_ADJUST_WITHDRAW:
        if (userId) {
          clearAdminAnnouncementPrompt(userId);
          clearAdminSlotPrompt(userId);
        }
        return handleAdminAdjustWithdraw(ctx);
      case BTN.ADMIN_BOT_STOP:
        clearPrompts();
        return handleAdminBotStop(ctx);
      case BTN.ADMIN_RESUME:
        clearPrompts();
        return handleAdminResume(ctx);
      default:
        break;
    }

    // Admin interactive Slot System input (also handles Cancel button / "cancel")
    if (await handleAdminSlotInput(ctx, text)) return;

    // Admin interactive Announcement broadcast input (also handles Cancel button / "cancel")
    if (await handleAdminAnnouncementInput(ctx, text)) return;

    // Admin interactive Adjust Withdraw Amount input (also handles Cancel button / "cancel")
    if (await handleAdminWithdrawAmountInput(ctx, text)) return;

    await ctx.reply(
      '🛡️ Admin accounts are isolated to Admin Dashboard controls. Use the menu buttons below or /admin.',
      KB.startForAdmin,
    );
    return;
  }

  // Strictly block non-admin attempts to trigger admin-only controls (Announcement / Slot System)
  if (ADMIN_RESTRICTED_BTNS.has(trimmed)) {
    const connected = userId ? isSessionConnected(userId) : false;
    await ctx.reply(
      '⛔ Unauthorized. This option is restricted to bot administrators.',
      connected ? KB.startConnected : KB.start,
    );
    return;
  }

  // 3. Normal User Bottom Reply Keyboard Routing (matched BEFORE payout prompt & Gemini)
  if (isClaimRewardButtonText(trimmed)) {
    return handleClaimReward(ctx);
  }

  switch (trimmed) {
    case BTN.CONNECT_WALLET:
      return handleConnectWallet(ctx);
    case BTN.SWITCH_WALLET:
      return handleSwitchWallet(ctx);
    case BTN.COMPLETE_PROCESS:
      return handleCompleteProcess(ctx);
    case BTN.CONFIRM_EXECUTE:
      return handleConfirmExecuteCycle(ctx);
    case BTN.CANCEL_PREVIEW:
      return handleCancelPreview(ctx);
    case BTN.PAYOUT_BEP20:
      return handleChooseBep20Payout(ctx);
    case BTN.PAYOUT_AGENT_WALLET:
      return handleChooseAgentWalletPayout(ctx);
    case BTN.RECLAIM_BONUS:
    case BTN.RETRY_RECLAIM_BONUS:
      return handleReclaimBonus(ctx);
    case BTN.MY_JOBS:
      return handleMyJobs(ctx);
    case BTN.CANCEL:
    case BTN.CANCEL_JOB:
      return handleCancel(ctx);
    default:
      break;
  }

  // 4. Capture pasted BEP-20 payment wallet address (or prompt payment choice) before Gemini routing
  if (await handlePayoutWalletInput(ctx, text)) return;

  // 5. Free-text natural-language intent routing via Gemini
  const result = await routeIntent(text);

  switch (result.intent) {
    case 'connect_wallet':
      return handleConnectWallet(ctx);
    case 'complete_process':
      return handleCompleteProcess(ctx);
    case 'my_jobs':
      return handleMyJobs(ctx);
    case 'cancel':
      return handleCancel(ctx);
    case 'general_reply':
    default: {
      // Always send AI-generated text as plain text to avoid MarkdownV2 400 errors.
      const connected = userId ? isSessionConnected(userId) : false;
      await ctx.reply(
        result.reply ?? 'How can I help you? Use the menu buttons below.',
        connected ? KB.startConnected : KB.start,
      );
    }
  }
}
