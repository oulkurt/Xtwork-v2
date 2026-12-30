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
- Avoid unnecessary secondary labels and descriptions. Let the layout do the explaining.

## LayerFS

- For development tasks, use the `develop-in-layerfs` skill by default with the existing SQLite project `local/xtwork_v2`. Keep explanations, reviews and planning read-only.
- Fork a separate LayerFS branch for each new task from `setup` until its configuration reaches `main`, then fork from `main`. Resume existing tasks on their own branches. Edit files through LayerFS and verify changes before delivery.
- Run builds and tests on this Mac using the `xtwork-mac` sandbox on `macos-host`. Do not start or use Docker, even as a fallback. Commands run with local user permissions. Run one build at a time.
- Use the Node version in `upstream.lock`, pnpm and the Go versions in the module files. Run `node scripts/prepare.mjs` before `node scripts/check-all.mjs --diff HEAD` in a fresh workspace.
- Install dependencies per workspace from the lockfiles. Rebuild generated files and keep `.build/`, `node_modules/`, `dist/`, local settings and secrets out of LayerFS commits.
- For the desktop app, export the commit to a fresh Mac directory and follow the build steps in `README.md` there.
- Leave upgrades, branch and store removal, and compaction to the user.
