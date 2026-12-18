"""Profile authentication routes (register, login, forgot/reset password, session) backed by SQLite."""

from __future__ import annotations

import hashlib
import hmac
import re
import secrets
import sqlite3
import time
from datetime import datetime, timezone
from pathlib import Path

from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import BaseModel, Field

from app.core.container import AppContainer, get_container

router = APIRouter(prefix="/auth", tags=["auth"])

FULL_NAME_RE = re.compile(r"^[a-zA-Z\s.'-]{2,60}$")
EMAIL_RE = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]{2,}$")
RESET_CODE_RE = re.compile(r"^\d{6}$")


def _validate_password_strength(password: str) -> str | None:
    if len(password) < 8 or len(password) > 72:
        return "Password must be between 8 and 72 characters."
    if not re.search(r"[A-Z]", password):
        return "Password must include at least 1 uppercase letter (A-Z)."
    if not re.search(r"[a-z]", password):
        return "Password must include at least 1 lowercase letter (a-z)."
    if not re.search(r"\d", password):
        return "Password must include at least 1 digit (0-9)."
    if not re.search(r"[!@#$%^&*()_+\-=\[\]{};':\"\\|,.<>/?`~]", password):
        return "Password must include at least 1 special character."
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


def _ensure_auth_tables(db_path: str) -> sqlite3.Connection:
    path = Path(db_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS auth_users (
            user_id TEXT PRIMARY KEY,
            full_name TEXT NOT NULL,
            email TEXT UNIQUE NOT NULL,
            password_hash TEXT NOT NULL,
            password_salt TEXT NOT NULL,
            created_at TEXT NOT NULL,
            last_login_at TEXT,
            reset_code_hash TEXT,
            reset_code_expires_at INTEGER
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS auth_sessions (
            token TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            expires_at INTEGER NOT NULL
        )
        """
    )
    conn.commit()
    return conn


def _extract_bearer(authorization: str | None) -> str | None:
    if not authorization:
        return None
    m = re.match(r"^Bearer\s+(.+)$", authorization.strip(), re.IGNORECASE)
    return m.group(1).strip() if m else None


class RegisterRequest(BaseModel):
    full_name: str = Field(min_length=2, max_length=60)
    email: str
    password: str


class LoginRequest(BaseModel):
    email: str
    password: str


class ForgotPasswordRequest(BaseModel):
    email: str


class ResetPasswordRequest(BaseModel):
    email: str
    reset_code: str
    new_password: str


@router.post("/register", status_code=201)
async def register(
    payload: RegisterRequest,
    container: AppContainer = Depends(get_container),
) -> dict[str, object]:
    full_name = payload.full_name.strip()
    email = payload.email.strip().lower()
    if not FULL_NAME_RE.match(full_name):
        raise HTTPException(
            status_code=422,
            detail="Full name must be 2–60 characters using letters, spaces, dots, hyphens, or apostrophes.",
        )
    if not EMAIL_RE.match(email):
        raise HTTPException(status_code=422, detail="Please enter a valid email address.")
    pw_err = _validate_password_strength(payload.password)
    if pw_err:
        raise HTTPException(status_code=422, detail=pw_err)

    with _ensure_auth_tables(container.settings.sqlite_db_path) as conn:
        if conn.execute("SELECT 1 FROM auth_users WHERE email = ?", (email,)).fetchone():
            raise HTTPException(status_code=409, detail="An account with this email already exists.")

        pw_hash, pw_salt = _hash_password(payload.password)
        user_id = f"usr-{secrets.token_hex(6)}"
        now_iso = datetime.now(timezone.utc).isoformat()
        conn.execute(
            """
            INSERT INTO auth_users (
                user_id, full_name, email, password_hash, password_salt, created_at, last_login_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (user_id, full_name, email, pw_hash, pw_salt, now_iso, now_iso),
        )
        token = secrets.token_hex(32)
        conn.execute(
            "INSERT INTO auth_sessions (token, user_id, expires_at) VALUES (?, ?, ?)",
            (token, user_id, int(time.time()) + 7 * 86400),
        )
        conn.commit()

    return {
        "user": {
            "user_id": user_id,
            "full_name": full_name,
            "email": email,
            "created_at": now_iso,
            "last_login_at": now_iso,
        },
        "token": token,
    }


@router.post("/login")
async def login(
    payload: LoginRequest,
    container: AppContainer = Depends(get_container),
) -> dict[str, object]:
    email = payload.email.strip().lower()
    if not EMAIL_RE.match(email) or not payload.password:
        raise HTTPException(status_code=422, detail="Please provide a valid email and password.")

    with _ensure_auth_tables(container.settings.sqlite_db_path) as conn:
        row = conn.execute("SELECT * FROM auth_users WHERE email = ?", (email,)).fetchone()
        if not row or not _verify_password(
            payload.password, str(row["password_salt"]), str(row["password_hash"])
        ):
            raise HTTPException(status_code=401, detail="Invalid email or password.")

        now_iso = datetime.now(timezone.utc).isoformat()
        conn.execute(
            "UPDATE auth_users SET last_login_at = ? WHERE user_id = ?",
            (now_iso, row["user_id"]),
        )
        token = secrets.token_hex(32)
        conn.execute(
            "INSERT INTO auth_sessions (token, user_id, expires_at) VALUES (?, ?, ?)",
            (token, row["user_id"], int(time.time()) + 7 * 86400),
        )
        conn.commit()

        return {
            "user": {
                "user_id": row["user_id"],
                "full_name": row["full_name"],
                "email": row["email"],
                "created_at": row["created_at"],
                "last_login_at": now_iso,
            },
            "token": token,
        }


@router.post("/forgot-password")
async def forgot_password(
    payload: ForgotPasswordRequest,
    container: AppContainer = Depends(get_container),
) -> dict[str, object]:
    email = payload.email.strip().lower()
    if not EMAIL_RE.match(email):
        raise HTTPException(status_code=422, detail="Please enter a valid email address.")

    with _ensure_auth_tables(container.settings.sqlite_db_path) as conn:
        row = conn.execute("SELECT user_id FROM auth_users WHERE email = ?", (email,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="No account found for that email address.")

        code = f"{secrets.randbelow(900000) + 100000}"
        code_hash = hashlib.sha256(code.encode("utf-8")).hexdigest()
        conn.execute(
            "UPDATE auth_users SET reset_code_hash = ?, reset_code_expires_at = ? WHERE email = ?",
            (code_hash, int(time.time()) + 600, email),
        )
        conn.commit()

    return {
        "message": "A 6-digit password reset code has been generated (valid for 10 minutes).",
        "demo_reset_code": code,
        "expires_in_minutes": 10,
    }


@router.post("/reset-password")
async def reset_password(
    payload: ResetPasswordRequest,
    container: AppContainer = Depends(get_container),
) -> dict[str, str]:
    email = payload.email.strip().lower()
    code = payload.reset_code.strip()
    if not EMAIL_RE.match(email):
        raise HTTPException(status_code=422, detail="Please enter a valid email address.")
    if not RESET_CODE_RE.match(code):
        raise HTTPException(status_code=422, detail="Reset code must be a 6-digit numeric code.")
    pw_err = _validate_password_strength(payload.new_password)
    if pw_err:
        raise HTTPException(status_code=422, detail=pw_err)

    with _ensure_auth_tables(container.settings.sqlite_db_path) as conn:
        row = conn.execute("SELECT * FROM auth_users WHERE email = ?", (email,)).fetchone()
        if (
            not row
            or not row["reset_code_hash"]
            or not row["reset_code_expires_at"]
            or int(row["reset_code_expires_at"]) < int(time.time())
        ):
            raise HTTPException(
                status_code=400,
                detail="Reset code is invalid or expired. Please request a new code.",
            )

        provided_hash = hashlib.sha256(code.encode("utf-8")).hexdigest()
        if not hmac.compare_digest(provided_hash, str(row["reset_code_hash"])):
            raise HTTPException(status_code=400, detail="Incorrect reset code.")

        pw_hash, pw_salt = _hash_password(payload.new_password)
        conn.execute(
            """
            UPDATE auth_users
            SET password_hash = ?, password_salt = ?, reset_code_hash = NULL, reset_code_expires_at = NULL
            WHERE user_id = ?
            """,
            (pw_hash, pw_salt, row["user_id"]),
        )
        conn.execute("DELETE FROM auth_sessions WHERE user_id = ?", (row["user_id"],))
        conn.commit()

    return {"message": "Password updated successfully. Please sign in with your new password."}


@router.get("/me")
async def get_me(
    authorization: str | None = Header(default=None),
    container: AppContainer = Depends(get_container),
) -> dict[str, object]:
    token = _extract_bearer(authorization)
    if not token:
        raise HTTPException(status_code=401, detail="Not authenticated.")

    with _ensure_auth_tables(container.settings.sqlite_db_path) as conn:
        sess = conn.execute(
            "SELECT user_id, expires_at FROM auth_sessions WHERE token = ?", (token,)
        ).fetchone()
        if not sess or int(sess["expires_at"]) < int(time.time()):
            raise HTTPException(status_code=401, detail="Not authenticated.")
        user = conn.execute(
            "SELECT user_id, full_name, email, created_at, last_login_at FROM auth_users WHERE user_id = ?",
            (sess["user_id"],),
        ).fetchone()
        if not user:
            raise HTTPException(status_code=401, detail="Not authenticated.")
        return {"user": dict(user)}


@router.post("/logout")
async def logout(
    authorization: str | None = Header(default=None),
    container: AppContainer = Depends(get_container),
) -> dict[str, str]:
    token = _extract_bearer(authorization)
    if token:
        with _ensure_auth_tables(container.settings.sqlite_db_path) as conn:
            conn.execute("DELETE FROM auth_sessions WHERE token = ?", (token,))
            conn.commit()
    return {"status": "logged_out"}
