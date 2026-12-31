import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { DatabaseSync } from 'node:sqlite';
import { getConfig, PROJECT_ROOT } from './config.js';
import { getDb, getRolling24hSentCount, nowIso } from './db/database.js';
import { BlastWorker, MailSenderFn } from './services/blast-worker.js';
import { decryptJson, encryptJson, maskSecret } from './services/crypto.js';
import {
  assertNotPublicApiKey,
  buildGoogleOAuthConsentUrl,
  clearTokenCache,
  exchangeOAuthCodeForRefreshToken,
  SenderAuthType,
  SenderProfileContext,
  sendEmailWithProfile,
} from './services/gmail-sender.js';
import {
  fetchRowsFromMysqlReadOnly,
  normalizeRowsToContacts,
  parseContactsFromCsv,
  PATRIOT_SQL_PRESETS,
  saveContactListToDb,
} from './services/importer.js';
import {
  escapeHtml,
  extractTemplateVariables,
  renderBodyHtmlTemplate,
  renderSubjectTemplate,
  wrapInEditorialEmailLayout,
} from './services/template.js';

export interface CreateAppOptions {
  db?: DatabaseSync;
  worker?: BlastWorker;
  senderFn?: MailSenderFn;
}

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

function signOAuthState(profileId: number, secret: string): string {
  const ts = Date.now();
  const payload = `${profileId}:${ts}`;
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex').slice(0, 24);
  return `${payload}:${sig}`;
}

