import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MailDispatcher } from './mailer.js';

export interface UserProfileDTO {
  id: string;
  full_name: string;
  email: string;
  email_verified: boolean;
  created_at: string;
  last_login_at: string | null;
}

export interface SessionSummaryDTO {
  session_id: string;
  ip_address: string;
  user_agent: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  is_current: boolean;
}

interface StoredOtpChallenge {
  purpose: 'verify_email' | 'reset_password';
  code_hash: string;
  expires_at: number;
  attempts: number;
  last_sent_at: number;
}

interface StoredUser {
  id: string;
  full_name: string;
  email: string;
  email_verified: boolean;
  password_hash: string;
  password_salt: string;
  created_at: string;
  last_login_at: string | null;
  failed_login_attempts: number;
  locked_until: number | null;
  otp_challenge: StoredOtpChallenge | null;
}

interface StoredSession {
  session_id: string;
  token_hash: string;
  user_id: string;
  ip_address: string;
  user_agent: string;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
}

export interface RequestClientMeta {
  ipAddress: string;
  userAgent: string;
}

export const FULL_NAME_RE = /^[A-Za-z][A-Za-z .'-]{1,78}[A-Za-z.]$/;
export const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
export const RESET_CODE_RE = /^\d{6}$/;

const SCRYPT_OPTIONS: crypto.ScryptOptions = {
  N: 16384,
  r: 8,
  p: 1,
  maxmem: 64 * 1024 * 1024,
};

const DUMMY_SALT = '00112233445566778899aabbccddeeff';
const DUMMY_HASH = crypto.scryptSync('Dummy@Compass!999', DUMMY_SALT, 64, SCRYPT_OPTIONS).toString('hex');

const COMMON_WEAK_PASSWORDS = new Set([
  'password@123',
  'password@1',
  'welcome@123',
  'admin@123',
  'qwerty@123',
  'test@1234',
  'india@123',
  'pass@1234',
  'abc@12345',
  'user@1234',
  'compass@123',
]);

const MAX_FAILED_LOGINS = 5;
const ACCOUNT_LOCK_MS = 15 * 60_000;
const OTP_TTL_MS = 10 * 60_000;
const OTP_MAX_ATTEMPTS = 5;
const OTP_RESEND_COOLDOWN_MS = 60_000;
const SESSION_TTL_MS = 7 * 24 * 3600_000;

export function validatePasswordStrength(
  password: string,
  context?: { email?: string; fullName?: string },
): string | null {
  if (!password || password.length < 10 || password.length > 72) {
    return 'Password must be between 10 and 72 characters.';
  }
  if (password !== password.trim()) {
    return 'Password cannot start or end with spaces.';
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

  const lower = password.toLowerCase();
  if (COMMON_WEAK_PASSWORDS.has(lower)) {
    return 'This password is too common. Choose a more unique passphrase.';
  }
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
      .filter((part) => part.length >= 4);
    if (parts.some((part) => lower.includes(part))) {
      return 'Password must not contain part of your name.';
    }
  }
  return null;
}

function hashPassword(password: string, saltHex?: string): { hash: string; salt: string } {
  const salt = saltHex ?? crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64, SCRYPT_OPTIONS).toString('hex');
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

function hashOtp(pepper: string, purpose: string, email: string, code: string): string {
  return crypto
    .createHmac('sha256', pepper)
    .update(`${purpose}:${email}:${code}`, 'utf8')
    .digest('hex');
}

function toDto(u: StoredUser): UserProfileDTO {
  return {
    id: u.id,
    full_name: u.full_name,
    email: u.email,
    email_verified: u.email_verified,
    created_at: u.created_at,
    last_login_at: u.last_login_at,
  };
}

export class AuthError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly code?: string,
  ) {
    super(message);
  }
}

export class LocalAuthService {
  private users: StoredUser[] = [];
  private sessions = new Map<string, StoredSession>();
  private pepper = '';
  private readonly authFile: string;
  private readonly mailer: MailDispatcher;

