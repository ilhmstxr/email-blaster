import { parse } from 'csv-parse/sync';
import mysql from 'mysql2/promise';
import { DatabaseSync } from 'node:sqlite';
import { nowIso } from '../db/database.js';

export interface ParsedContactRow {
  email: string;
  recipientName: string;
  attributes: Record<string, string>;
}

export interface ParsedContactsResult {
  columns: string[];
  contacts: ParsedContactRow[];
  skippedInvalid: number;
  skippedDuplicate: number;
}

export interface SqlPreset {
  id: string;
  label: string;
  description: string;
  sql: string;
}

export const PATRIOT_SQL_PRESETS: SqlPreset[] = [
  {
    id: 'patriot_all_peserta',
    label: 'Patriot Metric - Semua Peserta / PIC Aktif',
    description: 'Mengambil email akun, nama PIC, nama institusi, jenis PT, status penugasan, dan tahun periode.',
    sql: `SELECT
  u.email AS email,
  COALESCE(NULLIF(p.nama_pic, ''), i.nama_institusi) AS nama_pic,
  i.nama_institusi AS nama_institusi,
  i.jenis_institusi AS jenis_institusi,
  p.status AS status_penugasan,
  p.tahun_periode AS tahun_periode
FROM penugasans p
INNER JOIN users u ON u.id = p.user_id
INNER JOIN institusis i ON i.id = p.institution_id
WHERE UPPER(u.status) = 'ACTIVE'
ORDER BY p.tahun_periode DESC, i.nama_institusi ASC`,
  },
  {
    id: 'patriot_draft_reminder',
    label: 'Patriot Metric - Pengingat PT Belum Submit (DRAFT)',
    description: 'Filter khusus Perguruan Tinggi yang status penugasannya masih DRAFT.',
    sql: `SELECT
  u.email AS email,
  COALESCE(NULLIF(p.nama_pic, ''), i.nama_institusi) AS nama_pic,
  i.nama_institusi AS nama_institusi,
  p.status AS status_penugasan,
  p.tahun_periode AS tahun_periode
FROM penugasans p
INNER JOIN users u ON u.id = p.user_id
INNER JOIN institusis i ON i.id = p.institution_id
WHERE UPPER(u.status) = 'ACTIVE'
  AND UPPER(p.status) = 'DRAFT'
ORDER BY i.nama_institusi ASC`,
  },
  {
    id: 'patriot_published',
    label: 'Patriot Metric - Pengumuman Hasil (PUBLISHED)',
    description: 'Filter khusus Perguruan Tinggi yang status penilaiannya sudah PUBLISHED beserta total skor akhir.',
    sql: `SELECT
  u.email AS email,
  COALESCE(NULLIF(p.nama_pic, ''), i.nama_institusi) AS nama_pic,
  i.nama_institusi AS nama_institusi,
  p.total_skor_akhir AS skor_akhir,
  p.tahun_periode AS tahun_periode
FROM penugasans p
INNER JOIN users u ON u.id = p.user_id
INNER JOIN institusis i ON i.id = p.institution_id
WHERE UPPER(u.status) = 'ACTIVE'
  AND UPPER(p.status) = 'PUBLISHED'
ORDER BY i.nama_institusi ASC`,
  },
  {
    id: 'patriot_reviewers',
    label: 'Patriot Metric - Semua Reviewer / Asesor Aktif',
    description: 'Mengambil daftar akun reviewer aktif dari tabel reviewers dan users.',
    sql: `SELECT
  u.email AS email,
  COALESCE(NULLIF(r.nama_lengkap, ''), u.email) AS nama_reviewer,
  COALESCE(r.asal_institusi, '-') AS asal_institusi
FROM reviewers r
INNER JOIN users u ON u.id = r.user_id
WHERE UPPER(u.status) = 'ACTIVE'
ORDER BY r.nama_lengkap ASC`,
  },
];

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function detectCsvDelimiter(rawText: string): string {
  const firstLine = rawText.split(/\r?\n/, 1)[0] || '';
  const commas = (firstLine.match(/,/g) || []).length;
  const semicolons = (firstLine.match(/;/g) || []).length;
  const tabs = (firstLine.match(/\t/g) || []).length;

  if (tabs > commas && tabs >= semicolons) return '\t';
  if (semicolons > commas) return ';';
  return ',';
}

