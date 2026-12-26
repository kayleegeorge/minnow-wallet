import type {
  ActivityEntry,
  ApprovalDecision,
  BudgetLimits,
  MinnowBadgeColor,
  PendingApprovalRequest,
  ProviderId,
  ProviderKeyMetadata,
  SiteAllowance,
  WalletStatus,
} from '@minnow/protocol';

/** The limits the wallet UI may change on a site's approval. */
export type UiBudgetPatch = Partial<
  Pick<BudgetLimits, 'maxUsdPerSession' | 'maxUsdPerDay' | 'maxTotalInputTokens' | 'maxTotalOutputTokens'>
>;

export type UiRpcRequest =
  | { type: 'GET_STATUS' }
  | {
      type: 'INIT_VAULT';
      passphrase: string;
      badgeColor: MinnowBadgeColor;
      stayUnlocked: boolean;
    }
  | { type: 'UNLOCK_VAULT'; passphrase: string }
  | { type: 'LOCK_VAULT' }
  | {
      type: 'UPDATE_SETTINGS';
      badgeColor?: MinnowBadgeColor;
      autoLockMinutes?: number;
      stayUnlocked?: boolean;
    }
  | {
      type: 'TEST_AND_ADD_KEY';
      provider: ProviderId;
      apiKey: string;
      label?: string;
      baseUrl?: string;
      defaultModel?: string;
      skipTest?: boolean;
    }
  | { type: 'TEST_EXISTING_KEY'; keyId: string }
  /** Either a saved key (keyId) or one being added (provider + apiKey). */
  | { type: 'LIST_MODELS'; keyId?: string; provider?: ProviderId; apiKey?: string; baseUrl?: string }
  | {
      type: 'UPDATE_KEY';
      keyId: string;
      label?: string;
      defaultModel?: string;
    }
  | { type: 'REMOVE_KEY'; keyId: string }
  | { type: 'SET_SITE_STATUS'; origin: string; status: 'active' | 'paused' | 'revoked' }
  | {
      type: 'UPDATE_SITE_ALLOWANCE';
      origin: string;
      budget: UiBudgetPatch;
    }
  | { type: 'REMOVE_SITE_ALLOWANCE'; origin: string }
  | { type: 'GET_PENDING_APPROVAL'; approvalId: string }
  | { type: 'RESOLVE_APPROVAL'; approvalId: string; decision: ApprovalDecision }
  | { type: 'CLEAR_ACTIVITY' }
  | { type: 'ABORT_ORIGIN_REQUESTS'; origin: string };

export type UiRpcResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string } };

interface UiRpcResultMap {
  GET_STATUS: WalletStatus;
  INIT_VAULT: WalletStatus;
  UNLOCK_VAULT: WalletStatus;
  LOCK_VAULT: WalletStatus;
  UPDATE_SETTINGS: WalletStatus;
  TEST_AND_ADD_KEY: ProviderKeyMetadata;
  TEST_EXISTING_KEY: { testedAt: number };
  LIST_MODELS: Array<{ id: string; label: string }>;
  UPDATE_KEY: ProviderKeyMetadata;
  REMOVE_KEY: { removed: true };
  SET_SITE_STATUS: SiteAllowance | null;
  UPDATE_SITE_ALLOWANCE: SiteAllowance | null;
  REMOVE_SITE_ALLOWANCE: { removed: true };
  GET_PENDING_APPROVAL: PendingApprovalRequest | null;
  RESOLVE_APPROVAL: { resolved: true };
  CLEAR_ACTIVITY: { cleared: true };
  ABORT_ORIGIN_REQUESTS: { aborted: number };
}

export async function sendUiRpc<K extends UiRpcRequest['type']>(
  message: Extract<UiRpcRequest, { type: K }>,
): Promise<UiRpcResultMap[K]> {
  const response = (await chrome.runtime.sendMessage(message)) as UiRpcResponse<UiRpcResultMap[K]>;
  if (!response) {
    throw new Error('Minnow background service did not respond.');
  }
  if (!response.ok) {
    throw new Error(response.error.message);
  }
  return response.data;
}

export type { ActivityEntry, ApprovalDecision, PendingApprovalRequest, SiteAllowance, WalletStatus };
