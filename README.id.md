# ServerDeck

Aplikasi web untuk mengelola server Linux dan Windows lewat SSH: file, terminal, pipeline, Docker, monitoring, dan pemasangan data lakehouse.

[English](README.md) · **Bahasa Indonesia**

## Fitur

| Fitur | Kegunaan |
|---|---|
| **File Manager** | Jelajah, cari, upload, download, edit, ganti nama, pindah, hapus, `chmod` |
| **Terminal** | Login shell interaktif |
| **Pipelines** | Menjalankan rangkaian langkah: perintah, kondisi, tulis file, cek HTTP, jeda. Ada template SSL, deploy Git, dan bersih-bersih |
| **Docker** | Kelola container, image, dan volume. Log, statistik, konsol, edit, dan recreate |
| **Monitoring** | Memeriksa CPU, RAM, disk, dan container. Alert ke Telegram atau Discord |
| **Data Lakehouse** | Memasang Trino, Iceberg, dbt, Airflow, dan Superset atau Metabase di atas database yang ada |
| **Server MCP** | Claude, Cursor, VS Code, dan klien MCP lain bisa memeriksa dan mengelola servermu |
| **Hermes Agent** | Pasang dan chat dengan agent AI [Hermes](https://hermes-agent.nousresearch.com) di server |
| **Storage** | Pemakaian disk per folder, file terbesar |
| **Pengguna dan peran** | Akun terpisah dengan peran, izin per server, dan log aktivitas |
| **Bahasa** | Indonesia, Inggris, Jepang, Mandarin, dan Korea. Mengikuti bahasa browser sampai kamu memilih sendiri |
| **Tema** | Ikuti sistem, terang, pasir, gelap, malam, dan hitam. Tersimpan per browser |

Server tersimpan tampil di kolom **Infrastruktur** di kiri. Klik untuk berpindah; server yang sudah dibuka tetap terhubung, jadi tidak perlu login lagi. Sesi SSH terikat pada login web-mu dan semuanya ditutup saat keluar aplikasi atau setelah satu jam tidak dipakai.

## Instalasi

Membutuhkan Docker. Simpan sebagai `docker-compose.yml`:

```yaml
services:
  serverdeck:
    image: yuuto999/serverdeck:latest
    container_name: serverdeck
    ports:
      - '3000:3000'
    volumes:
      - ./serverdeck-data:/data
    environment:
      - STORAGE_MODE=database
      - SECURITY_ENABLELOGIN=true
      - SECURITY_USERNAME=admin
      - SECURITY_PASSWORD=ganti-password-ini
      - SECURITY_SECRET=ganti-dengan-string-acak-panjang   # openssl rand -hex 32
    restart: unless-stopped
```

```bash
docker compose up -d
```

Buka `http://localhost:3000`, login, lalu isi login SSH server yang ingin dikelola. Pakai HTTPS (misalnya Nginx dan Certbot) bila ServerDeck bisa diakses dari internet.

Update: `docker compose pull && docker compose up -d`

Daftar variabel konfigurasi ada di [README bahasa Inggris](README.md#configuration).

## Penyimpanan data

| Mode | Lokasi data |
|---|---|
| `database` | `./serverdeck-data/serverdeck.db` (SQLite). Password SSH, key, variabel pipeline, dan token notifikasi dienkripsi AES-256-GCM dengan `SECURITY_SECRET` |
| `browser` | `localStorage` browser. Password SSH tidak disimpan. Monitoring tidak tersedia |

- Password tersimpan tidak pernah dikirim kembali ke browser, dan hanya bisa disimpan bila login web aktif.
- Password `sudo` tidak pernah disimpan.
- Password lakehouse ada di `~/lakehouse/.env` di server tujuan, hanya bisa dibaca pemiliknya.
- Token MCP hanya disimpan dalam bentuk hash.
- Tidak ada data yang dikirim ke pihak ketiga, kecuali alert ke channel Telegram atau Discord yang kamu tambahkan dan hasil yang diminta klien MCP yang kamu hubungkan.

Untuk cadangan, salin folder `serverdeck-data` dan simpan nilai `SECURITY_SECRET`.

## Pengguna dan peran

Butuh mode database dan login web. Di **Pengguna → Tambah pengguna**, pilih peran dan server yang boleh dibuka. Orangnya mendapat password sementara yang wajib diganti saat login pertama.

| | Hanya lihat | Operator | Admin |
|---|---|---|---|
| Daftar file, status dan log container, storage, monitoring | ✓ | ✓ | ✓ |
| Terminal, isi file, perubahan Docker, pipeline miliknya, Lakehouse, Hermes | | ✓ | ✓ |
| Semua server, koneksi tersimpan, pengguna, token MCP, alert, backup | | | ✓ |

- Operator dan "hanya lihat" cuma bisa membuka server tersimpan yang diberikan kepadanya. Admin yang membuat koneksi pertama dan menyetujui kunci host.
- **Semua orang memakai user SSH yang tersimpan untuk server itu.** Operator bisa melakukan apa pun yang bisa dilakukan user tersebut, jadi bila bisa, simpan user SSH terbatas, bukan `root`.
- Log container bisa memuat data peka, dan "hanya lihat" bisa membacanya.
- **Aktivitas** mencatat siapa melakukan apa di server mana selama 180 hari. Ketikan di terminal interaktif, isi file, dan tindakan lewat MCP tidak ada di sana; MCP punya log sendiri.
- Menonaktifkan pengguna mengeluarkannya, menutup sesi SSH-nya, dan mencabut token MCP buatannya. Password di servermu tidak ikut berubah.

## Keamanan

- **Halaman Keamanan:** semua login, percobaan gagal, login SSH, dan pemindaian celah, lengkap dengan IP, negara, dan jaringannya. Kebijakan penguncian dan alert Telegram/Discord juga diatur di sana (mode database). Lokasi dibaca dari database offline; tidak ada IP yang dikirim ke pihak ketiga.
- **Login di server itu sendiri:** **Keamanan → Server ini** membaca log SSH dan `sudo` server Linux yang sedang dibuka (journald, `auth.log`, atau `secure`): login gagal dan berhasil, alamat asalnya, siapa yang sedang login, dan log aslinya. Alamat yang berhasil masuk setelah berkali-kali gagal diberi tanda. User SSH-nya harus root, punya `sudo` tanpa password, atau anggota grup `adm`. Hanya untuk admin dan operator.
- **Di balik reverse proxy,** isi `TRUST_PROXY=true` supaya IP asli pengunjung tercatat, dan pastikan proxy mengirimnya. Untuk Nginx:
  ```nginx
  proxy_set_header Host              $host;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
  ```
  Bila ada dua proxy, misalnya Cloudflare dan Nginx, isi `TRUST_PROXY=2`. Kosongkan bila tanpa proxy.
- **Verifikasi dua langkah:** aktifkan di **Keamanan → Akses login** (mode database). Simpan kode pemulihannya. Bila ponsel dan kode hilang, reset di server:
  ```bash
  docker exec serverdeck sqlite3 /data/serverdeck.db "DELETE FROM settings WHERE key='totp'"
  ```
  Perintah ini untuk akun utama. Untuk akun lain, admin meresetnya di halaman **Pengguna**.
- **Kunci host SSH:** login pertama ke sebuah server menampilkan sidik jarinya. Cocokkan dengan hasil perintah ini di server:
  ```bash
  for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done
  ```
  Bila kuncinya berubah, ServerDeck berhenti sebelum mengirim password.
- **Password contoh** seperti `ganti-password-ini` ditolak.
- **Pakai HTTPS.** Di balik reverse proxy di server yang sama, tulis port sebagai `127.0.0.1:3000:3000` supaya tidak bisa dibuka langsung. Untuk pemakaian pribadi, VPN seperti Tailscale atau WireGuard lebih aman lagi.
- **Mengganti `SECURITY_SECRET`:** cadangkan `serverdeck-data`, pindahkan nilai sekarang ke `SECURITY_SECRET_OLD`, isi `SECURITY_SECRET` baru, lalu `docker compose up -d`. Data dienkripsi ulang saat start. Setelah itu hapus `SECURITY_SECRET_OLD`.

## Monitoring

Membutuhkan `STORAGE_MODE=database`, login web, dan koneksi yang disimpan beserta password atau key-nya. Khusus server Linux.

1. **Monitoring → Pantau server**, pilih koneksi tersimpan.
2. **Tambah channel**, isi token bot Telegram atau URL webhook Discord.
3. Ubah batas alert lewat tombol pengaturan di tiap server.

Jalankan ServerDeck di mesin yang berbeda dari server yang dipantau. Bila keduanya mati bersamaan, tidak ada alert yang terkirim.

## Data Lakehouse

Opsional, tidak ikut terpasang bersama ServerDeck. Server tujuan butuh Docker Compose, sekitar 6 GB RAM bebas, 20 GB disk, dan 2 core CPU.

1. Hubungkan ke server tujuan, buka **Data Lakehouse**.
2. **Tambah sumber**: pilih container database yang ditemukan, atau isi host, user, dan password, lalu pilih database-nya.
3. Untuk database di balik bastion, aktifkan **Lewat jump server**.
4. Pilih tabel, beri nama sumber, simpan. Ulangi untuk tiap database.
5. Pilih alat dashboard dan jadwal, lalu **Tulis file & pasang**.

Contoh query lintas database dan catatan lainnya ada di [README bahasa Inggris](README.md#data-lakehouse).

## Server MCP

Membutuhkan `STORAGE_MODE=database`, login web, dan koneksi yang disimpan beserta password atau key-nya.

1. **Akses MCP → Buat token**, pilih tingkat akses dan server yang boleh dipakai.
2. Salin token. Token hanya ditampilkan sekali.
3. Pilih klien di **Cara menghubungkan**, lalu salin konfigurasinya. Untuk Claude Code:

```bash
claude mcp add --transport http serverdeck https://DOMAIN-KAMU/mcp --header "Authorization: Bearer TOKEN-KAMU"
```

Lalu tanyakan, misalnya: *"Container mana yang paling banyak memakai CPU di server produksi?"*

| Tingkat akses | Yang bisa dilakukan |
|---|---|
| **Baca** | Status server, insiden, daftar dan log container |
| **Kelola container** | Ditambah start, stop, dan restart container |
| **Penuh** | Ditambah baca/tulis file dan menjalankan perintah apa pun sebagai user SSH |

- Pakai **Penuh** hanya dengan klien yang meminta izin sebelum setiap pemanggilan.
- Email, angka panjang, dan password disamarkan di log container, tetapi tidak di isi file atau keluaran perintah.
- Gunakan HTTPS di luar jaringanmu sendiri, karena token ikut dikirim di setiap permintaan.
- Pemanggilan terakhir tercatat di halaman yang sama. Hapus token di sana untuk mencabutnya.
- Klien yang hanya mendukung OAuth, seperti custom connector di claude.ai, belum bisa terhubung.