  constructor(private readonly dataDir: string, mailer?: MailDispatcher) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.authFile = path.join(this.dataDir, 'auth_users.json');
    this.mailer = mailer ?? new MailDispatcher(this.dataDir);
    this.load();
  }

  private load(): void {
    if (!fs.existsSync(this.authFile)) {
      this.pepper = process.env.AUTH_SECRET?.trim() || crypto.randomBytes(32).toString('hex');
      this.persist();
      return;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.authFile, 'utf8')) as {
        pepper?: string;
        users?: StoredUser[];
        sessions?: StoredSession[];
      };
      this.pepper =
        process.env.AUTH_SECRET?.trim() ||
        parsed.pepper ||
        crypto.randomBytes(32).toString('hex');
      this.users = (parsed.users ?? []).map((u) => ({
        ...u,
        email_verified: Boolean(u.email_verified),
        failed_login_attempts: Number(u.failed_login_attempts ?? 0),
        locked_until: u.locked_until ?? null,
        otp_challenge: u.otp_challenge ?? null,
      }));
      const now = Date.now();
      for (const s of parsed.sessions ?? []) {
        if (s.token_hash && s.expires_at > now) {
          this.sessions.set(s.token_hash, s);
        }
      }
    } catch {
      this.pepper = process.env.AUTH_SECRET?.trim() || crypto.randomBytes(32).toString('hex');
      this.users = [];
      this.sessions.clear();
    }
  }

  private persist(): void {
    fs.writeFileSync(
      this.authFile,
      JSON.stringify(
        {
          pepper: this.pepper,
          users: this.users,
          sessions: [...this.sessions.values()],
        },
        null,
        2,
      ),
      'utf8',
    );
  }

  private createSession(userId: string, meta: RequestClientMeta): {
    rawToken: string;
    session: StoredSession;
  } {
    const rawToken = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashToken(rawToken);
    const now = Date.now();
    const session: StoredSession = {
      session_id: `sess_${crypto.randomBytes(8).toString('hex')}`,
      token_hash: tokenHash,
      user_id: userId,
      ip_address: meta.ipAddress,
      user_agent: meta.userAgent.slice(0, 180),
      created_at: now,
      last_seen_at: now,
      expires_at: now + SESSION_TTL_MS,
    };
    this.sessions.set(tokenHash, session);
    this.persist();
    return { rawToken, session };
  }

  private async issueAndSendOtp(
    user: StoredUser,
    purpose: 'verify_email' | 'reset_password',
    enforceCooldown: boolean,
  ): Promise<'smtp' | 'local_outbox'> {
    const now = Date.now();
    if (
      enforceCooldown &&
      user.otp_challenge &&
      user.otp_challenge.purpose === purpose &&
      now - user.otp_challenge.last_sent_at < OTP_RESEND_COOLDOWN_MS
    ) {
      const waitSec = Math.ceil(
        (OTP_RESEND_COOLDOWN_MS - (now - user.otp_challenge.last_sent_at)) / 1000,
      );
      throw new AuthError(
        429,
        `Please wait ${waitSec} seconds before requesting another verification code.`,
        'OTP_COOLDOWN',
      );
    }

    const code = String(crypto.randomInt(100000, 1000000));
    user.otp_challenge = {
      purpose,
      code_hash: hashOtp(this.pepper, purpose, user.email, code),
      expires_at: now + OTP_TTL_MS,
      attempts: 0,
      last_sent_at: now,
    };
    this.persist();

    const subject =
      purpose === 'verify_email'
        ? 'AU Compass — Verify your workspace email address'
        : 'AU Compass — Password reset verification code';

    const actionText =
      purpose === 'verify_email'
        ? 'verify your AU Compass workspace email address'
        : 'reset your AU Compass workspace password';

    return this.mailer.send({
      to: user.email,
      subject,
      text: [
        `Hello ${user.full_name},`,
        '',
        `Use the 6-digit verification code below to ${actionText}:`,
        '',
        `Verification Code: ${code}`,
        '',
        'This code expires in 10 minutes and allows up to 5 attempts.',
        'If you did not request this, you can safely ignore this message.',
      ].join('\n'),
    });
  }

  private verifyOtpChallenge(
    user: StoredUser | undefined,
    purpose: 'verify_email' | 'reset_password',
    code: string,
  ): asserts user is StoredUser {
    if (!user || !user.otp_challenge || user.otp_challenge.purpose !== purpose) {
      throw new AuthError(400, 'Verification code is invalid or expired. Request a new code.');
    }
    const challenge = user.otp_challenge;
    if (challenge.expires_at < Date.now()) {
      user.otp_challenge = null;
      this.persist();
      throw new AuthError(400, 'Verification code has expired. Request a new code.');
    }
    if (challenge.attempts >= OTP_MAX_ATTEMPTS) {
      user.otp_challenge = null;
      this.persist();
      throw new AuthError(
        429,
        'Too many incorrect verification attempts. This code has been invalidated.',
        'OTP_ATTEMPTS_EXCEEDED',
      );
    }

    const expectedHash = challenge.code_hash;
    const providedHash = hashOtp(this.pepper, purpose, user.email, code);
    const a = Buffer.from(providedHash, 'hex');
    const b = Buffer.from(expectedHash, 'hex');
    const matched = a.length === b.length && crypto.timingSafeEqual(a, b);
    if (!matched) {
      challenge.attempts += 1;
      const remaining = OTP_MAX_ATTEMPTS - challenge.attempts;
      if (remaining <= 0) {
        user.otp_challenge = null;
      }
      this.persist();
      throw new AuthError(
        400,
        remaining > 0
          ? `Incorrect verification code. ${remaining} attempt(s) remaining.`
          : 'Incorrect verification code. Code invalidated due to too many failed attempts.',
      );
    }
  }

  async register(input: {
    full_name: string;
    email: string;
    password: string;
  }): Promise<{
    requires_verification: true;
    email: string;
    delivery_channel: 'smtp' | 'local_outbox';
    message: string;
  }> {
    const fullName = (input.full_name ?? '').trim();
    const email = (input.email ?? '').trim().toLowerCase();
    const password = input.password ?? '';

    if (!FULL_NAME_RE.test(fullName)) {
      throw new AuthError(
        422,
        'Full name must be 3-80 characters using letters, spaces, dots, hyphens, or apostrophes.',
      );
    }
    if (!EMAIL_RE.test(email)) {
      throw new AuthError(422, 'Please enter a valid email address.');
    }
    const pwErr = validatePasswordStrength(password, { email, fullName });
    if (pwErr) {
      throw new AuthError(422, pwErr);
    }

    const existing = this.users.find((u) => u.email === email);
    if (existing) {
      if (existing.email_verified) {
        throw new AuthError(409, 'An account with this email already exists.');
      }
      // Refresh unverified pending registration so user can complete verification cleanly
      const { hash, salt } = hashPassword(password);
      existing.full_name = fullName;
      existing.password_hash = hash;
      existing.password_salt = salt;
      const deliveryChannel = await this.issueAndSendOtp(existing, 'verify_email', true);
      return {
        requires_verification: true,
        email: existing.email,
        delivery_channel: deliveryChannel,
        message:
          deliveryChannel === 'smtp'
            ? 'A 6-digit verification code has been sent to your email address.'
            : 'Account registered. Enter the 6-digit verification code dispatched to the local server mail outbox.',
      };
    }

    const { hash, salt } = hashPassword(password);
    const nowIso = new Date().toISOString();
    const user: StoredUser = {
      id: `usr_${crypto.randomBytes(6).toString('hex')}`,
      full_name: fullName,
      email,
      email_verified: false,
      password_hash: hash,
      password_salt: salt,
      created_at: nowIso,
      last_login_at: null,
      failed_login_attempts: 0,
      locked_until: null,
      otp_challenge: null,
    };
    this.users.push(user);
    const deliveryChannel = await this.issueAndSendOtp(user, 'verify_email', false);

    return {
      requires_verification: true,
      email: user.email,
      delivery_channel: deliveryChannel,
      message:
        deliveryChannel === 'smtp'
          ? 'Account created. Enter the 6-digit verification code sent to your email address.'
          : 'Account created. Enter the 6-digit verification code dispatched to the local server mail outbox.',
    };
  }

  verifyEmail(
    input: { email: string; code: string },
    meta: RequestClientMeta,
  ): { user: UserProfileDTO; token: string } {
    const email = (input.email ?? '').trim().toLowerCase();
    const code = (input.code ?? '').trim();

    if (!EMAIL_RE.test(email)) {
      throw new AuthError(422, 'Please enter a valid email address.');
    }
    if (!RESET_CODE_RE.test(code)) {
      throw new AuthError(422, 'Verification code must be a 6-digit number.');
    }

    const user = this.users.find((u) => u.email === email);
    this.verifyOtpChallenge(user, 'verify_email', code);

    user.email_verified = true;
    user.otp_challenge = null;
    user.failed_login_attempts = 0;
    user.locked_until = null;
    user.last_login_at = new Date().toISOString();

    const { rawToken } = this.createSession(user.id, meta);
    return { user: toDto(user), token: rawToken };
  }

  async resendVerification(input: { email: string }): Promise<{
    delivery_channel: 'smtp' | 'local_outbox';
    message: string;
  }> {
    const email = (input.email ?? '').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) {
      throw new AuthError(422, 'Please enter a valid email address.');
    }
    const user = this.users.find((u) => u.email === email);
    if (!user || user.email_verified) {
      return {
        delivery_channel: this.mailer.isSmtpConfigured() ? 'smtp' : 'local_outbox',
        message: 'If an unverified account exists for this email, a verification code has been sent.',
      };
    }

    const deliveryChannel = await this.issueAndSendOtp(user, 'verify_email', true);
    return {
      delivery_channel: deliveryChannel,
      message: 'A new 6-digit verification code has been dispatched.',
    };
  }

  login(
    input: { email: string; password: string },
    meta: RequestClientMeta,
  ): { user: UserProfileDTO; token: string } {
    const email = (input.email ?? '').trim().toLowerCase();
    const password = input.password ?? '';

    if (!EMAIL_RE.test(email) || !password) {
      throw new AuthError(422, 'Please provide a valid email and password.');
    }

    const user = this.users.find((u) => u.email === email);
    if (!user) {
      // Constant-time mitigation against user enumeration
      verifyPassword(password, DUMMY_SALT, DUMMY_HASH);
      throw new AuthError(401, 'Invalid email or password.');
    }

    if (user.locked_until && user.locked_until > Date.now()) {
      const minutesLeft = Math.max(1, Math.ceil((user.locked_until - Date.now()) / 60_000));
      throw new AuthError(
        429,
        `Account temporarily locked due to too many failed attempts. Try again in ${minutesLeft} minute(s).`,
        'ACCOUNT_LOCKED',
      );
    }
    if (user.locked_until && user.locked_until <= Date.now()) {
      user.locked_until = null;
      user.failed_login_attempts = 0;
    }

    if (!verifyPassword(password, user.password_salt, user.password_hash)) {
      user.failed_login_attempts += 1;
      if (user.failed_login_attempts >= MAX_FAILED_LOGINS) {
        user.locked_until = Date.now() + ACCOUNT_LOCK_MS;
        this.persist();
        throw new AuthError(
          429,
          'Too many failed sign-in attempts. Account locked for 15 minutes.',
          'ACCOUNT_LOCKED',
        );
      }
      this.persist();
      throw new AuthError(401, 'Invalid email or password.');
    }

    if (!user.email_verified) {
      throw new AuthError(
        403,
        'Your email address is not verified yet. Complete email verification to sign in.',
        'EMAIL_NOT_VERIFIED',
      );
    }

    user.failed_login_attempts = 0;
    user.locked_until = null;
    user.last_login_at = new Date().toISOString();
    const { rawToken } = this.createSession(user.id, meta);
    return { user: toDto(user), token: rawToken };
  }

  async forgotPassword(input: { email: string }): Promise<{
    delivery_channel: 'smtp' | 'local_outbox';
    expires_in_minutes: number;
    message: string;
  }> {
    const email = (input.email ?? '').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) {
      throw new AuthError(422, 'Please enter a valid email address.');
    }

    const deliveryChannel: 'smtp' | 'local_outbox' = this.mailer.isSmtpConfigured()
      ? 'smtp'
      : 'local_outbox';
    const user = this.users.find((u) => u.email === email);
    if (user) {
      await this.issueAndSendOtp(user, 'reset_password', true);
    }

    // Neutral response prevents account enumeration and never leaks the OTP in HTTP output
    return {
      delivery_channel: deliveryChannel,
      expires_in_minutes: 10,
      message:
        'If an account exists for that email address, a 6-digit password reset code has been dispatched.',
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

    const user = this.users.find((u) => u.email === email);
    this.verifyOtpChallenge(user, 'reset_password', code);

    const pwErr = validatePasswordStrength(newPassword, { email, fullName: user.full_name });
    if (pwErr) {
      throw new AuthError(422, pwErr);
    }

    if (verifyPassword(newPassword, user.password_salt, user.password_hash)) {
      throw new AuthError(422, 'New password must be different from your current password.');
    }

    const { hash, salt } = hashPassword(newPassword);
    user.password_hash = hash;
    user.password_salt = salt;
    user.email_verified = true;
    user.failed_login_attempts = 0;
    user.locked_until = null;
    user.otp_challenge = null;

    for (const [tokenHash, sess] of this.sessions.entries()) {
      if (sess.user_id === user.id) {
        this.sessions.delete(tokenHash);
      }
    }
    this.persist();
    return { message: 'Password updated securely. All prior sessions have been signed out.' };
  }

  changePassword(
    rawToken: string | undefined,
    input: { current_password: string; new_password: string },
    meta: RequestClientMeta,
  ): { user: UserProfileDTO; token: string; message: string } {
    const session = this.resolveActiveSession(rawToken);
    if (!session) {
      throw new AuthError(401, 'Not authenticated.');
    }
    const user = this.users.find((u) => u.id === session.user_id);
    if (!user) {
      throw new AuthError(401, 'Not authenticated.');
    }

    if (!verifyPassword(input.current_password ?? '', user.password_salt, user.password_hash)) {
      throw new AuthError(401, 'Current password is incorrect.');
    }

    const pwErr = validatePasswordStrength(input.new_password ?? '', {
      email: user.email,
      fullName: user.full_name,
    });
    if (pwErr) {
      throw new AuthError(422, pwErr);
    }
    if (verifyPassword(input.new_password, user.password_salt, user.password_hash)) {
      throw new AuthError(422, 'New password must differ from your current password.');
    }

    const { hash, salt } = hashPassword(input.new_password);
    user.password_hash = hash;
    user.password_salt = salt;

    for (const [tokHash, sess] of this.sessions.entries()) {
      if (sess.user_id === user.id) {
        this.sessions.delete(tokHash);
      }
    }

    const { rawToken: rotatedToken } = this.createSession(user.id, meta);
    return {
      user: toDto(user),
      token: rotatedToken,
      message: 'Password updated and all other sessions signed out.',
    };
  }

  private resolveActiveSession(rawToken: string | undefined): StoredSession | null {
    if (!rawToken) return null;
    const tokenHash = hashToken(rawToken);
    const sess = this.sessions.get(tokenHash);
    if (!sess) return null;
    const now = Date.now();
    if (sess.expires_at < now) {
      this.sessions.delete(tokenHash);
      this.persist();
      return null;
    }
    sess.last_seen_at = now;
    return sess;
  }

  getUserByToken(rawToken: string | undefined): UserProfileDTO | null {
    const sess = this.resolveActiveSession(rawToken);
    if (!sess) return null;
    const user = this.users.find((u) => u.id === sess.user_id);
    return user ? toDto(user) : null;
  }

  listSessions(rawToken: string | undefined): SessionSummaryDTO[] {
    const current = this.resolveActiveSession(rawToken);
    if (!current) {
      throw new AuthError(401, 'Not authenticated.');
    }
    const now = Date.now();
    const list: SessionSummaryDTO[] = [];
    for (const sess of this.sessions.values()) {
      if (sess.user_id === current.user_id && sess.expires_at > now) {
        list.push({
          session_id: sess.session_id,
          ip_address: sess.ip_address,
          user_agent: sess.user_agent,
          created_at: new Date(sess.created_at).toISOString(),
          last_seen_at: new Date(sess.last_seen_at).toISOString(),
          expires_at: new Date(sess.expires_at).toISOString(),
          is_current: sess.session_id === current.session_id,
        });
      }
    }
    return list.sort((a, b) => (a.is_current === b.is_current ? 0 : a.is_current ? -1 : 1));
  }

  revokeSession(rawToken: string | undefined, sessionId: string): boolean {
    const current = this.resolveActiveSession(rawToken);
    if (!current) {
      throw new AuthError(401, 'Not authenticated.');
    }
    for (const [tokHash, sess] of this.sessions.entries()) {
      if (sess.user_id === current.user_id && sess.session_id === sessionId) {
        this.sessions.delete(tokHash);
        this.persist();
        return true;
      }
    }
    return false;
  }

  logoutOtherSessions(rawToken: string | undefined): number {
    const current = this.resolveActiveSession(rawToken);
    if (!current) {
      throw new AuthError(401, 'Not authenticated.');
    }
    let removed = 0;
    for (const [tokHash, sess] of this.sessions.entries()) {
      if (sess.user_id === current.user_id && tokHash !== current.token_hash) {
        this.sessions.delete(tokHash);
        removed += 1;
      }
    }
    if (removed > 0) {
      this.persist();
    }
    return removed;
  }

  logout(rawToken: string | undefined): void {
    if (!rawToken) return;
    const tokenHash = hashToken(rawToken);
    if (this.sessions.delete(tokenHash)) {
      this.persist();
    }
  }
}
