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
| **Hermes Agent** | Pasang dan chat dengan agent AI [Hermes](https://hermes-agent.nousresearch.com) di server |
| **Storage** | Pemakaian disk per folder, file terbesar |

Satu tab browser terhubung ke satu server.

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
- Tidak ada data yang dikirim ke pihak ketiga, kecuali alert ke channel Telegram atau Discord yang kamu tambahkan.

Untuk cadangan, salin folder `serverdeck-data` dan simpan nilai `SECURITY_SECRET`.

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