export function assertNotRawSqlDump(text: string): void {
  const head = text.slice(0, 4000);
  if (
    /--\s*MySQL dump/i.test(head) ||
    /CREATE\s+TABLE\s+[`"]?\w+/i.test(head) ||
    /INSERT\s+INTO\s+[`"]?\w+/i.test(head)
  ) {
    throw new Error(
      'File .sql mentah ditolak demi keamanan karena berpotensi membawa hash password dan token sesi. Restore file .sql ke MySQL lokal (mis. Laragon) lalu gunakan fitur "Import dari MySQL Lokal (Read-Only)" atau ekstrak ke CSV terlebih dahulu.'
    );
  }
}

export function normalizeRowsToContacts(
  rows: Array<Record<string, unknown>>,
  preferredEmailCol?: string,
  preferredNameCol?: string
): ParsedContactsResult {
  if (!rows.length) {
    return { columns: [], contacts: [], skippedInvalid: 0, skippedDuplicate: 0 };
  }

  const columnSet = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      const clean = key.trim();
      if (clean) columnSet.add(clean);
    }
  }
  const columns = Array.from(columnSet);

  const emailCol =
    (preferredEmailCol && columns.find((c) => c.toLowerCase() === preferredEmailCol.toLowerCase())) ||
    columns.find((c) =>
      ['email', 'e-mail', 'email_pic', 'alamat_email', 'user_email', 'mail'].includes(
        c.toLowerCase()
      )
    ) ||
    columns.find((c) => c.toLowerCase().includes('email'));

  if (!emailCol) {
    throw new Error(
      `Kolom email tidak ditemukan. Pastikan data memiliki kolom "email" (kolom terdeteksi: ${columns.join(', ') || 'kosong'}).`
    );
  }

  const nameCol =
    (preferredNameCol && columns.find((c) => c.toLowerCase() === preferredNameCol.toLowerCase())) ||
    columns.find((c) =>
      [
        'nama_pic',
        'name',
        'nama',
        'nama_lengkap',
        'nama_reviewer',
        'recipient_name',
        'nama_institusi',
      ].includes(c.toLowerCase())
    );

  const seen = new Set<string>();
  const contacts: ParsedContactRow[] = [];
  let skippedInvalid = 0;
  let skippedDuplicate = 0;

  for (const rawRow of rows) {
    const rawEmail = String(rawRow[emailCol] ?? '').trim().toLowerCase();
    if (!rawEmail || !EMAIL_REGEX.test(rawEmail)) {
      skippedInvalid++;
      continue;
    }

    if (seen.has(rawEmail)) {
      skippedDuplicate++;
      continue;
    }
    seen.add(rawEmail);

    const attributes: Record<string, string> = {};
    for (const col of columns) {
      const val = rawRow[col];
      attributes[col] = val === null || val === undefined ? '' : String(val).trim();
    }
    attributes.email = rawEmail;

    const recipientName = nameCol ? String(rawRow[nameCol] ?? '').trim() : '';

    contacts.push({
      email: rawEmail,
      recipientName,
      attributes,
    });
  }

  return {
    columns,
    contacts,
    skippedInvalid,
    skippedDuplicate,
  };
}

export function parseContactsFromCsv(
  csvText: string,
  preferredEmailCol?: string,
  preferredNameCol?: string
): ParsedContactsResult {
  const cleanText = csvText.replace(/^\uFEFF/, '').trim();
  if (!cleanText) {
    throw new Error('Konten CSV kosong.');
  }

  assertNotRawSqlDump(cleanText);

  const delimiter = detectCsvDelimiter(cleanText);
  const records = parse(cleanText, {
    columns: true,
    skip_empty_lines: true,
    trim: true,
    delimiter,
    relax_column_count: true,
  }) as Array<Record<string, unknown>>;

  return normalizeRowsToContacts(records, preferredEmailCol, preferredNameCol);
}

