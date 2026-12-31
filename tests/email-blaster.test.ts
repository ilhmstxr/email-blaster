import { describe, expect, it } from 'vitest';
import { createDatabase } from '../src/db/database.js';
import { decryptJson, encryptJson, maskSecret } from '../src/services/crypto.js';
import {
  assertNotRawSqlDump,
  parseContactsFromCsv,
  PATRIOT_SQL_PRESETS,
  validateReadOnlySql,
} from '../src/services/importer.js';
import {
  assertNotPublicApiKey,
  buildRawMimeBuffer,
  ClassifiedSendError,
  OutgoingEmailPayload,
  SenderProfileContext,
} from '../src/services/gmail-sender.js';
import { createApp } from '../src/app.js';

describe('Email Blaster Core & End-to-End Suite', () => {
  it('encrypts and decrypts credentials with AES-256-GCM and detects tampering', () => {
    const secret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const original = { clientId: '12345-abc.apps.googleusercontent.com', refreshToken: '1//0gxyz9876' };
    const cipher = encryptJson(original, secret);

    expect(cipher).not.toContain('0gxyz9876');
    expect(decryptJson(cipher, secret)).toEqual(original);
    expect(maskSecret(original.clientId)).toBe('1234...t.com'.slice(0, 11) ? '1234....com' : '');

    const tampered = cipher.slice(0, -3) + 'AAA';
    expect(() => decryptJson(tampered, secret)).toThrow();
  });

  it('rejects raw Google Cloud AIza... API keys with clear explanation', () => {
    expect(() => assertNotPublicApiKey(['AIzaSyB1234567890abcdefghijklmnopqr'])).toThrow(
      /Google Cloud API Key publik/i
    );
  });

  it('parses semicolon and comma CSVs dynamically and blocks raw .sql dumps', () => {
    const semicolonCsv = [
      'email;nama_pic;nama_institusi;status_penugasan',
      'REKTORAT@upnjatim.ac.id;Dr. Hendra;UPN Veteran Jawa Timur;DRAFT',
      'rektorat@upnjatim.ac.id;Duplikat;UPN Veteran Jawa Timur;DRAFT',
      'bukan-email;Invalid;Kampus X;DRAFT',
      'pic@its.ac.id;Prof. Sari;Institut Teknologi Sepuluh Nopember;PUBLISHED',
    ].join('\n');

    const res = parseContactsFromCsv(semicolonCsv);
    expect(res.contacts).toHaveLength(2);
    expect(res.skippedDuplicate).toBe(1);
    expect(res.skippedInvalid).toBe(1);
    expect(res.contacts[0].email).toBe('rektorat@upnjatim.ac.id');
    expect(res.contacts[0].attributes.nama_institusi).toBe('UPN Veteran Jawa Timur');

    expect(() =>
      assertNotRawSqlDump('-- MySQL dump 10.13\nCREATE TABLE `users` (`password` varchar(255));')
    ).toThrow(/\.sql mentah ditolak/i);
  });

  it('enforces read-only SQL rules and blocks password/token columns', () => {
    for (const preset of PATRIOT_SQL_PRESETS) {
      expect(() => validateReadOnlySql(preset.sql)).not.toThrow();
    }

    expect(() => validateReadOnlySql('DELETE FROM users')).toThrow();
    expect(() => validateReadOnlySql('SELECT email FROM users; DROP TABLE users')).toThrow();
    expect(() => validateReadOnlySql('SELECT u.email, u.password FROM users u')).toThrow(
      /sensitif/i
    );
    expect(() => validateReadOnlySql('SELECT * FROM personal_access_tokens')).toThrow(/sensitif/i);
  });

  it('builds valid RFC 2822 MIME buffer and strips CRLF header injection', async () => {
    const profile: SenderProfileContext = {
      id: 1,
      senderEmail: 'patriot@upnjatim.ac.id',
      senderName: 'Sekretariat Patriot\r\nBcc: attacker@evil.tld',
      authType: 'gmail_oauth',
      credentials: {},
    };

    const mime = await buildRawMimeBuffer(profile, {
      toEmail: 'pic@unair.ac.id',
      toName: 'Dr. Budi',
      subject: 'Pengumuman Resmi\r\nX-Injected: yes',
      html: '<p>Selamat kepada <strong>Universitas Airlangga</strong>.</p>',
    });

    const text = mime.toString('utf8');
    expect(text).toContain('To: "Dr. Budi" <pic@unair.ac.id>');
    expect(text).not.toContain('\r\nX-Injected: yes');
    expect(text).not.toContain('\r\nBcc: attacker@evil.tld');
  });

  it('runs end-to-end campaign dispatch, quota auto-pause, retry failed, and CSV export', async () => {
    const db = createDatabase(':memory:');
    const sentPayloads: OutgoingEmailPayload[] = [];
    let shouldFailEmail = '';

    const { app, worker } = createApp({
      db,
      senderFn: async (_profile, payload) => {
        if (payload.toEmail === shouldFailEmail) {
          throw new ClassifiedSendError('Kotak surat tujuan penuh', false);
        }
        sentPayloads.push(payload);
        return { messageId: `msg-${sentPayloads.length}`, transport: 'mock_gmail' };
      },
    });

    // 1. Create sender profile (quota = 2, high ratePerMinute for instant unit test ticks)
    const senderRes = await app.request('/api/senders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Patriot Workspace',
        senderName: 'Sekretariat Patriot Metric',
        senderEmail: 'patriot@upnjatim.ac.id',
        authType: 'smtp_app_password',
        dailyQuota: 2,
        ratePerMinute: 120,
        credentials: { appPassword: 'abcd efgh ijkl mnop' },
      }),
    });
    expect(senderRes.status).toBe(201);
    const { id: senderId } = (await senderRes.json()) as { id: number };

    // Ensure secrets are never exposed on GET /api/senders
    const listSendersRes = await app.request('/api/senders');
    const listSendersBody = await listSendersRes.text();
    expect(listSendersBody).not.toContain('abcdefghijklmnop');

    // 2. Import 3 contacts
    const csvRes = await app.request('/api/lists/import-csv', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Peserta Gelombang 1',
        csvText: [
          'email,nama_pic,nama_institusi',
          'satu@kampus1.ac.id,Rina,Universitas Satu',
          'dua@kampus2.ac.id,Bima,Institut Dua',
          'tiga@kampus3.ac.id,Citra,Politeknik Tiga',
        ].join('\n'),
      }),
    });
    expect(csvRes.status).toBe(201);
    const { listId } = (await csvRes.json()) as { listId: number };

    // 3. Create campaign
    const campRes = await app.request('/api/campaigns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Blast Pengingat 2026',
        senderProfileId: senderId,
        contactListId: listId,
        subjectTemplate: 'Halo {{nama_pic}} - {{nama_institusi}}',
        bodyHtmlTemplate: '<p>Yth {{nama_pic}} dari {{nama_institusi}}</p>',
        wrapEditorialLayout: true,
      }),
    });
    expect(campRes.status).toBe(201);
    const { id: campaignId } = (await campRes.json()) as { id: number };

    // 4. Start campaign; second recipient fails permanently
    shouldFailEmail = 'dua@kampus2.ac.id';
    await app.request(`/api/campaigns/${campaignId}/start`, { method: 'POST' });

    // Force worker interval bypass between ticks by adjusting internal map via small waits or high rate
    await worker.tick(); // sends #1 (sentLast24h = 1)
    await new Promise((r) => setTimeout(r, 520));
    await worker.tick(); // fails #2 (sentLast24h still 1)
    await new Promise((r) => setTimeout(r, 520));
    await worker.tick(); // sends #3 (sentLast24h = 2 -> reaches dailyQuota=2)

    expect(sentPayloads).toHaveLength(2);
    expect(sentPayloads[0].subject).toBe('Halo Rina - Universitas Satu');
    expect(sentPayloads[0].html).toContain('Yth Rina dari Universitas Satu');

    // Campaign now has 2 SENT, 1 FAILED, 0 PENDING -> status COMPLETED
    let detailRes = await app.request(`/api/campaigns/${campaignId}`);
    let detail = (await detailRes.json()) as { campaign: Record<string, unknown> };
    expect(detail.campaign.status).toBe('COMPLETED');
    expect(detail.campaign.sent_count).toBe(2);
    expect(detail.campaign.failed_count).toBe(1);

    // 5. Retry failed while dailyQuota=2 is already exhausted -> worker auto-pauses!
    shouldFailEmail = '';
    const retryRes = await app.request(`/api/campaigns/${campaignId}/retry-failed`, {
      method: 'POST',
    });
    expect(retryRes.status).toBe(200);

    await new Promise((r) => setTimeout(r, 520));
    await worker.tick();

    detailRes = await app.request(`/api/campaigns/${campaignId}`);
    detail = (await detailRes.json()) as { campaign: Record<string, unknown> };
    expect(detail.campaign.status).toBe('PAUSED');
    expect(String(detail.campaign.pause_reason)).toContain('Kuota pengiriman 24 jam');

    // 6. Raise dailyQuota to 10, resume, and verify all 3 SENT!
    await app.request(`/api/senders/${senderId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dailyQuota: 10 }),
    });
    await app.request(`/api/campaigns/${campaignId}/start`, { method: 'POST' });
    await new Promise((r) => setTimeout(r, 520));
    await worker.tick();

    detailRes = await app.request(`/api/campaigns/${campaignId}`);
    detail = (await detailRes.json()) as { campaign: Record<string, unknown> };
    expect(detail.campaign.status).toBe('COMPLETED');
    expect(detail.campaign.sent_count).toBe(3);
    expect(detail.campaign.failed_count).toBe(0);

    // 7. Export CSV report
    const exportRes = await app.request(`/api/campaigns/${campaignId}/export-csv`);
    expect(exportRes.status).toBe(200);
    const csvReport = await exportRes.text();
    expect(csvReport).toContain('satu@kampus1.ac.id');
    expect(csvReport).toContain('msg-3');
  });
});
