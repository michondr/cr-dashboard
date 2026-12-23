# CR Dashboard v2

A self-hosted **GitLab Code Review Dashboard** built with **Symfony 7.4 (PHP 8.5)**, **PostgreSQL 17**, **Mercure SSE**, local bare **Git mirrors**, and a zero-build vanilla ES-module frontend. Track open Merge Requests in a customizable Table or 3-column Reviewer Kanban, review large diffs smoothly with PhpStorm Darcula syntax highlighting and Cobertura line coverage, track review time in Toggl Track, and inspect 30-day team analytics — all inside a single Docker Compose stack.

---

## Visual Tour

### 3-Column Reviewer Kanban & 30-Day Leaderboard
Left-to-right **Rejected → Needs my review** (*Returned after changes* pinned at the top + *Show stale* toggle) **→ Approved (Standup)** (retaining merged MRs until *Clear approved*), compact cards with GitLab circular CI icons (`✓`, `!`, `×`, animated running border) and right-aligned avatars, unified top-bar **Show my MRs** & **Hide drafts**, live presence counter, and the 30-day **Leaderboard** sidebar.

![CR Dashboard v2 — 3-Column Kanban & 30-Day Leaderboard](docs/screenshots/kanban-leaderboard.png)

### 100%-Width Customizable Table & Stacked Graphs
Full-width snapping, drag-resizable, drag-reorderable MR Table with **Behind master** (`On master` / `-N behind`), Returned highlights, GitLab circular CI icons, persistent Columns picker, and shared *Request a column* submissions alongside 10 vertically stacked uPlot **Graphs** sharing the **Mean | Median** toggle.

![CR Dashboard v2 — Customizable Table & Stacked Graphs](docs/screenshots/table-graphs.png)

### Smooth In-App CR Viewer
Manifest-first chunked lazy diff streaming with file-level DOM virtualization, **Commit-by-commit | Squashed** and **Unified | Side-by-side** modes, sticky commit headers, **PhpStorm Darcula** syntax highlighting, Cobertura line coverage gutter, `TESTS START` divider, **Copy file path** button, inline GitLab discussions (*Open in GitLab* `#note_<id>` + *Copy link* + `Ctrl+Enter` submit), **Sublime-style minimap**, continuous *Seen* checkpoints, and live **Toggl Track** timer bar.

![CR Dashboard v2 — Smooth CR Viewer](docs/screenshots/cr-viewer.png)

### Theme System & Gaussian Lightness Sliders
**Darcula** default theme plus curated presets (*Midnight Slate*, *Nord Dark*, *Clean Light*) and per-token **Gaussian-CDF lightness sliders** with bell-curve sensitivity canvases for fine control near pure dark and light extremes.

![CR Dashboard v2 — Theme & Gaussian Lightness Sliders](docs/screenshots/settings-theme.png)

### Live PostgreSQL Cron Schedules & Operations
Zero-restart database-backed cron schedules with live crontab.guru-style English translation, calculated next runs, and automatic VPN failure warnings.

![CR Dashboard v2 — Live Cron Schedules](docs/screenshots/settings-ops.png)

---

## Key Features

### Table & 3-Column Reviewer Kanban
- **3-Column Reviewer Kanban:** Strictly ordered **Rejected (waiting for fixes)** → **Needs my review** (*Returned after changes* pinned above untouched MRs + *Show stale* toggle) → **Approved (Standup)**.
- **Deterministic Precedence & Standup Retention:** Reviewer approvals always take precedence over open discussions or prior change requests. Approved MRs remain visible in **Approved (Standup)** even after they are merged until you click **Clear approved**.
- **Stale MR Filtering (>60 days):** Stale open MRs are excluded from *Needs my review* and *Awaiting my review* by default to keep review queues focused, with a one-click **Show stale** toggle and live stale counter.
- **Unified Top-Bar Toggles:** **Show my MRs** (enabled by default) and **Hide drafts** share consistent styling and persistence across both Table and Kanban views.
- **100%-Width Snapping MR Table:** Drag column borders to resize (snaps cleanly to 100% width with no horizontal overflow), drag column headers to reorder, toggle columns in the persistent picker, inspect **Behind master** (`On master` / `-N behind`), hover descriptions for rendered Markdown tooltips, and submit team-visible **"Request a column"** items.
- **GitLab Circular CI Icons:** Crisp inline SVG status badges everywhere CI is shown — `✓` passed, `!` passed with warnings (detecting GitLab `allow_failure` / `success-with-warnings`), `×` failed, and an animated rotating conic-gradient border when CI is running (plus matching animated card/row borders while an MR is actively refreshing).
- **Per-Browser Hidden Users:** Hide irrelevant users/bots from Table, Kanban, Leaderboard, Graphs, and the top-right user selector in **Settings → Users & Filters** (stored per browser in `localStorage`). During incremental refreshes, MRs authored by users hidden by *all* active watchers are skipped automatically to save GitLab API budget while full syncs remain complete.

