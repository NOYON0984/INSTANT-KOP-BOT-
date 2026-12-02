// src/keyboards.ts
// Telegram bottom Reply / Menu Keyboard definitions — one place for all button labels & layouts.
// Uses context-specific persistent Reply Keyboards (`Markup.keyboard(...).resize().persistent()`)
// with a consistent Home / Main Menu button (`🏠 Main Menu`) on every screen/state.

import { Markup } from 'telegraf';

// ─── Canonical Button Labels (kept in sync with handlers & text routing) ─────

export const BTN = {
  // Global Home / Main Menu button (present on every screen/state)
  HOME: '🏠 Main Menu',

  // Normal User buttons
  CONNECT_WALLET:      '🔗 Connect Your Binance Wallet',
  SWITCH_WALLET:       '🔄 Connect New Wallet (Next .ai ID)',
  COMPLETE_PROCESS:    '🚀 Complete All Process',
  CONFIRM_EXECUTE:     '✅ Confirm & Execute Full Cycle',
  CANCEL_PREVIEW:      '❌ Cancel Preview',
  PAYOUT_BEP20:        'Get Payment in Bep20 USDT address',
  PAYOUT_AGENT_WALLET: 'Get Payment in Agent wallet',
  RECLAIM_BONUS:       'Reclaim Your $1 Bonus',
  RETRY_RECLAIM_BONUS: '🔄 Retry',
  CLAIM_REWARD_PREFIX: '🎁 Claim Your Reward',
  MY_JOBS:             '📊 My Status & Jobs',
  CANCEL:              '❌ Cancel',
  CANCEL_JOB:          '❌ Cancel Job',

  // Admin-only buttons
  ADMIN_OVERVIEW:          '🛡️ Admin Dashboard',
  ADMIN_MINT_INFO:         'ℹ️ Mint Info',
  ADMIN_COMPLETED:         '🏆 Completed Agent IDs',
  ADMIN_INCOMPLETE:        '⚠️ Incomplete / Connected',
  ADMIN_USERS:             '👥 All Users',
  ADMIN_ANNOUNCEMENT:      '📢 Announcement',
  ADMIN_SLOTS:             '🎟️ Slot System',
  ADMIN_SLOTS_SET:         '✏️ Set Slots',
  ADMIN_SLOTS_ADD:         '➕ Add Slots',
  ADMIN_CONNECT_WALLET:    '💼 Connect Admin Wallet',
  ADMIN_DISCONNECT_WALLET: '🔌 Disconnect Admin Wallet',
  ADMIN_ADJUST_WITHDRAW:   '💵 Adjust Withdraw Amount',
  ADMIN_BOT_STOP:          '⏸️ Stop Bot (Users)',
  ADMIN_RESUME:            '✅ Resume / Start Bot',
  ADMIN_REFRESH:           '🔄 Refresh Overview',
} as const;

/** Formats the dynamic "Claim Your Reward" bottom button label. */
export function claimRewardButtonLabel(amountUsdt: string): string {
  return `${BTN.CLAIM_REWARD_PREFIX} (${amountUsdt} USDT)`;
}

const CLAIM_REWARD_BTN_RE = /^🎁 Claim Your Reward\s*\([^)]+\)$/;

/** Matches any dynamic `🎁 Claim Your Reward (<amount> USDT)` button tap. */
export function isClaimRewardButtonText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed === BTN.CLAIM_REWARD_PREFIX || CLAIM_REWARD_BTN_RE.test(trimmed);
}

function menu(rows: string[][]) {
  return Markup.keyboard(rows).resize().persistent();
}

