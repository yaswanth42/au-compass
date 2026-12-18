"""Email dispatcher for AU Compass auth OTPs (SMTP with local server-only outbox fallback)."""

from __future__ import annotations

import logging
import os
import smtplib
from datetime import datetime, timezone
from email.message import EmailMessage
from pathlib import Path

logger = logging.getLogger("au_compass.mailer")


class MailDispatcher:
    def __init__(self, data_dir: str | Path) -> None:
        self.data_dir = Path(data_dir)
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.outbox_path = self.data_dir / "mail_outbox.log"
        self.smtp_host = os.getenv("SMTP_HOST", "").strip()
        self.smtp_port = int(os.getenv("SMTP_PORT", "587"))
        self.smtp_user = os.getenv("SMTP_USER", "").strip()
        self.smtp_pass = os.getenv("SMTP_PASS", "")
        self.smtp_from = os.getenv("SMTP_FROM", "").strip() or self.smtp_user or "no-reply@au-compass.local"
        self.smtp_secure = os.getenv("SMTP_SECURE", "").lower() == "true" or self.smtp_port == 465

    def is_smtp_configured(self) -> bool:
        return bool(self.smtp_host)

    def send(self, to_email: str, subject: str, body_text: str) -> str:
        if self.smtp_host:
            msg = EmailMessage()
            msg["From"] = f"AU Compass <{self.smtp_from}>"
            msg["To"] = to_email
            msg["Subject"] = subject.replace("\r", " ").replace("\n", " ")
            msg.set_content(body_text)

            if self.smtp_secure:
                with smtplib.SMTP_SSL(self.smtp_host, self.smtp_port, timeout=10) as client:
                    if self.smtp_user and self.smtp_pass:
                        client.login(self.smtp_user, self.smtp_pass)
                    client.send_message(msg)
            else:
                with smtplib.SMTP(self.smtp_host, self.smtp_port, timeout=10) as client:
                    if self.smtp_port == 587:
                        client.starttls()
                    if self.smtp_user and self.smtp_pass:
                        client.login(self.smtp_user, self.smtp_pass)
                    client.send_message(msg)
            return "smtp"

        entry = "\n".join(
            [
                "========================================================================",
                f"Timestamp : {datetime.now(timezone.utc).isoformat()}",
                f"To        : {to_email}",
                f"Subject   : {subject}",
                "------------------------------------------------------------------------",
                body_text,
                "========================================================================\n",
            ]
        )
        with self.outbox_path.open("a", encoding="utf-8") as fh:
            fh.write(entry)
        logger.info("Auth email queued for %s in server outbox %s", to_email, self.outbox_path)
        return "local_outbox"
