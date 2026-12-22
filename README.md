# CR Dashboard v2

A self-hosted GitLab Code Review Dashboard built with Symfony, PostgreSQL, Mercure SSE, and a zero-build vanilla ES-module frontend. Track open Merge Requests, review code commit-by-commit inside a fast local-mirror CR Viewer, monitor 30-day team metrics, and keep standup approvals organized — all in a single Docker Compose stack.

![CR Dashboard v2 — Main Table & 30-Day Leaderboard](docs/screenshot-dashboard.png)

## Highlights

- **Table & 3-Column Reviewer Kanban:**
  - **Table view:** Full-width (`100%`-snapping), drag-resizable, drag-reorderable columns with a persistent Columns picker, shared **"Request a column"** submissions, markdown description hover tooltips, and a **Behind master** (`On master` / `-N behind`) divergence column.
  - **3-Column Reviewer Kanban:** Left-to-right workflow — **Rejected (waiting for fixes)** → **Needs my review** (*Returned after changes* pinned at the top + draft filter) → **Approved (Standup)** (retains merged MRs until **Clear approved**, with approval precedence over open threads).
- **Collapsible, Resizable Right Sidebar:**
  - **Leaderboard (30d):** 7 directional metrics (`Coverage %`, `Time to review`, `Stale MRs`, `Time to first approve`, `Time to merge`, `First response time`, `Merged MR count`) plus a toggleable section for 3 neutral metrics (`Approvals given`, `Discussions started`, `MR size`).
  - **Graphs:** All 10 stacked uPlot time-series charts with drag-to-zoom sync, hover tooltips, per-person end-of-line avatars, and a shared **Mean | Median** toggle.
- **Smooth In-App CR Viewer (Local Bare Git Mirrors):**
  - Continuous **Commit-by-commit** stream (production files → `TESTS START` divider → test files → commit boundary) plus instant **Squashed** toggle and **Unified | Side-by-side** diff layout.
  - **Line-level Cobertura Coverage** gutter overlay on production files with explicit missing-coverage banners (never hidden silently).
  - **Sublime-Style Minimap** (`Left | Right | Hidden`) with progressive caching progress and interactive viewport scrubbing.
  - **Continuous Review Checkpoints:** Automatic scroll/position and per-file **Seen** persistence (with selective invalidation when new commits modify specific files) and an explicit notice if falling back to `localStorage`.
  - **Inline GitLab Discussions & Review Actions:** Comment, reply, resolve threads, Approve, or Request changes using your browser-local personal GitLab PAT.
  - **Vim & Touch Ergonomics:** `j`/`k`, `Ctrl+d`/`u`, `n`/`p`, `[`/`]`, `s`, `c`, `?` alongside comfortable pointer/touch targets.
  - **Toggl Time Tracking:** Auto-starting per-MR timer that pauses/resumes across MR switches, `max(15 min, ceil(elapsed))` billable rounding, and customizable entry templates (`{jira}`, `{mr_iid}`, `{mr_title}`, `{project}`, `{extra}`).
- **Live Operations & Theming:**
  - **Darcula default theme** plus presets (`Midnight Slate`, `Nord Dark`, `Clean Light`) and per-token **Gaussian bell-curve lightness sliders**.
  - **Zero-restart Live Cron Schedules** backed by PostgreSQL with crontab.guru-style English translation and VPN failure alerts.
  - **VPN / GitLab Health Monitor:** Active presence-gated healthcheck + auto-closing "GitLab unreachable" popup (never triggered by `401`/`403` auth errors).
  - **Real-time SSE via Embedded Mercure:** Incremental & Full refresh modes, live per-MR progress bars, and online users presence counter.

![CR Dashboard v2 — Smooth CR Viewer with Cobertura Coverage, Inline Discussions & Minimap](docs/screenshot-cr-viewer.png)

---

## Quick Start (Docker Compose)

CR Dashboard runs out of the box with PostgreSQL 17 and a persistent volume for bare Git mirrors — no external reverse proxy required.

```bash
# 1. (Optional) Customize secrets or pre-fill GitLab settings
cp .env.example .env.local

# 2. Start PostgreSQL + CR Dashboard
docker compose up -d
```

Open **`http://localhost:8080`**.

On first run (when `GITLAB_URL`, `GITLAB_GROUP`, or `GITLAB_TOKEN` are not set), the **Setup Wizard** opens automatically so you can enter your GitLab URL, group, and shared sync token (`read_api` + `read_repository`), test connectivity, and configure schedules, theme, and Toggl preferences without editing files or restarting containers.

> To use a pre-built image from GitHub Container Registry instead of building locally, set `image: ghcr.io/<owner>/cr-dashboard:latest` in `docker-compose.yml`.

### Triggering an Initial Backfill

