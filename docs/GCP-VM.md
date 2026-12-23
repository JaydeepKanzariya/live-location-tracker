# Google Cloud VM: create it and connect from your PC

This guide covers two things that `docs/DEPLOY.md` assumes you already have: **creating the Google Cloud VM** and **connecting to it from your own computer**. After the VM exists and you can log in, continue with `docs/DEPLOY.md` §1 (hardening) and §3 (repository and secrets).

> Never commit the VM's IP address, a private SSH key or `.env.production`. This guide uses placeholders such as `<VM_IP>` on purpose. To find the IP at any time, see [Find the VM's IP address](#find-the-vms-ip-address).

## 1. What this project runs on

| Item | Value |
|---|---|
| Provider | Google Cloud Compute Engine |
| VM name | `live-location-tracker-vm` |
| Machine type | `e2-standard-4` (4 vCPU, 16 GB RAM) |
| Image | Ubuntu 24.04 LTS |
| Region | `asia-south1` (Mumbai) |
| Disk | SSD, at least 80 GB (`docs/DEPLOY.md` requires this) |
| Public IP | one reserved **static** external IP |
| Login user | `llt` (non-root, in the `sudo` and `docker` groups) |
| Open ports | `22` (SSH), `80` and `443` (Caddy). Nothing else is published |
| Domain | `app.`, `auth.` and `grafana.livetrack.dev`, `A` records pointing at the static IP |
| App location on the VM | `/opt/live-location-tracker` |

One VM runs the whole stack through Docker Compose (Kafka, Redis, TimescaleDB, Keycloak, two gateways, the workers, Caddy and the observability tools). There is no managed database or load balancer.

## Find the VM's IP address

Everywhere this guide says `<VM_IP>`, use the VM's **external (public) IPv4 address**. Pick whichever way suits where you are.

**From inside the VM** (after you can already log in, for example through the browser **SSH** button in the console). The VM does not know its own public IP from its network interfaces, because Google maps it in front of the VM, so ask Google's metadata server, or an outside service:

```bash
# Public (external) IP, from Google's metadata server. This is the most reliable.
curl -s -H "Metadata-Flavor: Google" \
  http://metadata.google.internal/computeMetadata/v1/instance/network-interfaces/0/access-configs/0/external-ip; echo

# Same answer from an outside service
curl -s https://ifconfig.me; echo

# Private (internal) IP, only useful inside Google Cloud
hostname -I
```

**From your PC, no login needed:**

```powershell
# What DNS currently points at (should equal the VM's IP)
nslookup app.livetrack.dev
# macOS/Linux: dig +short app.livetrack.dev

# Straight from Google Cloud, if the gcloud CLI is installed and logged in
gcloud compute instances describe live-location-tracker-vm --zone asia-south1-a \
  --format="get(networkInterfaces[0].accessConfigs[0].natIP)"
```

**In the console:** Compute Engine → VM instances → the **External IP** column. A reserved address also appears under VPC network → IP addresses.

If the DNS answer and the console disagree, DNS is wrong or stale. Fix the `A` records before anything else (the app and its certificates depend on them).

## 2. Create the VM

You need a Google Cloud project with billing enabled and the Compute Engine API turned on.

### Option A: console

1. **Compute Engine → VM instances → Create instance.**
2. Name `live-location-tracker-vm`, region `asia-south1`, any zone in it (for example `asia-south1-a`).
3. Machine configuration: **E2**, `e2-standard-4`.
4. Boot disk: **Ubuntu 24.04 LTS** (x86/64), **SSD persistent disk**, 100 GB (the guide needs at least 80).
5. Firewall: tick **Allow HTTP traffic** and **Allow HTTPS traffic**. These add the `http-server` and `https-server` network tags and the matching rules.
6. Under **Networking → Network interfaces → External IPv4 address**, choose **Reserve static external IP address** and name it, for example `llt-ip`. A normal ephemeral IP changes when the VM is stopped, which would break DNS and the TLS certificates.
7. Create.

### Option B: `gcloud` command line

Install the Google Cloud CLI, run `gcloud auth login`, then:

```bash
gcloud config set project <PROJECT_ID>

# Reserve the static IP first
gcloud compute addresses create llt-ip --region asia-south1
gcloud compute addresses describe llt-ip --region asia-south1 --format='value(address)'

# Create the VM
gcloud compute instances create live-location-tracker-vm \
  --zone asia-south1-a \
  --machine-type e2-standard-4 \
  --image-family ubuntu-2404-lts-amd64 --image-project ubuntu-os-cloud \
  --boot-disk-size 100GB --boot-disk-type pd-ssd \
  --address llt-ip \
  --tags http-server,https-server

# Open 80 and 443 (SSH on 22 is already allowed by the default network)
gcloud compute firewall-rules create llt-allow-web \
  --allow tcp:80,tcp:443 --target-tags http-server,https-server
```

The commands above follow the standard `gcloud compute` syntax. Run `gcloud compute instances create --help` if a flag has changed in your CLI version.

### Point the domain at it

At your DNS provider, create `A` records for `app.`, `auth.` and `grafana.` on your domain pointing at the static IP. Check:

```bash
dig +short app.livetrack.dev auth.livetrack.dev grafana.livetrack.dev
```

All three lines must show the VM's IP before you first start Caddy, so Let's Encrypt can issue the certificates straight away.

## 3. Create an SSH key on your PC

Use a key made just for this VM. On Windows (PowerShell), macOS or Linux:

```powershell
ssh-keygen -t ed25519 -f $HOME/.ssh/llt-deploy -C "llt"
```

(On macOS or Linux use `-f ~/.ssh/llt-deploy`.) The `-C "llt"` comment matters: when you paste the key into the Google Cloud console, the comment at the end of the line is the Linux username Google creates for it. This creates two files:

- `llt-deploy` is the **private** key. Never share it, paste it anywhere or commit it. The GitHub `production` environment secret `SSH_PRIVATE_KEY` holds a copy so the deploy workflow can log in.
- `llt-deploy.pub` is the **public** key. This is the one you give to the VM.

### Give the public key to the VM

The simplest safe way is the console: **Compute Engine → VM instances → live-location-tracker-vm → Edit → SSH Keys → Add item**, paste the **entire contents of `llt-deploy.pub`** and save. The line looks like `ssh-ed25519 AAAA... llt`, and the last word is the username, so Google creates the user `llt` and installs the key. If your key was made with a different comment, the console would create a different user. In that case edit the last word of the pasted line to `llt` before saving.

Two cautions:

- Setting keys with `gcloud compute instances add-metadata ... --metadata ssh-keys=...` **replaces every existing key** unless you include all of them. Prefer the console, or merge the old value into the new one first.
- If your project uses **OS Login**, metadata keys are ignored. Either turn it off for the VM (`enable-oslogin=FALSE` metadata) or add the key to your OS Login profile with `gcloud compute os-login ssh-keys add --key-file ~/.ssh/llt-deploy.pub`.

## 4. First connection

From your PC (a normal PowerShell, macOS or Linux terminal, not inside the VM):

```powershell
ssh -i ~/.ssh/llt-deploy llt@<VM_IP>
```

The first time, SSH asks whether to trust the host key. Type `yes`. You should land at a prompt like `llt@live-location-tracker-vm:~$`.

If the VM is brand new and the `llt` user does not exist yet, log in once through the browser instead (**Compute Engine → VM instances → SSH** button) and follow `docs/DEPLOY.md` §1 step 1 to create `llt`. Then use the key.

Once you are in, do the rest of the setup: `docs/DEPLOY.md` §1 (hardening, Docker), §3 (clone the repo, create `.env.production`), then the first deploy in §5.

## 5. Everyday connection

### A short name instead of a long command

Add this to `~/.ssh/config` on your PC (on Windows: `C:\Users\<you>\.ssh\config`):

```
Host llt-vm
  HostName <VM_IP>
  User llt
  IdentityFile ~/.ssh/llt-deploy
  IdentitiesOnly yes
```

Now `ssh llt-vm` is enough. `scp` and VS Code **Remote - SSH** also accept `llt-vm`.

### The `COMPOSE` shortcut

Every command in `docs/RUNBOOK.md` uses `$COMPOSE`. Shell variables do not survive a new SSH session, which is the usual cause of `ps` running the system command instead of Compose. Make it permanent on the VM:

```bash
echo 'export COMPOSE="docker compose --env-file .env.production -f infra/compose/docker-compose.prod.yml"' >> ~/.bashrc
source ~/.bashrc
cd /opt/live-location-tracker && $COMPOSE ps
```

### Copy files to and from the VM

Run these on your PC:

```powershell
scp llt-vm:/var/backups/live-location-tracker/<folder>/SHA256SUMS .   # download
scp ./local-file.txt llt-vm:/tmp/                                      # upload
```

### Reaching internal services

Only Caddy is public. Grafana is public but needs a login. Everything else (Prometheus, Kafka, the Keycloak admin console) has no public port. To open one of them from your PC, forward a local port through SSH, in a PC terminal:

```powershell
ssh -L 19090:<container-ip>:9090 -N llt-vm
```

then browse to `http://127.0.0.1:19090`. Get a container's IP on the VM with `docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' $($COMPOSE ps -q prometheus)`. Press Ctrl+C to close the tunnel.

The **Keycloak admin web page does not work this way**; it needs the admin CLI inside the container (`docs/RUNBOOK.md` §7).

## 6. Which window am I in?

Mixing up the two is the most common mistake in this project.

| Where | Prompt looks like | Runs |
|---|---|---|
| Your PC | `PS C:\Users\...>` | `git`, `npm`, `ssh`, `scp`, the load test, browser work |
| The VM | `llt@live-location-tracker-vm:...$` | `docker`, `$COMPOSE`, the deploy and backup scripts |

If `ssh -L ...` tells you `Identity file ... not found`, you pasted it into the VM. If `docker` is not found, you are on your PC.

## 7. Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| `Permission denied (publickey)` | The public key is not on the VM, or the wrong user. Re-add it in the console under SSH Keys, check the username is `llt`, and run `ssh -v -i ~/.ssh/llt-deploy llt@<VM_IP>` to see which key is offered. |
| `Connection timed out` | Wrong IP, the VM is stopped, or port 22 is blocked. Check the VM is running and the IP matches the one in [Find the VM's IP address](#find-the-vms-ip-address). |
| `Identity file ... not accessible: No such file` | The path is wrong or you are on the VM, not your PC (section 6). |
| `REMOTE HOST IDENTIFICATION HAS CHANGED` | The VM was recreated, so its host key changed. If you did recreate it: `ssh-keygen -R <VM_IP>`, then connect again. If you did not, stop and find out why before continuing. |
| Locked out after changing SSH settings | Use the console **SSH** button (browser) or the serial console to log in and fix `/etc/ssh/sshd_config.d/99-hardening.conf`. Do not close your working session until a second one succeeds after changing SSH settings. |
| Site down after the VM was stopped and started | Only a *static* IP survives. Check the IP in the console still matches the DNS records. |

## 8. Cost and shutdown

The VM, its disk and the reserved IP are billed while they exist. **Stopping** the VM stops the compute charge but keeps the disk and data. It also takes `https://app.livetrack.dev` offline, so do not stop it before the project is graded. A reserved static IP that is not attached to a running VM is charged at a higher rate than one in use. When the project is over and you no longer need it, either delete the VM and release the IP, or stop it and accept the disk and IP charges. Take a final backup first (`docs/RUNBOOK.md` §5).

## Related documents

- `docs/DEPLOY.md`: hardening, secrets, first deploy, external verification, phone test
- `docs/RUNBOOK.md`: day-to-day operations (deploy, roll back, restart, backups, Kafka lag, Keycloak admin)
- `docs/LOAD-TEST.md`: the 1,000-socket test run against this VM
- `docs/STATUS.md`: current state and verification evidence
