import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface UserProfileDTO {
  user_id: string;
  full_name: string;
  email: string;
  created_at: string;
  last_login_at: string | null;
}

interface StoredUser {
  user_id: string;
  full_name: string;
  email: string;
  password_hash: string;
  password_salt: string;
  created_at: string;
  last_login_at: string | null;
  reset_code_hash: string | null;
  reset_code_expires_at: number | null;
}

interface StoredSession {
  token: string;
  user_id: string;
  expires_at: number;
}

export const FULL_NAME_RE = /^[a-zA-Z\s.'-]{2,60}$/;
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export const RESET_CODE_RE = /^\d{6}$/;

export function validatePasswordStrength(password: string): string | null {
  if (password.length < 8 || password.length > 72) {
    return 'Password must be between 8 and 72 characters.';
  }
  if (!/[A-Z]/.test(password)) {
    return 'Password must include at least 1 uppercase letter (A-Z).';
  }
  if (!/[a-z]/.test(password)) {
    return 'Password must include at least 1 lowercase letter (a-z).';
  }
  if (!/\d/.test(password)) {
    return 'Password must include at least 1 digit (0-9).';
  }
  if (!/[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>/?`~]/.test(password)) {
    return 'Password must include at least 1 special character (e.g. !@#$%).';
  }
  return null;
}

function hashPassword(password: string, saltHex?: string): { hash: string; salt: string } {
  const salt = saltHex ?? crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return { hash: derived, salt };
}

function verifyPassword(password: string, salt: string, expectedHash: string): boolean {
  const { hash } = hashPassword(password, salt);
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(expectedHash, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function hashToken(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

function toDto(u: StoredUser): UserProfileDTO {
  return {
    user_id: u.user_id,
    full_name: u.full_name,
    email: u.email,
    created_at: u.created_at,
    last_login_at: u.last_login_at,
  };
}

export class AuthError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export class LocalAuthService {
  private users: StoredUser[] = [];
  private sessions = new Map<string, StoredSession>();
  private readonly authFile: string;

  constructor(private readonly dataDir: string) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.authFile = path.join(this.dataDir, 'auth_users.json');
    this.load();
  }

  private load(): void {
    if (!fs.existsSync(this.authFile)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.authFile, 'utf8')) as {
        users?: StoredUser[];
        sessions?: StoredSession[];
      };
      this.users = parsed.users ?? [];
      const now = Date.now();
      for (const s of parsed.sessions ?? []) {
        if (s.expires_at > now) {
          this.sessions.set(s.token, s);
        }
      }
    } catch {
      this.users = [];
    }
  }

  private persist(): void {
    fs.writeFileSync(
      this.authFile,
      JSON.stringify(
        {
          users: this.users,
          sessions: [...this.sessions.values()],
        },
        null,
        2,
      ),
      'utf8',
    );
  }

  private createSession(userId: string): string {
    const token = crypto.randomBytes(32).toString('hex');
    this.sessions.set(token, {
      token,
      user_id: userId,
      expires_at: Date.now() + 7 * 24 * 3600_000,
    });
    this.persist();
    return token;
  }

  register(input: {
    full_name: string;
    email: string;
    password: string;
  }): { user: UserProfileDTO; token: string } {
    const fullName = (input.full_name ?? '').trim();
    const email = (input.email ?? '').trim().toLowerCase();
    const password = input.password ?? '';

    if (!FULL_NAME_RE.test(fullName)) {
      throw new AuthError(
        422,
        'Full name must be 2–60 characters using letters, spaces, dots, hyphens, or apostrophes.',
      );
    }
    if (!EMAIL_RE.test(email)) {
      throw new AuthError(422, 'Please enter a valid email address.');
    }
    const pwErr = validatePasswordStrength(password);
    if (pwErr) {
      throw new AuthError(422, pwErr);
    }
    if (this.users.some((u) => u.email === email)) {
      throw new AuthError(409, 'An account with this email already exists.');
    }

    const { hash, salt } = hashPassword(password);
    const nowIso = new Date().toISOString();
    const user: StoredUser = {
      user_id: `usr-${crypto.randomBytes(6).toString('hex')}`,
      full_name: fullName,
      email,
      password_hash: hash,
      password_salt: salt,
      created_at: nowIso,
      last_login_at: nowIso,
      reset_code_hash: null,
      reset_code_expires_at: null,
    };
    this.users.push(user);
    const token = this.createSession(user.user_id);
    return { user: toDto(user), token };
  }

  login(input: { email: string; password: string }): { user: UserProfileDTO; token: string } {
    const email = (input.email ?? '').trim().toLowerCase();
    const password = input.password ?? '';

    if (!EMAIL_RE.test(email) || !password) {
      throw new AuthError(422, 'Please provide a valid email and password.');
    }

    const user = this.users.find((u) => u.email === email);
    if (!user || !verifyPassword(password, user.password_salt, user.password_hash)) {
      throw new AuthError(401, 'Invalid email or password.');
    }

    user.last_login_at = new Date().toISOString();
    const token = this.createSession(user.user_id);
    return { user: toDto(user), token };
  }

  forgotPassword(input: { email: string }): {
    message: string;
    demo_reset_code?: string;
    expires_in_minutes: number;
  } {
    const email = (input.email ?? '').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) {
      throw new AuthError(422, 'Please enter a valid email address.');
    }

    const user = this.users.find((u) => u.email === email);
    if (!user) {
      throw new AuthError(404, 'No account found for that email address.');
    }

    const code = String(crypto.randomInt(100000, 1000000));
    user.reset_code_hash = hashToken(code);
    user.reset_code_expires_at = Date.now() + 10 * 60_000;
    this.persist();

    return {
      message: 'A 6-digit password reset code has been generated (valid for 10 minutes).',
      demo_reset_code: code,
      expires_in_minutes: 10,
    };
  }

  resetPassword(input: {
    email: string;
    reset_code: string;
    new_password: string;
  }): { message: string } {
    const email = (input.email ?? '').trim().toLowerCase();
    const code = (input.reset_code ?? '').trim();
    const newPassword = input.new_password ?? '';

    if (!EMAIL_RE.test(email)) {
      throw new AuthError(422, 'Please enter a valid email address.');
    }
    if (!RESET_CODE_RE.test(code)) {
      throw new AuthError(422, 'Reset code must be a 6-digit numeric code.');
    }
    const pwErr = validatePasswordStrength(newPassword);
    if (pwErr) {
      throw new AuthError(422, pwErr);
    }

    const user = this.users.find((u) => u.email === email);
    if (
      !user ||
      !user.reset_code_hash ||
      !user.reset_code_expires_at ||
      user.reset_code_expires_at < Date.now()
    ) {
      throw new AuthError(400, 'Reset code is invalid or expired. Please request a new code.');
    }

    const providedHash = hashToken(code);
    const a = Buffer.from(providedHash, 'hex');
    const b = Buffer.from(user.reset_code_hash, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new AuthError(400, 'Incorrect reset code.');
    }

    const { hash, salt } = hashPassword(newPassword);
    user.password_hash = hash;
    user.password_salt = salt;
    user.reset_code_hash = null;
    user.reset_code_expires_at = null;

    // Revoke existing sessions after password reset
    for (const [tok, sess] of this.sessions.entries()) {
      if (sess.user_id === user.user_id) {
        this.sessions.delete(tok);
      }
    }
    this.persist();
    return { message: 'Password updated successfully. Please sign in with your new password.' };
  }

  getUserByToken(token: string | undefined): UserProfileDTO | null {
    if (!token) return null;
    const sess = this.sessions.get(token);
    if (!sess) return null;
    if (sess.expires_at < Date.now()) {
      this.sessions.delete(token);
      this.persist();
      return null;
    }
    const user = this.users.find((u) => u.user_id === sess.user_id);
    return user ? toDto(user) : null;
  }

  logout(token: string | undefined): void {
    if (!token) return;
    this.sessions.delete(token);
    this.persist();
  }
}
