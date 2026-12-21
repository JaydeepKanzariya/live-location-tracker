# Security Policy

## Supported Versions

Security fixes apply to the `main` branch of Live Location Tracker v1 (`apps/`, `packages/`, `infra/`).

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report privately via **GitHub Security Advisories** ("Report a vulnerability" under the repository's **Security** tab), or contact the repository owner directly.

Please include:

- A clear description of the vulnerability and its impact (e.g., auth bypass, session leak, coordinate/PII disclosure, SSRF, or container breakout).
- Reproduction steps or a minimal proof of concept.
- Affected files, routes, or container images.

## Response Expectations

- Acknowledgement within 48 hours.
- Triage and remediation plan within 7 days for high/critical issues.
- Coordinated disclosure once a fix is verified and deployed.

## Security Design Baselines

- OIDC Authorization Code + PKCE (`S256`) BFF pattern: tokens stay server-side in Redis (refresh tokens AES-256-GCM encrypted); browsers receive only `__Host-sid` (`HttpOnly`, `Secure`, `SameSite=Lax`).
- Strict `Origin` validation on state-changing HTTP routes and Socket.IO handshakes.
- Pino coordinate & secret redaction (`lat`, `lng`, `position`, cookies, tokens); OpenTelemetry spans and Prometheus metrics never record raw coordinates or raw OIDC `sub` identifiers.
- Only Caddy exposes ports `80`/`443` in production; Keycloak `/admin`, `/metrics`, Kafka, Redis, and TimescaleDB stay on the private Docker network.
