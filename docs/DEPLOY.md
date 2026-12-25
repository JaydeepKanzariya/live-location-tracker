# Production Deployment Guide (Live Location Tracker v1)

This guide covers provisioning, hardening, deploying, and verifying Live Location Tracker v1 on a single Ubuntu 24.04 LTS VM (**4 vCPU / 16 GB RAM / >= 80 GB SSD**, Owner Decisions D1–D7).

Need to create the Google Cloud VM, or connect to it from your PC (SSH key, `~/.ssh/config`, tunnels, troubleshooting)? See [`docs/GCP-VM.md`](GCP-VM.md) first.

---

## 0. Using your own copy (fork)

Skip this if you deploy this repository as its owner.

1. Fork the repository, enable **Actions** in the fork, and push to its `main`. The CI run on `main` builds, signs and pushes the images to `ghcr.io/<your-github-name>/`. Wait for every `Publish & sign image` job.
2. Clone **your fork** in section 3, not the URL shown there.
3. In `.env.production`, set `GHCR_OWNER` to your GitHub name in lowercase, set your own domains and email, and add `GITHUB_REPOSITORY=<YourName>/live-location-tracker` (exact capitals). `deploy.sh` checks image signatures against that repository, and without the line it expects this one.
4. New GHCR packages are private, so do the `docker login` step in section 3.

These fork steps follow from the workflows and scripts; they have not been run on a real fork.

---

## 1. Host Provisioning & Hardening (§5.8)