### Right Sidebar Analytics (Leaderboard & Graphs)
- **Collapsible & Resizable Sidebar:** Pointer-draggable splitter (mouse and touch) with persistent width and collapse state.
- **30-Day Leaderboard:** 7 directional metrics with explicit higher/lower-is-better ranking (*Coverage %*, *Time to review*, *Stale MRs*, *Time to first approve*, *Time to merge*, *First response time*, *Merged MR count*) plus a separated toggleable section for 3 neutral metrics (*Approvals given*, *Discussions started*, *MR size*).
- **10 Vertically Stacked Graphs:** Synchronized drag-to-zoom uPlot time-series charts with hover tooltips, end-of-line user avatars, click-to-expand height, and a shared **Mean | Median** toggle synced with the Leaderboard.

### Smooth CR Viewer
- **Manifest-First Lazy Loading & DOM Virtualization:** Loads a lightweight commit/file manifest + initial subset immediately, streams remaining diffs in prioritized chunks (jumping to a file or commit prioritizes those files first), caches completed diffs in IndexedDB, and mounts only files within the viewport + overscan window so 50+ file MRs stay fast and responsive.
- **Diff Modes & Layout:** Switch instantly between **Commit-by-commit** and **Squashed** diffs and between **Unified** and **Side-by-side** layouts. Sticky commit headers remain pinned while scrolling through a commit until the next commit pushes them away.
- **Configurable Test Ordering:** Match test files with configurable patterns (e.g. `tests/`, `*Test.php`, `*.spec.*`) and choose **End of each commit (default)** or **Start of each commit**, separated by a clear `TESTS START` / `PRODUCTION CODE` divider and `TEST` badges.
- **PhpStorm Darcula & IntelliJ Light Syntax Highlighting:** Pure zero-dependency tokenizer covering 15+ languages (PHP, JS/TS, Python, Go, Rust, SQL, HTML/Twig, CSS, JSON, YAML, Shell, Dockerfile, Markdown) with multiline PHPDoc/block-comment awareness and strict HTML escaping.
- **Line-Level Cobertura Coverage Overlay:** Fetches and parses Cobertura XML artifacts (including `.xml.gz` gzip archives) from the MR head pipeline, highlights covered/uncovered production lines in the gutter, and always renders an explicit warning banner whenever coverage is missing or unavailable.
- **Sublime-Style Minimap:** Position **Left**, **Right**, or **Hidden**; renders diff density, coverage indicators, and discussion markers with interactive click/drag viewport scrubbing and caching progress.
- **Inline GitLab Discussions & Review Actions:** Start inline threads on any diff line, reply with `Ctrl+Enter` / `Cmd+Enter`, resolve/reopen threads, and open (`#note_<id>`) or copy permalinks to any note (with automatic plain-HTTP `execCommand('copy')` fallback for LAN/Tailscale deployments). Copy any file path in one click via the **Copy file path** button next to every file name.
- **Continuous Review Checkpoints:** Automatically tracks scroll position and marks files **Seen** (without collapsing or dimming the file) in PostgreSQL per GitLab user, selectively unchecking only files modified by newly pushed commits and surfacing a clear notice when operating in `localStorage` fallback mode.
- **Vim & Touch Ergonomics:** Keyboard shortcuts (`j`/`k`, `Ctrl+d`/`u`, `n`/`p`, `[`/`]`, `s`, `c`, `?`) alongside touch-friendly controls.
- **Toggl Track v9 Integration:** Auto-starts a per-MR timer when opening the CR Viewer, auto-pauses when switching MRs or closing the viewer, auto-resumes on return, loads real numeric workspaces & projects from Toggl Track v9, supports reusable templates (`{jira}`, `{mr_iid}`, `{mr_title}`, `{project}`, `{extra}`), and opens an editable log modal rounded to `max(15 min, ceil(elapsed minutes))`.

