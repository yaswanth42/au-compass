import { getApiBaseUrl } from './apiChatResponseService';

export interface UserProfile {
  id: string;
  full_name: string;
  email: string;
  created_at: string;
  last_login_at: string | null;
}

export interface AuthSessionResponse {
  user: UserProfile;
  token: string;
}

export interface ForgotPasswordResponse {
  message: string;
  demo_reset_code?: string;
  expires_in_minutes?: number;
}

export interface ResetPasswordResponse {
  message: string;
}

export interface PasswordRuleStatus {
  minLength: boolean;
  hasUppercase: boolean;
  hasLowercase: boolean;
  hasDigit: boolean;
  hasSpecial: boolean;
  isValid: boolean;
}

export const FULL_NAME_RE = /^[A-Za-z][A-Za-z .'-]{1,78}[A-Za-z.]$/;
export const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
export const RESET_CODE_RE = /^\d{6}$/;

const TOKEN_STORAGE_KEY = 'au_compass_auth_token';
const OFFLINE_USERS_KEY = 'au_compass_offline_users_v1';
const OFFLINE_SESSIONS_KEY = 'au_compass_offline_sessions_v1';
const OFFLINE_RESETS_KEY = 'au_compass_offline_resets_v1';

interface OfflineUserRecord {
  id: string;
  full_name: string;
  email: string;
  password_hash: string;
  created_at: string;
  last_login_at: string | null;
}

interface OfflineResetRecord {
  code_hash: string;
  expires_at: number;
}

export function evaluatePasswordRules(password: string): PasswordRuleStatus {
  const minLength = password.length >= 8;
  const hasUppercase = /[A-Z]/.test(password);
  const hasLowercase = /[a-z]/.test(password);
  const hasDigit = /\d/.test(password);
  const hasSpecial = /[^A-Za-z0-9\s]/.test(password);
  return {
    minLength,
    hasUppercase,
    hasLowercase,
    hasDigit,
    hasSpecial,
    isValid: minLength && hasUppercase && hasLowercase && hasDigit && hasSpecial,
  };
}

export function validatePasswordError(password: string): string | null {
  const rules = evaluatePasswordRules(password);
  if (!rules.minLength) return 'Password must be at least 8 characters long.';
  if (!rules.hasUppercase) return 'Include at least 1 uppercase letter (A-Z).';
  if (!rules.hasLowercase) return 'Include at least 1 lowercase letter (a-z).';
  if (!rules.hasDigit) return 'Include at least 1 number (0-9).';
  if (!rules.hasSpecial) return 'Include at least 1 special character (e.g. !@#$%).';
  return null;
}

export function getStoredToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function setStoredToken(token: string | null): void {
  try {
    if (token) {
      localStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota / privacy mode failures
  }
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

async function sha256Hex(value: string): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const encoded = new TextEncoder().encode(value);
    const digest = await crypto.subtle.digest('SHA-256', encoded);
    return Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
  }
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function randomHex(bytes: number): string {
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    const buf = new Uint8Array(bytes);
    crypto.getRandomValues(buf);
    return Array.from(buf)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  return Math.random().toString(16).slice(2) + Date.now().toString(16);
}

function readOfflineMap<T>(key: string): Record<string, T> {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as Record<string, T>) : {};
  } catch {
    return {};
  }
}

function writeOfflineMap<T>(key: string, value: Record<string, T>): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage failure
  }
}

function toPublicProfile(record: OfflineUserRecord): UserProfile {
  return {
    id: record.id,
    full_name: record.full_name,
    email: record.email,
    created_at: record.created_at,
    last_login_at: record.last_login_at,
  };
}

function validateOfflineRegistration(fullName: string, email: string, password: string): {
  name: string;
  email: string;
} {
  const name = fullName.trim();
  const cleanEmail = normalizeEmail(email);
  if (!FULL_NAME_RE.test(name)) {
    throw new Error('Full name must be 3-80 characters using letters, spaces, dots, hyphens, or apostrophes.');
  }
  if (!EMAIL_RE.test(cleanEmail)) {
    throw new Error('Enter a valid email address.');
  }
  const passwordErr = validatePasswordError(password);
  if (passwordErr) {
    throw new Error(passwordErr);
  }
  return { name, email: cleanEmail };
}

