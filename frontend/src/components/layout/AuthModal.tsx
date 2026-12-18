import { useEffect, useState, type FormEvent } from 'react';
import {
  BadgeCheck,
  Check,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  LogOut,
  Mail,
  Monitor,
  ShieldAlert,
  ShieldCheck,
  User,
  UserCheck,
  X,
} from 'lucide-react';
import {
  AuthApiError,
  authService,
  EMAIL_RE,
  evaluatePasswordRules,
  FULL_NAME_RE,
  RESET_CODE_RE,
  validatePasswordError,
  type SessionSummary,
  type UserProfile,
} from '../../services/authService';
import './AuthModal.css';

export type AuthModalMode =
  | 'login'
  | 'register'
  | 'verify-email'
  | 'forgot'
  | 'reset'
  | 'profile';

type ProfileTab = 'overview' | 'password' | 'sessions';

export interface AuthModalProps {
  open: boolean;
  user: UserProfile | null;
  onClose: () => void;
  onAuthChange: (user: UserProfile | null) => void;
}

function getInitials(fullName: string): string {
  const parts = fullName
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return 'AU';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function formatTimestamp(iso: string | null): string {
  if (!iso) return 'Just now';
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

function summarizeUserAgent(ua: string): string {
  if (!ua) return 'Browser Session';
  if (ua.includes('Edg/')) return 'Microsoft Edge';
  if (ua.includes('Chrome/')) return 'Google Chrome';
  if (ua.includes('Firefox/')) return 'Mozilla Firefox';
  if (ua.includes('Safari/') && !ua.includes('Chrome')) return 'Apple Safari';
  return ua.slice(0, 36);
}

export function AuthModal({ open, user, onClose, onAuthChange }: AuthModalProps) {
  const [mode, setMode] = useState<AuthModalMode>(user ? 'profile' : 'login');
  const [profileTab, setProfileTab] = useState<ProfileTab>('overview');
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | undefined>(undefined);
  const [success, setSuccess] = useState<string | null>(null);
  const [deliveryHint, setDeliveryHint] = useState<string | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [touched, setTouched] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!open) return;
    setMode(user ? 'profile' : 'login');
    setProfileTab('overview');
    setError(null);
    setErrorCode(undefined);
    setSuccess(null);
    setDeliveryHint(null);
    setTouched({});
    setCurrentPassword('');
    setPassword('');
    setConfirmPassword('');
    setShowPassword(false);
    setShowConfirmPassword(false);
  }, [open, user]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!open || !user || mode !== 'profile' || profileTab !== 'sessions') return;
    let active = true;
    setSessionsLoading(true);
    void authService
      .listSessions()
      .then((items) => {
        if (active) setSessions(items);
      })
      .catch(() => {
        if (active) setSessions([]);
      })
      .finally(() => {
        if (active) setSessionsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, user, mode, profileTab]);

  if (!open) return null;

  const trimmedName = fullName.trim();
  const normalizedEmail = email.trim().toLowerCase();
  const pwRules = evaluatePasswordRules(password);

  const nameError =
    mode === 'register' && touched.fullName && !FULL_NAME_RE.test(trimmedName)
      ? 'Full name must be 3-80 characters using letters, spaces, dots, hyphens, or apostrophes.'
      : null;

  const emailError =
    (mode === 'login' ||
      mode === 'register' ||
      mode === 'verify-email' ||
      mode === 'forgot' ||
      mode === 'reset') &&
    touched.email &&
    !EMAIL_RE.test(normalizedEmail)
      ? 'Enter a valid email address (for example, name@example.com).'
      : null;

  const passwordPolicyError =
    (mode === 'register' || mode === 'reset' || (mode === 'profile' && profileTab === 'password')) &&
    touched.password
      ? validatePasswordError(password, {
          email: user?.email ?? normalizedEmail,
          fullName: user?.full_name ?? trimmedName,
        })
      : null;

  const confirmError =
    (mode === 'register' || mode === 'reset' || (mode === 'profile' && profileTab === 'password')) &&
    touched.confirmPassword &&
    password !== confirmPassword
      ? 'Passwords do not match.'
      : null;

  const otpError =
    (mode === 'verify-email' || mode === 'reset') &&
    touched.otpCode &&
    !RESET_CODE_RE.test(otpCode.trim())
      ? 'Enter the 6-digit numeric verification code.'
      : null;

  function switchMode(nextMode: AuthModalMode) {
    setMode(nextMode);
    setError(null);
    setErrorCode(undefined);
    setSuccess(null);
    setDeliveryHint(null);
    setTouched({});
    setCurrentPassword('');
    setPassword('');
    setConfirmPassword('');
    setOtpCode('');
    setShowPassword(false);
    setShowConfirmPassword(false);
  }

  function applyDeliveryHint(channel: 'smtp' | 'local_outbox') {
    setDeliveryHint(
      channel === 'smtp'
        ? 'Check your email inbox (or spam folder) for the 6-digit verification code.'
        : 'Local mode: SMTP_HOST is not configured, so your 6-digit verification code was logged to local-server/data/mail_outbox.log on the server.',
    );
  }

  async function handleLoginSubmit(event: FormEvent) {
    event.preventDefault();
    setTouched({ email: true, password: true });
    setError(null);
    setErrorCode(undefined);
    setSuccess(null);

    if (!EMAIL_RE.test(normalizedEmail)) {
      setError('Enter a valid email address.');
      return;
    }
    if (!password) {
      setError('Enter your password.');
      return;
    }

    setSubmitting(true);
    try {
      const session = await authService.login(normalizedEmail, password);
      onAuthChange(session.user);
      setSuccess(`Signed in securely as ${session.user.full_name}.`);
      setMode('profile');
      setProfileTab('overview');
    } catch (err) {
      if (err instanceof AuthApiError) {
        setError(err.message);
        setErrorCode(err.code);
      } else {
        setError(err instanceof Error ? err.message : 'Unable to sign in.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRegisterSubmit(event: FormEvent) {
    event.preventDefault();
    setTouched({ fullName: true, email: true, password: true, confirmPassword: true });
    setError(null);
    setErrorCode(undefined);
    setSuccess(null);

    if (!FULL_NAME_RE.test(trimmedName)) {
      setError('Full name must be 3-80 characters using letters, spaces, dots, hyphens, or apostrophes.');
      return;
    }
    if (!EMAIL_RE.test(normalizedEmail)) {
      setError('Enter a valid email address.');
      return;
    }
    const policyErr = validatePasswordError(password, {
      email: normalizedEmail,
      fullName: trimmedName,
    });
    if (policyErr) {
      setError(policyErr);
      return;
    }
    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await authService.register(trimmedName, normalizedEmail, password);
      setPassword('');
      setConfirmPassword('');
      setOtpCode('');
      setTouched({});
      setSuccess(res.message);
      applyDeliveryHint(res.delivery_channel);
      setMode('verify-email');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create account.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleVerifyEmailSubmit(event: FormEvent) {
    event.preventDefault();
    setTouched({ email: true, otpCode: true });
    setError(null);
    setErrorCode(undefined);
    setSuccess(null);

    if (!EMAIL_RE.test(normalizedEmail)) {
      setError('Enter a valid email address.');
      return;
    }
    if (!RESET_CODE_RE.test(otpCode.trim())) {
      setError('Enter the 6-digit verification code.');
      return;
    }

    setSubmitting(true);
    try {
      const session = await authService.verifyEmail(normalizedEmail, otpCode.trim());
      onAuthChange(session.user);
      setOtpCode('');
      setDeliveryHint(null);
      setSuccess('Email verified and HttpOnly session established.');
      setMode('profile');
      setProfileTab('overview');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Verification failed.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleResendVerification() {
    setError(null);
    setSuccess(null);
    if (!EMAIL_RE.test(normalizedEmail)) {
      setError('Enter your registered email address first.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await authService.resendVerification(normalizedEmail);
      setSuccess(res.message);
      applyDeliveryHint(res.delivery_channel);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to resend code.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleForgotSubmit(event: FormEvent) {
    event.preventDefault();
    setTouched({ email: true });
    setError(null);
    setSuccess(null);

    if (!EMAIL_RE.test(normalizedEmail)) {
      setError('Enter a valid email address.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await authService.forgotPassword(normalizedEmail);
      setOtpCode('');
      setPassword('');
      setConfirmPassword('');
      setTouched({});
      setSuccess(res.message);
      applyDeliveryHint(res.delivery_channel);
      setMode('reset');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to start password reset.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleResetSubmit(event: FormEvent) {
    event.preventDefault();
    setTouched({ email: true, otpCode: true, password: true, confirmPassword: true });
    setError(null);
    setSuccess(null);

    if (!EMAIL_RE.test(normalizedEmail)) {
      setError('Enter a valid email address.');
      return;
    }
    if (!RESET_CODE_RE.test(otpCode.trim())) {
      setError('Reset code must be a 6-digit number.');
      return;
    }
    const policyErr = validatePasswordError(password, { email: normalizedEmail });
    if (policyErr) {
      setError(policyErr);
      return;
    }
    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await authService.resetPassword(normalizedEmail, otpCode.trim(), password);
      setOtpCode('');
      setPassword('');
      setConfirmPassword('');
      setDeliveryHint(null);
      setTouched({});
      setSuccess(res.message);
      setMode('login');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reset password.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleChangePasswordSubmit(event: FormEvent) {
    event.preventDefault();
    setTouched({ currentPassword: true, password: true, confirmPassword: true });
    setError(null);
    setSuccess(null);

    if (!currentPassword) {
      setError('Enter your current password.');
      return;
    }
    const policyErr = validatePasswordError(password, {
      email: user?.email,
      fullName: user?.full_name,
    });
    if (policyErr) {
      setError(policyErr);
      return;
    }
    if (password !== confirmPassword) {
      setError('New passwords do not match.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await authService.changePassword(currentPassword, password);
      onAuthChange(res.user);
      setCurrentPassword('');
      setPassword('');
      setConfirmPassword('');
      setTouched({});
      setSuccess(res.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to change password.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRevokeSession(sessionId: string) {
    setError(null);
    try {
      await authService.revokeSession(sessionId);
      setSessions((prev) => prev.filter((s) => s.session_id !== sessionId));
      setSuccess('Session revoked.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to revoke session.');
    }
  }

  async function handleLogoutOtherDevices() {
    setError(null);
    setSubmitting(true);
    try {
      const res = await authService.logoutOtherSessions();
      const updated = await authService.listSessions();
      setSessions(updated);
      setSuccess(`Signed out ${res.revoked_count} other active session(s).`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sign out other devices.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleLogout() {
    setSubmitting(true);
    try {
      await authService.logout();
      onAuthChange(null);
      setSuccess('Signed out securely and cleared session cookies.');
      setMode('login');
    } finally {
      setSubmitting(false);
    }
  }

  const headerTitle =
    mode === 'profile'
      ? 'Workspace Account & Security'
      : mode === 'register'
        ? 'Create Verified Account'
        : mode === 'verify-email'
          ? 'Verify Email Address'
          : mode === 'forgot'
            ? 'Recover Account Access'
            : mode === 'reset'
              ? 'Reset Password'
              : 'Sign In to AU Compass';

  const headerSubtitle =
    mode === 'profile'
      ? 'HttpOnly cookie session • Scrypt password protection • Active device controls'
      : mode === 'verify-email'
        ? 'Step 2 of 2: Verify your email ownership before first sign-in'
        : mode === 'forgot'
          ? 'Dispatches a short-lived 6-digit verification code via mail'
          : mode === 'reset'
            ? 'Verify 6-digit code and revoke all existing device sessions'
            : 'Verified email required • Account lockout & brute-force protection enabled';

  return (
    <div
      className="auth-modal__backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="auth-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="auth-modal-title"
      >
        <div className="auth-modal__header">
          <div className="auth-modal__title-wrap">
            <span className="auth-modal__brand-icon" aria-hidden="true">
              {mode === 'profile' ? (
                <UserCheck size={18} strokeWidth={2} />
              ) : mode === 'forgot' || mode === 'reset' || mode === 'verify-email' ? (
                <KeyRound size={18} strokeWidth={2} />
              ) : (
                <ShieldCheck size={18} strokeWidth={2} />
              )}
            </span>
            <div>
              <h2 id="auth-modal-title" className="auth-modal__title">
                {headerTitle}
              </h2>
              <p className="auth-modal__subtitle">{headerSubtitle}</p>
            </div>
          </div>
          <button
            type="button"
            className="auth-modal__close"
            onClick={onClose}
            aria-label="Close account modal"
          >
            <X size={18} />
          </button>
        </div>

        {!user && (mode === 'login' || mode === 'register') && (
          <div className="auth-modal__tabs" role="tablist" aria-label="Account actions">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'login'}
              className={`auth-modal__tab${mode === 'login' ? ' auth-modal__tab--active' : ''}`}
              onClick={() => switchMode('login')}
            >
              Sign In
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'register'}
              className={`auth-modal__tab${mode === 'register' ? ' auth-modal__tab--active' : ''}`}
              onClick={() => switchMode('register')}
            >
              Create Account
            </button>
          </div>
        )}

        {user && mode === 'profile' && (
          <div className="auth-modal__tabs" role="tablist" aria-label="Account security tabs">
            <button
              type="button"
              role="tab"
              aria-selected={profileTab === 'overview'}
              className={`auth-modal__tab${profileTab === 'overview' ? ' auth-modal__tab--active' : ''}`}
              onClick={() => {
                setProfileTab('overview');
                setError(null);
              }}
            >
              Profile
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={profileTab === 'password'}
              className={`auth-modal__tab${profileTab === 'password' ? ' auth-modal__tab--active' : ''}`}
              onClick={() => {
                setProfileTab('password');
                setError(null);
                setSuccess(null);
              }}
            >
              Change Password
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={profileTab === 'sessions'}
              className={`auth-modal__tab${profileTab === 'sessions' ? ' auth-modal__tab--active' : ''}`}
              onClick={() => {
                setProfileTab('sessions');
                setError(null);
                setSuccess(null);
              }}
            >
              Active Sessions
            </button>
          </div>
        )}

        <div className="auth-modal__body">
          <div className="auth-modal__notice">
            <ShieldAlert size={15} className="auth-modal__notice-icon" aria-hidden="true" />
            <span>
              <strong>Discovery Workspace Only:</strong> Never enter your real AU Bank NetBanking
              password, ATM PIN, OTP, or card credentials here.
            </span>
          </div>

          {error && (
            <div className="auth-modal__banner auth-modal__banner--error" role="alert">
              <span>{error}</span>
              {errorCode === 'EMAIL_NOT_VERIFIED' && (
                <button
                  type="button"
                  className="auth-modal__link-btn"
                  onClick={() => {
                    setError(null);
                    setErrorCode(undefined);
                    setMode('verify-email');
                  }}
                >
                  Verify your email address now
                </button>
              )}
            </div>
          )}

          {success && (
            <div className="auth-modal__banner auth-modal__banner--success" role="status">
              <span>{success}</span>
            </div>
          )}

          {deliveryHint && (
            <div className="auth-modal__banner auth-modal__banner--info">
              <span>{deliveryHint}</span>
            </div>
          )}

          {mode === 'profile' && user && profileTab === 'overview' && (
            <>
              <div className="auth-modal__profile-card">
                <span className="auth-modal__avatar" aria-hidden="true">
                  {getInitials(user.full_name)}
                </span>
                <div>
                  <div className="auth-modal__profile-name-row">
                    <p className="auth-modal__profile-name">{user.full_name}</p>
                    {user.email_verified && (
                      <span className="auth-modal__verified-badge">
                        <BadgeCheck size={12} />
                        Verified
                      </span>
                    )}
                  </div>
                  <p className="auth-modal__profile-email">{user.email}</p>
                </div>
              </div>

              <div className="auth-modal__meta-list">
                <div className="auth-modal__meta-row">
                  <span className="auth-modal__meta-key">Account ID</span>
                  <span className="auth-modal__meta-val">{user.id}</span>
                </div>
                <div className="auth-modal__meta-row">
                  <span className="auth-modal__meta-key">Session Security</span>
                  <span className="auth-modal__meta-val">HttpOnly Cookie + CSRF</span>
                </div>
                <div className="auth-modal__meta-row">
                  <span className="auth-modal__meta-key">Account Created</span>
                  <span className="auth-modal__meta-val">{formatTimestamp(user.created_at)}</span>
                </div>
                <div className="auth-modal__meta-row">
                  <span className="auth-modal__meta-key">Last Sign-In</span>
                  <span className="auth-modal__meta-val">{formatTimestamp(user.last_login_at)}</span>
                </div>
              </div>

              <div className="auth-modal__profile-actions">
                <button type="button" className="auth-modal__secondary-btn" onClick={onClose}>
                  Close
                </button>
                <button
                  type="button"
                  className="auth-modal__submit"
                  style={{ padding: '0 1rem' }}
                  onClick={handleLogout}
                  disabled={submitting}
                >
                  <LogOut size={15} />
                  <span>{submitting ? 'Signing out...' : 'Sign Out'}</span>
                </button>
              </div>
            </>
          )}

          {mode === 'profile' && user && profileTab === 'password' && (
            <form className="auth-modal__form" onSubmit={handleChangePasswordSubmit} noValidate>
              <div className="auth-modal__field">
                <label className="auth-modal__label" htmlFor="auth-chg-current">
                  Current Password
                </label>
                <div className="auth-modal__input-wrap">
                  <Lock size={15} className="auth-modal__input-icon" aria-hidden="true" />
                  <input
                    id="auth-chg-current"
                    type="password"
                    autoComplete="current-password"
                    className="auth-modal__input"
                    placeholder="Enter current password"
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                  />
                </div>
              </div>

              <div className="auth-modal__field">
                <label className="auth-modal__label" htmlFor="auth-chg-new">
                  New Password
                </label>
                <div className="auth-modal__input-wrap">
                  <Lock size={15} className="auth-modal__input-icon" aria-hidden="true" />
                  <input
                    id="auth-chg-new"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    className={`auth-modal__input${passwordPolicyError ? ' auth-modal__input--invalid' : ''}`}
                    placeholder="10+ chars, mixed case, digit & symbol"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    onBlur={() => setTouched((prev) => ({ ...prev, password: true }))}
                  />
                  <button
                    type="button"
                    className="auth-modal__toggle-pw"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                  >
                    {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                </div>
                {passwordPolicyError && (
                  <p className="auth-modal__field-hint">{passwordPolicyError}</p>
                )}
                <div className="auth-modal__rules">
                  <span className={`auth-modal__rule${pwRules.minLength ? ' auth-modal__rule--ok' : ''}`}>
                    {pwRules.minLength ? <Check size={12} /> : <X size={12} />}
                    10-72 characters
                  </span>
                  <span className={`auth-modal__rule${pwRules.hasUppercase ? ' auth-modal__rule--ok' : ''}`}>
                    {pwRules.hasUppercase ? <Check size={12} /> : <X size={12} />}
                    1 uppercase (A-Z)
                  </span>
                  <span className={`auth-modal__rule${pwRules.hasLowercase ? ' auth-modal__rule--ok' : ''}`}>
                    {pwRules.hasLowercase ? <Check size={12} /> : <X size={12} />}
                    1 lowercase (a-z)
                  </span>
                  <span className={`auth-modal__rule${pwRules.hasDigit ? ' auth-modal__rule--ok' : ''}`}>
                    {pwRules.hasDigit ? <Check size={12} /> : <X size={12} />}
                    1 number (0-9)
                  </span>
                  <span className={`auth-modal__rule${pwRules.hasSpecial ? ' auth-modal__rule--ok' : ''}`}>
                    {pwRules.hasSpecial ? <Check size={12} /> : <X size={12} />}
                    1 symbol (!@#$%)
                  </span>
                  <span className={`auth-modal__rule${pwRules.noEdgeSpaces ? ' auth-modal__rule--ok' : ''}`}>
                    {pwRules.noEdgeSpaces ? <Check size={12} /> : <X size={12} />}
                    No leading/trailing spaces
                  </span>
                </div>
              </div>

              <div className="auth-modal__field">
                <label className="auth-modal__label" htmlFor="auth-chg-confirm">
                  Confirm New Password
                </label>
                <div className="auth-modal__input-wrap">
                  <Lock size={15} className="auth-modal__input-icon" aria-hidden="true" />
                  <input
                    id="auth-chg-confirm"
                    type={showConfirmPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    className={`auth-modal__input${confirmError ? ' auth-modal__input--invalid' : ''}`}
                    placeholder="Re-enter new password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    onBlur={() => setTouched((prev) => ({ ...prev, confirmPassword: true }))}
                  />
                  <button
                    type="button"
                    className="auth-modal__toggle-pw"
                    onClick={() => setShowConfirmPassword((v) => !v)}
                    aria-label={showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'}
                  >
                    {showConfirmPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                </div>
                {confirmError && <p className="auth-modal__field-hint">{confirmError}</p>}
              </div>

              <button type="submit" className="auth-modal__submit" disabled={submitting}>
                {submitting ? 'Updating password...' : 'Update Password & Rotate Session'}
              </button>
            </form>
          )}

          {mode === 'profile' && user && profileTab === 'sessions' && (
            <>
              {sessionsLoading ? (
                <p className="auth-modal__subtitle">Loading active sessions...</p>
              ) : (
                <div className="auth-modal__sessions-list">
                  {sessions.map((sess) => (
                    <div key={sess.session_id} className="auth-modal__session-card">
                      <div>
                        <p className="auth-modal__session-title">
                          <Monitor size={14} />
                          <span>{summarizeUserAgent(sess.user_agent)}</span>
                          {sess.is_current && (
                            <span className="auth-modal__verified-badge">Current</span>
                          )}
                        </p>
                        <p className="auth-modal__session-meta">
                          IP: {sess.ip_address} • Active: {formatTimestamp(sess.last_seen_at)}
                        </p>
                      </div>
                      {!sess.is_current && (
                        <button
                          type="button"
                          className="auth-modal__secondary-btn"
                          onClick={() => handleRevokeSession(sess.session_id)}
                        >
                          Revoke
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}

              <div className="auth-modal__profile-actions">
                <button
                  type="button"
                  className="auth-modal__secondary-btn"
                  onClick={handleLogoutOtherDevices}
                  disabled={submitting || sessions.length <= 1}
                >
                  Sign Out Other Devices
                </button>
              </div>
            </>
          )}

          {mode === 'login' && (
            <form className="auth-modal__form" onSubmit={handleLoginSubmit} noValidate>
              <div className="auth-modal__field">
                <label className="auth-modal__label" htmlFor="auth-login-email">
                  Email Address
                </label>
                <div className="auth-modal__input-wrap">
                  <Mail size={15} className="auth-modal__input-icon" aria-hidden="true" />
                  <input
                    id="auth-login-email"
                    type="email"
                    autoComplete="email"
                    className={`auth-modal__input${emailError ? ' auth-modal__input--invalid' : ''}`}
                    placeholder="you@example.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    onBlur={() => setTouched((prev) => ({ ...prev, email: true }))}
                  />
                </div>
                {emailError && <p className="auth-modal__field-hint">{emailError}</p>}
              </div>

              <div className="auth-modal__field">
                <div className="auth-modal__label-row">
                  <label className="auth-modal__label" htmlFor="auth-login-password">
                    Password
                  </label>
                  <button
                    type="button"
                    className="auth-modal__link-btn"
                    onClick={() => switchMode('forgot')}
                  >
                    Forgot password?
                  </button>
                </div>
                <div className="auth-modal__input-wrap">
                  <Lock size={15} className="auth-modal__input-icon" aria-hidden="true" />
                  <input
                    id="auth-login-password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    className="auth-modal__input"
                    placeholder="Enter your password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                  <button
                    type="button"
                    className="auth-modal__toggle-pw"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                  >
                    {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                </div>
              </div>

              <button type="submit" className="auth-modal__submit" disabled={submitting}>
                {submitting ? 'Verifying credentials...' : 'Sign In Securely'}
              </button>

              <div className="auth-modal__footer-link">
                <button
                  type="button"
                  className="auth-modal__link-btn"
                  onClick={() => switchMode('verify-email')}
                >
                  Verify pending email
                </button>
                <button
                  type="button"
                  className="auth-modal__link-btn"
                  onClick={() => switchMode('register')}
                >
                  Create an account
                </button>
              </div>
            </form>
          )}

          {mode === 'register' && (
            <form className="auth-modal__form" onSubmit={handleRegisterSubmit} noValidate>
              <div className="auth-modal__field">
                <label className="auth-modal__label" htmlFor="auth-reg-name">
                  Full Name
                </label>
                <div className="auth-modal__input-wrap">
                  <User size={15} className="auth-modal__input-icon" aria-hidden="true" />
                  <input
                    id="auth-reg-name"
                    type="text"
                    autoComplete="name"
                    className={`auth-modal__input${nameError ? ' auth-modal__input--invalid' : ''}`}
                    placeholder="e.g. Yaswanth Dandu"
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    onBlur={() => setTouched((prev) => ({ ...prev, fullName: true }))}
                  />
                </div>
                {nameError && <p className="auth-modal__field-hint">{nameError}</p>}
              </div>

              <div className="auth-modal__field">
                <label className="auth-modal__label" htmlFor="auth-reg-email">
                  Email Address
                </label>
                <div className="auth-modal__input-wrap">
                  <Mail size={15} className="auth-modal__input-icon" aria-hidden="true" />
                  <input
                    id="auth-reg-email"
                    type="email"
                    autoComplete="email"
                    className={`auth-modal__input${emailError ? ' auth-modal__input--invalid' : ''}`}
                    placeholder="you@example.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    onBlur={() => setTouched((prev) => ({ ...prev, email: true }))}
                  />
                </div>
                {emailError && <p className="auth-modal__field-hint">{emailError}</p>}
              </div>

              <div className="auth-modal__field">
                <label className="auth-modal__label" htmlFor="auth-reg-password">
                  Password
                </label>
                <div className="auth-modal__input-wrap">
                  <Lock size={15} className="auth-modal__input-icon" aria-hidden="true" />
                  <input
                    id="auth-reg-password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    className={`auth-modal__input${passwordPolicyError ? ' auth-modal__input--invalid' : ''}`}
                    placeholder="10+ chars, uppercase, lowercase, digit & symbol"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    onBlur={() => setTouched((prev) => ({ ...prev, password: true }))}
                  />
                  <button
                    type="button"
                    className="auth-modal__toggle-pw"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                  >
                    {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                </div>
                {passwordPolicyError && (
                  <p className="auth-modal__field-hint">{passwordPolicyError}</p>
                )}
                <div className="auth-modal__rules" aria-label="Password strength requirements">
                  <span className={`auth-modal__rule${pwRules.minLength ? ' auth-modal__rule--ok' : ''}`}>
                    {pwRules.minLength ? <Check size={12} /> : <X size={12} />}
                    10-72 characters
                  </span>
                  <span className={`auth-modal__rule${pwRules.hasUppercase ? ' auth-modal__rule--ok' : ''}`}>
                    {pwRules.hasUppercase ? <Check size={12} /> : <X size={12} />}
                    1 uppercase (A-Z)
                  </span>
                  <span className={`auth-modal__rule${pwRules.hasLowercase ? ' auth-modal__rule--ok' : ''}`}>
                    {pwRules.hasLowercase ? <Check size={12} /> : <X size={12} />}
                    1 lowercase (a-z)
                  </span>
                  <span className={`auth-modal__rule${pwRules.hasDigit ? ' auth-modal__rule--ok' : ''}`}>
                    {pwRules.hasDigit ? <Check size={12} /> : <X size={12} />}
                    1 number (0-9)
                  </span>
                  <span className={`auth-modal__rule${pwRules.hasSpecial ? ' auth-modal__rule--ok' : ''}`}>
                    {pwRules.hasSpecial ? <Check size={12} /> : <X size={12} />}
                    1 symbol (!@#$%)
                  </span>
                  <span className={`auth-modal__rule${pwRules.noEdgeSpaces ? ' auth-modal__rule--ok' : ''}`}>
                    {pwRules.noEdgeSpaces ? <Check size={12} /> : <X size={12} />}
                    No leading/trailing spaces
                  </span>
                </div>
              </div>

              <div className="auth-modal__field">
                <label className="auth-modal__label" htmlFor="auth-reg-confirm">
                  Confirm Password
                </label>
                <div className="auth-modal__input-wrap">
                  <Lock size={15} className="auth-modal__input-icon" aria-hidden="true" />
                  <input
                    id="auth-reg-confirm"
                    type={showConfirmPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    className={`auth-modal__input${confirmError ? ' auth-modal__input--invalid' : ''}`}
                    placeholder="Re-enter your password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    onBlur={() => setTouched((prev) => ({ ...prev, confirmPassword: true }))}
                  />
                  <button
                    type="button"
                    className="auth-modal__toggle-pw"
                    onClick={() => setShowConfirmPassword((v) => !v)}
                    aria-label={showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'}
                  >
                    {showConfirmPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                </div>
                {confirmError && <p className="auth-modal__field-hint">{confirmError}</p>}
              </div>

              <button type="submit" className="auth-modal__submit" disabled={submitting}>
                {submitting ? 'Creating account...' : 'Create Account & Send Verification Code'}
              </button>

              <div className="auth-modal__footer-link">
                <span>Already have an account?</span>
                <button
                  type="button"
                  className="auth-modal__link-btn"
                  onClick={() => switchMode('login')}
                >
                  Sign in
                </button>
              </div>
            </form>
          )}

          {mode === 'verify-email' && (
            <form className="auth-modal__form" onSubmit={handleVerifyEmailSubmit} noValidate>
              <div className="auth-modal__field">
                <label className="auth-modal__label" htmlFor="auth-verify-email">
                  Email Address
                </label>
                <div className="auth-modal__input-wrap">
                  <Mail size={15} className="auth-modal__input-icon" aria-hidden="true" />
                  <input
                    id="auth-verify-email"
                    type="email"
                    autoComplete="email"
                    className={`auth-modal__input${emailError ? ' auth-modal__input--invalid' : ''}`}
                    placeholder="you@example.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    onBlur={() => setTouched((prev) => ({ ...prev, email: true }))}
                  />
                </div>
                {emailError && <p className="auth-modal__field-hint">{emailError}</p>}
              </div>

              <div className="auth-modal__field">
                <label className="auth-modal__label" htmlFor="auth-verify-code">
                  6-Digit Email Verification Code
                </label>
                <div className="auth-modal__input-wrap">
                  <KeyRound size={15} className="auth-modal__input-icon" aria-hidden="true" />
                  <input
                    id="auth-verify-code"
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    autoComplete="one-time-code"
                    className={`auth-modal__input auth-modal__input--code${otpError ? ' auth-modal__input--invalid' : ''}`}
                    placeholder="000000"
                    value={otpCode}
                    onChange={(e) => setOtpCode(e.target.value.replace(/[^\d]/g, '').slice(0, 6))}
                    onBlur={() => setTouched((prev) => ({ ...prev, otpCode: true }))}
                  />
                </div>
                {otpError && <p className="auth-modal__field-hint">{otpError}</p>}
              </div>

              <button type="submit" className="auth-modal__submit" disabled={submitting}>
                {submitting ? 'Verifying code...' : 'Verify Email & Sign In'}
              </button>

              <div className="auth-modal__footer-link">
                <button
                  type="button"
                  className="auth-modal__link-btn"
                  onClick={handleResendVerification}
                  disabled={submitting}
                >
                  Resend verification code
                </button>
                <button
                  type="button"
                  className="auth-modal__link-btn"
                  onClick={() => switchMode('login')}
                >
                  Back to Sign In
                </button>
              </div>
            </form>
          )}

          {mode === 'forgot' && (
            <form className="auth-modal__form" onSubmit={handleForgotSubmit} noValidate>
              <div className="auth-modal__field">
                <label className="auth-modal__label" htmlFor="auth-forgot-email">
                  Registered Email Address
                </label>
                <div className="auth-modal__input-wrap">
                  <Mail size={15} className="auth-modal__input-icon" aria-hidden="true" />
                  <input
                    id="auth-forgot-email"
                    type="email"
                    autoComplete="email"
                    className={`auth-modal__input${emailError ? ' auth-modal__input--invalid' : ''}`}
                    placeholder="you@example.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    onBlur={() => setTouched((prev) => ({ ...prev, email: true }))}
                  />
                </div>
                {emailError && <p className="auth-modal__field-hint">{emailError}</p>}
              </div>

              <button type="submit" className="auth-modal__submit" disabled={submitting}>
                {submitting ? 'Dispatching reset code...' : 'Send 6-Digit Reset Code'}
              </button>

              <div className="auth-modal__footer-link">
                <button
                  type="button"
                  className="auth-modal__link-btn"
                  onClick={() => switchMode('login')}
                >
                  Back to Sign In
                </button>
                <button
                  type="button"
                  className="auth-modal__link-btn"
                  onClick={() => switchMode('reset')}
                >
                  Already have a code?
                </button>
              </div>
            </form>
          )}

          {mode === 'reset' && (
            <form className="auth-modal__form" onSubmit={handleResetSubmit} noValidate>
              <div className="auth-modal__field">
                <label className="auth-modal__label" htmlFor="auth-reset-email">
                  Registered Email Address
                </label>
                <div className="auth-modal__input-wrap">
                  <Mail size={15} className="auth-modal__input-icon" aria-hidden="true" />
                  <input
                    id="auth-reset-email"
                    type="email"
                    autoComplete="email"
                    className={`auth-modal__input${emailError ? ' auth-modal__input--invalid' : ''}`}
                    placeholder="you@example.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    onBlur={() => setTouched((prev) => ({ ...prev, email: true }))}
                  />
                </div>
                {emailError && <p className="auth-modal__field-hint">{emailError}</p>}
              </div>

              <div className="auth-modal__field">
                <label className="auth-modal__label" htmlFor="auth-reset-code">
                  6-Digit Verification Code
                </label>
                <div className="auth-modal__input-wrap">
                  <KeyRound size={15} className="auth-modal__input-icon" aria-hidden="true" />
                  <input
                    id="auth-reset-code"
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    autoComplete="one-time-code"
                    className={`auth-modal__input auth-modal__input--code${otpError ? ' auth-modal__input--invalid' : ''}`}
                    placeholder="000000"
                    value={otpCode}
                    onChange={(e) => setOtpCode(e.target.value.replace(/[^\d]/g, '').slice(0, 6))}
                    onBlur={() => setTouched((prev) => ({ ...prev, otpCode: true }))}
                  />
                </div>
                {otpError && <p className="auth-modal__field-hint">{otpError}</p>}
              </div>

              <div className="auth-modal__field">
                <label className="auth-modal__label" htmlFor="auth-reset-password">
                  New Password
                </label>
                <div className="auth-modal__input-wrap">
                  <Lock size={15} className="auth-modal__input-icon" aria-hidden="true" />
                  <input
                    id="auth-reset-password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    className={`auth-modal__input${passwordPolicyError ? ' auth-modal__input--invalid' : ''}`}
                    placeholder="Choose a new strong password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    onBlur={() => setTouched((prev) => ({ ...prev, password: true }))}
                  />
                  <button
                    type="button"
                    className="auth-modal__toggle-pw"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                  >
                    {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                </div>
                {passwordPolicyError && (
                  <p className="auth-modal__field-hint">{passwordPolicyError}</p>
                )}
                <div className="auth-modal__rules" aria-label="Password strength requirements">
                  <span className={`auth-modal__rule${pwRules.minLength ? ' auth-modal__rule--ok' : ''}`}>
                    {pwRules.minLength ? <Check size={12} /> : <X size={12} />}
                    10-72 characters
                  </span>
                  <span className={`auth-modal__rule${pwRules.hasUppercase ? ' auth-modal__rule--ok' : ''}`}>
                    {pwRules.hasUppercase ? <Check size={12} /> : <X size={12} />}
                    1 uppercase (A-Z)
                  </span>
                  <span className={`auth-modal__rule${pwRules.hasLowercase ? ' auth-modal__rule--ok' : ''}`}>
                    {pwRules.hasLowercase ? <Check size={12} /> : <X size={12} />}
                    1 lowercase (a-z)
                  </span>
                  <span className={`auth-modal__rule${pwRules.hasDigit ? ' auth-modal__rule--ok' : ''}`}>
                    {pwRules.hasDigit ? <Check size={12} /> : <X size={12} />}
                    1 number (0-9)
                  </span>
                  <span className={`auth-modal__rule${pwRules.hasSpecial ? ' auth-modal__rule--ok' : ''}`}>
                    {pwRules.hasSpecial ? <Check size={12} /> : <X size={12} />}
                    1 symbol (!@#$%)
                  </span>
                  <span className={`auth-modal__rule${pwRules.noEdgeSpaces ? ' auth-modal__rule--ok' : ''}`}>
                    {pwRules.noEdgeSpaces ? <Check size={12} /> : <X size={12} />}
                    No leading/trailing spaces
                  </span>
                </div>
              </div>

              <div className="auth-modal__field">
                <label className="auth-modal__label" htmlFor="auth-reset-confirm">
                  Confirm New Password
                </label>
                <div className="auth-modal__input-wrap">
                  <Lock size={15} className="auth-modal__input-icon" aria-hidden="true" />
                  <input
                    id="auth-reset-confirm"
                    type={showConfirmPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    className={`auth-modal__input${confirmError ? ' auth-modal__input--invalid' : ''}`}
                    placeholder="Re-enter your new password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    onBlur={() => setTouched((prev) => ({ ...prev, confirmPassword: true }))}
                  />
                  <button
                    type="button"
                    className="auth-modal__toggle-pw"
                    onClick={() => setShowConfirmPassword((v) => !v)}
                    aria-label={showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'}
                  >
                    {showConfirmPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                </div>
                {confirmError && <p className="auth-modal__field-hint">{confirmError}</p>}
              </div>

              <button type="submit" className="auth-modal__submit" disabled={submitting}>
                {submitting ? 'Updating password...' : 'Update Password'}
              </button>

              <div className="auth-modal__footer-link">
                <button
                  type="button"
                  className="auth-modal__link-btn"
                  onClick={() => switchMode('forgot')}
                >
                  Request new code
                </button>
                <button
                  type="button"
                  className="auth-modal__link-btn"
                  onClick={() => switchMode('login')}
                >
                  Back to Sign In
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
