import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, '..');

const envPath = path.join(PROJECT_ROOT, '.env');

export function ensureEnvFile(): void {
  if (!fs.existsSync(envPath)) {
    const generatedSecret = crypto.randomBytes(32).toString('hex');
    const content = [
      'HOST=127.0.0.1',
      'PORT=3456',
      'APP_BASE_URL=http://localhost:3456',
      `APP_SECRET=${generatedSecret}`,
      'ADMIN_ACCESS_TOKEN=',
      'SQLITE_PATH=./data/blaster.sqlite',
      '',
    ].join('\n');
    fs.writeFileSync(envPath, content, { encoding: 'utf8', mode: 0o600 });
  }
}

ensureEnvFile();
dotenv.config({ path: envPath });

export interface AppConfig {
  host: string;
  port: number;
  baseUrl: string;
  appSecret: string;
  adminAccessToken: string;
  sqlitePath: string;
  uploadsDir: string;
}

export function getConfig(): AppConfig {
  const port = Number(process.env.PORT || 3456);
  const host = process.env.HOST || '127.0.0.1';
  const baseUrl = (process.env.APP_BASE_URL || `http://localhost:${port}`).replace(/\/+$/, '');
  const rawSecret = process.env.APP_SECRET || '';
  const appSecret =
    rawSecret.length >= 16 && rawSecret !== 'change-this-to-a-random-64-hex-character-secret-key'
      ? rawSecret
      : crypto.createHash('sha256').update(PROJECT_ROOT + ':fallback-dev-secret').digest('hex');

  const sqliteEnv = process.env.SQLITE_PATH || './data/blaster.sqlite';
  const sqlitePath =
    sqliteEnv === ':memory:'
      ? ':memory:'
      : path.isAbsolute(sqliteEnv)
        ? sqliteEnv
        : path.resolve(PROJECT_ROOT, sqliteEnv);

  const uploadsDir = path.resolve(PROJECT_ROOT, 'uploads');

  return {
    host,
    port,
    baseUrl,
    appSecret,
    adminAccessToken: (process.env.ADMIN_ACCESS_TOKEN || '').trim(),
    sqlitePath,
    uploadsDir,
  };
}