class OfflineAuthFallback {
  async register(fullName: string, email: string, password: string): Promise<AuthSessionResponse> {
    const { name, email: cleanEmail } = validateOfflineRegistration(fullName, email, password);
    const users = readOfflineMap<OfflineUserRecord>(OFFLINE_USERS_KEY);
    if (users[cleanEmail]) {
      throw new Error('An account with this email already exists.');
    }
    const now = new Date().toISOString();
    const record: OfflineUserRecord = {
      id: `usr_${randomHex(6)}`,
      full_name: name,
      email: cleanEmail,
      password_hash: await sha256Hex(`${cleanEmail}:${password}`),
      created_at: now,
      last_login_at: now,
    };
    users[cleanEmail] = record;
    writeOfflineMap(OFFLINE_USERS_KEY, users);

    const token = `offline_${randomHex(24)}`;
    const sessions = readOfflineMap<{ email: string }>(OFFLINE_SESSIONS_KEY);
    sessions[token] = { email: cleanEmail };
    writeOfflineMap(OFFLINE_SESSIONS_KEY, sessions);
    setStoredToken(token);
    return { user: toPublicProfile(record), token };
  }

  async login(email: string, password: string): Promise<AuthSessionResponse> {
    const cleanEmail = normalizeEmail(email);
    if (!EMAIL_RE.test(cleanEmail)) {
      throw new Error('Enter a valid email address.');
    }
    if (!password) {
      throw new Error('Password is required.');
    }
    const users = readOfflineMap<OfflineUserRecord>(OFFLINE_USERS_KEY);
    const record = users[cleanEmail];
    const hash = await sha256Hex(`${cleanEmail}:${password}`);
    if (!record || record.password_hash !== hash) {
      throw new Error('Invalid email or password.');
    }
    record.last_login_at = new Date().toISOString();
    users[cleanEmail] = record;
    writeOfflineMap(OFFLINE_USERS_KEY, users);

    const token = `offline_${randomHex(24)}`;
    const sessions = readOfflineMap<{ email: string }>(OFFLINE_SESSIONS_KEY);
    sessions[token] = { email: cleanEmail };
    writeOfflineMap(OFFLINE_SESSIONS_KEY, sessions);
    setStoredToken(token);
    return { user: toPublicProfile(record), token };
  }

  async forgotPassword(email: string): Promise<ForgotPasswordResponse> {
    const cleanEmail = normalizeEmail(email);
    if (!EMAIL_RE.test(cleanEmail)) {
      throw new Error('Enter a valid email address.');
    }
    const users = readOfflineMap<OfflineUserRecord>(OFFLINE_USERS_KEY);
    if (!users[cleanEmail]) {
      throw new Error('No account was found for that email address.');
    }
    const code = String(Math.floor(100000 + Math.random() * 900000));
    const resets = readOfflineMap<OfflineResetRecord>(OFFLINE_RESETS_KEY);
    resets[cleanEmail] = {
      code_hash: await sha256Hex(`${cleanEmail}:${code}`),
      expires_at: Date.now() + 10 * 60 * 1000,
    };
    writeOfflineMap(OFFLINE_RESETS_KEY, resets);
    return {
      message: 'A 6-digit password reset code has been generated for local browser verification.',
      demo_reset_code: code,
      expires_in_minutes: 10,
    };
  }

  async resetPassword(email: string, resetCode: string, newPassword: string): Promise<ResetPasswordResponse> {
    const cleanEmail = normalizeEmail(email);
    const code = resetCode.trim();
    if (!EMAIL_RE.test(cleanEmail)) {
      throw new Error('Enter a valid email address.');
    }
    if (!RESET_CODE_RE.test(code)) {
      throw new Error('Reset code must be a 6-digit number.');
    }
    const passwordErr = validatePasswordError(newPassword);
    if (passwordErr) {
      throw new Error(passwordErr);
    }

    const resets = readOfflineMap<OfflineResetRecord>(OFFLINE_RESETS_KEY);
    const resetEntry = resets[cleanEmail];
    if (!resetEntry) {
      throw new Error('No active reset request found for this email. Request a new code.');
    }
    if (Date.now() > resetEntry.expires_at) {
      delete resets[cleanEmail];
      writeOfflineMap(OFFLINE_RESETS_KEY, resets);
      throw new Error('Reset code has expired. Request a new code.');
    }
    if (resetEntry.code_hash !== (await sha256Hex(`${cleanEmail}:${code}`))) {
      throw new Error('Incorrect 6-digit reset code.');
    }

    const users = readOfflineMap<OfflineUserRecord>(OFFLINE_USERS_KEY);
    const user = users[cleanEmail];
    if (!user) {
      throw new Error('Account no longer exists.');
    }
    user.password_hash = await sha256Hex(`${cleanEmail}:${newPassword}`);
    users[cleanEmail] = user;
    writeOfflineMap(OFFLINE_USERS_KEY, users);

    delete resets[cleanEmail];
    writeOfflineMap(OFFLINE_RESETS_KEY, resets);

    const sessions = readOfflineMap<{ email: string }>(OFFLINE_SESSIONS_KEY);
    for (const [token, session] of Object.entries(sessions)) {
      if (session.email === cleanEmail) {
        delete sessions[token];
      }
    }
    writeOfflineMap(OFFLINE_SESSIONS_KEY, sessions);
    setStoredToken(null);

    return { message: 'Password updated successfully. You can now sign in with your new password.' };
  }

