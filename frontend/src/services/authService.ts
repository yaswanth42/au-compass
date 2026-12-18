import { getApiBaseUrl } from './apiChatResponseService';

export interface UserProfile {
  id: string;
  full_name: string;
  email: string;
  email_verified: boolean;
  created_at: string;
  last_login_at: string | null;
}

export interface AuthSessionResponse {
  user: UserProfile;
  csrf_token?: string;
}

export interface RegisterResponse {
  requires_verification: true;
  email: string;
  delivery_channel: 'smtp' | 'local_outbox';
  message: string;
}

export interface DeliveryResponse {
  delivery_channel: 'smtp' | 'local_outbox';
  expires_in_minutes?: number;
  message: string;
}

export interface ResetPasswordResponse {
  message: string;
}

export interface ChangePasswordResponse {
  user: UserProfile;
  csrf_token?: string;
  message: string;
}

export interface SessionSummary {
  session_id: string;
  ip_address: string;
  user_agent: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  is_current: boolean;
}

export interface PasswordRuleStatus {
  minLength: boolean;
  hasUppercase: boolean;
  hasLowercase: boolean;
  hasDigit: boolean;
  hasSpecial: boolean;
  noEdgeSpaces: boolean;
  isValid: boolean;
}

export class AuthApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
  ) {
    super(message);
  }
}

