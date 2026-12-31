import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getConfig } from '../config.js';

let dbInstance: DatabaseSync | null = null;

export function createDatabase(sqlitePath: string): DatabaseSync {
  if (sqlitePath !== ':memory:') {
    fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
  }

  const db = new DatabaseSync(sqlitePath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  migrateSchema(db);
  return db;
}

export function getDb(): DatabaseSync {
  if (!dbInstance) {
    const config = getConfig();
    dbInstance = createDatabase(config.sqlitePath);
  }
  return dbInstance;
}

export function setDbForTesting(db: DatabaseSync | null): void {
  dbInstance = db;
}

export function migrateSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sender_profiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      sender_email TEXT NOT NULL,
      sender_name TEXT NOT NULL,
      reply_to TEXT,
      auth_type TEXT NOT NULL CHECK (auth_type IN ('gmail_oauth', 'service_account', 'smtp_app_password')),
      encrypted_credentials TEXT NOT NULL,
      daily_quota INTEGER NOT NULL DEFAULT 1800,
      rate_per_minute INTEGER NOT NULL DEFAULT 25,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS contact_lists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      source_type TEXT NOT NULL CHECK (source_type IN ('csv', 'mysql_backup', 'manual')),
      source_note TEXT,
      columns_json TEXT NOT NULL DEFAULT '[]',
      total_contacts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      list_id INTEGER NOT NULL REFERENCES contact_lists(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      recipient_name TEXT,
      attributes_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      UNIQUE(list_id, email)
    );

    CREATE INDEX IF NOT EXISTS idx_contacts_list_id ON contacts(list_id);

    CREATE TABLE IF NOT EXISTS campaigns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      sender_profile_id INTEGER NOT NULL REFERENCES sender_profiles(id) ON DELETE RESTRICT,
      contact_list_id INTEGER NOT NULL REFERENCES contact_lists(id) ON DELETE RESTRICT,
      subject_template TEXT NOT NULL,
      body_html_template TEXT NOT NULL,
      wrap_editorial_layout INTEGER NOT NULL DEFAULT 1,
      attachment_name TEXT,
      attachment_path TEXT,
      status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'SENDING', 'PAUSED', 'COMPLETED', 'CANCELLED')),
      pause_reason TEXT,
      total_recipients INTEGER NOT NULL DEFAULT 0,
      sent_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      started_at TEXT,
      completed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS campaign_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
      contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
      email TEXT NOT NULL,
      recipient_name TEXT,
      variables_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SENT', 'FAILED')),
      gmail_message_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      sent_at TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE(campaign_id, email)
    );

    CREATE INDEX IF NOT EXISTS idx_deliveries_campaign_status ON campaign_deliveries(campaign_id, status);

    CREATE TABLE IF NOT EXISTS send_audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sender_profile_id INTEGER NOT NULL,
      campaign_id INTEGER,
      recipient_email TEXT NOT NULL,
      is_test INTEGER NOT NULL DEFAULT 0,
      gmail_message_id TEXT,
      sent_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_audit_sender_time ON send_audit_logs(sender_profile_id, sent_at);
  `);
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function getRolling24hSentCount(db: DatabaseSync, senderProfileId: number): number {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM send_audit_logs WHERE sender_profile_id = ? AND sent_at >= ?`
    )
    .get(senderProfileId, since) as { cnt: number } | undefined;
  return Number(row?.cnt || 0);
}
