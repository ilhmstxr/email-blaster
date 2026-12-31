import crypto from 'node:crypto';
import fs from 'node:fs';
import nodemailer from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { htmlToPlainText, sanitizeHeaderLine } from './template.js';

export type SenderAuthType = 'gmail_oauth' | 'service_account' | 'smtp_app_password';

export interface GmailOAuthCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken?: string;
}

export interface ServiceAccountCredentials {
  serviceAccountJson: string;
}

export interface SmtpAppPasswordCredentials {
  appPassword: string;
}

export type SenderCredentials =
  | GmailOAuthCredentials
  | ServiceAccountCredentials
  | SmtpAppPasswordCredentials;

export interface SenderProfileContext {
  id: number;
  senderEmail: string;
  senderName: string;
  replyTo?: string | null;
  authType: SenderAuthType;
  credentials: Record<string, string>;
}

export interface OutgoingEmailPayload {
  toEmail: string;
  toName?: string | null;
  subject: string;
  html: string;
  attachment?: {
    filename: string;
    path: string;
  } | null;
}

export interface SendResult {
  messageId: string;
  transport: string;
}

export class ClassifiedSendError extends Error {
  public readonly retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = 'ClassifiedSendError';
    this.retryable = retryable;
  }
}

const tokenCache = new Map<string, { accessToken: string; expiresAtMs: number }>();

export function clearTokenCache(): void {
  tokenCache.clear();
}

export function assertNotPublicApiKey(values: Array<string | undefined>): void {
  for (const val of values) {
    if (typeof val === 'string' && /^AIza[0-9A-Za-z_-]{20,}$/.test(val.trim())) {
      throw new ClassifiedSendError(
        'Kredensial dengan awalan "AIza..." adalah Google Cloud API Key publik. Gmail menolak API Key biasa untuk pengiriman email. Gunakan salah satu dari: (1) OAuth 2.0 Client ID + Client Secret, (2) 16-digit Gmail App Password, atau (3) Service Account JSON (Google Workspace).',
        false
      );
    }
  }
}

function toBase64Url(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export function buildGoogleOAuthConsentUrl(params: {
  clientId: string;
  redirectUri: string;
  state: string;
  loginHint?: string;
}): string {
  assertNotPublicApiKey([params.clientId]);
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.searchParams.set('client_id', params.clientId.trim());
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'https://www.googleapis.com/auth/gmail.send');
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('state', params.state);
  if (params.loginHint) {
    url.searchParams.set('login_hint', params.loginHint);
  }
  return url.toString();
}

export async function exchangeOAuthCodeForRefreshToken(params: {
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
}): Promise<{ refreshToken: string; accessToken: string }> {
  const body = new URLSearchParams({
    client_id: params.clientId.trim(),
    client_secret: params.clientSecret.trim(),
    code: params.code.trim(),
    grant_type: 'authorization_code',
    redirect_uri: params.redirectUri,
  });

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  const data = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    const desc = String(data.error_description || data.error || res.statusText);
    throw new Error(`Gagal menukar authorization code Google OAuth: ${desc}`);
  }

  const refreshToken = String(data.refresh_token || '');
  const accessToken = String(data.access_token || '');
  if (!refreshToken) {
    throw new Error(
      'Google tidak mengembalikan refresh_token. Pastikan memilih "Allow/Izinkan" penuh pada halaman persetujuan Google.'
    );
  }

  return { refreshToken, accessToken };
}

