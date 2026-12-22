# AGENTS.md

Layout: `shell/` (Go mygo desktop), `plugin-host/` (Go/moejs host), `plugins/` (bundled `api: 2` plugins), `runtime/` (model gateway & bundled Pi runtime), `im-bridge/` (Node IM service), `feedback-worker/` (Cloudflare feedback proxy), `overlay/` (T3 patches/files/brand), `scripts/` (build & checks).

Checks:
- `node scripts/check-all.mjs`
- `cd plugin-host && go vet ./... && go test -race ./...`
- `cd shell && go vet ./... && go test ./...`
- `node scripts/check-repo-invariants.mjs --diff HEAD`

Rules:
- Do not add comments to newly written code.
- Attach screenshots in the PR description when opening a PR.
- Follow [UI Choreography and UX Governance](docs/ui-choreography-and-ux-polish.md) for UI design and review.