Click **Refresh ▾ → Full refresh** in the top bar, or run via CLI:

```bash
docker compose exec cr-dashboard php /app/bin/console app:sync --full
docker compose exec cr-dashboard php /app/bin/console app:rank-users
```

---

## Dual-Token Security Model

| Token | Required Scope | Where It Lives | Purpose |
|-------|---------------|----------------|---------|
| **Shared Sync Token** (`GITLAB_TOKEN`) | `read_api`, `read_repository` | Server-side: encrypted at rest in PostgreSQL `app_settings` (using `APP_SECRET`) or `.env.local`. Never sent to browsers or written into `.git/config`. | Background syncs, Cobertura coverage fetches, and HTTPS bare Git mirror clones/fetches. |
| **Personal GitLab PAT** | `api` | Browser-only (`localStorage` / `sessionStorage`). Forwarded per request via `X-GitLab-Token` and never stored on the server. | User-attributed Approve, Request changes, inline discussion replies/resolves, and server-side review checkpoints. |

Read-only browsing works for the whole team without configuring a personal PAT.

---

## Configuration & Environment Variables

All core GitLab settings can be configured either via the UI **Settings / Setup Wizard** or via environment variables (`.env.local`):

| Variable | Default | Description |
|----------|---------|-------------|
| `DATABASE_URL` | `postgresql://cr:cr@postgres:5432/cr_dashboard?serverVersion=17&charset=utf8` | PostgreSQL connection DSN (Doctrine DBAL). |
| `APP_SECRET` | `change-me` | Symfony secret and encryption key for DB-stored tokens. |
| `MERCURE_JWT_SECRET` | `change-me` | Shared HMAC secret for the embedded Mercure SSE hub. |
| `GITLAB_URL` | *(empty)* | Base URL of your GitLab instance (e.g. `https://gitlab.example.com`). |
| `GITLAB_GROUP` | *(empty)* | GitLab group path to monitor (e.g. `my-group`). |
| `GITLAB_TOKEN` | *(empty)* | Shared GitLab read token (`read_api` + `read_repository`). |
| `GITLAB_RPS` | `8` | Maximum GitLab API requests per second. |
| `GITLAB_PROJECTS` | *(empty)* | Optional comma-separated allowlist of `group/project` paths. |
| `RETENTION_DAYS` | `90` | Days to retain merged/closed MRs in PostgreSQL. |
| `REQUIRED_APPROVALS` | `2` | Approvals required before an MR is marked `ready`. |
| `JIRA_URL` | *(empty)* | Base URL prefix for auto-linked Jira tickets (e.g. `https://jira.example.com/browse/`). |
| `SLACK_TOKEN` / `SLACK_CHANNEL` | *(empty)* | Optional Slack bot token and channel for new/stale MR alerts. |
| `APP_URL` | *(empty)* | Public URL included in Slack notifications. |
| `GIT_REPOS_DIR` | `/var/lib/cr-dashboard/repos` | Persistent directory for local bare Git mirrors. |

---

## Development & Testing

### Local Dev Stack (Live-Reload Source Mount)

```bash
docker compose -f docker-compose.dev.yml up -d --build
```

Edits to `public/`, `src/`, `config/`, and `migrations/` take effect immediately without rebuilding the container.

### Running the Full Quality Gate

Ensure PostgreSQL 17 is reachable via `DATABASE_URL` (e.g. from `docker compose -f docker-compose.dev.yml up -d postgres`), then run:

```bash
# Database migrations
php bin/console doctrine:migrations:migrate --no-interaction

# Backend tests, static analysis (PHPStan L10), and PSR-12 + Slevomat style check
vendor/bin/phpunit
vendor/bin/phpstan analyse --memory-limit=1G
vendor/bin/phpcs

# Frontend unit tests & Playwright E2E smoke suite
npm run test:frontend
npm run test:smoke
```

Or use the `Makefile` shortcuts (`make gate`, `make test-frontend`, `make test-smoke`, `make check`).

### Regenerating README Screenshots

Screenshots in `docs/` are generated deterministically from `tests/frontend/fixture-server.mjs` using headless Chromium:

```bash
npm run screenshot
```

This writes fresh high-DPI captures to `docs/screenshot-dashboard.png` and `docs/screenshot-cr-viewer.png`.

---

## Architecture Overview

- **Backend:** PHP 8.5 + Symfony 7.4 + Doctrine DBAL/Migrations on **PostgreSQL 17**.
- **Single-container runtime (`Dockerfile`):** `nginx`, `php-fpm`, embedded **Mercure** hub (`/.well-known/mercure`), `app:refresh-worker`, and `app:scheduler` managed by `supervisord`.
- **Frontend:** Pure HTML, CSS, and vanilla ES modules in `public/` with vendored `uPlot` — zero bundler required.

## License

[MIT](LICENSE)
