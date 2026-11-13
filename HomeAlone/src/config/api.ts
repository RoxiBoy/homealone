// export const API_BASE_URL = 'http://3.27.255.131:3000/api'; // For deployment testing with Android Studio Emulator
// export const API_BASE_URL = 'http://127.0.0.1:3000/api'; // For local testing with Real Device
export const API_BASE_URL = 'http://10.0.2.2:3000/api'
export type ApiFetchOptions = RequestInit & {
  token?: string | null;
};

let _onAuthFailure: (() => void) | null = null;
let _isHandlingAuthFailure = false;

export function setOnAuthFailure(cb: () => void) {
  _onAuthFailure = cb;
  _isHandlingAuthFailure = false;
}

export type ApiError = Error & {
  status?: number;
  data?: any;
};

export async function apiFetch<T>(
  path: string,
  options: ApiFetchOptions = {},
): Promise<T> {
  const { token, headers, ...rest } = options;

  const url = `${API_BASE_URL}${path}`;

  const response = await fetch(url, {
    ...rest,
    headers: {
      'Content-Type': 'application/json',
      ...(headers || {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });

  let data: any = null;

  try {
    data = await response.json();
  } catch {
    // ignore JSON parse errors for empty responses
  }

  if (response.status === 401 && _onAuthFailure && !_isHandlingAuthFailure && !path.startsWith('/auth/')) {
    _isHandlingAuthFailure = true;
    setTimeout(() => {
      _onAuthFailure!();
    }, 0);
  }

  if (!response.ok) {
    const message = data?.message || `Request failed with status ${response.status}`;
    const error = new Error(message) as ApiError;
    // Additive fields so callers can branch on HTTP status (for example 409
    // when another process already resolved a check-in session).
    error.status = response.status;
    error.data = data;
    throw error;
  }

  return data as T;
}