function verifyOAuthState(state: string, secret: string): number | null {
  const parts = state.split(':');
  if (parts.length !== 3) return null;
  const [idStr, tsStr, sig] = parts;
  const profileId = Number(idStr);
  const ts = Number(tsStr);
  if (!Number.isInteger(profileId) || !Number.isFinite(ts)) return null;
  if (Date.now() - ts > 15 * 60 * 1000) return null;

  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${idStr}:${tsStr}`)
    .digest('hex')
    .slice(0, 24);

  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
    return null;
  }
  return profileId;
}

function escapeCsvCell(value: unknown): string {
  const str = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function createApp(options?: CreateAppOptions): { app: Hono; worker: BlastWorker } {
  const getDatabase = () => options?.db || getDb();
  const senderFn = options?.senderFn || sendEmailWithProfile;
  const worker =
    options?.worker ||
    new BlastWorker({
      getDatabase,
      senderFn,
    });

  const app = new Hono();

  // Global error handler returning structured JSON
  app.onError((err, c) => {
    const status = (err as Error & { status?: number }).status || 400;
    return c.json(
      {
        ok: false,
        error: err.message || 'Terjadi kesalahan pada server.',
      },
      status as 400
    );
  });

  // Optional token guard for /api/* when ADMIN_ACCESS_TOKEN is configured
  app.use('/api/*', async (c, next) => {
    const config = getConfig();
    if (!config.adminAccessToken) {
      await next();
      return;
    }

    const reqPath = c.req.path;
    if (reqPath === '/api/health' || reqPath === '/api/oauth/google/callback') {
      await next();
      return;
    }

    const authHeader = c.req.header('Authorization') || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const headerToken = c.req.header('X-Admin-Token') || c.req.query('token') || '';
    const provided = bearer || headerToken;

    if (provided !== config.adminAccessToken) {
      return c.json(
        {
          ok: false,
          authRequired: true,
          error: 'Token akses diperlukan (ADMIN_ACCESS_TOKEN aktif).',
        },
        401
      );
    }

    await next();
  });

  app.get('/api/health', (c) => {
    return c.json({ ok: true, service: 'email-blaster', time: nowIso() });
  });

  // Overview stats
  app.get('/api/overview', (c) => {
    const db = getDatabase();
    const config = getConfig();

    const senderRows = db
      .prepare(`SELECT id, name, sender_email, auth_type, daily_quota, rate_per_minute FROM sender_profiles ORDER BY id DESC`)
      .all() as Array<Record<string, unknown>>;

    const senders = senderRows.map((row) => {
      const id = Number(row.id);
      const dailyQuota = Number(row.daily_quota);
      const sent24h = getRolling24hSentCount(db, id);
      return {
        id,
        name: row.name,
        senderEmail: row.sender_email,
        authType: row.auth_type,
        dailyQuota,
        ratePerMinute: Number(row.rate_per_minute),
        sentLast24h: sent24h,
        remaining24h: Math.max(0, dailyQuota - sent24h),
      };
    });

    const listsCount = (
      db.prepare(`SELECT COUNT(*) AS cnt, COALESCE(SUM(total_contacts), 0) AS contacts FROM contact_lists`).get() as {
        cnt: number;
        contacts: number;
      }
    ) || { cnt: 0, contacts: 0 };

    const campaignSummary = (
      db
        .prepare(
          `SELECT
             COUNT(*) AS total,
             COALESCE(SUM(CASE WHEN status = 'SENDING' THEN 1 ELSE 0 END), 0) AS sending,
             COALESCE(SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END), 0) AS completed,
             COALESCE(SUM(sent_count), 0) AS totalSent,
             COALESCE(SUM(failed_count), 0) AS totalFailed
           FROM campaigns`
        )
        .get() as Record<string, number>
    ) || { total: 0, sending: 0, completed: 0, totalSent: 0, totalFailed: 0 };

    const recentCampaigns = db
      .prepare(
        `SELECT c.id, c.name, c.status, c.pause_reason, c.total_recipients, c.sent_count, c.failed_count, c.updated_at,
                sp.name AS sender_profile_name, sp.sender_email,
                cl.name AS list_name
         FROM campaigns c
         INNER JOIN sender_profiles sp ON sp.id = c.sender_profile_id
         INNER JOIN contact_lists cl ON cl.id = c.contact_list_id
         ORDER BY c.id DESC
         LIMIT 6`
      )
      .all();

    return c.json({
      ok: true,
      oauthRedirectUri: `${config.baseUrl}/api/oauth/google/callback`,
      senders,
      lists: {
        totalLists: Number(listsCount.cnt || 0),
        totalContacts: Number(listsCount.contacts || 0),
      },
      campaigns: {
        total: Number(campaignSummary.total || 0),
        sending: Number(campaignSummary.sending || 0),
        completed: Number(campaignSummary.completed || 0),
        totalSent: Number(campaignSummary.totalSent || 0),
        totalFailed: Number(campaignSummary.totalFailed || 0),
      },
      recentCampaigns,
    });
  });

  // --- SENDER PROFILES ---
  app.get('/api/senders', (c) => {
    const db = getDatabase();
    const config = getConfig();
    const rows = db
      .prepare(`SELECT * FROM sender_profiles ORDER BY id DESC`)
      .all() as Array<Record<string, unknown>>;

    const data = rows.map((row) => {
      const id = Number(row.id);
      let creds: Record<string, string> = {};
      try {
        creds = decryptJson<Record<string, string>>(
          String(row.encrypted_credentials),
          config.appSecret
        );
      } catch {
        creds = {};
      }

      const dailyQuota = Number(row.daily_quota);
      const sent24h = getRolling24hSentCount(db, id);

      return {
        id,
        name: row.name,
        senderEmail: row.sender_email,
        senderName: row.sender_name,
        replyTo: row.reply_to,
        authType: row.auth_type,
        dailyQuota,
        ratePerMinute: Number(row.rate_per_minute),
        sentLast24h: sent24h,
        remaining24h: Math.max(0, dailyQuota - sent24h),
        credentialSummary: {
          maskedClientId: maskSecret(creds.clientId),
          hasClientSecret: Boolean(creds.clientSecret),
          hasRefreshToken: Boolean(creds.refreshToken),
          hasAppPassword: Boolean(creds.appPassword),
          hasServiceAccountJson: Boolean(creds.serviceAccountJson),
        },
        createdAt: row.created_at,
      };
    });

    return c.json({
      ok: true,
      oauthRedirectUri: `${config.baseUrl}/api/oauth/google/callback`,
      senders: data,
    });
  });

  app.post('/api/senders', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    const db = getDatabase();
    const config = getConfig();

    const name = String(body.name || '').trim();
    const senderEmail = String(body.senderEmail || '').trim().toLowerCase();
    const senderName = String(body.senderName || '').trim();
    const replyTo = body.replyTo ? String(body.replyTo).trim() : null;
    const authType = String(body.authType || '') as SenderAuthType;
    const dailyQuota = Math.min(Math.max(Number(body.dailyQuota || 1800), 1), 10000);
    const ratePerMinute = Math.min(Math.max(Number(body.ratePerMinute || 25), 1), 120);

    if (!name || !senderEmail || !senderName) {
      return c.json({ ok: false, error: 'Nama profil, nama pengirim, dan email pengirim wajib diisi.' }, 400);
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(senderEmail)) {
      return c.json({ ok: false, error: 'Format email pengirim tidak valid.' }, 400);
    }
    if (!['gmail_oauth', 'service_account', 'smtp_app_password'].includes(authType)) {
      return c.json({ ok: false, error: 'Tipe autentikasi tidak dikenali.' }, 400);
    }

    const rawCreds = (body.credentials || {}) as Record<string, string>;
    assertNotPublicApiKey([
      rawCreds.clientId,
      rawCreds.clientSecret,
      rawCreds.refreshToken,
      rawCreds.appPassword,
      rawCreds.serviceAccountJson,
    ]);

    const cleanCreds: Record<string, string> = {};
    if (authType === 'gmail_oauth') {
      cleanCreds.clientId = String(rawCreds.clientId || '').trim();
      cleanCreds.clientSecret = String(rawCreds.clientSecret || '').trim();
      cleanCreds.refreshToken = String(rawCreds.refreshToken || '').trim();
      if (!cleanCreds.clientId || !cleanCreds.clientSecret) {
        return c.json({ ok: false, error: 'Client ID dan Client Secret wajib diisi untuk mode Google OAuth 2.0.' }, 400);
      }
    } else if (authType === 'smtp_app_password') {
      cleanCreds.appPassword = String(rawCreds.appPassword || '').replace(/\s+/g, '');
      if (!cleanCreds.appPassword) {
        return c.json({ ok: false, error: '16-digit Gmail App Password wajib diisi.' }, 400);
      }
    } else if (authType === 'service_account') {
      cleanCreds.serviceAccountJson = String(rawCreds.serviceAccountJson || '').trim();
      if (!cleanCreds.serviceAccountJson) {
        return c.json({ ok: false, error: 'JSON Service Account wajib diisi.' }, 400);
      }
      try {
        const parsed = JSON.parse(cleanCreds.serviceAccountJson);
        if (!parsed.client_email || !parsed.private_key) {
          return c.json({ ok: false, error: 'JSON Service Account harus memuat client_email dan private_key.' }, 400);
        }
      } catch {
        return c.json({ ok: false, error: 'Format JSON Service Account tidak valid.' }, 400);
      }
    }

    const encrypted = encryptJson(cleanCreds, config.appSecret);
    const now = nowIso();

    const res = db
      .prepare(
        `INSERT INTO sender_profiles
          (name, sender_email, sender_name, reply_to, auth_type, encrypted_credentials, daily_quota, rate_per_minute, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        name,
        senderEmail,
        senderName,
        replyTo,
        authType,
        encrypted,
        dailyQuota,
        ratePerMinute,
        now,
        now
      );

    return c.json({ ok: true, id: Number(res.lastInsertRowid) }, 201);
  });

  app.put('/api/senders/:id', async (c) => {
    const id = Number(c.req.param('id'));
    const body = (await c.req.json()) as Record<string, unknown>;
    const db = getDatabase();
    const config = getConfig();

    const existing = db.prepare(`SELECT * FROM sender_profiles WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    if (!existing) {
      return c.json({ ok: false, error: 'Profil pengirim tidak ditemukan.' }, 404);
    }

    const prevCreds = decryptJson<Record<string, string>>(
      String(existing.encrypted_credentials),
      config.appSecret
    );
    const incomingCreds = (body.credentials || {}) as Record<string, string>;

    assertNotPublicApiKey(Object.values(incomingCreds));

    const mergedCreds: Record<string, string> = { ...prevCreds };
    for (const [k, v] of Object.entries(incomingCreds)) {
      if (typeof v === 'string' && v.trim() !== '') {
        mergedCreds[k] = k === 'appPassword' ? v.replace(/\s+/g, '') : v.trim();
      }
    }

    const name = String(body.name || existing.name).trim();
    const senderEmail = String(body.senderEmail || existing.sender_email).trim().toLowerCase();
    const senderName = String(body.senderName || existing.sender_name).trim();
    const replyTo =
      body.replyTo !== undefined ? (body.replyTo ? String(body.replyTo).trim() : null) : (existing.reply_to as string | null);
    const authType = String(body.authType || existing.auth_type) as SenderAuthType;
    const dailyQuota = Math.min(Math.max(Number(body.dailyQuota || existing.daily_quota), 1), 10000);
    const ratePerMinute = Math.min(Math.max(Number(body.ratePerMinute || existing.rate_per_minute), 1), 120);

    clearTokenCache();

    db.prepare(
      `UPDATE sender_profiles
       SET name = ?, sender_email = ?, sender_name = ?, reply_to = ?, auth_type = ?,
           encrypted_credentials = ?, daily_quota = ?, rate_per_minute = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      name,
      senderEmail,
      senderName,
      replyTo,
      authType,
      encryptJson(mergedCreds, config.appSecret),
      dailyQuota,
      ratePerMinute,
      nowIso(),
      id
    );

    return c.json({ ok: true });
  });

  app.delete('/api/senders/:id', (c) => {
    const id = Number(c.req.param('id'));
    const db = getDatabase();

    const used = db
      .prepare(`SELECT COUNT(*) AS cnt FROM campaigns WHERE sender_profile_id = ?`)
      .get(id) as { cnt: number };
    if (Number(used?.cnt || 0) > 0) {
      return c.json(
        { ok: false, error: 'Profil pengirim tidak dapat dihapus karena masih digunakan oleh kampanye.' },
        400
      );
    }

    db.prepare(`DELETE FROM sender_profiles WHERE id = ?`).run(id);
    clearTokenCache();
    return c.json({ ok: true });
  });

  app.post('/api/senders/:id/test', async (c) => {
    const id = Number(c.req.param('id'));
    const body = (await c.req.json()) as { toEmail?: string };
    const toEmail = String(body.toEmail || '').trim();
    const db = getDatabase();
    const config = getConfig();

    if (!toEmail) {
      return c.json({ ok: false, error: 'Alamat email tujuan uji coba wajib diisi.' }, 400);
    }

    const row = db.prepare(`SELECT * FROM sender_profiles WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      return c.json({ ok: false, error: 'Profil pengirim tidak ditemukan.' }, 404);
    }

    const credentials = decryptJson<Record<string, string>>(
      String(row.encrypted_credentials),
      config.appSecret
    );
    const profile: SenderProfileContext = {
      id,
      senderEmail: String(row.sender_email),
      senderName: String(row.sender_name),
      replyTo: row.reply_to ? String(row.reply_to) : null,
      authType: String(row.auth_type) as SenderAuthType,
      credentials,
    };

    const subject = `[Uji Koneksi] ${profile.senderName}`;
    const html = wrapInEditorialEmailLayout({
      bodyHtml: `<p>Halo,</p><p>Ini adalah email uji koneksi dari <strong>Email Blaster</strong> menggunakan profil pengirim <strong>${escapeHtml(String(row.name))}</strong> (${escapeHtml(profile.authType)}).</p><p>Waktu kirim: <code>${nowIso()}</code></p>`,
      senderName: profile.senderName,
      senderEmail: profile.senderEmail,
      subject,
    });

    const result = await senderFn(profile, {
      toEmail,
      subject,
      html,
    });

    db.prepare(
      `INSERT INTO send_audit_logs (sender_profile_id, campaign_id, recipient_email, is_test, gmail_message_id, sent_at)
       VALUES (?, NULL, ?, 1, ?, ?)`
    ).run(id, toEmail, result.messageId, nowIso());

    return c.json({
      ok: true,
      messageId: result.messageId,
      transport: result.transport,
    });
  });

  // Google OAuth 2.0 1-click consent flow
  app.get('/api/oauth/google/start/:id', (c) => {
    const id = Number(c.req.param('id'));
    const db = getDatabase();
    const config = getConfig();

    const row = db.prepare(`SELECT * FROM sender_profiles WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row || row.auth_type !== 'gmail_oauth') {
      return c.text('Profil pengirim OAuth tidak ditemukan.', 404);
    }

    const creds = decryptJson<Record<string, string>>(
      String(row.encrypted_credentials),
      config.appSecret
    );

    const state = signOAuthState(id, config.appSecret);
    const redirectUri = `${config.baseUrl}/api/oauth/google/callback`;
    const url = buildGoogleOAuthConsentUrl({
      clientId: creds.clientId,
      redirectUri,
      state,
      loginHint: String(row.sender_email),
    });

    return c.redirect(url);
  });

  app.get('/api/oauth/google/callback', async (c) => {
    const code = c.req.query('code') || '';
    const state = c.req.query('state') || '';
    const oauthErr = c.req.query('error') || '';
    const config = getConfig();
    const db = getDatabase();

    if (oauthErr) {
      return c.html(
        `<!DOCTYPE html><html><body style="font-family:sans-serif;padding:40px;background:#FBFBFA;color:#111111;">
          <h2>Otorisasi Google Dibatalkan</h2>
          <p>Google mengembalikan pesan: <code>${escapeHtml(oauthErr)}</code></p>
          <p><a href="/">Kembali ke Dashboard</a></p>
        </body></html>`,
        400
      );
    }

    const profileId = verifyOAuthState(state, config.appSecret);
    if (!profileId || !code) {
      return c.html(
        `<!DOCTYPE html><html><body style="font-family:sans-serif;padding:40px;background:#FBFBFA;color:#111111;">
          <h2>State OAuth Tidak Valid atau Kedaluwarsa</h2>
          <p>Silakan ulangi klik tombol Hubungkan Akun Google dari Dashboard.</p>
          <p><a href="/">Kembali ke Dashboard</a></p>
        </body></html>`,
        400
      );
    }

    const row = db.prepare(`SELECT * FROM sender_profiles WHERE id = ?`).get(profileId) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      return c.text('Profil pengirim tidak ditemukan.', 404);
    }

    const creds = decryptJson<Record<string, string>>(
      String(row.encrypted_credentials),
      config.appSecret
    );
    const redirectUri = `${config.baseUrl}/api/oauth/google/callback`;

    const tokens = await exchangeOAuthCodeForRefreshToken({
      clientId: creds.clientId,
      clientSecret: creds.clientSecret,
      code,
      redirectUri,
    });

    creds.refreshToken = tokens.refreshToken;
    clearTokenCache();

    db.prepare(
      `UPDATE sender_profiles SET encrypted_credentials = ?, updated_at = ? WHERE id = ?`
    ).run(encryptJson(creds, config.appSecret), nowIso(), profileId);

    return c.redirect('/?oauth=connected');
  });

  // --- AUDIENCE / CONTACT LISTS ---
  app.get('/api/lists', (c) => {
    const db = getDatabase();
    const rows = db
      .prepare(`SELECT * FROM contact_lists ORDER BY id DESC`)
      .all() as Array<Record<string, unknown>>;

    const lists = rows.map((row) => ({
      id: Number(row.id),
      name: row.name,
      sourceType: row.source_type,
      sourceNote: row.source_note,
      columns: JSON.parse(String(row.columns_json || '[]')),
      totalContacts: Number(row.total_contacts),
      createdAt: row.created_at,
    }));

    return c.json({ ok: true, lists });
  });

  app.get('/api/lists/:id', (c) => {
    const id = Number(c.req.param('id'));
    const limit = Math.min(Math.max(Number(c.req.query('limit') || 50), 1), 250);
    const offset = Math.max(Number(c.req.query('offset') || 0), 0);
    const q = (c.req.query('q') || '').trim().toLowerCase();
    const db = getDatabase();

    const list = db.prepare(`SELECT * FROM contact_lists WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    if (!list) {
      return c.json({ ok: false, error: 'Daftar audiens tidak ditemukan.' }, 404);
    }

    let contacts: Array<Record<string, unknown>>;
    if (q) {
      contacts = db
        .prepare(
          `SELECT id, email, recipient_name, attributes_json, created_at
           FROM contacts
           WHERE list_id = ? AND (LOWER(email) LIKE ? OR LOWER(COALESCE(recipient_name, '')) LIKE ? OR LOWER(attributes_json) LIKE ?)
           ORDER BY id ASC
           LIMIT ? OFFSET ?`
        )
        .all(id, `%${q}%`, `%${q}%`, `%${q}%`, limit, offset) as Array<Record<string, unknown>>;
    } else {
      contacts = db
        .prepare(
          `SELECT id, email, recipient_name, attributes_json, created_at
           FROM contacts
           WHERE list_id = ?
           ORDER BY id ASC
           LIMIT ? OFFSET ?`
        )
        .all(id, limit, offset) as Array<Record<string, unknown>>;
    }

    return c.json({
      ok: true,
      list: {
        id: Number(list.id),
        name: list.name,
        sourceType: list.source_type,
        sourceNote: list.source_note,
        columns: JSON.parse(String(list.columns_json || '[]')),
        totalContacts: Number(list.total_contacts),
        createdAt: list.created_at,
      },
      contacts: contacts.map((row) => ({
        id: Number(row.id),
        email: row.email,
        recipientName: row.recipient_name,
        attributes: JSON.parse(String(row.attributes_json || '{}')),
      })),
    });
  });

  app.post('/api/lists/import-csv', async (c) => {
    const body = (await c.req.json()) as {
      name?: string;
      csvText?: string;
      emailColumn?: string;
      nameColumn?: string;
      sourceNote?: string;
    };

    const name = String(body.name || '').trim();
    const csvText = String(body.csvText || '');
    if (!name) {
      return c.json({ ok: false, error: 'Nama daftar audiens wajib diisi.' }, 400);
    }

    const parsed = parseContactsFromCsv(csvText, body.emailColumn, body.nameColumn);
    const saved = saveContactListToDb(getDatabase(), {
      name,
      sourceType: 'csv',
      sourceNote: body.sourceNote || 'Impor CSV',
      parsed,
    });

    return c.json(
      {
        ok: true,
        listId: saved.listId,
        inserted: saved.inserted,
        columns: parsed.columns,
        skippedInvalid: parsed.skippedInvalid,
        skippedDuplicate: parsed.skippedDuplicate,
      },
      201
    );
  });

  app.get('/api/mysql/presets', (c) => {
    return c.json({ ok: true, presets: PATRIOT_SQL_PRESETS });
  });

  app.post('/api/mysql/preview', async (c) => {
    const body = (await c.req.json()) as {
      host?: string;
      port?: number;
      user?: string;
      password?: string;
      database?: string;
      sql?: string;
    };

    const database = String(body.database || '').trim();
    const sql = String(body.sql || '').trim();
    if (!database || !sql) {
      return c.json({ ok: false, error: 'Nama database MySQL lokal dan query SELECT wajib diisi.' }, 400);
    }

    const rows = await fetchRowsFromMysqlReadOnly({
      host: String(body.host || '127.0.0.1'),
      port: Number(body.port || 3306),
      user: String(body.user || 'root'),
      password: body.password ? String(body.password) : '',
      database,
      sql,
      limit: 15,
    });

    const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
    return c.json({
      ok: true,
      columns,
      previewRows: rows,
    });
  });

  app.post('/api/lists/import-mysql', async (c) => {
    const body = (await c.req.json()) as {
      listName?: string;
      host?: string;
      port?: number;
      user?: string;
      password?: string;
      database?: string;
      sql?: string;
      emailColumn?: string;
      nameColumn?: string;
      limit?: number;
    };

    const listName = String(body.listName || '').trim();
    const database = String(body.database || '').trim();
    const sql = String(body.sql || '').trim();

    if (!listName || !database || !sql) {
      return c.json(
        { ok: false, error: 'Nama daftar audiens, nama database MySQL, dan query SELECT wajib diisi.' },
        400
      );
    }

    const rows = await fetchRowsFromMysqlReadOnly({
      host: String(body.host || '127.0.0.1'),
      port: Number(body.port || 3306),
      user: String(body.user || 'root'),
      password: body.password ? String(body.password) : '',
      database,
      sql,
      limit: Number(body.limit || 5000),
    });

    const parsed = normalizeRowsToContacts(rows, body.emailColumn, body.nameColumn);
    const saved = saveContactListToDb(getDatabase(), {
      name: listName,
      sourceType: 'mysql_backup',
      sourceNote: `MySQL ${body.host || '127.0.0.1'}/${database}`,
      parsed,
    });

    return c.json(
      {
        ok: true,
        listId: saved.listId,
        inserted: saved.inserted,
        columns: parsed.columns,
        skippedInvalid: parsed.skippedInvalid,
        skippedDuplicate: parsed.skippedDuplicate,
      },
      201
    );
  });

  app.delete('/api/lists/:id', (c) => {
    const id = Number(c.req.param('id'));
    const db = getDatabase();

    const used = db
      .prepare(`SELECT COUNT(*) AS cnt FROM campaigns WHERE contact_list_id = ?`)
      .get(id) as { cnt: number };
    if (Number(used?.cnt || 0) > 0) {
      return c.json(
        { ok: false, error: 'Daftar audiens tidak dapat dihapus karena masih digunakan pada kampanye.' },
        400
      );
    }

    db.prepare(`DELETE FROM contact_lists WHERE id = ?`).run(id);
    return c.json({ ok: true });
  });

  // --- CAMPAIGNS ---
  app.post('/api/campaigns/preview', async (c) => {
    const body = (await c.req.json()) as {
      contactListId?: number;
      senderProfileId?: number;
      subjectTemplate?: string;
      bodyHtmlTemplate?: string;
      wrapEditorialLayout?: boolean;
    };

    const db = getDatabase();
    let sampleVars: Record<string, unknown> = {
      email: 'pic@upnjatim.ac.id',
      nama_pic: 'Dr. Hendra Wijaya',
      nama_institusi: 'UPN Veteran Jawa Timur',
      tahun_periode: '2026',
    };

    if (body.contactListId) {
      const firstContact = db
        .prepare(`SELECT email, recipient_name, attributes_json FROM contacts WHERE list_id = ? ORDER BY id ASC LIMIT 1`)
        .get(Number(body.contactListId)) as Record<string, unknown> | undefined;
      if (firstContact) {
        sampleVars = {
          ...JSON.parse(String(firstContact.attributes_json || '{}')),
          email: firstContact.email,
        };
        if (firstContact.recipient_name && !sampleVars.name) {
          sampleVars.name = firstContact.recipient_name;
        }
      }
    }

    let senderName = 'Tim Pengelola';
    let senderEmail = 'noreply@upnjatim.ac.id';
    if (body.senderProfileId) {
      const sp = db
        .prepare(`SELECT sender_name, sender_email FROM sender_profiles WHERE id = ?`)
        .get(Number(body.senderProfileId)) as Record<string, string> | undefined;
      if (sp) {
        senderName = sp.sender_name;
        senderEmail = sp.sender_email;
      }
    }

    const subject = renderSubjectTemplate(String(body.subjectTemplate || ''), sampleVars);
    let html = renderBodyHtmlTemplate(String(body.bodyHtmlTemplate || ''), sampleVars);
    if (body.wrapEditorialLayout !== false) {
      html = wrapInEditorialEmailLayout({
        bodyHtml: html,
        senderName,
        senderEmail,
        subject,
      });
    }

    const tokens = [
      ...extractTemplateVariables(String(body.subjectTemplate || '')),
      ...extractTemplateVariables(String(body.bodyHtmlTemplate || '')),
    ];

    return c.json({
      ok: true,
      subject,
      html,
      sampleVariables: sampleVars,
      variablesUsed: Array.from(new Set(tokens)),
    });
  });

  app.get('/api/campaigns', (c) => {
    const db = getDatabase();
    const campaigns = db
      .prepare(
        `SELECT c.*,
                sp.name AS sender_profile_name,
                sp.sender_email,
                sp.rate_per_minute,
                cl.name AS list_name
         FROM campaigns c
         INNER JOIN sender_profiles sp ON sp.id = c.sender_profile_id
         INNER JOIN contact_lists cl ON cl.id = c.contact_list_id
         ORDER BY c.id DESC`
      )
      .all();

    return c.json({ ok: true, campaigns });
  });

  app.get('/api/campaigns/:id', (c) => {
    const id = Number(c.req.param('id'));
    const statusFilter = (c.req.query('status') || 'ALL').toUpperCase();
    const limit = Math.min(Math.max(Number(c.req.query('limit') || 100), 1), 500);
    const offset = Math.max(Number(c.req.query('offset') || 0), 0);
    const db = getDatabase();

    const campaign = db
      .prepare(
        `SELECT c.*,
                sp.name AS sender_profile_name,
                sp.sender_email,
                sp.daily_quota,
                sp.rate_per_minute,
                cl.name AS list_name
         FROM campaigns c
         INNER JOIN sender_profiles sp ON sp.id = c.sender_profile_id
         INNER JOIN contact_lists cl ON cl.id = c.contact_list_id
         WHERE c.id = ?`
      )
      .get(id) as Record<string, unknown> | undefined;

    if (!campaign) {
      return c.json({ ok: false, error: 'Kampanye tidak ditemukan.' }, 404);
    }

    const whereStatus = ['PENDING', 'SENT', 'FAILED'].includes(statusFilter);
    const deliveries = whereStatus
      ? db
          .prepare(
            `SELECT id, email, recipient_name, status, gmail_message_id, attempts, error_message, sent_at, updated_at
             FROM campaign_deliveries
             WHERE campaign_id = ? AND status = ?
             ORDER BY id ASC
             LIMIT ? OFFSET ?`
          )
          .all(id, statusFilter, limit, offset)
      : db
          .prepare(
            `SELECT id, email, recipient_name, status, gmail_message_id, attempts, error_message, sent_at, updated_at
             FROM campaign_deliveries
             WHERE campaign_id = ?
             ORDER BY CASE status WHEN 'FAILED' THEN 0 WHEN 'PENDING' THEN 1 ELSE 2 END, id ASC
             LIMIT ? OFFSET ?`
          )
          .all(id, limit, offset);

    const sentLast24h = getRolling24hSentCount(db, Number(campaign.sender_profile_id));

    return c.json({
      ok: true,
      campaign: {
        ...campaign,
        senderSentLast24h: sentLast24h,
      },
      deliveries,
    });
  });

  app.post('/api/campaigns', async (c) => {
    const body = (await c.req.json()) as {
      name?: string;
      senderProfileId?: number;
      contactListId?: number;
      subjectTemplate?: string;
      bodyHtmlTemplate?: string;
      wrapEditorialLayout?: boolean;
      attachment?: {
        filename: string;
        base64Content: string;
      } | null;
    };

    const db = getDatabase();
    const config = getConfig();

    const name = String(body.name || '').trim();
    const senderProfileId = Number(body.senderProfileId || 0);
    const contactListId = Number(body.contactListId || 0);
    const subjectTemplate = String(body.subjectTemplate || '').trim();
    const bodyHtmlTemplate = String(body.bodyHtmlTemplate || '').trim();
    const wrapLayout = body.wrapEditorialLayout !== false ? 1 : 0;

    if (!name || !senderProfileId || !contactListId || !subjectTemplate || !bodyHtmlTemplate) {
      return c.json(
        { ok: false, error: 'Nama kampanye, pengirim, daftar audiens, subjek, dan isi email wajib diisi.' },
        400
      );
    }

    const sender = db.prepare(`SELECT id FROM sender_profiles WHERE id = ?`).get(senderProfileId);
    if (!sender) {
      return c.json({ ok: false, error: 'Profil pengirim tidak ditemukan.' }, 404);
    }

    const contacts = db
      .prepare(`SELECT id, email, recipient_name, attributes_json FROM contacts WHERE list_id = ? ORDER BY id ASC`)
      .all(contactListId) as Array<Record<string, unknown>>;

    if (contacts.length === 0) {
      return c.json({ ok: false, error: 'Daftar audiens terpilih tidak memiliki kontak.' }, 400);
    }

    let attachmentName: string | null = null;
    let attachmentPath: string | null = null;

    if (body.attachment?.filename && body.attachment?.base64Content) {
      const cleanName = path.basename(body.attachment.filename).replace(/[^a-zA-Z0-9._ -]/g, '_');
      const rawBase64 = body.attachment.base64Content.includes(',')
        ? body.attachment.base64Content.split(',')[1]
        : body.attachment.base64Content;
      const buf = Buffer.from(rawBase64, 'base64');

      if (buf.length > 10 * 1024 * 1024) {
        return c.json({ ok: false, error: 'Ukuran file lampiran melebihi batas maksimal 10 MB.' }, 400);
      }

      fs.mkdirSync(config.uploadsDir, { recursive: true });
      const storedFile = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${cleanName}`;
      attachmentPath = path.join(config.uploadsDir, storedFile);
      fs.writeFileSync(attachmentPath, buf);
      attachmentName = cleanName;
    }

    const now = nowIso();
    db.exec('BEGIN');
    try {
      const res = db
        .prepare(
          `INSERT INTO campaigns
            (name, sender_profile_id, contact_list_id, subject_template, body_html_template,
             wrap_editorial_layout, attachment_name, attachment_path, status, total_recipients,
             sent_count, failed_count, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?, 0, 0, ?, ?)`
        )
        .run(
          name,
          senderProfileId,
          contactListId,
          subjectTemplate,
          bodyHtmlTemplate,
          wrapLayout,
          attachmentName,
          attachmentPath,
          contacts.length,
          now,
          now
        );

      const campaignId = Number(res.lastInsertRowid);
      const insertDelivery = db.prepare(
        `INSERT INTO campaign_deliveries
          (campaign_id, contact_id, email, recipient_name, variables_json, status, attempts, updated_at)
         VALUES (?, ?, ?, ?, ?, 'PENDING', 0, ?)`
      );

      for (const ct of contacts) {
        insertDelivery.run(
          campaignId,
          Number(ct.id),
          String(ct.email),
          ct.recipient_name ? String(ct.recipient_name) : null,
          String(ct.attributes_json || '{}'),
          now
        );
      }

      db.exec('COMMIT');
      return c.json({ ok: true, id: campaignId, totalRecipients: contacts.length }, 201);
    } catch (err) {
      db.exec('ROLLBACK');
      if (attachmentPath && fs.existsSync(attachmentPath)) {
        fs.unlinkSync(attachmentPath);
      }
      throw err;
    }
  });

  app.post('/api/campaigns/:id/test', async (c) => {
    const id = Number(c.req.param('id'));
    const body = (await c.req.json()) as { toEmail?: string };
    const toEmail = String(body.toEmail || '').trim();
    const db = getDatabase();
    const config = getConfig();

    if (!toEmail) {
      return c.json({ ok: false, error: 'Alamat email uji coba wajib diisi.' }, 400);
    }

    const campaign = db
      .prepare(
        `SELECT c.*, sp.sender_email, sp.sender_name, sp.reply_to, sp.auth_type, sp.encrypted_credentials
         FROM campaigns c
         INNER JOIN sender_profiles sp ON sp.id = c.sender_profile_id
         WHERE c.id = ?`
      )
      .get(id) as Record<string, unknown> | undefined;

    if (!campaign) {
      return c.json({ ok: false, error: 'Kampanye tidak ditemukan.' }, 404);
    }

    const firstDelivery = db
      .prepare(`SELECT email, recipient_name, variables_json FROM campaign_deliveries WHERE campaign_id = ? ORDER BY id ASC LIMIT 1`)
      .get(id) as Record<string, unknown> | undefined;

    const sampleVars: Record<string, unknown> = firstDelivery
      ? {
          ...JSON.parse(String(firstDelivery.variables_json || '{}')),
          email: firstDelivery.email,
        }
      : { email: toEmail };

    const credentials = decryptJson<Record<string, string>>(
      String(campaign.encrypted_credentials),
      config.appSecret
    );

    const profile: SenderProfileContext = {
      id: Number(campaign.sender_profile_id),
      senderEmail: String(campaign.sender_email),
      senderName: String(campaign.sender_name),
      replyTo: campaign.reply_to ? String(campaign.reply_to) : null,
      authType: String(campaign.auth_type) as SenderAuthType,
      credentials,
    };

    const subject = `[TEST] ` + renderSubjectTemplate(String(campaign.subject_template), sampleVars);
    let html = renderBodyHtmlTemplate(String(campaign.body_html_template), sampleVars);
    if (Number(campaign.wrap_editorial_layout) === 1) {
      html = wrapInEditorialEmailLayout({
        bodyHtml: html,
        senderName: profile.senderName,
        senderEmail: profile.senderEmail,
        subject,
      });
    }

    const attachment =
      campaign.attachment_path && campaign.attachment_name
        ? { filename: String(campaign.attachment_name), path: String(campaign.attachment_path) }
        : null;

    const result = await senderFn(profile, {
      toEmail,
      subject,
      html,
      attachment,
    });

    db.prepare(
      `INSERT INTO send_audit_logs (sender_profile_id, campaign_id, recipient_email, is_test, gmail_message_id, sent_at)
       VALUES (?, ?, ?, 1, ?, ?)`
    ).run(profile.id, id, toEmail, result.messageId, nowIso());

    return c.json({ ok: true, messageId: result.messageId });
  });

  app.post('/api/campaigns/:id/start', (c) => {
    const id = Number(c.req.param('id'));
    const db = getDatabase();

    const campaign = db.prepare(`SELECT status FROM campaigns WHERE id = ?`).get(id) as
      | { status: string }
      | undefined;
    if (!campaign) {
      return c.json({ ok: false, error: 'Kampanye tidak ditemukan.' }, 404);
    }

    const pendingCount = (
      db
        .prepare(`SELECT COUNT(*) AS cnt FROM campaign_deliveries WHERE campaign_id = ? AND status = 'PENDING'`)
        .get(id) as { cnt: number }
    ).cnt;

    if (Number(pendingCount) === 0) {
      return c.json({ ok: false, error: 'Tidak ada antrean penerima berstatus PENDING pada kampanye ini.' }, 400);
    }

    const now = nowIso();
    db.prepare(
      `UPDATE campaigns
       SET status = 'SENDING',
           pause_reason = NULL,
           started_at = COALESCE(started_at, ?),
           completed_at = NULL,
           updated_at = ?
       WHERE id = ?`
    ).run(now, now, id);

    worker.triggerImmediate();
    return c.json({ ok: true, status: 'SENDING' });
  });

  app.post('/api/campaigns/:id/pause', (c) => {
    const id = Number(c.req.param('id'));
    const db = getDatabase();

    db.prepare(
      `UPDATE campaigns
       SET status = 'PAUSED',
           pause_reason = 'Dijeda manual oleh operator.',
           updated_at = ?
       WHERE id = ? AND status = 'SENDING'`
    ).run(nowIso(), id);

    return c.json({ ok: true, status: 'PAUSED' });
  });

  app.post('/api/campaigns/:id/retry-failed', (c) => {
    const id = Number(c.req.param('id'));
    const db = getDatabase();
    const now = nowIso();

    const res = db
      .prepare(
        `UPDATE campaign_deliveries
         SET status = 'PENDING', attempts = 0, error_message = NULL, updated_at = ?
         WHERE campaign_id = ? AND status = 'FAILED'`
      )
      .run(now, id);

    if (Number(res.changes) === 0) {
      return c.json({ ok: false, error: 'Tidak ada pengiriman berstatus FAILED untuk diulang.' }, 400);
    }

    db.prepare(
      `UPDATE campaigns
       SET status = 'SENDING', pause_reason = NULL, completed_at = NULL, updated_at = ?
       WHERE id = ?`
    ).run(now, id);

    worker.refreshCampaignCounters(db, id, false);
    worker.triggerImmediate();

    return c.json({ ok: true, retried: Number(res.changes) });
  });

  app.get('/api/campaigns/:id/export-csv', (c) => {
    const id = Number(c.req.param('id'));
    const db = getDatabase();

    const campaign = db.prepare(`SELECT name FROM campaigns WHERE id = ?`).get(id) as
      | { name: string }
      | undefined;
    if (!campaign) {
      return c.text('Kampanye tidak ditemukan.', 404);
    }

    const rows = db
      .prepare(
        `SELECT email, recipient_name, status, gmail_message_id, attempts, sent_at, error_message
         FROM campaign_deliveries
         WHERE campaign_id = ?
         ORDER BY id ASC`
      )
      .all(id) as Array<Record<string, unknown>>;

    const headers = ['email', 'recipient_name', 'status', 'gmail_message_id', 'attempts', 'sent_at', 'error_message'];
    const csvLines = [headers.join(',')];
    for (const r of rows) {
      csvLines.push(headers.map((h) => escapeCsvCell(r[h])).join(','));
    }

    const safeFile = campaign.name.replace(/[^a-zA-Z0-9_-]+/g, '-').toLowerCase() || `campaign-${id}`;
    return new Response(csvLines.join('\n') + '\n', {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="laporan-blast-${safeFile}.csv"`,
      },
    });
  });

  app.delete('/api/campaigns/:id', (c) => {
    const id = Number(c.req.param('id'));
    const db = getDatabase();

    const row = db
      .prepare(`SELECT status, attachment_path FROM campaigns WHERE id = ?`)
      .get(id) as { status: string; attachment_path?: string | null } | undefined;
    if (!row) {
      return c.json({ ok: false, error: 'Kampanye tidak ditemukan.' }, 404);
    }
    if (row.status === 'SENDING') {
      return c.json({ ok: false, error: 'Jedakan kampanye terlebih dahulu sebelum menghapus.' }, 400);
    }

    if (row.attachment_path && fs.existsSync(row.attachment_path)) {
      try {
        fs.unlinkSync(row.attachment_path);
      } catch {
        // ignore file cleanup error
      }
    }

    db.prepare(`DELETE FROM campaigns WHERE id = ?`).run(id);
    return c.json({ ok: true });
  });

  // --- STATIC ASSETS (Minimalist Editorial Dashboard UI) ---
  const publicDir = path.join(PROJECT_ROOT, 'public');

  app.get('*', (c) => {
    const reqPath = c.req.path === '/' ? '/index.html' : c.req.path;
    const safeRelPath = path.normalize(reqPath).replace(/^(\.\.(\/|\\|$))+/, '');
    const fullPath = path.join(publicDir, safeRelPath);

    if (!fullPath.startsWith(publicDir) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
      const indexFile = path.join(publicDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        return c.html(fs.readFileSync(indexFile, 'utf8'));
      }
      return c.text('Not Found', 404);
    }

    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME_BY_EXT[ext] || 'application/octet-stream';
    const content = fs.readFileSync(fullPath);

    return new Response(content, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Cache-Control': 'no-cache',
      },
    });
  });

  return { app, worker };
}
