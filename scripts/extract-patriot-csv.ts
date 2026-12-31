import fs from 'node:fs';
import path from 'node:path';
import { fetchRowsFromMysqlReadOnly, PATRIOT_SQL_PRESETS } from '../src/services/importer.js';

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const [key, inlineVal] = token.slice(2).split('=');
      if (inlineVal !== undefined) {
        out[key] = inlineVal;
      } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
        out[key] = argv[++i];
      } else {
        out[key] = 'true';
      }
    }
  }
  return out;
}

function escapeCsvCell(value: unknown): string {
  const str = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.help || !args.db) {
    console.log(
      [
        'Ekstraktor Kontak Aman dari Backup DB MySQL (Read-Only -> CSV)',
        '',
        'Contoh pemakaian:',
        '  npm run extract:patriot -- --db patriot_backup --preset patriot_all_peserta --out ./peserta-2026.csv',
        '',
        'Opsi:',
        '  --host     Host MySQL lokal (default: 127.0.0.1)',
        '  --port     Port MySQL lokal (default: 3306)',
        '  --user     User MySQL lokal (default: root)',
        '  --pass     Password MySQL lokal (default: kosong)',
        '  --db       Nama database hasil restore backup (wajib)',
        `  --preset   ID preset (${PATRIOT_SQL_PRESETS.map((p) => p.id).join(' | ')})`,
        '  --out      Lokasi file CSV output (default: ./patriot-recipients.csv)',
      ].join('\n')
    );
    process.exit(args.help ? 0 : 1);
  }

  const presetId = args.preset || 'patriot_all_peserta';
  const preset = PATRIOT_SQL_PRESETS.find((p) => p.id === presetId);
  if (!preset) {
    throw new Error(`Preset "${presetId}" tidak ditemukan.`);
  }

  const rows = await fetchRowsFromMysqlReadOnly({
    host: args.host || '127.0.0.1',
    port: Number(args.port || 3306),
    user: args.user || 'root',
    password: args.pass || '',
    database: args.db,
    sql: preset.sql,
  });

  if (rows.length === 0) {
    console.log('Query berhasil dijalankan, tetapi 0 baris ditemukan.');
    return;
  }

  const headers = Object.keys(rows[0]);
  const lines = [headers.map(escapeCsvCell).join(',')];
  for (const row of rows) {
    lines.push(headers.map((h) => escapeCsvCell(row[h])).join(','));
  }

  const outPath = path.resolve(process.cwd(), args.out || './patriot-recipients.csv');
  fs.writeFileSync(outPath, lines.join('\n') + '\n', 'utf8');
  console.log(`Berhasil mengekstrak ${rows.length} kontak ke: ${outPath}`);
}

main().catch((err) => {
  console.error('Gagal mengekstrak CSV:', (err as Error).message);
  process.exit(1);
});
