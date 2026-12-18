"""Hardened authentication routes: verified email signup, HttpOnly cookies, CSRF, lockout, and session management."""

from __future__ import annotations

import hashlib
import hmac
import os
import re
import secrets
import sqlite3
import time
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from pydantic import BaseModel, Field

from app.core.container import AppContainer, get_container
from app.core.mailer import MailDispatcher

router = APIRouter(prefix="/auth", tags=["auth"])

FULL_NAME_RE = re.compile(r"^[A-Za-z][A-Za-z .'-]{1,78}[A-Za-z.]$")
EMAIL_RE = re.compile(r"^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$")
RESET_CODE_RE = re.compile(r"^\d{6}$")

SESSION_COOKIE_NAME = "au_compass_session"
CSRF_COOKIE_NAME = "au_compass_csrf"
SESSION_MAX_AGE_SECONDS = 7 * 86400
MAX_FAILED_LOGINS = 5
ACCOUNT_LOCK_SECONDS = 15 * 60
OTP_TTL_SECONDS = 10 * 60
OTP_MAX_ATTEMPTS = 5
OTP_RESEND_COOLDOWN_SECONDS = 60

COMMON_WEAK_PASSWORDS = {
    "password@123",
    "password@1",
    "welcome@123",
    "admin@123",
    "qwerty@123",
    "test@1234",
    "india@123",
    "pass@1234",
    "abc@12345",
    "user@1234",
    "compass@123",
}

DUMMY_SALT = "00112233445566778899aabbccddeeff"
DUMMY_HASH = hashlib.scrypt(
    b"Dummy@Compass!999", salt=DUMMY_SALT.encode("utf-8"), n=16384, r=8, p=1, dklen=64
).hex()

_RATE_BUCKETS: dict[str, list[float]] = defaultdict(list)


def _check_rate_limit(request: Request, max_requests: int = 25, window_seconds: int = 60) -> None:
    ip = request.client.host if request.client else "unknown"
    now = time.time()
    recent = [ts for ts in _RATE_BUCKETS[ip] if now - ts < window_seconds]
    if len(recent) >= max_requests:
        raise HTTPException(status_code=429, detail="Rate limit exceeded. Wait briefly before retrying.")
    recent.append(now)
    _RATE_BUCKETS[ip] = recent


def _validate_password_strength(password: str, email: str = "", full_name: str = "") -> str | None:
    if not password or len(password) < 10 or len(password) > 72:
        return "Password must be between 10 and 72 characters."
    if password != password.strip():
        return "Password cannot start or end with spaces."
    if not re.search(r"[A-Z]", password):
        return "Password must include at least 1 uppercase letter (A-Z)."
    if not re.search(r"[a-z]", password):
        return "Password must include at least 1 lowercase letter (a-z)."
    if not re.search(r"\d", password):
        return "Password must include at least 1 digit (0-9)."
    if not re.search(r"[!@#$%^&*()_+\-=\[\]{};':\"\\|,.<>/?`~]", password):
        return "Password must include at least 1 special character (e.g. !@#$%)."

    lower = password.lower()
    if lower in COMMON_WEAK_PASSWORDS:
        return "This password is too common. Choose a more unique passphrase."
    local_part = email.split("@")[0].strip().lower() if "@" in email else ""
    if len(local_part) >= 4 and local_part in lower:
        return "Password must not contain your email username."
    for part in full_name.strip().lower().split():
        if len(part) >= 4 and part in lower:
            return "Password must not contain part of your name."
    return None


def _hash_password(password: str, salt_hex: str | None = None) -> tuple[str, str]:
    salt = salt_hex or secrets.token_hex(16)
    derived = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt.encode("utf-8"),
        n=16384,
        r=8,
        p=1,
        dklen=64,
    ).hex()
    return derived, salt


def _verify_password(password: str, salt: str, expected_hash: str) -> bool:
    derived, _ = _hash_password(password, salt)
    return hmac.compare_digest(derived, expected_hash)


def _hash_token(raw_token: str) -> str:
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def _get_pepper() -> str:
    return os.getenv("AUTH_SECRET", "au-compass-local-pepper-change-in-prod")


