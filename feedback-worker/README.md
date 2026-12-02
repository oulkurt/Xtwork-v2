# Xtwork Feedback Worker

Cloudflare Worker proxy for the Xtwork in-app feedback board. GitHub Issues stores public feedback tickets, `FEEDBACK_COORDINATOR` Durable Object coordinates atomic rate limiting and per-issue signoff locks, KV caches board snapshots and immediate signoff state, and R2 stores public screenshots and private diagnostic bundles in separate prefixes.

## Architecture and storage boundaries

- GitHub Issues (`GITHUB_OWNER/GITHUB_REPO`) stores feedback tickets, replies, maintainer notes, canonical JSON HMAC-SHA256 signed signoff markers, and release changelogs.
- Durable Object (`FEEDBACK_COORDINATOR` / `FeedbackCoordinator`) atomically checks and increments hashed client-IP and install-ID rate-limit buckets without storing raw client IPs, prunes expired counter keys from persistent DO storage on subsequent checks, fails closed with `503` after a single retry when the bound coordinator is unreachable, and serializes concurrent signoff writes per issue with a 45s monotonic-token lease and 15s request abort deadline (`< lease / 2`). When `FEEDBACK_COORDINATOR` is omitted in lightweight deployments or unit tests, rate limiting falls back to an isolate-serialized KV path that tolerates KV write contention, and signoff serializes within the isolate.
- KV (`FEEDBACK_KV`) caches board snapshots (`board:v1:<owner>/<repo>`), GitHub App installation tokens, and immediate signoff records (`signoff:<number>` written best-effort only after GitHub comment creation succeeds and reconciled on retry if KV missed a verified GitHub signoff). All board-cache KV writes and deletes are best-effort so Cloudflare KV 1-write/sec contention never turns valid responses into `500`.
- R2 (`FEEDBACK_R2`) stores public screenshots under `media/<key>` and private session diagnostic bundles under `private-diagnostics/<diagnosticId>.json.gz`.
- `GET /media/:key` accepts only keys matching `/^[a-zA-Z0-9_-]{8,64}\.(png|jpg|jpeg|webp|gif)$/` and reads only from `media/`. No HTTP endpoint reads `private-diagnostics/`.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/v1/health` | Service and binding readiness status |
| `GET` | `/v1/feedback` | Cached board snapshot with per-caller `isMine` matching (`?refresh=1` forces sync) |
| `GET` | `/v1/feedback/:number` | Single feedback item with full replies |
| `POST` | `/v1/feedback` | Validate payload, upload images to `media/`, create GitHub Issue, invalidate cache |
| `POST` | `/v1/feedback/:number/replies` | Post attributed reply comment on GitHub Issue and invalidate cache |
| `POST` | `/v1/feedback/:number/signoff` | Verify ticket creator ownership and `resolved` status, persist KV + GitHub signoff |
| `POST` | `/v1/diagnostics` | Validate gzip bundle (`<= 8 MiB`), store under `private-diagnostics/`, return `diagnosticId` |
| `GET` | `/media/:key` | Serve validated image object from `media/` with `nosniff` and immutable caching |
| `POST` | `/v1/webhooks/github` | Verify `X-Hub-Signature-256` HMAC and invalidate board cache |

## Rate limits

All write endpoints use per-hour sliding windows keyed by client IP and hashed `X-Xtwork-Install-Id`:

- `POST /v1/feedback`: 8/hour
- `POST /v1/feedback/:number/replies`: 20/hour
- `POST /v1/feedback/:number/signoff`: 20/hour
- `POST /v1/diagnostics`: 10/hour

## Setup and deployment

Production deployment (live as of 2026-12-02):
- Public GitHub repository: `oulkurt/Xtwork-v2-feedback` (8 canonical labels + active webhook targeting `https://feedback.skykale.cn/v1/webhooks/github`)
- Worker & Custom Domain: `xtwork-feedback-worker` on `https://feedback.skykale.cn`
- Bindings: `FEEDBACK_KV` (`feccbdfefd6b4db489c9cd11255ba603`), `FEEDBACK_R2` (`xtwork-feedback`, with 30-day lifecycle rule `expire-private-diagnostics` on `private-diagnostics/`), and `FEEDBACK_COORDINATOR` (`FeedbackCoordinator` SQLite Durable Object, migration `v1`)
- Secrets configured in Cloudflare Workers: `GITHUB_TOKEN` (fine-grained PAT scoped to `oulkurt/Xtwork-v2-feedback`), `GITHUB_WEBHOOK_SECRET`, and `INSTALL_ID_SALT`

For a fresh deployment:

1. Create the KV namespace and R2 bucket, then update `wrangler.toml` with the KV namespace ID and bucket name.
2. Add the 30-day R2 lifecycle expiration rule for private diagnostics (Wrangler v4 positional syntax):

```bash
npx wrangler r2 bucket lifecycle add xtwork-feedback \
  expire-private-diagnostics \
  private-diagnostics/ \
  --expire-days 30 -y
```

3. Configure secrets with `wrangler secret put`:

- GitHub App auth (recommended): `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY` (PKCS#8 PEM)
- Or PAT fallback: `GITHUB_TOKEN`
- Webhook signature secret: `GITHUB_WEBHOOK_SECRET`
- Install ID hash & signoff HMAC secret (required for signoff verification and `POST /v1/feedback/:number/signoff`, which fails closed with `503` when unset): `INSTALL_ID_SALT`

4. Configure a GitHub repository webhook pointing to `https://feedback.skykale.cn/v1/webhooks/github` with content type `application/json`, secret matching `GITHUB_WEBHOOK_SECRET`, and events `issues`, `issue_comment`, and `release`.

5. Run checks and deploy:

```bash
npm install
npm run typecheck
npm test
npm run deploy
```

## Maintainer diagnostic download

Download and inspect a private diagnostic bundle locally using the existing R2 credentials (`R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`):

```bash
node scripts/fetch-diag.mjs diag_0123456789abcdef01234567
node scripts/fetch-diag.mjs diag_0123456789abcdef01234567 --out /tmp/diag-case
node scripts/fetch-diag.mjs diag_0123456789abcdef01234567 --summary
```
