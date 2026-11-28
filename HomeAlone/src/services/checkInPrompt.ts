import AsyncStorage from '@react-native-async-storage/async-storage';
import { apiFetch } from '../config/api';

const AUTH_TOKEN_KEY = '@homealone/token';

export type PromptAcknowledgement = {
  ok?: boolean;
  state?: 'pending' | 'ok' | 'emergency' | 'expired' | 'resolved';
  session?: {
    _id: string;
    status: 'pending' | 'ok' | 'emergency' | 'expired';
    promptedAt?: string | null;
    responseDeadline: string;
    escalationDeadline?: string | null;
  } | null;
  serverTime?: string;
};

/** Records that the client posted the prompt; it cannot prove Android showed FSI. */
export async function acknowledgeCheckInPrompt(
  sessionId: string,
  tokenOverride?: string | null,
): Promise<PromptAcknowledgement> {
  const token = tokenOverride || (await AsyncStorage.getItem(AUTH_TOKEN_KEY));
  if (!token) throw new Error('No auth token available for prompt acknowledgement');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);
  try {
    return await apiFetch<PromptAcknowledgement>(`/checkins/${encodeURIComponent(sessionId)}/prompted`, {
      method: 'POST',
      token,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}
