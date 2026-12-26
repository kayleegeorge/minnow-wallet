import type { ActivityEntry } from '../shared/rpc.js';

const LABELS: Partial<Record<NonNullable<ActivityEntry['errorCode']>, string>> = {
  PROVIDER_ERROR: 'The AI provider refused or failed',
  BUDGET_EXCEEDED: 'Spending limit reached',
  TOKEN_LIMIT_EXCEEDED: 'Token limit reached',
  RATE_LIMITED: 'Too many requests at once',
  LOOP_DETECTED: 'Paused: the app repeated itself too fast',
  MODEL_NOT_ALLOWED: 'Model not allowed for this app',
  CAPABILITY_NOT_ALLOWED: 'Feature not allowed for this app',
  BACKGROUND_TAB_BLOCKED: 'Blocked: the app was not the active tab',
  INVALID_REQUEST: 'The app sent a request Minnow rejected',
  NO_PROVIDER_CONFIGURED: 'The key for this app is missing',
};

/** One line for a failed Activity row: the saved reason, or a plain label for its code. */
export function activityFailureText(entry: ActivityEntry): string {
  if (entry.errorMessage) return entry.errorMessage;
  return (entry.errorCode && LABELS[entry.errorCode]) || 'Request failed';
}
