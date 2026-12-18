import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';

export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
}

export interface SmtpConfig {
  host?: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  from: string;
}

export function loadSmtpConfig(): SmtpConfig {
  const host = process.env.SMTP_HOST?.trim() || undefined;
  const port = Number(process.env.SMTP_PORT || (process.env.SMTP_SECURE === 'true' ? 465 : 587));
  const secure = process.env.SMTP_SECURE === 'true' || port === 465;
  const user = process.env.SMTP_USER?.trim() || undefined;
  const pass = process.env.SMTP_PASS || undefined;
  const from = process.env.SMTP_FROM?.trim() || user || 'no-reply@au-compass.local';
  return { host, port, secure, user, pass, from };
}

class SmtpLineReader {
  private buffer = '';
  private waiters: Array<(line: string) => void> = [];
  private closed = false;
  private socketError: Error | null = null;

  constructor(private socket: net.Socket | tls.TLSSocket) {
    this.attach(socket);
  }

  attach(socket: net.Socket | tls.TLSSocket): void {
    this.socket = socket;
    socket.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      this.flush();
    });
    socket.on('error', (err) => {
      this.socketError = err;
      this.closed = true;
      this.flush();
    });
    socket.on('close', () => {
      this.closed = true;
      this.flush();
    });
  }

  private flush(): void {
    while (this.waiters.length > 0) {
      const idx = this.buffer.indexOf('\n');
      if (idx === -1) {
        if (this.closed) {
          const resolve = this.waiters.shift();
          resolve?.('');
          continue;
        }
        return;
      }
      const line = this.buffer.slice(0, idx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(idx + 1);
      const resolve = this.waiters.shift();
      resolve?.(line);
    }
  }

  async readResponse(): Promise<{ code: number; lines: string[] }> {
    const lines: string[] = [];
    while (true) {
      if (this.socketError) {
        throw this.socketError;
      }
      const line = await new Promise<string>((resolve) => {
        this.waiters.push(resolve);
        this.flush();
      });
      if (!line) {
        throw new Error('SMTP connection closed unexpectedly.');
      }
      lines.push(line);
      if (/^\d{3}\s/.test(line) || line.length < 4) {
        return { code: Number(line.slice(0, 3)), lines };
      }
    }
  }

  async command(cmd: string, expectedCodes: number[]): Promise<{ code: number; lines: string[] }> {
    this.socket.write(`${cmd}\r\n`);
    const resp = await this.readResponse();
    if (!expectedCodes.includes(resp.code)) {
      throw new Error(`SMTP error (${resp.code}): ${resp.lines.join(' ')}`);
    }
    return resp;
  }
}

async function sendViaSmtp(cfg: SmtpConfig, email: OutgoingEmail): Promise<void> {
  if (!cfg.host) {
    throw new Error('SMTP_HOST is not configured');
  }
  const rawSocket: net.Socket | tls.TLSSocket = cfg.secure
    ? tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host })
    : net.connect({ host: cfg.host, port: cfg.port });

  rawSocket.setTimeout(10_000, () => {
    rawSocket.destroy(new Error('SMTP connection timed out.'));
  });

  await new Promise<void>((resolve, reject) => {
    rawSocket.once(cfg.secure ? 'secureConnect' : 'connect', () => resolve());
    rawSocket.once('error', reject);
  });

  const reader = new SmtpLineReader(rawSocket);
  const greeting = await reader.readResponse();
  if (greeting.code !== 220) {
    throw new Error(`Unexpected SMTP greeting: ${greeting.code}`);
  }

  await reader.command('EHLO au-compass.local', [250]);

  let activeSocket: net.Socket | tls.TLSSocket = rawSocket;
  if (!cfg.secure && cfg.port === 587) {
    await reader.command('STARTTLS', [220]);
    const tlsSocket = tls.connect({
      socket: rawSocket as net.Socket,
      servername: cfg.host,
    });
    await new Promise<void>((resolve, reject) => {
      tlsSocket.once('secureConnect', () => resolve());
      tlsSocket.once('error', reject);
    });
    activeSocket = tlsSocket;
    reader.attach(tlsSocket);
    await reader.command('EHLO au-compass.local', [250]);
  }

  if (cfg.user && cfg.pass) {
    await reader.command('AUTH LOGIN', [334]);
    await reader.command(Buffer.from(cfg.user, 'utf8').toString('base64'), [334]);
    await reader.command(Buffer.from(cfg.pass, 'utf8').toString('base64'), [235]);
  }

  await reader.command(`MAIL FROM:<${cfg.from}>`, [250]);
  await reader.command(`RCPT TO:<${email.to}>`, [250, 251]);
  await reader.command('DATA', [354]);

  const sanitizedSubject = email.subject.replace(/[\r\n]+/g, ' ');
  const message = [
    `From: AU Compass <${cfg.from}>`,
    `To: <${email.to}>`,
    `Subject: ${sanitizedSubject}`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    '',
    email.text.replace(/\r?\n\./g, '\r\n..'),
    '.',
  ].join('\r\n');

  await reader.command(message, [250]);
  try {
    await reader.command('QUIT', [221]);
  } finally {
    activeSocket.end();
  }
}

export class MailDispatcher {
  private readonly outboxLogPath: string;
  private readonly smtpConfig: SmtpConfig;

  constructor(dataDir: string, smtpConfig?: SmtpConfig) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.outboxLogPath = path.join(dataDir, 'mail_outbox.log');
    this.smtpConfig = smtpConfig ?? loadSmtpConfig();
  }

  isSmtpConfigured(): boolean {
    return Boolean(this.smtpConfig.host);
  }

  async send(email: OutgoingEmail): Promise<'smtp' | 'local_outbox'> {
    if (this.smtpConfig.host) {
      await sendViaSmtp(this.smtpConfig, email);
      return 'smtp';
    }

    const entry = [
      '========================================================================',
      `Timestamp : ${new Date().toISOString()}`,
      `To        : ${email.to}`,
      `Subject   : ${email.subject}`,
      '------------------------------------------------------------------------',
      email.text,
      '========================================================================\n',
    ].join('\n');
    fs.appendFileSync(this.outboxLogPath, entry, 'utf8');
    console.info(`[AU Compass Mail Outbox] Email queued for ${email.to} -> ${this.outboxLogPath}`);
    return 'local_outbox';
  }
}