### Setup Wizard, Theme & Live Operations
- **First-Run Setup Wizard:** Opens automatically when unconfigured; verifies GitLab connectivity, PAT scopes, and Toggl credentials live without editing files or restarting containers.
- **Refresh Split Dropdown & Live Activity Indicators:** Choose **Incremental** or **Full refresh** from the top bar, watch live sync progress (`Syncing… x/N`) next to the **N online** presence counter, and observe independent fade-out **"GitLab called"** and **"Toggl called"** shot bubbles whenever upstream APIs are hit.
- **VPN / GitLab Health Monitor:** Presence-gated health check displays an auto-closing **"GitLab unreachable"** popup during network/VPN outages (never falsely triggered by `401`/`403` auth errors).

---

## How It Works (Architecture & Internals)

```mermaid
flowchart LR
    Browser["Browser SPA<br/>(Vanilla ES Modules + uPlot + IndexedDB)"]
    Nginx["Nginx + PHP-FPM<br/>(Symfony 7.4 / PHP 8.5)"]
    Mercure["Embedded Mercure Hub<br/>(/.well-known/mercure SSE)"]
    Worker["app:refresh-worker<br/>(LISTEN cr_refresh_queue)"]
    Scheduler["app:scheduler<br/>(LISTEN cr_cron_schedules)"]
    PG[("PostgreSQL 17<br/>Analytics CTEs & Views<br/>SKIP LOCKED Queue<br/>LISTEN / NOTIFY Triggers")]
    Mirrors[("Bare Git Mirrors<br/>(/var/lib/cr-dashboard/repos)")]
    GitLab["GitLab REST API v4<br/>& Git HTTPS"]
    Toggl["Toggl Track API v9"]

    Browser <-->|"REST /api/* & SSE"| Nginx
    Nginx <--> Mercure
    Nginx <--> PG
    Nginx -->|"Read diffs & behind-master"| Mirrors
    Nginx -->|"User actions (X-GitLab-Token)"| GitLab
    Nginx -->|"Header-proxied time entries"| Toggl
    Worker <-->|"SKIP LOCKED + LISTEN/NOTIFY"| PG
    Scheduler <-->|"LISTEN/NOTIFY"| PG
    Worker -->|"Throttled RPS sync"| GitLab
    Worker -->|"Broadcast progress & shots"| Mercure
    Scheduler -->|"app:sync / app:rank-users"| PG
    Mirrors -.->|"HTTPS oauth2 fetch"| GitLab
```

### PostgreSQL 17 Native Engine
CR Dashboard leans directly on stock `postgres:17-alpine` rather than pulling large datasets into PHP memory or adding an external queue/broker:

- **SQL-Native Leaderboard & Graph Aggregations:** `LeaderboardCalculator::computeFromDatabase()` and `MetricCalculator::allFromDatabase()` compute all 10 Leaderboard cards and all 10 rolling Graph time-series metrics directly in PostgreSQL using read-only views (`v_mr_current_sizes`, `v_mr_first_reviewer_activity`), `AVG()`, exact `percentile_cont(0.5) WITHIN GROUP (ORDER BY ...)`, `COUNT(*) FILTER (WHERE ...)`, `DISTINCT ON`, `RANK() OVER (...)`, `jsonb_to_recordset` bucket axes, and SQL-level `?exclude_users` filtering.
- **Atomic `FOR UPDATE SKIP LOCKED` 4-Tier Watcher-Aware Queue:** `RefreshQueueStore::claimNextJob()` ranks queued MRs in PostgreSQL CTEs and atomically claims the next row inside a transaction using `SELECT ... FOR UPDATE OF rq SKIP LOCKED LIMIT 1` + `UPDATE refresh_queue SET state = 'fetching', fetching_started_at = :now ... RETURNING`:
  1. **Tier 1 (highest):** Brand-new MRs discovered in GitLab not yet cached (`is_new = true`).
  2. **Tier 2:** Open MRs authored by any currently watching user (non-stale before stale).
  3. **Tier 3:** Open MRs visible on active watchers' Kanban boards from left to right (**Rejected → Returned after changes → Needs my review → Approved (Standup)**, non-stale before stale).
  4. **Tier 4:** Remaining queued MRs (plus automatic skipping of authors universally hidden across all active watchers during incremental refresh).
  - Orphaned `fetching` claims older than 300 seconds are automatically reclaimed back to `queued` on worker recovery.