def _hash_otp(purpose: str, email: str, code: str) -> str:
    return hmac.new(
        _get_pepper().encode("utf-8"),
        f"{purpose}:{email}:{code}".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()


def _ensure_auth_tables(db_path: str) -> sqlite3.Connection:
    path = Path(db_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS auth_users (
            id TEXT PRIMARY KEY,
            full_name TEXT NOT NULL,
            email TEXT UNIQUE NOT NULL,
            email_verified INTEGER NOT NULL DEFAULT 0,
            password_hash TEXT NOT NULL,
            password_salt TEXT NOT NULL,
            created_at TEXT NOT NULL,
            last_login_at TEXT,
            failed_login_attempts INTEGER NOT NULL DEFAULT 0,
            locked_until INTEGER,
            otp_purpose TEXT,
            otp_code_hash TEXT,
            otp_expires_at INTEGER,
            otp_attempts INTEGER NOT NULL DEFAULT 0,
            otp_last_sent_at INTEGER
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS auth_sessions (
            session_id TEXT PRIMARY KEY,
            token_hash TEXT UNIQUE NOT NULL,
            user_id TEXT NOT NULL,
            ip_address TEXT NOT NULL,
            user_agent TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            last_seen_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL
        )
        """
    )
    conn.commit()
    return conn


def _extract_session_token(request: Request, authorization: str | None) -> tuple[str | None, bool]:
    if authorization:
        m = re.match(r"^Bearer\s+(.+)$", authorization.strip(), re.IGNORECASE)
        if m:
            return m.group(1).strip(), False
    cookie_token = request.cookies.get(SESSION_COOKIE_NAME)
    return (cookie_token or None), bool(cookie_token)


def _assert_origin_and_csrf(request: Request, via_cookie: bool, require_csrf: bool) -> None:
    origin = request.headers.get("origin")
    if origin and not re.match(r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$", origin, re.IGNORECASE):
        raise HTTPException(status_code=403, detail="Origin not permitted.")
    if require_csrf and via_cookie:
        cookie_csrf = request.cookies.get(CSRF_COOKIE_NAME, "")
        header_csrf = request.headers.get("x-csrf-token", "").strip()
        if not cookie_csrf or not hmac.compare_digest(cookie_csrf, header_csrf):
            raise HTTPException(status_code=403, detail="Invalid or missing CSRF verification token.")


def _set_auth_headers_and_cookies(
    request: Request, response: Response, raw_token: str | None = None, clear: bool = False
) -> str | None:
    response.headers["Cache-Control"] = "no-store, max-age=0"
    response.headers["Pragma"] = "no-cache"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    secure_cookie = request.headers.get("x-forwarded-proto") == "https"

    if clear:
        response.delete_cookie(SESSION_COOKIE_NAME, path="/")
        response.delete_cookie(CSRF_COOKIE_NAME, path="/")
        return None
    if raw_token:
        csrf_token = secrets.token_urlsafe(24)
        response.set_cookie(
            key=SESSION_COOKIE_NAME,
            value=raw_token,
            httponly=True,
            samesite="lax",
            secure=secure_cookie,
            max_age=SESSION_MAX_AGE_SECONDS,
            path="/",
        )
        response.set_cookie(
            key=CSRF_COOKIE_NAME,
            value=csrf_token,
            httponly=False,
            samesite="lax",
            secure=secure_cookie,
            max_age=SESSION_MAX_AGE_SECONDS,
            path="/",
        )
        return csrf_token
    return None


def _user_dto(row: sqlite3.Row, last_login_override: str | None = None) -> dict[str, object]:
    return {
        "id": row["id"],
        "full_name": row["full_name"],
        "email": row["email"],
        "email_verified": bool(row["email_verified"]),
        "created_at": row["created_at"],
        "last_login_at": last_login_override or row["last_login_at"],
    }


def _mailer_for(container: AppContainer) -> MailDispatcher:
    return MailDispatcher(Path(container.settings.sqlite_db_path).parent)


class RegisterRequest(BaseModel):
    full_name: str = Field(min_length=3, max_length=80)
    email: str
    password: str


class VerifyEmailRequest(BaseModel):
    email: str
    code: str


class EmailOnlyRequest(BaseModel):
    email: str


class LoginRequest(BaseModel):
    email: str
    password: str


class ResetPasswordRequest(BaseModel):
    email: str
    reset_code: str
    new_password: str


class ChangePasswordRequest(BaseModel):
    current_password: str
    new_password: str


@router.post("/register", status_code=201)
async def register(
    payload: RegisterRequest,
    request: Request,
    response: Response,
    container: AppContainer = Depends(get_container),
) -> dict[str, object]:
    _check_rate_limit(request)
    _assert_origin_and_csrf(request, False, False)

    full_name = payload.full_name.strip()
    email = payload.email.strip().lower()
    if not FULL_NAME_RE.match(full_name):
        raise HTTPException(
            status_code=422,
            detail="Full name must be 3-80 characters using letters, spaces, dots, hyphens, or apostrophes.",
        )
    if not EMAIL_RE.match(email):
        raise HTTPException(status_code=422, detail="Please enter a valid email address.")
    pw_err = _validate_password_strength(payload.password, email=email, full_name=full_name)
    if pw_err:
        raise HTTPException(status_code=422, detail=pw_err)

    code = f"{secrets.randbelow(900000) + 100000}"
    code_hash = _hash_otp("verify_email", email, code)
    now_ts = int(time.time())

    with _ensure_auth_tables(container.settings.sqlite_db_path) as conn:
        existing = conn.execute("SELECT * FROM auth_users WHERE email = ?", (email,)).fetchone()
        if existing and bool(existing["email_verified"]):
            raise HTTPException(status_code=409, detail="An account with this email already exists.")

        pw_hash, pw_salt = _hash_password(payload.password)
        if existing:
            if existing["otp_last_sent_at"] and now_ts - int(existing["otp_last_sent_at"]) < OTP_RESEND_COOLDOWN_SECONDS:
                raise HTTPException(status_code=429, detail="Wait 60 seconds before requesting a new code.")
            conn.execute(
                """
                UPDATE auth_users
                SET full_name = ?, password_hash = ?, password_salt = ?,
                    otp_purpose = 'verify_email', otp_code_hash = ?, otp_expires_at = ?,
                    otp_attempts = 0, otp_last_sent_at = ?
                WHERE id = ?
                """,
                (full_name, pw_hash, pw_salt, code_hash, now_ts + OTP_TTL_SECONDS, now_ts, existing["id"]),
            )
        else:
            user_id = f"usr_{secrets.token_hex(6)}"
            now_iso = datetime.now(timezone.utc).isoformat()
            conn.execute(
                """
                INSERT INTO auth_users (
                    id, full_name, email, email_verified, password_hash, password_salt, created_at,
                    otp_purpose, otp_code_hash, otp_expires_at, otp_attempts, otp_last_sent_at
                ) VALUES (?, ?, ?, 0, ?, ?, ?, 'verify_email', ?, ?, 0, ?)
                """,
                (user_id, full_name, email, pw_hash, pw_salt, now_iso, code_hash, now_ts + OTP_TTL_SECONDS, now_ts),
            )
        conn.commit()

    channel = _mailer_for(container).send(
        email,
        "AU Compass — Verify your workspace email address",
        f"Hello {full_name},\n\nVerification Code: {code}\n\nThis code expires in 10 minutes.",
    )
    _set_auth_headers_and_cookies(request, response)
    return {
        "requires_verification": True,
        "email": email,
        "delivery_channel": channel,
        "message": (
            "Account created. Enter the 6-digit verification code sent to your email."
            if channel == "smtp"
            else "Account created. Enter the 6-digit verification code dispatched to the local server mail outbox."
        ),
    }


@router.post("/verify-email")
async def verify_email(
    payload: VerifyEmailRequest,
    request: Request,
    response: Response,
    container: AppContainer = Depends(get_container),
) -> dict[str, object]:
    _check_rate_limit(request)
    _assert_origin_and_csrf(request, False, False)
    email = payload.email.strip().lower()
    code = payload.code.strip()
    if not EMAIL_RE.match(email):
        raise HTTPException(status_code=422, detail="Please enter a valid email address.")
    if not RESET_CODE_RE.match(code):
        raise HTTPException(status_code=422, detail="Verification code must be a 6-digit number.")

    with _ensure_auth_tables(container.settings.sqlite_db_path) as conn:
        row = conn.execute("SELECT * FROM auth_users WHERE email = ?", (email,)).fetchone()
        if not row or row["otp_purpose"] != "verify_email" or not row["otp_code_hash"]:
            raise HTTPException(status_code=400, detail="Verification code is invalid or expired.")
        now_ts = int(time.time())
        if int(row["otp_expires_at"] or 0) < now_ts:
            raise HTTPException(status_code=400, detail="Verification code has expired.")
        attempts = int(row["otp_attempts"] or 0)
        if attempts >= OTP_MAX_ATTEMPTS:
            raise HTTPException(status_code=429, detail="Too many incorrect attempts. Request a new code.")

        if not hmac.compare_digest(_hash_otp("verify_email", email, code), str(row["otp_code_hash"])):
            attempts += 1
            conn.execute(
                "UPDATE auth_users SET otp_attempts = ? WHERE id = ?",
                (attempts, row["id"]),
            )
            conn.commit()
            raise HTTPException(status_code=400, detail="Incorrect verification code.")

        now_iso = datetime.now(timezone.utc).isoformat()
        conn.execute(
            """
            UPDATE auth_users
            SET email_verified = 1, last_login_at = ?, failed_login_attempts = 0, locked_until = NULL,
                otp_purpose = NULL, otp_code_hash = NULL, otp_expires_at = NULL, otp_attempts = 0
            WHERE id = ?
            """,
            (now_iso, row["id"]),
        )
        raw_token = secrets.token_urlsafe(32)
        conn.execute(
            """
            INSERT INTO auth_sessions (session_id, token_hash, user_id, ip_address, user_agent, created_at, last_seen_at, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                f"sess_{secrets.token_hex(8)}",
                _hash_token(raw_token),
                row["id"],
                request.client.host if request.client else "unknown",
                request.headers.get("user-agent", "Unknown")[:180],
                now_ts,
                now_ts,
                now_ts + SESSION_MAX_AGE_SECONDS,
            ),
        )
        conn.commit()
        csrf_token = _set_auth_headers_and_cookies(request, response, raw_token=raw_token)
        dto = _user_dto(row, last_login_override=now_iso)
        dto["email_verified"] = True
        return {"user": dto, "csrf_token": csrf_token}


@router.post("/resend-verification")
async def resend_verification(
    payload: EmailOnlyRequest,
    request: Request,
    response: Response,
    container: AppContainer = Depends(get_container),
) -> dict[str, str]:
    _check_rate_limit(request)
    _assert_origin_and_csrf(request, False, False)
    email = payload.email.strip().lower()
    if not EMAIL_RE.match(email):
        raise HTTPException(status_code=422, detail="Please enter a valid email address.")
    mailer = _mailer_for(container)
    channel = "smtp" if mailer.is_smtp_configured() else "local_outbox"

    with _ensure_auth_tables(container.settings.sqlite_db_path) as conn:
        row = conn.execute("SELECT * FROM auth_users WHERE email = ?", (email,)).fetchone()
        if row and not bool(row["email_verified"]):
            now_ts = int(time.time())
            if row["otp_last_sent_at"] and now_ts - int(row["otp_last_sent_at"]) < OTP_RESEND_COOLDOWN_SECONDS:
                raise HTTPException(status_code=429, detail="Please wait 60 seconds before resending.")
            code = f"{secrets.randbelow(900000) + 100000}"
            conn.execute(
                """
                UPDATE auth_users
                SET otp_purpose = 'verify_email', otp_code_hash = ?, otp_expires_at = ?,
                    otp_attempts = 0, otp_last_sent_at = ?
                WHERE id = ?
                """,
                (_hash_otp("verify_email", email, code), now_ts + OTP_TTL_SECONDS, now_ts, row["id"]),
            )
            conn.commit()
            channel = mailer.send(
                email,
                "AU Compass — Verify your workspace email address",
                f"Hello {row['full_name']},\n\nVerification Code: {code}\n\nValid for 10 minutes.",
            )
    _set_auth_headers_and_cookies(request, response)
    return {
        "delivery_channel": channel,
        "message": "If an unverified account exists for this email, a verification code has been sent.",
    }


@router.post("/login")
async def login(
    payload: LoginRequest,
    request: Request,
    response: Response,
    container: AppContainer = Depends(get_container),
) -> dict[str, object]:
    _check_rate_limit(request)
    _assert_origin_and_csrf(request, False, False)
    email = payload.email.strip().lower()
    if not EMAIL_RE.match(email) or not payload.password:
        raise HTTPException(status_code=422, detail="Please provide a valid email and password.")

    with _ensure_auth_tables(container.settings.sqlite_db_path) as conn:
        row = conn.execute("SELECT * FROM auth_users WHERE email = ?", (email,)).fetchone()
        if not row:
            _verify_password(payload.password, DUMMY_SALT, DUMMY_HASH)
            raise HTTPException(status_code=401, detail="Invalid email or password.")

        now_ts = int(time.time())
        if row["locked_until"] and int(row["locked_until"]) > now_ts:
            raise HTTPException(
                status_code=429,
                detail="Account temporarily locked due to too many failed attempts.",
            )

        if not _verify_password(payload.password, str(row["password_salt"]), str(row["password_hash"])):
            attempts = int(row["failed_login_attempts"] or 0) + 1
            locked_until = now_ts + ACCOUNT_LOCK_SECONDS if attempts >= MAX_FAILED_LOGINS else None
            conn.execute(
                "UPDATE auth_users SET failed_login_attempts = ?, locked_until = ? WHERE id = ?",
                (attempts, locked_until, row["id"]),
            )
            conn.commit()
            if locked_until:
                raise HTTPException(
                    status_code=429,
                    detail="Too many failed sign-in attempts. Account locked for 15 minutes.",
                )
            raise HTTPException(status_code=401, detail="Invalid email or password.")

        if not bool(row["email_verified"]):
            raise HTTPException(
                status_code=403,
                detail="Your email address is not verified yet. Complete verification to sign in.",
            )

        now_iso = datetime.now(timezone.utc).isoformat()
        conn.execute(
            "UPDATE auth_users SET failed_login_attempts = 0, locked_until = NULL, last_login_at = ? WHERE id = ?",
            (now_iso, row["id"]),
        )
        raw_token = secrets.token_urlsafe(32)
        conn.execute(
            """
            INSERT INTO auth_sessions (session_id, token_hash, user_id, ip_address, user_agent, created_at, last_seen_at, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                f"sess_{secrets.token_hex(8)}",
                _hash_token(raw_token),
                row["id"],
                request.client.host if request.client else "unknown",
                request.headers.get("user-agent", "Unknown")[:180],
                now_ts,
                now_ts,
                now_ts + SESSION_MAX_AGE_SECONDS,
            ),
        )
        conn.commit()
        csrf_token = _set_auth_headers_and_cookies(request, response, raw_token=raw_token)
        return {"user": _user_dto(row, last_login_override=now_iso), "csrf_token": csrf_token}


@router.post("/forgot-password")
async def forgot_password(
    payload: EmailOnlyRequest,
    request: Request,
    response: Response,
    container: AppContainer = Depends(get_container),
) -> dict[str, object]:
    _check_rate_limit(request)
    _assert_origin_and_csrf(request, False, False)
    email = payload.email.strip().lower()
    if not EMAIL_RE.match(email):
        raise HTTPException(status_code=422, detail="Please enter a valid email address.")
    mailer = _mailer_for(container)
    channel = "smtp" if mailer.is_smtp_configured() else "local_outbox"

    with _ensure_auth_tables(container.settings.sqlite_db_path) as conn:
        row = conn.execute("SELECT id, full_name, otp_last_sent_at FROM auth_users WHERE email = ?", (email,)).fetchone()
        if row:
            now_ts = int(time.time())
            if row["otp_last_sent_at"] and now_ts - int(row["otp_last_sent_at"]) < OTP_RESEND_COOLDOWN_SECONDS:
                raise HTTPException(status_code=429, detail="Wait 60 seconds before requesting another code.")
            code = f"{secrets.randbelow(900000) + 100000}"
            conn.execute(
                """
                UPDATE auth_users
                SET otp_purpose = 'reset_password', otp_code_hash = ?, otp_expires_at = ?,
                    otp_attempts = 0, otp_last_sent_at = ?
                WHERE id = ?
                """,
                (_hash_otp("reset_password", email, code), now_ts + OTP_TTL_SECONDS, now_ts, row["id"]),
            )
            conn.commit()
            channel = mailer.send(
                email,
                "AU Compass — Password reset verification code",
                f"Hello {row['full_name']},\n\nVerification Code: {code}\n\nThis code expires in 10 minutes.",
            )

    _set_auth_headers_and_cookies(request, response)
    return {
        "delivery_channel": channel,
        "expires_in_minutes": 10,
        "message": "If an account exists for that email address, a 6-digit password reset code has been dispatched.",
    }


@router.post("/reset-password")
async def reset_password(
    payload: ResetPasswordRequest,
    request: Request,
    response: Response,
    container: AppContainer = Depends(get_container),
) -> dict[str, str]:
    _check_rate_limit(request)
    _assert_origin_and_csrf(request, False, False)
    email = payload.email.strip().lower()
    code = payload.reset_code.strip()
    if not EMAIL_RE.match(email):
        raise HTTPException(status_code=422, detail="Please enter a valid email address.")
    if not RESET_CODE_RE.match(code):
        raise HTTPException(status_code=422, detail="Reset code must be a 6-digit numeric code.")

    with _ensure_auth_tables(container.settings.sqlite_db_path) as conn:
        row = conn.execute("SELECT * FROM auth_users WHERE email = ?", (email,)).fetchone()
        if not row or row["otp_purpose"] != "reset_password" or not row["otp_code_hash"]:
            raise HTTPException(status_code=400, detail="Reset code is invalid or expired.")
        now_ts = int(time.time())
        if int(row["otp_expires_at"] or 0) < now_ts:
            raise HTTPException(status_code=400, detail="Reset code has expired.")
        attempts = int(row["otp_attempts"] or 0)
        if attempts >= OTP_MAX_ATTEMPTS:
            raise HTTPException(status_code=429, detail="Too many incorrect attempts. Request a new code.")

        if not hmac.compare_digest(_hash_otp("reset_password", email, code), str(row["otp_code_hash"])):
            attempts += 1
            conn.execute("UPDATE auth_users SET otp_attempts = ? WHERE id = ?", (attempts, row["id"]))
            conn.commit()
            raise HTTPException(status_code=400, detail="Incorrect reset code.")

        pw_err = _validate_password_strength(payload.new_password, email=email, full_name=str(row["full_name"]))
        if pw_err:
            raise HTTPException(status_code=422, detail=pw_err)
        if _verify_password(payload.new_password, str(row["password_salt"]), str(row["password_hash"])):
            raise HTTPException(status_code=422, detail="New password must be different from current password.")

        pw_hash, pw_salt = _hash_password(payload.new_password)
        conn.execute(
            """
            UPDATE auth_users
            SET password_hash = ?, password_salt = ?, email_verified = 1,
                failed_login_attempts = 0, locked_until = NULL,
                otp_purpose = NULL, otp_code_hash = NULL, otp_expires_at = NULL, otp_attempts = 0
            WHERE id = ?
            """,
            (pw_hash, pw_salt, row["id"]),
        )
        conn.execute("DELETE FROM auth_sessions WHERE user_id = ?", (row["id"],))
        conn.commit()

    _set_auth_headers_and_cookies(request, response, clear=True)
    return {"message": "Password updated securely. All prior sessions have been signed out."}


@router.post("/change-password")
async def change_password(
    payload: ChangePasswordRequest,
    request: Request,
    response: Response,
    authorization: str | None = Header(default=None),
    container: AppContainer = Depends(get_container),
) -> dict[str, object]:
    _check_rate_limit(request)
    raw_token, via_cookie = _extract_session_token(request, authorization)
    _assert_origin_and_csrf(request, via_cookie, True)
    if not raw_token:
        raise HTTPException(status_code=401, detail="Not authenticated.")

    with _ensure_auth_tables(container.settings.sqlite_db_path) as conn:
        sess = conn.execute(
            "SELECT * FROM auth_sessions WHERE token_hash = ?", (_hash_token(raw_token),)
        ).fetchone()
        now_ts = int(time.time())
        if not sess or int(sess["expires_at"]) < now_ts:
            raise HTTPException(status_code=401, detail="Not authenticated.")
        row = conn.execute("SELECT * FROM auth_users WHERE id = ?", (sess["user_id"],)).fetchone()
        if not row:
            raise HTTPException(status_code=401, detail="Not authenticated.")
        if not _verify_password(payload.current_password, str(row["password_salt"]), str(row["password_hash"])):
            raise HTTPException(status_code=401, detail="Current password is incorrect.")
        pw_err = _validate_password_strength(
            payload.new_password, email=str(row["email"]), full_name=str(row["full_name"])
        )
        if pw_err:
            raise HTTPException(status_code=422, detail=pw_err)
        if _verify_password(payload.new_password, str(row["password_salt"]), str(row["password_hash"])):
            raise HTTPException(status_code=422, detail="New password must differ from current password.")

        pw_hash, pw_salt = _hash_password(payload.new_password)
        conn.execute(
            "UPDATE auth_users SET password_hash = ?, password_salt = ? WHERE id = ?",
            (pw_hash, pw_salt, row["id"]),
        )
        conn.execute("DELETE FROM auth_sessions WHERE user_id = ?", (row["id"],))
        rotated_token = secrets.token_urlsafe(32)
        conn.execute(
            """
            INSERT INTO auth_sessions (session_id, token_hash, user_id, ip_address, user_agent, created_at, last_seen_at, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                f"sess_{secrets.token_hex(8)}",
                _hash_token(rotated_token),
                row["id"],
                request.client.host if request.client else "unknown",
                request.headers.get("user-agent", "Unknown")[:180],
                now_ts,
                now_ts,
                now_ts + SESSION_MAX_AGE_SECONDS,
            ),
        )
        conn.commit()
        csrf_token = _set_auth_headers_and_cookies(request, response, raw_token=rotated_token)
        return {
            "user": _user_dto(row),
            "csrf_token": csrf_token,
            "message": "Password updated and all other sessions signed out.",
        }


@router.get("/me")
async def get_me(
    request: Request,
    response: Response,
    authorization: str | None = Header(default=None),
    container: AppContainer = Depends(get_container),
) -> dict[str, object]:
    raw_token, _ = _extract_session_token(request, authorization)
    if not raw_token:
        raise HTTPException(status_code=401, detail="Not authenticated.")

    with _ensure_auth_tables(container.settings.sqlite_db_path) as conn:
        sess = conn.execute(
            "SELECT user_id, expires_at FROM auth_sessions WHERE token_hash = ?", (_hash_token(raw_token),)
        ).fetchone()
        if not sess or int(sess["expires_at"]) < int(time.time()):
            raise HTTPException(status_code=401, detail="Not authenticated.")
        user = conn.execute("SELECT * FROM auth_users WHERE id = ?", (sess["user_id"],)).fetchone()
        if not user:
            raise HTTPException(status_code=401, detail="Not authenticated.")

    _set_auth_headers_and_cookies(request, response)
    csrf_token = request.cookies.get(CSRF_COOKIE_NAME)
    if not csrf_token:
        csrf_token = secrets.token_urlsafe(24)
        response.set_cookie(
            key=CSRF_COOKIE_NAME,
            value=csrf_token,
            httponly=False,
            samesite="lax",
            secure=request.headers.get("x-forwarded-proto") == "https",
            max_age=SESSION_MAX_AGE_SECONDS,
            path="/",
        )
    return {"user": _user_dto(user), "csrf_token": csrf_token}


@router.get("/sessions")
async def list_sessions(
    request: Request,
    response: Response,
    authorization: str | None = Header(default=None),
    container: AppContainer = Depends(get_container),
) -> dict[str, object]:
    raw_token, _ = _extract_session_token(request, authorization)
    if not raw_token:
        raise HTTPException(status_code=401, detail="Not authenticated.")
    with _ensure_auth_tables(container.settings.sqlite_db_path) as conn:
        current = conn.execute(
            "SELECT session_id, user_id, expires_at FROM auth_sessions WHERE token_hash = ?",
            (_hash_token(raw_token),),
        ).fetchone()
        now_ts = int(time.time())
        if not current or int(current["expires_at"]) < now_ts:
            raise HTTPException(status_code=401, detail="Not authenticated.")
        rows = conn.execute(
            "SELECT * FROM auth_sessions WHERE user_id = ? AND expires_at > ?",
            (current["user_id"], now_ts),
        ).fetchall()
    _set_auth_headers_and_cookies(request, response)
    return {
        "sessions": [
            {
                "session_id": r["session_id"],
                "ip_address": r["ip_address"],
                "user_agent": r["user_agent"],
                "created_at": datetime.fromtimestamp(int(r["created_at"]), tz=timezone.utc).isoformat(),
                "last_seen_at": datetime.fromtimestamp(int(r["last_seen_at"]), tz=timezone.utc).isoformat(),
                "expires_at": datetime.fromtimestamp(int(r["expires_at"]), tz=timezone.utc).isoformat(),
                "is_current": r["session_id"] == current["session_id"],
            }
            for r in rows
        ]
    }


@router.delete("/sessions/{session_id}")
async def revoke_session(
    session_id: str,
    request: Request,
    response: Response,
    authorization: str | None = Header(default=None),
    container: AppContainer = Depends(get_container),
) -> dict[str, str]:
    raw_token, via_cookie = _extract_session_token(request, authorization)
    _assert_origin_and_csrf(request, via_cookie, True)
    if not raw_token:
        raise HTTPException(status_code=401, detail="Not authenticated.")
    with _ensure_auth_tables(container.settings.sqlite_db_path) as conn:
        current = conn.execute(
            "SELECT user_id, expires_at FROM auth_sessions WHERE token_hash = ?",
            (_hash_token(raw_token),),
        ).fetchone()
        if not current or int(current["expires_at"]) < int(time.time()):
            raise HTTPException(status_code=401, detail="Not authenticated.")
        cur = conn.execute(
            "DELETE FROM auth_sessions WHERE user_id = ? AND session_id = ?",
            (current["user_id"], session_id),
        )
        conn.commit()
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Session not found.")
    _set_auth_headers_and_cookies(request, response)
    return {"status": "revoked", "session_id": session_id}


@router.post("/logout-all")
async def logout_all_other_sessions(
    request: Request,
    response: Response,
    authorization: str | None = Header(default=None),
    container: AppContainer = Depends(get_container),
) -> dict[str, object]:
    raw_token, via_cookie = _extract_session_token(request, authorization)
    _assert_origin_and_csrf(request, via_cookie, True)
    if not raw_token:
        raise HTTPException(status_code=401, detail="Not authenticated.")
    token_hash = _hash_token(raw_token)
    with _ensure_auth_tables(container.settings.sqlite_db_path) as conn:
        current = conn.execute(
            "SELECT user_id, expires_at FROM auth_sessions WHERE token_hash = ?",
            (token_hash,),
        ).fetchone()
        if not current or int(current["expires_at"]) < int(time.time()):
            raise HTTPException(status_code=401, detail="Not authenticated.")
        cur = conn.execute(
            "DELETE FROM auth_sessions WHERE user_id = ? AND token_hash != ?",
            (current["user_id"], token_hash),
        )
        conn.commit()
    _set_auth_headers_and_cookies(request, response)
    return {"status": "revoked_other_sessions", "revoked_count": cur.rowcount}


@router.post("/logout")
async def logout(
    request: Request,
    response: Response,
    authorization: str | None = Header(default=None),
    container: AppContainer = Depends(get_container),
) -> dict[str, str]:
    raw_token, via_cookie = _extract_session_token(request, authorization)
    _assert_origin_and_csrf(request, via_cookie, True)
    if raw_token:
        with _ensure_auth_tables(container.settings.sqlite_db_path) as conn:
            conn.execute("DELETE FROM auth_sessions WHERE token_hash = ?", (_hash_token(raw_token),))
            conn.commit()
    _set_auth_headers_and_cookies(request, response, clear=True)
    return {"status": "logged_out"}
