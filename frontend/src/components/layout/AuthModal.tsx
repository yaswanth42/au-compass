import { useEffect, useState, type FormEvent } from 'react';
import {
  Check,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  LogOut,
  Mail,
  ShieldAlert,
  User,
  UserCheck,
  X,
} from 'lucide-react';
import {
  authService,
  EMAIL_RE,
  evaluatePasswordRules,
  FULL_NAME_RE,
  RESET_CODE_RE,
  validatePasswordError,
  type UserProfile,
} from '../../services/authService';
import './AuthModal.css';

export type AuthModalMode = 'login' | 'register' | 'forgot' | 'reset' | 'profile';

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

export function AuthModal({ open, user, onClose, onAuthChange }: AuthModalProps) {
  const [mode, setMode] = useState<AuthModalMode>(user ? 'profile' : 'login');
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [resetCode, setResetCode] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [demoResetCode, setDemoResetCode] = useState<string | null>(null);
  const [touched, setTouched] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!open) return;
    setMode(user ? 'profile' : 'login');
    setError(null);
    setSuccess(null);
    setTouched({});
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

  if (!open) return null;

  const trimmedName = fullName.trim();
  const normalizedEmail = email.trim().toLowerCase();
  const pwRules = evaluatePasswordRules(password);

  const nameError =
    mode === 'register' && touched.fullName && !FULL_NAME_RE.test(trimmedName)
      ? 'Full name must be 3-80 characters using letters, spaces, dots, hyphens, or apostrophes.'
      : null;

  const emailError =
    (mode === 'login' || mode === 'register' || mode === 'forgot' || mode === 'reset') &&
    touched.email &&
    !EMAIL_RE.test(normalizedEmail)
      ? 'Enter a valid email address (for example, name@example.com).'
      : null;

  const passwordPolicyError =
    (mode === 'register' || mode === 'reset') && touched.password
      ? validatePasswordError(password)
      : null;

  const confirmError =
    (mode === 'register' || mode === 'reset') &&
    touched.confirmPassword &&
    password !== confirmPassword
      ? 'Passwords do not match.'
      : null;

  const resetCodeError =
    mode === 'reset' && touched.resetCode && !RESET_CODE_RE.test(resetCode.trim())
      ? 'Enter the 6-digit numeric reset code.'
      : null;

  function switchMode(nextMode: AuthModalMode) {
    setMode(nextMode);
    setError(null);
    setSuccess(null);
    setTouched({});
    setPassword('');
    setConfirmPassword('');
    setShowPassword(false);
    setShowConfirmPassword(false);
    if (nextMode !== 'reset') {
      setDemoResetCode(null);
    }
  }

  async function handleLoginSubmit(event: FormEvent) {
    event.preventDefault();
    setTouched({ email: true, password: true });
    setError(null);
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
      setSuccess(`Signed in as ${session.user.full_name}.`);
      setMode('profile');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sign in.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRegisterSubmit(event: FormEvent) {
    event.preventDefault();
    setTouched({ fullName: true, email: true, password: true, confirmPassword: true });
    setError(null);
    setSuccess(null);

    if (!FULL_NAME_RE.test(trimmedName)) {
      setError('Full name must be 3-80 characters using letters, spaces, dots, hyphens, or apostrophes.');
      return;
    }
    if (!EMAIL_RE.test(normalizedEmail)) {
      setError('Enter a valid email address.');
      return;
    }
    const policyErr = validatePasswordError(password);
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
      const session = await authService.register(trimmedName, normalizedEmail, password);
      onAuthChange(session.user);
      setSuccess('Workspace account created and signed in.');
      setMode('profile');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create account.');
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
      setDemoResetCode(res.demo_reset_code ?? null);
      setResetCode('');
      setPassword('');
      setConfirmPassword('');
      setTouched({});
      setSuccess(res.message);
      setMode('reset');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to start password reset.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleResetSubmit(event: FormEvent) {
    event.preventDefault();
    setTouched({ email: true, resetCode: true, password: true, confirmPassword: true });
    setError(null);
    setSuccess(null);

    if (!EMAIL_RE.test(normalizedEmail)) {
      setError('Enter a valid email address.');
      return;
    }
    if (!RESET_CODE_RE.test(resetCode.trim())) {
      setError('Reset code must be a 6-digit number.');
      return;
    }
    const policyErr = validatePasswordError(password);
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
      const res = await authService.resetPassword(normalizedEmail, resetCode.trim(), password);
      setDemoResetCode(null);
      setResetCode('');
      setPassword('');
      setConfirmPassword('');
      setTouched({});
      setSuccess(res.message);
      setMode('login');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reset password.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleLogout() {
    setSubmitting(true);
    try {
      await authService.logout();
      onAuthChange(null);
      setSuccess('Signed out of your workspace profile.');
      setMode('login');
    } finally {
      setSubmitting(false);
    }
  }

  const headerTitle =
    mode === 'profile'
      ? 'Discovery Workspace Profile'
      : mode === 'register'
        ? 'Create Workspace Account'
        : mode === 'forgot'
          ? 'Forgot Password'
          : mode === 'reset'
            ? 'Reset Password'
            : 'Sign In to Workspace';

  const headerSubtitle =
    mode === 'profile'
      ? 'Signed-in profile for your AU Compass local session'
      : mode === 'forgot'
        ? 'Request a 6-digit verification code to reset your password'
        : mode === 'reset'
          ? 'Verify your 6-digit reset code and choose a strong password'
          : 'Save your AU Compass workspace profile across reloads';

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
              ) : mode === 'forgot' || mode === 'reset' ? (
                <KeyRound size={18} strokeWidth={2} />
              ) : (
                <User size={18} strokeWidth={2} />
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
            </div>
          )}

          {success && (
            <div className="auth-modal__banner auth-modal__banner--success" role="status">
              <span>{success}</span>
            </div>
          )}

          {mode === 'reset' && demoResetCode && (
            <div className="auth-modal__banner auth-modal__banner--demo">
              <div>
                <div>Local demo reset code (valid 10 min):</div>
                <span className="auth-modal__demo-code">{demoResetCode}</span>
              </div>
              <button
                type="button"
                className="auth-modal__secondary-btn"
                onClick={() => setResetCode(demoResetCode)}
              >
                Fill code
              </button>
            </div>
          )}

          {mode === 'profile' && user && (
            <>
              <div className="auth-modal__profile-card">
                <span className="auth-modal__avatar" aria-hidden="true">
                  {getInitials(user.full_name)}
                </span>
                <div>
                  <p className="auth-modal__profile-name">{user.full_name}</p>
                  <p className="auth-modal__profile-email">{user.email}</p>
                </div>
              </div>

              <div className="auth-modal__meta-list">
                <div className="auth-modal__meta-row">
                  <span className="auth-modal__meta-key">Workspace ID</span>
                  <span className="auth-modal__meta-val">{user.id}</span>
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
                <button
                  type="button"
                  className="auth-modal__secondary-btn"
                  onClick={onClose}
                >
                  Continue Chat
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
                    placeholder="Enter your workspace password"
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
                {submitting ? 'Signing in...' : 'Sign In'}
              </button>

              <div className="auth-modal__footer-link">
                <span>New to AU Compass?</span>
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
                    placeholder="Create a strong password"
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
                    8+ characters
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
                {submitting ? 'Creating account...' : 'Create Account'}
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
                {submitting ? 'Sending reset code...' : 'Send 6-Digit Reset Code'}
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
                    className={`auth-modal__input auth-modal__input--code${resetCodeError ? ' auth-modal__input--invalid' : ''}`}
                    placeholder="000000"
                    value={resetCode}
                    onChange={(e) => setResetCode(e.target.value.replace(/[^\d]/g, '').slice(0, 6))}
                    onBlur={() => setTouched((prev) => ({ ...prev, resetCode: true }))}
                  />
                </div>
                {resetCodeError && <p className="auth-modal__field-hint">{resetCodeError}</p>}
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
                    8+ characters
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