export function validateReadOnlySql(sql: string): string {
  const withoutComments = sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--.*$/gm, ' ')
    .trim();

  const trimmed = withoutComments.replace(/;\s*$/, '').trim();

  if (!/^SELECT\s+/i.test(trimmed)) {
    throw new Error('Hanya query SELECT (read-only) yang diizinkan.');
  }

  if (trimmed.includes(';')) {
    throw new Error('Multi-statement SQL (tanda titik koma ganda) tidak diizinkan.');
  }

  const forbiddenKeywords =
    /\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|REPLACE|GRANT|REVOKE|CALL|EXEC|INTO\s+OUTFILE|INTO\s+DUMPFILE|LOAD_FILE|SLEEP|BENCHMARK)\b/i;
  if (forbiddenKeywords.test(trimmed)) {
    throw new Error('Query mengandung perintah SQL yang dilarang pada mode read-only.');
  }

  const forbiddenSensitiveTargets =
    /\b(personal_access_tokens|email_verification_tokens|password_reset_tokens|remember_token)\b|\.\s*password\b|\bpassword\s+as\b/i;
  if (forbiddenSensitiveTargets.test(trimmed)) {
    throw new Error(
      'Query ditolak karena mengakses kolom atau tabel kredensial sensitif (password / token).'
    );
  }

  return trimmed;
}

export interface MysqlConnectionParams {
  host: string;
  port: number;
  user: string;
  password?: string;
  database: string;
  sql: string;
  limit?: number;
}

export async function fetchRowsFromMysqlReadOnly(
  params: MysqlConnectionParams
): Promise<Array<Record<string, unknown>>> {
  const safeSql = validateReadOnlySql(params.sql);
  const maxRows = Math.min(Math.max(params.limit || 5000, 1), 10000);

  const connection = await mysql.createConnection({
    host: params.host || '127.0.0.1',
    port: Number(params.port || 3306),
    user: params.user || 'root',
    password: params.password || '',
    database: params.database,
    connectTimeout: 6000,
  });

  try {
    await connection.query('SET SESSION TRANSACTION READ ONLY');
    await connection.query('START TRANSACTION READ ONLY');
    const wrappedSql = `SELECT * FROM (${safeSql}) AS _blaster_readonly_subquery LIMIT ${maxRows}`;
    const [rows] = await connection.query(wrappedSql);
    await connection.query('COMMIT');
    return rows as Array<Record<string, unknown>>;
  } finally {
    await connection.end().catch(() => {});
  }
}

export function saveContactListToDb(
  db: DatabaseSync,
  params: {
    name: string;
    sourceType: 'csv' | 'mysql_backup' | 'manual';
    sourceNote?: string;
    parsed: ParsedContactsResult;
  }
): { listId: number; inserted: number } {
  if (params.parsed.contacts.length === 0) {
    throw new Error('Tidak ada alamat email valid yang dapat disimpan dari sumber data tersebut.');
  }

  const now = nowIso();
  db.exec('BEGIN');
  try {
    const insertList = db.prepare(`
      INSERT INTO contact_lists (name, source_type, source_note, columns_json, total_contacts, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const res = insertList.run(
      params.name.trim(),
      params.sourceType,
      params.sourceNote || null,
      JSON.stringify(params.parsed.columns),
      params.parsed.contacts.length,
      now,
      now
    );
    const listId = Number(res.lastInsertRowid);

    const insertContact = db.prepare(`
      INSERT INTO contacts (list_id, email, recipient_name, attributes_json, created_at)
      VALUES (?, ?, ?, ?, ?)
    `);

    for (const contact of params.parsed.contacts) {
      insertContact.run(
        listId,
        contact.email,
        contact.recipientName || null,
        JSON.stringify(contact.attributes),
        now
      );
    }

    db.exec('COMMIT');
    return { listId, inserted: params.parsed.contacts.length };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