Run as `root` on a fresh Ubuntu 24.04 LTS VM (never commit the VM's IP or SSH keys):

1. **Create (or verify) the non-root sudo & deploy user (`llt`):**
   If your VM does not already have the `llt` user, create it:
   ```bash
   adduser --disabled-password llt
   usermod -aG sudo llt
   mkdir -p /home/llt/.ssh && cp /root/.ssh/authorized_keys /home/llt/.ssh/
   chown -R llt:llt /home/llt/.ssh && chmod 700 /home/llt/.ssh && chmod 600 /home/llt/.ssh/authorized_keys
   ```
   Create a dedicated deploy-only SSH keypair locally (`ssh-keygen -t ed25519 -f id_deploy_llt`), add the public key to `/home/llt/.ssh/authorized_keys`, and store the private key **only** in the GitHub `production` environment secret `SSH_PRIVATE_KEY`.

2. **SSH hardening (keys only, no root or password login):**
   ```bash
   cat <<'EOF' | sudo tee /etc/ssh/sshd_config.d/99-hardening.conf
   PermitRootLogin no
   PasswordAuthentication no
   KbdInteractiveAuthentication no
   PubkeyAuthentication yes
   X11Forwarding no
   EOF
   sudo sshd -t && sudo systemctl reload ssh
   ```

3. **Firewall (`ufw`) — allow ONLY 22, 80, 443:**
   ```bash
   sudo ufw default deny incoming
   sudo ufw default allow outgoing
   sudo ufw allow 22/tcp
   sudo ufw allow 80/tcp
   sudo ufw allow 443/tcp
   sudo ufw --force enable
   sudo ufw status verbose
   ```
   > **Important:** Docker-published ports bypass `ufw`. `infra/compose/docker-compose.prod.yml` publishes ports **only** on `caddy` (`80`, `443`). Never add `ports:` to Kafka, Redis, Postgres, Keycloak, Grafana, or Node containers.

4. **Unattended security upgrades & NTP clock sync (`chrony`):**
   ```bash
   sudo apt-get update
   sudo apt-get install -y unattended-upgrades chrony jq git
   sudo dpkg-reconfigure -plow unattended-upgrades
   sudo systemctl enable --now chrony
   chronyc tracking
   ```
   Clock accuracy protects right-to-erasure boundaries (Known Limit #4) and Broadcaster timestamp guards (Known Limit #18).

5. **Install Docker Engine (official repo) + daemon log rotation defaults:**
   ```bash
   curl -fsSL https://get.docker.com | sudo sh
   sudo usermod -aG docker llt
   cat <<'EOF' | sudo tee /etc/docker/daemon.json
   {
     "log-driver": "json-file",
     "log-opts": {
       "max-size": "10m",
       "max-file": "5"
     }
   }
   EOF
   sudo systemctl restart docker
   ```

6. **Install `cosign` on the VM** (for defense-in-depth signature verification inside `deploy.sh`):
   ```bash
   cd /tmp
   curl -fsSLO https://github.com/sigstore/cosign/releases/latest/download/cosign-linux-amd64
   curl -fsSLO https://github.com/sigstore/cosign/releases/latest/download/cosign_checksums.txt
   grep ' cosign-linux-amd64$' cosign_checksums.txt | sha256sum -c -
   sudo install -m 0755 cosign-linux-amd64 /usr/local/bin/cosign
   cosign version
   ```
   Continue only if the checksum line prints `OK`.

---

## 2. DNS & Domain Setup (D2)

Create `A` (and optional `AAAA`) DNS records pointing to the VM's public IP:
- `app.<domain>` — static web SPA + Fastify/Socket.IO gateway
- `auth.<domain>` — production Keycloak 26 IdP (`/admin` blocked publicly at Caddy)
- `grafana.<domain>` — Grafana dashboards & Tempo/Loki explorer (login required; anonymous off)

Verify propagation before booting Caddy so Let's Encrypt ACME HTTP-01/TLS-ALPN-01 succeeds immediately:
```bash
dig +short app.<domain> auth.<domain> grafana.<domain>
```

---

## 3. Repository, Secrets & State Directories

```bash
sudo mkdir -p /opt/live-location-tracker /var/lib/live-location-tracker /var/backups/live-location-tracker
sudo chown -R llt:llt /opt/live-location-tracker /var/lib/live-location-tracker /var/backups/live-location-tracker
chmod 700 /var/backups/live-location-tracker

git clone https://github.com/JaydeepKanzariya/live-location-tracker.git /opt/live-location-tracker
cd /opt/live-location-tracker
cp .env.production.example .env.production
chmod 600 .env.production
```

Generate strong secrets (never reuse dev values):
```bash
# Run once per secret field:
openssl rand -base64 48 | tr -d '\n'; echo   # SESSION_SECRET, OIDC_CLIENT_SECRET, DB/Redis/Admin passwords
openssl rand -hex 32                         # SESSION_ENCRYPTION_KEY (64 hex chars)
```

Fill every field in `.env.production` (including `ARCGIS_API_KEY` for ArcGIS Static Basemap Tiles and `GRAFANA_ALERT_WEBHOOK_URL` for private alert delivery). Caddy serves `ARCGIS_API_KEY` at runtime via `/runtime-config.js` so the key is never baked into GHCR images; for local Vite dev (`http://localhost:5173`), put `VITE_ARCGIS_API_KEY=<key>` in gitignored `apps/web/.env.local`. For the first deploy, set `CSP_HEADER_NAME=Content-Security-Policy-Report-Only`, verify zero CSP violations in browser DevTools across login/map/playback/worker, then switch to `CSP_HEADER_NAME=Content-Security-Policy` and re-run `caddy`.

Authenticate Docker on the VM to pull private/public GHCR images if needed:
```bash
echo "<ghcr-read-packages-pat>" | docker login ghcr.io -u <github-user> --password-stdin
```

---

## 4. GitHub Environment & Branch Protection Setup (§5.8, §5.12)

1. In GitHub → **Settings → Environments → New environment**: create **`production`**:
   - Add yourself as **Required reviewer** (D6 human approval gate).
   - Add **Environment secrets**:
     - `SSH_HOST`: VM public IP or hostname
     - `SSH_USER`: the deploy user on the VM (`llt`)
     - `SSH_PRIVATE_KEY`: contents of the deploy private key (for example `id_deploy_llt`)
     - `SSH_KNOWN_HOSTS`: one line `<vm-ip> ssh-ed25519 <key>`, taken from `/etc/ssh/ssh_host_ed25519_key.pub` on the VM (Windows `ssh-keyscan` may fail with `unsupported KEX method`)
   - These are the only GitHub secrets the deploy needs. Domains live in `.env.production` on the VM, and the GHCR read token is used once in the `docker login` step above, never stored in GitHub.
   - Add **Environment variable** (optional): `DEPLOY_PATH=/opt/live-location-tracker`.

2. In GitHub → **Settings → Rules → Rulesets** (the ruleset protecting `main`), require these status checks before merge. Add them after the first PR CI run, so GitHub knows the names. Do not require the `Publish & sign image (...)` jobs: they only run on `main`, so a PR would wait for them forever.
   - `Lint, Typecheck, Build & Unit Tests`
   - `Secret scan (gitleaks)`
   - `Gateway integration tests (Testcontainers + Compose)`
   - `Full-stack tests (confluent)`
   - `Full-stack tests (kafkajs)`
   - `End-to-end tests (Playwright, real stack)`
   - `Infrastructure smoke test (Docker Compose)`
   - `Build & scan image (gateway)`
   - `Build & scan image (history-writer)`
   - `Build & scan image (presence-projector)`
   - `Build & scan image (simulator)`
   - `Build & scan image (caddy)`
   - `Build & scan image (keycloak)`
   - `CodeQL (JavaScript / TypeScript)`

---

## 5. First Deploy & Keycloak Bootstrap Admin Cleanup (§5.5)

Trigger **Actions → Deploy to Production → Run workflow** with the 40-char commit SHA from `main` (or run manually on the VM: `bash infra/deploy/deploy.sh <sha>`).

After first boot, replace the bootstrap admin. Do this with the admin CLI inside the Keycloak container, **not** the web UI: Caddy blocks `/admin` and Keycloak redirects the browser to its public hostname, so the UI through an SSH tunnel only shows *Forbidden* (`docs/RUNBOOK.md` §7).

1. On the VM, log in with the bootstrap admin (the command prompts for the password):
   ```bash
   cd /opt/live-location-tracker
   COMPOSE="docker compose --env-file .env.production -f infra/compose/docker-compose.prod.yml"
   KC="$COMPOSE exec keycloak /opt/keycloak/bin/kcadm.sh"
   $COMPOSE exec -it keycloak /opt/keycloak/bin/kcadm.sh config credentials \
     --server http://localhost:8080 --realm master --user <KC_BOOTSTRAP_ADMIN_USERNAME>
   ```
2. Create a permanent admin, set its password (prompted), and give it the `admin` role. Save the password in a password manager:
   ```bash
   $KC create users -r master -s username=<new-admin> -s enabled=true
   $COMPOSE exec -it keycloak /opt/keycloak/bin/kcadm.sh set-password -r master --username <new-admin>
   $KC add-roles -r master --uusername <new-admin> --rolename admin
   ```
3. Check that the new admin can log in (`kcadm.sh config credentials` again with the new user), then **delete the bootstrap admin** and confirm its login now fails with `Invalid user credentials`:
   ```bash
   BOOT_ID=$($KC get users -r master -q username=<KC_BOOTSTRAP_ADMIN_USERNAME> --fields id --format csv --noquotes | tr -d '\r')
   $KC delete users/$BOOT_ID -r master
   ```

---

## 6. Automated Nightly Backups & Restore Verification (§5.8)

Add a nightly cron job for `llt` (`crontab -e`):
```cron
15 2 * * * cd /opt/live-location-tracker && bash infra/deploy/backup-postgres.sh >> /var/log/llt-backup.log 2>&1
```
- Backups are written outside Docker volumes to `/var/backups/live-location-tracker/YYYY-MM-DD_HHMMSSZ/` with `SHA256SUMS` and 7-day retention (`BACKUP_RETENTION_DAYS=7`).
- Optional off-host sync (recommended): `rsync -az /var/backups/live-location-tracker/ <offsite-host>:llt-backups/` or `rclone sync`.
- **Redis and Kafka are rebuildable** (live sessions/presence recover from client reconnects; history is authoritative in TimescaleDB) and do not need disk snapshots.
- **Test one restore** using `bash infra/deploy/restore-postgres.sh <backup-dir> --confirm` and record the verified row counts in `docs/STATUS.md`. `restore-postgres.sh` drops the live databases, so it needs downtime. A non-destructive check is to restore the dump into scratch databases (for example `restore_test` and `restore_kc`), compare row counts with the live ones, then drop them. On 2026-12-22 that check matched live (2 users, 22 history rows, 2 Keycloak realms); the destructive restore was not run.

---

## 7. External Verification & Uptime Monitoring (§5.4, §5.8)

1. **SSL Labs:** Test `app.<domain>` and `auth.<domain>` at `https://www.ssllabs.com/ssltest/` → target **Grade A or better**.
2. **Security Headers:** Test `https://app.<domain>` at Mozilla Observatory or `https://securityheaders.com/` → target **Grade A or better** (with CSP enforced, not Report-Only).
3. **Keycloak themed login audit:** Open `https://auth.<domain>` via the app's Sign-in button, verify self-hosted fonts load, zero external requests, zero CSP errors, and axe 0 serious/critical issues on desktop + 390 px.
4. **External uptime monitor** (e.g. UptimeRobot / Better Stack / Healthchecks free tier):
   - Check 1: `GET https://app.<domain>/readyz` expecting HTTP `200` every 5 min.
   - Check 2: `GET https://auth.<domain>/realms/tracker/.well-known/openid-configuration` expecting HTTP `200` every 5 min.
   - Route downtime alerts to the owner's email/webhook.
   - Free plans check every 5 minutes and give only a 24-hour response-time chart and no SSL/domain expiry; that is enough here because Grafana already alerts on certificate expiry (`TLS Certificate Expiring Within 14 Days`).

Results on 2026-12-23: SSL Labs **A+** for `app.` and `auth.`, securityheaders **A+** for `app.` and the Keycloak login page, CSP enforced, both UptimeRobot monitors Up at 100%. Screenshots: `docs/screenshots/phase-4/ssllabs-*.png`, `securityheaders-*.png`, `uptimerobot-*.png`. A scan of the bare `https://auth.<domain>/` can show a poor grade: it redirects to `/admin/`, which Caddy blocks on purpose. Scan `/realms/tracker/account` instead.

---

## 8. Real Phone Test Checklist (Owner Action, §5.10)

Test on both **iOS Safari** and **Android Chrome** against `https://app.<domain>` and record findings in `docs/STATUS.md`:

- [ ] Open `https://app.<domain>` → signed-out login hero loads cleanly with dark canvas and zero layout overflow.
- [ ] Tap **Sign in** → lands on themed `signal` Keycloak page on `https://auth.<domain>`, fonts load, zero console/CSP errors.
- [ ] Sign in as `alice` → redirects back to `https://app.<domain>`; confirm map tiles (`static-map-tiles-api.arcgis.com`) load cleanly with attribution visible and zero CSP blocks.
- [ ] Tap **Start sharing** and grant OS location permission → marker appears, Kafka echo confirmation updates (`Live`).
- [ ] Walk / move ~20 m → marker updates smoothly and peer browser sees movement in real time.
- [ ] Switch to another app / lock screen (**background the tab for 60 s**), then return to the browser tab:
  - Expected mobile browser behavior (Known Limit #20): iOS Safari and most mobile browsers suspend background tabs completely (stopping both JS and Web Workers), so the app catches up on foreground return and shows the honest recovery notice when the gap exceeded 25 s.
  - Note if rapid movement while hidden triggers a plausibility rejection (Known Limit #25). **Document findings; do not alter Phase 4 scope.**
- [ ] Open **History** and scrub playback bar on phone bottom sheet (verify `>= 44 px` touch targets).
- [ ] Tap **Sign out** → redirects through Keycloak logout and lands back on the signed-out screen on `https://app.<domain>`.