- **Instant `LISTEN / NOTIFY` Wakeups:** Migration `Version20261222000003` installs PostgreSQL triggers that emit `NOTIFY cr_refresh_queue` (on `refresh_queue` insert/reset, `sync_state.refresh_requested = '1'`, and `active_watchers` updates while queued) and `NOTIFY cr_cron_schedules` (on `cron_schedules` insert/update/delete). `PostgresNotificationListener` opens a dedicated PHP 8.5 `Pdo\Pgsql::getNotify()` connection with automatic reconnect so `app:refresh-worker` and `app:scheduler` wake in near-0ms while retaining 10s/15s safety fallback timeouts.

### Bare Git Mirrors & Lazy Virtualization
- Each synced GitLab repository is maintained as a local bare Git mirror under `/var/lib/cr-dashboard/repos/` using ephemeral HTTPS `oauth2` credentials passed per command (never persisted into `.git/config`).
- `DiffController` computes both **Behind master** divergence counts and commit/squashed diff manifests locally against the bare mirror — zero GitLab API calls while scrolling diffs.
- `public/cr-viewer.js` fetches a compact manifest first, streams file hunks in small batches prioritized around the user's viewport, persists completed diffs to browser IndexedDB, and virtualizes off-screen file cards into height-preserving placeholders so scrolling stays 60fps even on huge MRs.

### Security & Token Storage Model

| Credential | Scope | Storage | Exposure & Protection |
|------------|-------|---------|-----------------------|
| **Shared Sync Token** (`GITLAB_TOKEN`) | `read_api`, `read_repository` | Server-side: encrypted at rest with **AES-256-GCM** (key derived from `APP_SECRET`) in PostgreSQL `app_settings` (`gitlab_token_enc`), or provided via `.env.local`. | Never returned by any API endpoint, never written to `.git/config`, and scrubbed from Git/HTTP error output. |
| **Personal GitLab PAT** | `api` | Browser-only (`localStorage` / `sessionStorage`). Validated on demand via `/api/v4/personal_access_tokens/self`. | Sent per user action via `X-GitLab-Token` header for Approve, Request changes, inline discussions, and server checkpoints; never persisted on the server. |
| **Personal Toggl API Token** | Toggl Track v9 | Browser-only (`localStorage`). | Forwarded via `X-Toggl-Token` header to proxy workspace/project lookup and time-entry logging; never stored in PostgreSQL. |

Read-only browsing (Table, Kanban, Leaderboard, Graphs, CR Viewer diffs, and localStorage checkpoints) works for the entire team without configuring a personal PAT.

### Single-Container Topology (`supervisord`)
The `cr-dashboard` image runs five supervised processes inside one container, all streaming logs directly to `/dev/stdout` and `/dev/stderr` so `docker logs` works out of the box:

| Process | Role |
|---------|------|
| `nginx` | Serves static ES modules (`public/`), proxies PHP to `php-fpm`, and fronts Mercure at `/.well-known/mercure`. |
| `php-fpm` | Runs the Symfony 7.4 REST API (`/api/*`) on PHP 8.5 with `pdo_pgsql`. |
| `mercure` | Embedded Caddy-based Mercure SSE hub pushing live refresh progress, row updates, health state, presence, and API-call shot events. |
| `refresh-worker` | Runs `bin/console app:refresh-worker` (woken via PostgreSQL `LISTEN cr_refresh_queue`) and owns the GitLab RPS throttle budget. |
| `scheduler` | Runs `bin/console app:scheduler` (woken via PostgreSQL `LISTEN cr_cron_schedules`) for nightly syncs and daily user ranking. |

---

## Quick Start & Configuration

### 1. Start the Stack

```bash
# Optional: customize secrets or pre-seed environment variables
cp .env.example .env.local

# Boot PostgreSQL 17 + CR Dashboard (migrations run automatically on startup)
docker compose up -d
```

Open **`http://localhost:8080`**.

> **Pre-built image:** To pull from GitHub Container Registry instead of building locally, set `image: ghcr.io/<owner>/cr-dashboard:latest` in `docker-compose.yml`.

### 2. First-Run Setup Wizard
1. On a fresh database without `GITLAB_URL` / `GITLAB_GROUP` / `GITLAB_TOKEN`, the **Setup Wizard** opens automatically.
2. Enter your GitLab base URL, group path, and shared read token (`read_api` + `read_repository`), click **Test connection**, and save — an initial **Full refresh** is queued automatically on an empty database.
3. Optionally configure **Schedules (Cron)**, **Theme & Colors**, **CR Viewer & Minimap** (test file patterns, start/end placement, minimap side), **Users & Filters** (Hidden Users), and **Toggl & Templates**.
4. You can also trigger a full backfill manually at any time via **Refresh ▾ → Full refresh** or via CLI:

```bash
docker compose exec cr-dashboard php /app/bin/console app:sync --full
docker compose exec cr-dashboard php /app/bin/console app:rank-users
```

### Accessing Over LAN or Tailscale (Plain HTTP)
Bind port `8080` (or your preferred host port) on your LAN/Tailscale interface. Clipboard actions (*Copy file path* and *Copy link* on discussion notes) automatically fall back from `navigator.clipboard.writeText` to a temporary `<textarea>` + `document.execCommand('copy')` so one-click copying works seamlessly even on non-HTTPS origins.

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `DATABASE_URL` | `postgresql://cr:cr@postgres:5432/cr_dashboard?serverVersion=17&charset=utf8` | PostgreSQL 17 connection DSN (Doctrine DBAL). |
| `APP_SECRET` | `change-me` | Symfony secret and AES-256-GCM key for encrypting tokens in `app_settings`. |
| `MERCURE_JWT_SECRET` | `change-me` | Shared HMAC secret for the embedded Mercure SSE hub. |
| `GITLAB_URL` | *(empty)* | Base URL of your GitLab instance (e.g. `https://gitlab.example.com`). |
| `GITLAB_GROUP` | *(empty)* | GitLab group path to monitor (e.g. `engineering`). |
| `GITLAB_TOKEN` | *(empty)* | Shared GitLab read token (`read_api` + `read_repository`). |
| `GITLAB_RPS` | `8` | Maximum GitLab API requests per second enforced by the refresh worker. |
| `GITLAB_PROJECTS` | *(empty)* | Optional comma-separated allowlist of `group/project` paths. |
| `RETENTION_DAYS` | `90` | Days to retain merged/closed MRs in PostgreSQL. |
| `REQUIRED_APPROVALS` | `2` | Approvals required before an MR is marked `ready`. |
| `JIRA_URL` | *(empty)* | Base URL prefix for auto-linking Jira ticket keys (e.g. `https://jira.example.com/browse/`). |
| `SLACK_TOKEN` / `SLACK_CHANNEL` | *(empty)* | Optional Slack bot token and channel for new/stale MR alerts. |
| `APP_URL` | *(empty)* | Public dashboard URL included in Slack notifications. |
| `GIT_REPOS_DIR` | `/var/lib/cr-dashboard/repos` | Persistent directory storing local bare Git mirrors. |

---

## Development, Testing & CI

### Local Dev Stack (Live Source Mount)

```bash
docker compose -f docker-compose.dev.yml up -d --build
```

Changes to `public/`, `src/`, `config/`, and `migrations/` take effect immediately without rebuilding the container.

### Running the Full Quality Gate

With PostgreSQL 17 running and `DATABASE_URL` configured (for example via `docker compose -f docker-compose.dev.yml up -d postgres`):

```bash
# Apply PostgreSQL migrations
php bin/console doctrine:migrations:migrate --no-interaction

# Backend: PHPUnit (on PostgreSQL 17), PHPStan level 10, and PSR-12 + Slevomat phpcs
vendor/bin/phpunit
vendor/bin/phpstan analyse --memory-limit=1G
vendor/bin/phpcs

# Frontend: Node unit tests & Playwright headless Chromium E2E smoke suite
npm run test:frontend
npm run test:smoke
```

Convenience shortcuts are also defined in `Makefile` (`make gate`, `make test-frontend`, `make test-smoke`, `make check`).

### Regenerating README Screenshots

All screenshots under `docs/screenshots/` are generated deterministically from `tests/frontend/fixture-server.mjs` (100% synthetic fixture data) in headless Chromium at `1600×920 @2x`:

```bash
npm run screenshot
```

### Continuous Integration (`.github/workflows/docker.yml`)
- **Test & Quality Gate (`test` job):** Provisions a real `postgres:17-alpine` service container, PHP 8.5 (`pdo_pgsql`), and Node.js 22, then runs Doctrine migrations, `vendor/bin/phpunit`, `vendor/bin/phpstan analyse --memory-limit=1G`, `vendor/bin/phpcs`, `npm run test:frontend`, and `npm run test:smoke`.
- **Container Build & Publish (`docker` job):** Runs after `test` passes, building the multi-stage Docker image via Buildx with GHA layer caching and publishing `ghcr.io/<owner>/<repo>` (`latest`, `sha-*`, and semver tags) on pushes to the default branch or `v*` tags.

---

## License

[MIT](LICENSE)