  async getCurrentUser(token: string): Promise<UserProfile | null> {
    const sessions = readOfflineMap<{ email: string }>(OFFLINE_SESSIONS_KEY);
    const session = sessions[token];
    if (!session) return null;
    const users = readOfflineMap<OfflineUserRecord>(OFFLINE_USERS_KEY);
    const user = users[session.email];
    return user ? toPublicProfile(user) : null;
  }

  async logout(token: string): Promise<void> {
    const sessions = readOfflineMap<{ email: string }>(OFFLINE_SESSIONS_KEY);
    delete sessions[token];
    writeOfflineMap(OFFLINE_SESSIONS_KEY, sessions);
    setStoredToken(null);
  }
}

const offlineFallback = new OfflineAuthFallback();

async function requestAuthJson<T>(
  path: string,
  options: RequestInit & { token?: string } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string> | undefined),
  };
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }

  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...options,
    headers,
  });

  const payload = (await response.json().catch(() => ({}))) as { detail?: string; message?: string };
  if (!response.ok) {
    throw new Error(payload.detail || payload.message || `Request failed (${response.status})`);
  }
  return payload as T;
}

function isNetworkFailure(err: unknown): boolean {
  return err instanceof TypeError;
}

export const authService = {
  async register(fullName: string, email: string, password: string): Promise<AuthSessionResponse> {
    try {
      const data = await requestAuthJson<AuthSessionResponse>('/api/v1/auth/register', {
        method: 'POST',
        body: JSON.stringify({ full_name: fullName, email, password }),
      });
      setStoredToken(data.token);
      return data;
    } catch (err) {
      if (isNetworkFailure(err)) {
        return offlineFallback.register(fullName, email, password);
      }
      throw err;
    }
  },

  async login(email: string, password: string): Promise<AuthSessionResponse> {
    try {
      const data = await requestAuthJson<AuthSessionResponse>('/api/v1/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      setStoredToken(data.token);
      return data;
    } catch (err) {
      if (isNetworkFailure(err)) {
        return offlineFallback.login(email, password);
      }
      throw err;
    }
  },

  async forgotPassword(email: string): Promise<ForgotPasswordResponse> {
    try {
      return await requestAuthJson<ForgotPasswordResponse>('/api/v1/auth/forgot-password', {
        method: 'POST',
        body: JSON.stringify({ email }),
      });
    } catch (err) {
      if (isNetworkFailure(err)) {
        return offlineFallback.forgotPassword(email);
      }
      throw err;
    }
  },

  async resetPassword(
    email: string,
    resetCode: string,
    newPassword: string,
  ): Promise<ResetPasswordResponse> {
    try {
      const result = await requestAuthJson<ResetPasswordResponse>('/api/v1/auth/reset-password', {
        method: 'POST',
        body: JSON.stringify({ email, reset_code: resetCode, new_password: newPassword }),
      });
      setStoredToken(null);
      return result;
    } catch (err) {
      if (isNetworkFailure(err)) {
        return offlineFallback.resetPassword(email, resetCode, newPassword);
      }
      throw err;
    }
  },

  async getCurrentUser(): Promise<UserProfile | null> {
    const token = getStoredToken();
    if (!token) return null;
    if (token.startsWith('offline_')) {
      return offlineFallback.getCurrentUser(token);
    }
    try {
      const data = await requestAuthJson<{ user: UserProfile }>('/api/v1/auth/me', {
        method: 'GET',
        token,
      });
      return data.user;
    } catch (err) {
      if (isNetworkFailure(err)) {
        return offlineFallback.getCurrentUser(token);
      }
      setStoredToken(null);
      return null;
    }
  },

  async logout(): Promise<void> {
    const token = getStoredToken();
    setStoredToken(null);
    if (!token) return;
    if (token.startsWith('offline_')) {
      await offlineFallback.logout(token);
      return;
    }
    try {
      await requestAuthJson('/api/v1/auth/logout', {
        method: 'POST',
        token,
      });
    } catch {
      // Token already cleared locally
    }
  },
};