async function getOAuthAccessToken(profile: SenderProfileContext): Promise<string> {
  const clientId = (profile.credentials.clientId || '').trim();
  const clientSecret = (profile.credentials.clientSecret || '').trim();
  const refreshToken = (profile.credentials.refreshToken || '').trim();

  assertNotPublicApiKey([clientId, clientSecret, refreshToken]);

  if (!clientId || !clientSecret) {
    throw new ClassifiedSendError(
      'Client ID dan Client Secret Google OAuth wajib diisi pada profil pengirim.',
      false
    );
  }
  if (!refreshToken) {
    throw new ClassifiedSendError(
      'Refresh Token belum tersedia. Klik tombol "Hubungkan Akun Google" pada profil pengirim atau isi Refresh Token secara manual.',
      false
    );
  }

  const cacheKey = `oauth:${profile.id}:${refreshToken.slice(-8)}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAtMs > Date.now() + 60_000) {
    return cached.accessToken;
  }

  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });

  let res: Response;
  try {
    res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
  } catch (err) {
    throw new ClassifiedSendError(
      `Gagal menghubungi server OAuth Google: ${(err as Error).message}`,
      true
    );
  }

  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const errCode = String(data.error || '');
    const errDesc = String(data.error_description || res.statusText);
    const retryable = res.status >= 500 || res.status === 429;
    throw new ClassifiedSendError(
      `OAuth Token Google gagal (${res.status} ${errCode}): ${errDesc}`,
      retryable
    );
  }

  const accessToken = String(data.access_token || '');
  const expiresIn = Number(data.expires_in || 3500);
  tokenCache.set(cacheKey, {
    accessToken,
    expiresAtMs: Date.now() + Math.max(300, expiresIn - 120) * 1000,
  });

  return accessToken;
}

async function getServiceAccountAccessToken(profile: SenderProfileContext): Promise<string> {
  const rawJson = (profile.credentials.serviceAccountJson || '').trim();
  assertNotPublicApiKey([rawJson]);

  if (!rawJson) {
    throw new ClassifiedSendError('File JSON Service Account wajib diisi.', false);
  }

  let parsed: { client_email?: string; private_key?: string; token_uri?: string };
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new ClassifiedSendError('Format JSON Service Account tidak valid.', false);
  }

  if (!parsed.client_email || !parsed.private_key) {
    throw new ClassifiedSendError(
      'JSON Service Account harus memiliki properti client_email dan private_key.',
      false
    );
  }

  const cacheKey = `sa:${profile.id}:${profile.senderEmail}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAtMs > Date.now() + 60_000) {
    return cached.accessToken;
  }

  const tokenUri = parsed.token_uri || 'https://oauth2.googleapis.com/token';
  const nowSec = Math.floor(Date.now() / 1000);
  const header = toBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claimSet = toBase64Url(
    JSON.stringify({
      iss: parsed.client_email,
      sub: profile.senderEmail,
      scope: 'https://www.googleapis.com/auth/gmail.send',
      aud: tokenUri,
      iat: nowSec,
      exp: nowSec + 3600,
    })
  );

  const unsignedJwt = `${header}.${claimSet}`;
  let signature: string;
  try {
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(unsignedJwt);
    signer.end();
    signature = toBase64Url(signer.sign(parsed.private_key));
  } catch (err) {
    throw new ClassifiedSendError(
      `Gagal menandatangani JWT Service Account: ${(err as Error).message}`,
      false
    );
  }

  const assertion = `${unsignedJwt}.${signature}`;
  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  });

  let res: Response;
  try {
    res = await fetch(tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
  } catch (err) {
    throw new ClassifiedSendError(
      `Gagal menghubungi endpoint token Service Account: ${(err as Error).message}`,
      true
    );
  }

  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const desc = String(data.error_description || data.error || res.statusText);
    const retryable = res.status >= 500 || res.status === 429;
    throw new ClassifiedSendError(
      `Autentikasi Service Account ditolak (${res.status}): ${desc}. Pastikan Domain-Wide Delegation untuk scope gmail.send sudah diaktifkan oleh Super Admin Google Workspace.`,
      retryable
    );
  }

  const accessToken = String(data.access_token || '');
  const expiresIn = Number(data.expires_in || 3500);
  tokenCache.set(cacheKey, {
    accessToken,
    expiresAtMs: Date.now() + Math.max(300, expiresIn - 120) * 1000,
  });

  return accessToken;
}

export async function buildRawMimeBuffer(
  profile: SenderProfileContext,
  payload: OutgoingEmailPayload
): Promise<Buffer> {
  const attachments: Array<{ filename: string; path: string }> = [];
  if (payload.attachment?.path) {
    if (!fs.existsSync(payload.attachment.path)) {
      throw new ClassifiedSendError(
        `File lampiran "${payload.attachment.filename}" tidak ditemukan di disk.`,
        false
      );
    }
    attachments.push({
      filename: payload.attachment.filename,
      path: payload.attachment.path,
    });
  }

  const cleanFromName = sanitizeHeaderLine(profile.senderName || profile.senderEmail);
  const cleanToName = payload.toName ? sanitizeHeaderLine(payload.toName) : '';

  const mailOptions: nodemailer.SendMailOptions = {
    from: { name: cleanFromName, address: profile.senderEmail.trim() },
    to: cleanToName
      ? { name: cleanToName, address: payload.toEmail.trim() }
      : payload.toEmail.trim(),
    replyTo: profile.replyTo ? profile.replyTo.trim() : undefined,
    subject: sanitizeHeaderLine(payload.subject),
    text: htmlToPlainText(payload.html),
    html: payload.html,
    attachments,
  };

  const composer = new MailComposer(mailOptions);
  return await composer.compile().build();
}

