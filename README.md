# ServerDeck

A web app for managing Linux and Windows servers over SSH: files, terminal, pipelines, Docker, monitoring, and a data lakehouse installer.

**English** · [Bahasa Indonesia](README.id.md)

## Features

| Feature | What it does |
|---|---|
| **File Manager** | Browse, search, upload, download, edit, rename, move, delete, `chmod` |
| **Terminal** | Interactive login shell |
| **Pipelines** | Run a chain of steps: command, condition, write file, HTTP check, wait. Includes templates for SSL, Git deploys, and cleanup |
| **Docker** | Manage containers, images, and volumes. Logs, stats, console, edit, and recreate |
| **Monitoring** | Checks CPU, RAM, disk, and containers. Sends alerts to Telegram or Discord |
| **Data Lakehouse** | Installs Trino, Iceberg, dbt, Airflow, and Superset or Metabase on top of your databases |
| **Hermes Agent** | Install and chat with the [Hermes](https://hermes-agent.nousresearch.com) AI agent on the server |
| **Storage** | Disk usage per folder, largest files |

Each browser tab connects to one server. The interface is in Indonesian; button names below are written as they appear on screen.

## Installation

Requires Docker. Save as `docker-compose.yml`:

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
      - SECURITY_PASSWORD=change-this-password
      - SECURITY_SECRET=change-to-a-long-random-string   # openssl rand -hex 32
    restart: unless-stopped
```

```bash
docker compose up -d
```

Open `http://localhost:3000`, sign in, then enter the SSH login of the server you want to manage. Use HTTPS (for example Nginx with Certbot) when ServerDeck is reachable from the internet.

Update:

```bash
docker compose pull && docker compose up -d
```

### Configuration

| Variable | Default | Purpose |
|---|---|---|
| `APP_PORT` | `3000` | Port inside the container |
| `STORAGE_MODE` | `browser` | `browser` or `database`, see [Data storage](#data-storage) |
| `DATA_DIR` | `/data` | Database folder |
| `SECURITY_ENABLELOGIN` | `true` | Require a web login before the SSH login |
| `SECURITY_USERNAME` | `admin` | Web login username |
| `SECURITY_PASSWORD` | *(empty)* | Web login password. While empty, access is denied |
| `SECURITY_SECRET` | *(random)* | Encryption key. Do not change it later: saved passwords become unreadable |
| `SECURITY_SESSION_HOURS` | `12` | Web login lifetime |

## Data storage

| Mode | Where data is stored |
|---|---|
| `database` | `./serverdeck-data/serverdeck.db` (SQLite). SSH passwords, keys, pipeline variables, and notification tokens are encrypted with AES-256-GCM using `SECURITY_SECRET` |
| `browser` | The browser's `localStorage`. SSH passwords are not saved. Monitoring is not available |

- Saved passwords are never sent back to the browser, and can only be saved while web login is enabled.
- `sudo` passwords are never saved.
- Lakehouse passwords are stored in `~/lakehouse/.env` on the target server, readable only by its owner.
- Nothing is sent to third parties, except alerts to the Telegram or Discord channels you add.

To back up, copy the `serverdeck-data` folder and keep your `SECURITY_SECRET`.

## Monitoring

Requires `STORAGE_MODE=database`, web login, and a connection saved with its password or key. Linux servers only.

1. Open **Monitoring → Pantau server** and choose a saved connection. It is checked every minute.
2. Open **Tambah channel** to receive alerts:
   - **Telegram:** create a bot with [@BotFather](https://t.me/BotFather), add it to your group, and send a message there. Paste the token, then press **Cari chat**.
   - **Discord:** create a webhook under **Edit Channel → Integrations → Webhooks** and paste its URL.
3. Change limits with the settings button of each server.

| Alert | Default |
|---|---|
| CPU | above 85% for 5 minutes |
| RAM | above 90% for 5 minutes |
| Disk | above 85% for 10 minutes |
| Server unreachable | 2 minutes |
| Container stopped, unhealthy, or restarting | 1 minute |
| Container CPU | above 80% of a core for 5 minutes |
| Container memory | above 90% of its limit for 2 minutes |

Metrics are kept for 7 days and incidents for 90 days. Run ServerDeck on a different machine from the one it monitors: if both go down together, no alert is sent.

## Data Lakehouse

```
PostgreSQL / MySQL → Trino → Iceberg (Parquet) → dbt → Superset or Metabase
                       scheduled by Airflow
```

Optional, and not installed with ServerDeck. The target server needs Docker Compose, about 6 GB of free RAM, 20 GB of disk, and 2 CPU cores.

1. Connect to the target server and open **Data Lakehouse**.
2. Press **Tambah sumber** and choose a detected database container, or enter a host, user, and password. **Hubungkan & cari database** lists the databases you can pick.
3. For a database behind a bastion, turn on **Lewat jump server** and enter its SSH login.
4. Choose the tables, name the source, and save it. Repeat for every database.
5. Choose the dashboard tool and schedule, then press **Tulis file & pasang**.

The first run starts automatically. ServerDeck shows the SSH tunnel command and login for Airflow and the dashboard, which listen on `127.0.0.1` only by default.

**Several databases.** Each source is copied to `raw.<source>_<table>` and is also a Trino catalog, so one query can join different databases. Open it with **Buka SQL**:

```sql
SELECT e.name, sum(t.total)
FROM hr.public.employees e        -- PostgreSQL
JOIN sales.shop.transactions t    -- MySQL
  ON t.employee_id = e.id
GROUP BY e.name;
```

These queries run on the original databases, which are read-only from Trino. For dashboards, join the copies in a dbt model instead.

**Notes**

- Tables with a primary key and an `updated_at` column are copied incrementally. Rows deleted at the source are not removed; use a full copy for those tables.
- If one source fails, dbt waits until every source has been copied.
- Files are in `~/lakehouse`. Installing again backs them up to `~/lakehouse/backups` and rewrites the generated `stg_*` and `mart_*_daily` models.
- PostgreSQL columns of type `time with time zone` are skipped.

## Development

Requires Node.js 22.13 or newer.

```bash
npm install
npm run dev                     # http://localhost:3000
npx astro check                 # type check
npm run build && npm start
```