export const FULL_NAME_RE = /^[A-Za-z][A-Za-z .'-]{1,78}[A-Za-z.]$/;
export const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
export const RESET_CODE_RE = /^\d{6}$/;

let inMemoryCsrfToken: string | null = null;

function readCsrfCookie(): string | null {
  if (typeof document === 'undefined') return null;
  const match = document.cookie.match(/(?:^|;\s*)au_compass_csrf=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

function getCsrfToken(): string | null {
  return inMemoryCsrfToken ?? readCsrfCookie();
}

export function evaluatePasswordRules(password: string): PasswordRuleStatus {
  const minLength = password.length >= 10 && password.length <= 72;
  const hasUppercase = /[A-Z]/.test(password);
  const hasLowercase = /[a-z]/.test(password);
  const hasDigit = /\d/.test(password);
  const hasSpecial = /[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>/?`~]/.test(password);
  const noEdgeSpaces = password.length > 0 && password === password.trim();
  return {
    minLength,
    hasUppercase,
    hasLowercase,
    hasDigit,
    hasSpecial,
    noEdgeSpaces,
    isValid: minLength && hasUppercase && hasLowercase && hasDigit && hasSpecial && noEdgeSpaces,
  };
}

export function validatePasswordError(
  password: string,
  context?: { email?: string; fullName?: string },
): string | null {
  const rules = evaluatePasswordRules(password);
  if (!rules.minLength) return 'Password must be between 10 and 72 characters.';
  if (!rules.noEdgeSpaces) return 'Password cannot start or end with spaces.';
  if (!rules.hasUppercase) return 'Include at least 1 uppercase letter (A-Z).';
  if (!rules.hasLowercase) return 'Include at least 1 lowercase letter (a-z).';
  if (!rules.hasDigit) return 'Include at least 1 number (0-9).';
  if (!rules.hasSpecial) return 'Include at least 1 special character (e.g. !@#$%).';

  const lower = password.toLowerCase();
  if (context?.email) {
    const localPart = context.email.split('@')[0]?.trim().toLowerCase() ?? '';
    if (localPart.length >= 4 && lower.includes(localPart)) {
      return 'Password must not contain your email username.';
    }
  }
  if (context?.fullName) {
    const parts = context.fullName
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((p) => p.length >= 4);
    if (parts.some((p) => lower.includes(p))) {
      return 'Password must not contain part of your name.';
    }
  }
  return null;
}

async function requestAuthJson<T>(
  path: string,
  options: RequestInit & { includeCsrf?: boolean } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string> | undefined),
  };

  if (options.includeCsrf) {
    const csrf = getCsrfToken();
    if (csrf) {
      headers['X-CSRF-Token'] = csrf;
    }
  }

  let response: Response;
  try {
    response = await fetch(`${getApiBaseUrl()}${path}`, {
      ...options,
      headers,
      credentials: 'include',
    });
  } catch {
    throw new AuthApiError(
      'Authentication server is unreachable. Start the AU Compass API server on port 8000.',
      0,
      'SERVER_UNREACHABLE',
    );
  }

  const payload = (await response.json().catch(() => ({}))) as {
    detail?: string;
    message?: string;
    code?: string;
    csrf_token?: string;
  };
  if (payload.csrf_token) {
    inMemoryCsrfToken = payload.csrf_token;
  }
  if (!response.ok) {
    throw new AuthApiError(
      payload.detail || payload.message || `Request failed (${response.status})`,
      response.status,
      payload.code,
    );
  }
  return payload as T;
}

export const authService = {
  async register(fullName: string, email: string, password: string): Promise<RegisterResponse> {
    return requestAuthJson<RegisterResponse>('/api/v1/auth/register', {
      method: 'POST',
      body: JSON.stringify({ full_name: fullName, email, password }),
    });
  },

  async verifyEmail(email: string, code: string): Promise<AuthSessionResponse> {
    return requestAuthJson<AuthSessionResponse>('/api/v1/auth/verify-email', {
      method: 'POST',
      body: JSON.stringify({ email, code }),
    });
  },

  async resendVerification(email: string): Promise<DeliveryResponse> {
    return requestAuthJson<DeliveryResponse>('/api/v1/auth/resend-verification', {
      method: 'POST',
      body: JSON.stringify({ email }),
    });
  },

  async login(email: string, password: string): Promise<AuthSessionResponse> {
    return requestAuthJson<AuthSessionResponse>('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
  },

  async forgotPassword(email: string): Promise<DeliveryResponse> {
    return requestAuthJson<DeliveryResponse>('/api/v1/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email }),
    });
  },

  async resetPassword(
    email: string,
    resetCode: string,
    newPassword: string,
  ): Promise<ResetPasswordResponse> {
    const res = await requestAuthJson<ResetPasswordResponse>('/api/v1/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({ email, reset_code: resetCode, new_password: newPassword }),
    });
    inMemoryCsrfToken = null;
    return res;
  },

  async changePassword(
    currentPassword: string,
    newPassword: string,
  ): Promise<ChangePasswordResponse> {
    return requestAuthJson<ChangePasswordResponse>('/api/v1/auth/change-password', {
      method: 'POST',
      includeCsrf: true,
      body: JSON.stringify({
        current_password: currentPassword,
        new_password: newPassword,
      }),
    });
  },

  async getCurrentUser(): Promise<UserProfile | null> {
    try {
      const data = await requestAuthJson<{ user: UserProfile; csrf_token?: string }>(
        '/api/v1/auth/me',
        { method: 'GET' },
      );
      return data.user;
    } catch {
      inMemoryCsrfToken = null;
      return null;
    }
  },

  async listSessions(): Promise<SessionSummary[]> {
    const data = await requestAuthJson<{ sessions: SessionSummary[] }>('/api/v1/auth/sessions', {
      method: 'GET',
    });
    return data.sessions;
  },

  async revokeSession(sessionId: string): Promise<void> {
    await requestAuthJson(`/api/v1/auth/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
      includeCsrf: true,
    });
  },

  async logoutOtherSessions(): Promise<{ revoked_count: number }> {
    return requestAuthJson<{ revoked_count: number }>('/api/v1/auth/logout-all', {
      method: 'POST',
      includeCsrf: true,
    });
  },

  async logout(): Promise<void> {
    try {
      await requestAuthJson('/api/v1/auth/logout', {
        method: 'POST',
        includeCsrf: true,
      });
    } finally {
      inMemoryCsrfToken = null;
    }
  },
};