async function sendViaGmailRestApi(
  accessToken: string,
  rawMime: Buffer
): Promise<SendResult> {
  const encodedMessage = toBase64Url(rawMime);

  let res: Response;
  try {
    res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ raw: encodedMessage }),
    });
  } catch (err) {
    throw new ClassifiedSendError(
      `Koneksi ke Gmail REST API terputus: ${(err as Error).message}`,
      true
    );
  }

  const data = (await res.json().catch(() => ({}))) as {
    id?: string;
    error?: { code?: number; message?: string; status?: string };
  };

  if (!res.ok) {
    const msg = data.error?.message || res.statusText;
    const retryable = res.status === 429 || res.status >= 500;
    throw new ClassifiedSendError(`Gmail API Error (${res.status}): ${msg}`, retryable);
  }

  return {
    messageId: String(data.id || `gmail-${Date.now()}`),
    transport: 'gmail_rest_api',
  };
}

async function sendViaGmailSmtp(
  profile: SenderProfileContext,
  payload: OutgoingEmailPayload
): Promise<SendResult> {
  const rawPass = (profile.credentials.appPassword || '').replace(/\s+/g, '');
  assertNotPublicApiKey([rawPass]);

  if (!rawPass) {
    throw new ClassifiedSendError(
      'App Password Gmail (16 karakter) wajib diisi pada profil pengirim.',
      false
    );
  }

  const transporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: {
      user: profile.senderEmail.trim(),
      pass: rawPass,
    },
  });

  const cleanFromName = sanitizeHeaderLine(profile.senderName || profile.senderEmail);
  const cleanToName = payload.toName ? sanitizeHeaderLine(payload.toName) : '';

  try {
    const info = await transporter.sendMail({
      from: { name: cleanFromName, address: profile.senderEmail.trim() },
      to: cleanToName
        ? { name: cleanToName, address: payload.toEmail.trim() }
        : payload.toEmail.trim(),
      replyTo: profile.replyTo ? profile.replyTo.trim() : undefined,
      subject: sanitizeHeaderLine(payload.subject),
      text: htmlToPlainText(payload.html),
      html: payload.html,
      attachments: payload.attachment?.path
        ? [{ filename: payload.attachment.filename, path: payload.attachment.path }]
        : [],
    });

    return {
      messageId: String(info.messageId || `smtp-${Date.now()}`),
      transport: 'gmail_smtp',
    };
  } catch (err) {
    const error = err as Error & { responseCode?: number; code?: string };
    const code = error.responseCode || 0;
    const netCode = error.code || '';
    const retryable =
      (code >= 400 && code < 500) ||
      ['ETIMEDOUT', 'ECONNRESET', 'ESOCKET', 'EAI_AGAIN'].includes(netCode);

    if (code === 535) {
      throw new ClassifiedSendError(
        `Autentikasi Gmail SMTP ditolak (535): Pastikan 2-Step Verification aktif dan yang dimasukkan adalah 16-digit App Password (bukan password login akun Google biasa). Detail: ${error.message}`,
        false
      );
    }

    throw new ClassifiedSendError(`Gmail SMTP gagal: ${error.message}`, retryable);
  } finally {
    transporter.close();
  }
}

export async function sendEmailWithProfile(
  profile: SenderProfileContext,
  payload: OutgoingEmailPayload
): Promise<SendResult> {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.toEmail.trim())) {
    throw new ClassifiedSendError(
      `Format alamat email penerima tidak valid: "${payload.toEmail}"`,
      false
    );
  }

  if (profile.authType === 'smtp_app_password') {
    return await sendViaGmailSmtp(profile, payload);
  }

  const rawMime = await buildRawMimeBuffer(profile, payload);
  const accessToken =
    profile.authType === 'service_account'
      ? await getServiceAccountAccessToken(profile)
      : await getOAuthAccessToken(profile);

  return await sendViaGmailRestApi(accessToken, rawMime);
}