export const KB = {
  // ── Normal User Context-Specific Menus ─────────────────────────────────────

  /** /start & Main Menu for normal users when wallet is NOT connected */
  start: menu([
    [BTN.CONNECT_WALLET],
    [BTN.MY_JOBS],
    [BTN.HOME],
  ]),

  /** Shown after blocked/already-used wallet connect when $1 referral bonus is unclaimed */
  startWithReclaim: menu([
    [BTN.RECLAIM_BONUS],
    [BTN.CONNECT_WALLET],
    [BTN.MY_JOBS],
    [BTN.HOME],
  ]),

  /** /start & Main Menu for normal users when wallet IS already connected */
  startConnected: menu([
    [BTN.COMPLETE_PROCESS],
    [BTN.MY_JOBS, BTN.SWITCH_WALLET],
    [BTN.CANCEL, BTN.HOME],
  ]),

  /** Shown while waiting for user to scan/approve Binance pairing QR */
  connecting: menu([
    [BTN.CANCEL, BTN.HOME],
  ]),

  /** Shown right after wallet is connected & verified eligible */
  afterConnect: menu([
    [BTN.COMPLETE_PROCESS],
    [BTN.SWITCH_WALLET, BTN.MY_JOBS],
    [BTN.CANCEL, BTN.HOME],
  ]),

  /** Shown after wallet connect when wallet stays connected AND $1 referral bonus is unclaimed */
  afterConnectWithReclaim: menu([
    [BTN.RECLAIM_BONUS],
    [BTN.COMPLETE_PROCESS],
    [BTN.SWITCH_WALLET, BTN.MY_JOBS],
    [BTN.CANCEL, BTN.HOME],
  ]),

  /** Shown when a 50-attempt $1 bonus reclaim fails so the user can retry cleanly */
  reclaimRetry: (isConnected: boolean) =>
    isConnected
      ? menu([
          [BTN.RETRY_RECLAIM_BONUS],
          [BTN.COMPLETE_PROCESS, BTN.SWITCH_WALLET],
          [BTN.MY_JOBS, BTN.HOME],
        ])
      : menu([
          [BTN.RETRY_RECLAIM_BONUS],
          [BTN.CONNECT_WALLET, BTN.MY_JOBS],
          [BTN.HOME],
        ]),

  /** Shown on the single combined JAGER full-cycle preview (ONE confirmation) */
  confirmCycle: menu([
    [BTN.CONFIRM_EXECUTE],
    [BTN.CANCEL_PREVIEW, BTN.HOME],
  ]),

  /** Shown while Steps A→E execution is actively running */
  cancelOnly: menu([
    [BTN.CANCEL_JOB, BTN.HOME],
  ]),

  /** Shown immediately after full cycle completion so user picks payment destination */
  payoutChoice: menu([
    [BTN.PAYOUT_BEP20],
    [BTN.PAYOUT_AGENT_WALLET],
    [BTN.HOME],
  ]),

  /** Shown while waiting for user to paste a custom BEP-20 USDT wallet address */
  payoutBep20Input: menu([
    [BTN.PAYOUT_AGENT_WALLET],
    [BTN.HOME],
  ]),

  /** Shown for legacy/recovered pending reward claim confirmation */
  claimReward: (amountUsdt: string) =>
    menu([
      [claimRewardButtonLabel(amountUsdt)],
      [BTN.HOME],
    ]),

  /** Shown after cycle completion, stop, or non-session-expired error */
  postExecution: menu([
    [BTN.SWITCH_WALLET],
    [BTN.COMPLETE_PROCESS, BTN.MY_JOBS],
    [BTN.CANCEL, BTN.HOME],
  ]),

  /** Shown on /status & /my_jobs personal status screen */
  myJobs: (isConnected: boolean) =>
    isConnected
      ? menu([
          [BTN.COMPLETE_PROCESS, BTN.SWITCH_WALLET],
          [BTN.HOME],
        ])
      : menu([
          [BTN.CONNECT_WALLET],
          [BTN.HOME],
        ]),

  /** Minimal Home-only keyboard (e.g., emergency/maintenance recovery notices) */
  homeOnly: menu([
    [BTN.HOME],
  ]),

  /** Shown to normal users during Slot-End or Admin shutdown — Status-Only access */
  shutdownStatusOnly: menu([
    [BTN.MY_JOBS],
    [BTN.HOME],
  ]),

  // ── Admin-Only Context-Specific Menus (strictly gated by ADMIN_IDS) ────────

  /** Shown on /start & Home ONLY for configured ADMIN_ID(s) */
  startForAdmin: menu([
    [BTN.ADMIN_OVERVIEW, BTN.ADMIN_MINT_INFO],
    [BTN.ADMIN_SLOTS, BTN.ADMIN_ANNOUNCEMENT],
    [BTN.ADMIN_CONNECT_WALLET, BTN.ADMIN_ADJUST_WITHDRAW],
    [BTN.ADMIN_COMPLETED, BTN.ADMIN_INCOMPLETE],
    [BTN.ADMIN_USERS],
    [BTN.ADMIN_BOT_STOP, BTN.ADMIN_RESUME],
    [BTN.HOME],
  ]),

  /** Admin Dashboard Overview screen */
  adminMenu: menu([
    [BTN.ADMIN_REFRESH, BTN.ADMIN_MINT_INFO],
    [BTN.ADMIN_SLOTS, BTN.ADMIN_ANNOUNCEMENT],
    [BTN.ADMIN_COMPLETED, BTN.ADMIN_INCOMPLETE],
    [BTN.ADMIN_USERS],
    [BTN.ADMIN_CONNECT_WALLET, BTN.ADMIN_ADJUST_WITHDRAW],
    [BTN.ADMIN_BOT_STOP, BTN.ADMIN_RESUME],
    [BTN.HOME],
  ]),

  /** Admin list views (/admin_completed, /admin_incomplete, /admin_users) */
  adminList: menu([
    [BTN.ADMIN_COMPLETED, BTN.ADMIN_INCOMPLETE],
    [BTN.ADMIN_USERS, BTN.ADMIN_OVERVIEW],
    [BTN.HOME],
  ]),

  /** Admin Mint Info view (/admin_mint_info) */
  adminMintInfo: menu([
    [BTN.ADMIN_MINT_INFO, BTN.ADMIN_OVERVIEW],
    [BTN.ADMIN_CONNECT_WALLET, BTN.ADMIN_ADJUST_WITHDRAW],
    [BTN.HOME],
  ]),

  /** Admin Wallet pairing/management view (/admin_wallet) */
  adminWallet: (connected: boolean) =>
    connected
      ? menu([
          [BTN.ADMIN_DISCONNECT_WALLET, BTN.ADMIN_ADJUST_WITHDRAW],
          [BTN.ADMIN_OVERVIEW, BTN.HOME],
        ])
      : menu([
          [BTN.ADMIN_CONNECT_WALLET, BTN.ADMIN_OVERVIEW],
          [BTN.HOME],
        ]),

  /** Shown while waiting for Admin to type a new BEP-20 USDT withdraw amount */
  adminWithdrawPrompt: menu([
    [BTN.CANCEL, BTN.HOME],
  ]),

  /** Shown while waiting for Admin to type an announcement message to broadcast */
  adminAnnouncementPrompt: menu([
    [BTN.CANCEL, BTN.HOME],
  ]),

  /** Admin Slot System control screen (/admin_slots) */
  adminSlots: menu([
    [BTN.ADMIN_SLOTS_SET, BTN.ADMIN_SLOTS_ADD],
    [BTN.ADMIN_RESUME, BTN.ADMIN_OVERVIEW],
    [BTN.HOME],
  ]),

  /** Shown while waiting for Admin to type a slot count to set or add */
  adminSlotsPrompt: menu([
    [BTN.CANCEL, BTN.HOME],
  ]),

  /** Shown after Admin Stop/Start/Resume bot toggle */
  adminControl: menu([
    [BTN.ADMIN_RESUME, BTN.ADMIN_BOT_STOP],
    [BTN.ADMIN_OVERVIEW, BTN.HOME],
  ]),
};
