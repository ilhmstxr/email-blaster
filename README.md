# Email Blaster (General-Purpose Multi-Project Gmail Engine)

Aplikasi pengiriman email massal (*email blast*) mandiri yang terisolasi penuh dari proyek utama (`patriot-server-upn` maupun proyek lainnya). Menggunakan **Node.js built-in SQLite (`node:sqlite`)**, antrean ber-throttle per menit, penjaga kuota 24 jam Google, enkripsi kredensial **AES-256-GCM**, serta pengimpor data universal via **CSV** maupun **koneksi Read-Only ke backup MySQL lokal**.

## Prasyarat

- **Node.js v22.5+** (terverifikasi berjalan di `v23.9.0` tanpa instalasi database atau Redis tambahan).

## Menjalankan Aplikasi

```powershell
cd C:\Users\Ilhamstxr\Documents\laragon\www\email-blaster
npm start
```

Buka browser di `http://localhost:3456`. File `.env` (beserta `APP_SECRET` acak 64 karakter) dan database `data/blaster.sqlite` otomatis dibuat pada saat pertama kali dijalankan.

## Tiga Mode Kredensial Gmail yang Didukung

> **Penting:** Gmail menolak Google Cloud `API Key (AIza...)` publik untuk mengirim email. Gunakan salah satu dari tiga mode berikut di tab **Pengirim Gmail**:

1. **Google OAuth 2.0 (Gmail REST API — Direkomendasikan)**
   - Buat *OAuth 2.0 Client ID* (tipe *Web application*) di Google Cloud Console, aktifkan **Gmail API**, dan tambahkan *Authorized redirect URI*:
     `http://localhost:3456/api/oauth/google/callback`
   - Masukkan `Client ID` dan `Client Secret` di aplikasi ini, simpan profil, lalu klik **Hubungkan Akun Google** untuk mendapatkan `refresh_token` secara otomatis.
2. **Gmail App Password 16 Karakter (SMTP TLS)**
   - Aktifkan *2-Step Verification* pada akun Google pengirim, buat *App Password* 16 karakter, lalu masukkan ke profil pengirim.
3. **Google Workspace Service Account JSON (Domain-Wide Delegation)**
   - Khusus email institusi seperti `@upnjatim.ac.id` yang telah diberi delegasi scope `https://www.googleapis.com/auth/gmail.send` oleh Super Admin Workspace.

## Alur Aman Mengambil Data Penerima dari Backup DB `patriot-server-upn`

1. Restore file `.sql` hasil backup server ke MySQL lokal (misalnya Laragon dengan nama database `patriot_backup`).
2. Buka tab **Audiens & Backup DB** -> pilih **Tarik dari Backup MySQL Lokal (Read-Only)**.
3. Pilih salah satu preset siap pakai (*Semua Peserta Aktif*, *Pengingat PT DRAFT*, *Pengumuman PUBLISHED*, atau *Semua Reviewer Aktif*) atau tulis query `SELECT` kustom untuk proyek lain, klik **Pratinjau 15 Baris**, lalu klik **Impor Hasil Query ke Audiens**.
4. Alternatif lewat CLI untuk mengekspor CSV bersih:
   ```powershell
   npm run extract:patriot -- --db patriot_backup --preset patriot_all_peserta --out ./peserta.csv
   ```
5. Segera hapus file `.sql` backup mentah setelah daftar kontak selesai diimpor.
