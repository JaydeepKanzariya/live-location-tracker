# Documentation index

Start here to find the right document. The project root [`README.md`](../README.md) explains what the app is, how it works and how to run it locally.

## Start from scratch

1. **Run it on your PC** first: [`../README.md`](../README.md#run-it-locally). You need Git, Node.js 22.9 or later and Docker Desktop. On Windows, run `bash` commands in Git Bash.
2. **Make your own copy** if you want to deploy it: [`DEPLOY.md`](DEPLOY.md#0-using-your-own-copy-fork).
3. **Create the VM**, point your domain at it and set up SSH: [`GCP-VM.md`](GCP-VM.md). Its names, region and domain are this project's values; use your own.
4. **Harden the VM and install Docker and cosign:** [`DEPLOY.md`](DEPLOY.md) sections 1 and 2.
5. **Set secrets, add the GitHub environment and deploy:** `DEPLOY.md` sections 3 to 5.
6. **Add backups, checks and users:** `DEPLOY.md` sections 6 and 7, and [`RUNBOOK.md`](RUNBOOK.md) section 7.

## Run it in production (Google Cloud)

| Document | Use it to |
|---|---|
| [`GCP-VM.md`](GCP-VM.md) | Create the Google Cloud VM, reserve the IP, set up the SSH key and connect from your PC |
| [`DEPLOY.md`](DEPLOY.md) | Harden the VM, set secrets, do the first deploy, verify SSL and headers, set up uptime checks, run the phone test |
| [`RUNBOOK.md`](RUNBOOK.md) | Operate it: deploy a release, roll back, restart a service, backups and restore, Kafka lag, Keycloak admin |
| [`LOAD-TEST.md`](LOAD-TEST.md) | Results of the 1,000-socket load test and the three resilience drills |
| [`../SECURITY.md`](../SECURITY.md) | How to report a vulnerability |

## Where the project stands

| Document | Use it to |
|---|---|
| [`STATUS.md`](STATUS.md) | See what is done, what was verified and how, known limits, and what is still open |
| `screenshots/phase-4/` | Evidence images: rollback demo, Grafana dashboards, trace, alert history, SSL and header grades, uptime monitors |
| [`PHASE-4-REVIEW.md`](PHASE-4-REVIEW.md) | The independent review of the production phase (historical) |

## Design and plan

| Document | Use it to |
|---|---|
| [`plan/00-overview.md`](plan/00-overview.md) | Read the plan in sections, starting with the overview |
| [`PLAN-COMPLETE.md`](PLAN-COMPLETE.md) | Read the whole plan in one file |
| [`../DESIGN.md`](../DESIGN.md) | Visual design rules for the web app |

## How each phase was built (historical)

[`BUILD-PROMPT.md`](BUILD-PROMPT.md), [`PHASE-3.2-UI-BRIEF.md`](PHASE-3.2-UI-BRIEF.md), [`UI-IMPROVEMENT-BRIEF.md`](UI-IMPROVEMENT-BRIEF.md) and [`PHASE-4-BUILD-PROMPT.md`](PHASE-4-BUILD-PROMPT.md) are the instructions the builder worked from. They describe intent at the time, so [`STATUS.md`](STATUS.md) wins if they disagree.

## The first version

[`PROTOTYPE.md`](PROTOTYPE.md) describes the v0 JavaScript prototype that is still in the repository root.

## Load testing the app yourself

See [`../infra/loadtest/README.md`](../infra/loadtest/README.md).
