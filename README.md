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
| **MCP server** | Lets Claude, Cursor, VS Code, and other MCP clients check and manage your servers |
| **Hermes Agent** | Install and chat with the [Hermes](https://hermes-agent.nousresearch.com) AI agent on the server |
| **Storage** | Disk usage per folder, largest files |
| **Users and roles** | Separate accounts with roles, access per server, and an activity log |
| **Languages** | English, Indonesian, Japanese, Simplified Chinese, and Korean. Follows the browser language until you choose one |
| **Themes** | System, light, sand, dark, midnight, and black. Saved per browser |

Saved servers are listed in the **Infrastructure** column on the left. Click one to switch; servers you already opened stay connected, so there is no second login. SSH sessions belong to your web login and all close when you log out of the app or after an hour of inactivity.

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
| `SECURITY_USERNAME` | `admin` | Username of the main account, always an admin |
| `SECURITY_PASSWORD` | *(empty)* | Password of the main account. While empty, access is denied |
| `SECURITY_SECRET` | *(random)* | Encryption key. To change it later, see [Security](#security) |
| `TRUST_PROXY` | *(empty)* | `true` behind a reverse proxy, or the number of proxies |
| `SECURITY_SECRET_OLD` | *(empty)* | Previous encryption key, only while changing it |
| `SECURITY_SESSION_HOURS` | `12` | Web login lifetime |

## Data storage

| Mode | Where data is stored |
|---|---|
| `database` | `./serverdeck-data/serverdeck.db` (SQLite). SSH passwords, keys, pipeline variables, and notification tokens are encrypted with AES-256-GCM using `SECURITY_SECRET` |
| `browser` | The browser's `localStorage`. SSH passwords are not saved. Monitoring is not available |

- Saved passwords are never sent back to the browser, and can only be saved while web login is enabled.
- `sudo` passwords are never saved.
- Lakehouse passwords are stored in `~/lakehouse/.env` on the target server, readable only by its owner.
- MCP tokens are stored only as a hash.
- Nothing is sent to third parties, except alerts to the Telegram or Discord channels you add and the results returned to MCP clients you connect.

To back up, copy the `serverdeck-data` folder and keep your `SECURITY_SECRET`.

## Users and roles

Needs database mode and web login. Under **Users → Add user**, choose a role and the servers the person may open. They get a temporary password that must be changed at first login.

| | View only | Operator | Admin |
|---|---|---|---|
| File listings, container status and logs, storage, monitoring | ✓ | ✓ | ✓ |
| Terminal, file contents, Docker changes, own pipelines, Lakehouse, Hermes | | ✓ | ✓ |
| All servers, saved connections, users, MCP tokens, alerts, backup | | | ✓ |

- Operators and viewers can only open saved servers assigned to them. An admin makes the first connection and approves the host key.
- **Everyone uses the SSH user saved for that server.** An operator can do anything that user can do, so save a limited SSH user instead of `root` where possible.
- Container logs may contain sensitive data, and viewers can read them.
- **Activity** records who did what on which server for 180 days. Text typed in the interactive terminal, file contents, and actions taken through MCP are not in it; MCP has its own log.
- Disabling a user logs them out, closes their SSH sessions, and revokes MCP tokens they created. It does not change passwords on your servers.

## Security

- **Security page:** every login, failed attempt, SSH login, and vulnerability scan, with IP, country, and network. Set the lockout policy and Telegram/Discord alerts there (database mode). Locations come from an offline database; no IP is sent to a third party.
- **Logins on the server itself:** **Security → This server** reads the SSH and `sudo` log of the open Linux server (journald, `auth.log`, or `secure`): failed and successful logins, source addresses, who is logged in now, and the raw log. It flags an address that got in after repeated failures. The SSH user needs root, passwordless `sudo`, or the `adm` group. Admins and operators only.
- **Behind a reverse proxy,** set `TRUST_PROXY=true` so the real visitor IP is logged, and make sure the proxy sends it. For Nginx:
  ```nginx
  proxy_set_header Host              $host;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
  ```
  With two proxies, such as Cloudflare and Nginx, use `TRUST_PROXY=2`. Leave it empty when there is no proxy.
- **Two-step verification:** turn it on under **Security → Login access** (database mode). Save the recovery codes. If you lose both, reset it on the server:
  ```bash
  docker exec serverdeck sqlite3 /data/serverdeck.db "DELETE FROM settings WHERE key='totp'"
  ```
  This is for the main account. For other accounts, an admin resets it on the **Users** page.
- **SSH host keys:** the first login to a server shows its fingerprint. Compare it with the output of this command on the server:
  ```bash
  for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done
  ```
  If the key changes later, ServerDeck stops before sending the password.
- **Example passwords** such as `change-this-password` are refused.
- **Use HTTPS.** Behind a reverse proxy on the same server, publish the port as `127.0.0.1:3000:3000` so it cannot be opened directly. For private use, a VPN such as Tailscale or WireGuard is safer still.
- **Changing `SECURITY_SECRET`:** back up `serverdeck-data`, move the current value to `SECURITY_SECRET_OLD`, set a new `SECURITY_SECRET`, and run `docker compose up -d`. Saved data is re-encrypted at the next start. Then remove `SECURITY_SECRET_OLD`.

## Monitoring

Requires `STORAGE_MODE=database`, web login, and a connection saved with its password or key. Linux servers only.

1. Open **Monitoring → Monitor server** and choose a saved connection. It is checked every minute.
2. Open **Add channel** to receive alerts:
   - **Telegram:** create a bot with [@BotFather](https://t.me/BotFather), add it to your group, and send a message there. Paste the token, then press **Find chat**.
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
2. Press **Add source** and choose a detected database container, or enter a host, user, and password. **Connect & find databases** lists the databases you can pick.
3. For a database behind a bastion, turn on **Via jump server (SSH)** and enter its SSH login.
4. Choose the tables, name the source, and save it. Repeat for every database.
5. Choose the dashboard tool and schedule, then press **Write files & install**.

The first run starts automatically. ServerDeck shows the SSH tunnel command and login for Airflow and the dashboard, which listen on `127.0.0.1` only by default.

**Several databases.** Each source is copied to `raw.<source>_<table>` and is also a Trino catalog, so one query can join different databases. Open it with **Open SQL**:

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

## MCP server

Requires `STORAGE_MODE=database`, web login, and a connection saved with its password or key.

1. Open **MCP access → Create token**. Choose the access level and the servers the token may use.
2. Copy the token. It is shown only once.
3. Pick your client under **How to connect** and copy the generated configuration.

For Claude Code:

```bash
claude mcp add --transport http serverdeck https://YOUR-DOMAIN/mcp --header "Authorization: Bearer YOUR-TOKEN"
```

Cursor (`~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "serverdeck": {
      "url": "https://YOUR-DOMAIN/mcp",
      "headers": { "Authorization": "Bearer YOUR-TOKEN" }
    }
  }
}
```

The page also generates the configuration for Claude Desktop and VS Code. Clients that only support OAuth, such as custom connectors on claude.ai, cannot connect.

Then ask, for example: *"Which container uses the most CPU on my production server?"*

| Access level | Tools |
|---|---|
| **Read** | `list_servers`, `server_status`, `list_incidents`, `list_containers`, `container_logs` |
| **Manage containers** | The above, plus `container_action`: start, stop, restart |
| **Full** | The above, plus `list_directory`, `read_file`, `write_file`, `run_command` |

- **Full** can run any command as the saved SSH user. Use it only with clients that ask before each call.
- `server_status` works on Linux servers, and `list_incidents` on monitored servers.
- Emails, long numbers, and passwords are masked in `container_logs`, but not in files or command output.
- Use HTTPS outside your own network, since the token is sent with every request.
- **Recent calls** lists the latest calls. Delete a token there to revoke it immediately.

## Development

Requires Node.js 22.13 or newer.

```bash
npm install
npm run dev                     # http://localhost:3000
npx astro check                 # type check
npm run build && npm start
```

### Translations

UI text is written in Indonesian in the source code and translated by `src/i18n/<language>.json`. After changing UI text, run `npm run i18n` to list missing translations. Telegram and Discord alerts are sent in Indonesian.
