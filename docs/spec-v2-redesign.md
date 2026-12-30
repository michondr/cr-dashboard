# Code Review Dashboard v2 — Phased Redesign Specification

> **Status:** Phase 1 in progress (UI/UX-first prototype & design lock-in)
> **Scope:** Full v2 redesign of `cr-dashboard` — UI/UX layout, interactive in-app CR viewer, local Git mirrors, live operations, Toggl integration, PostgreSQL migration, and open-source packaging.

---

## 1. Executive Summary & Goals

`cr-dashboard` v1 proved the value of a single-container Symfony + Mercure SSE code-review dashboard backed by GitLab API caching (`app:sync`, `app:refresh-worker`, `app:rank-users`, uPlot charts, and live per-MR refresh progress). However, daily review workflows surfaced five core gaps:

1. **Passive overview vs. active review workflow:** Reviewers still jump out to GitLab tabs for every commit diff, lose track of MRs that returned after requested changes, and lack a standup-ready view of what they approved.
2. **Rigid viewport split & layout:** The fixed 55% MR table / 45% bottom chart grid crowds both the MR list and metrics, lacks a quick 30-day team leaderboard, and does not allow column customization.
3. **Static operational configuration:** Changing GitLab settings or cron schedules requires editing `.env.local` / `docker/crontab` and restarting containers, and VPN dropouts fail silently in the background.
4. **Slow diff navigation & lost review context:** GitLab's web UI slows down on multi-commit MRs, lacks commit-by-commit continuous scrolling with test separation, loses reading position across interruptions, and does not integrate Toggl time logging.
5. **SQLite & private-deploy coupling:** SQLite write locking limits multi-writer features (checkpoints, schedules, column requests, mirror metadata), and compose/Makefile files retained private host and reverse-proxy override references.

### Delivery Strategy: UI/UX-First Phasing

Implementation proceeds in **five sequential phases**, starting with an interactive, zero-build pure HTML+JS prototype so layout, visual craft, keyboard/touch ergonomics, and edge-case flows are locked in before backend persistence and Git mirror plumbing are built.

| Phase | Name | Primary Outcome |
|-------|------|-----------------|
| **Phase 1** | Interactive UI/UX Prototypes & Design Lock-In *(Current)* | Pure HTML+CSS+JS sandbox (`prototypes/v2-ux/`) exercising every v2 screen, slider, layout, and CR workflow with realistic fixtures. |
| **Phase 2** | Dashboard Shell, Setup Wizard, Theme & Operations | Dual-token auth model, Setup Wizard & Settings, live DB-backed cron schedules, Darcula + Gaussian color sliders, column customization & column requests, VPN-down popup, Incremental/Full refresh dropdown, online presence. |
| **Phase 3** | Layout Redesign: Right Sidebar & 3-Column Kanban | Left full-height workspace (`Table \| Kanban`) + collapsible, resizable right sidebar (`Leaderboard \| Graphs`), 3-column reviewer Kanban with "Returned after changes" and Standup persistence. |
| **Phase 4** | Local Git Mirrors, Smooth CR Viewer, Coverage, Checkpoints & Toggl | Bare Git mirrors, continuous commit-by-commit CR viewer with vim/touch nav, inline GitLab discussions, Cobertura line coverage, persistent Sublime-style minimap, continuous review checkpoints, Toggl timer & templates. |
| **Phase 5** | Infrastructure, PostgreSQL, CI & README | Fresh PostgreSQL migration, reverse-proxy & private-reference cleanup, GitHub Actions CI + `ghcr.io` image publish, `README.md` with reproducible Playwright screenshot. |

---

## 2. Current Codebase Baseline (v1 Reference)

To keep Phase 2–5 implementation grounded in the actual repository, v2 builds directly on these existing components:

- **Backend:** Symfony 7/8 on PHP 8.5 (`src/Controller/ApiController.php`, `RefreshController.php`, `PresenceController.php`), Domain/Persistence layers (`src/Review/Domain/*`, `src/Review/Infrastructure/Persistence/*`), pure metric calculators (`src/Metrics/MetricCalculator.php`, `Aggregator.php`, `Buckets.php`, `PipelineIndicator.php`, `JiraTicket.php`), and read-model assembler (`src/ReadModel/ApiBuilder.php`).
- **Real-time push:** Embedded Mercure hub (`docker/mercure.Caddyfile`, `src/Review/Infrastructure/Mercure/*`) proxied via nginx at `/.well-known/mercure` with public topics `refresh` and `data`, plus `/api/presence` counting active `data` subscribers.
- **Background workers & jobs:** Supervisord (`docker/supervisord.conf`) manages `php-fpm`, `nginx`, `cron`, `mercure`, and `app:refresh-worker`. Cron currently runs `app:sync --refresh-open --notify-slack` at `0 3 * * *` and `app:rank-users` at `33 4 * * *`.
- **Frontend:** Vanilla ES modules in `public/` (`index.html`, `style.css`, `app.js`, `toggle.js`, `markdown.js`) + vendored `uPlot` (`public/vendor/uplot.min.js`).
- **Existing 10 metrics** (all computed over trailing/rolling windows in `MetricCalculator.php`):
  - **7 directional metrics:** `coverage` (higher ↑), `time_to_review` (lower ↓, mean/median), `stale_count` (lower ↓), `time_to_first_approve` (lower ↓, mean/median), `time_to_merge` (lower ↓, mean/median), `first_response_time` (lower ↓, mean/median), `merged_count` (higher ↑).
  - **3 neutral metrics:** `approvals_given`, `discussions_started`, `mr_size` (mean/median).
- **Existing 13 MR table columns:** `Project`, `Jira`, `Title`, `Description`, `Author`, `Status`, `Behind`, `Age`, `1st App`, `Approvers`, `Pipe`, `Commits`, `Changes`.

---

## 3. Phase 1 — Interactive UI/UX Prototypes & Design Lock-In *(Current)*

### 3.1 Objective
Validate every major UX decision in a realistic, interactive browser sandbox before writing backend migrations or Git plumbing.

### 3.2 Deliverable
- Location: `prototypes/v2-ux/` (zero build step, pure HTML + CSS + vanilla ES modules, runnable over any static HTTP server).
- Realistic fixture dataset matching `cr-dashboard` MR fields, team members, 10 metrics (`mean` & `median` time series + 30-day rankings), multi-commit code diffs (production + test files), Cobertura coverage maps, and inline discussions.
- **Target ergonomics:** Desktop-first (1280px–2560px) with full keyboard/vim productivity, while remaining laptop touchscreen-friendly (Pointer API drag-resizing for sidebar & table columns, smooth vertical scrolling, ≥36–40px comfortable touch targets).

### 3.3 Interactive Capabilities in the Prototype
1. **Main Surface Switcher:** `Table` (with 100%-width snapping resizable/toggleable columns, Returned-after-changes highlight, markdown description tooltip) vs. `4-Column Kanban` ordered left-to-right as `Rejected (waiting for fixes)` → `Needs my review` (with Returned pinned at top + Show/Hide Drafts) → `Approved` (open approved MRs + `Clear approved`) → `Merged` (all recently merged MRs regardless of approval with green `Approved by me` pill + `Clear merged`).
2. **Collapsible, Resizable Right Sidebar:** Pointer-draggable splitter; tabs for `Leaderboard` (7 directional + optionally separated 3 neutral metrics, respecting `mean | median`) and `Graphs` (stacked scrollable charts with hover values).
3. **Operations & Simulation Bar:** Incremental vs. Full refresh dropdown with animated progress, online users counter, **"Request a column"** modal + persistent shared header badge, and **"Simulate VPN Down"** trigger.
4. **Interactive Smooth CR Viewer:** Commit-by-commit vertical stream (production → test separator → tests → commit boundary) + Squashed toggle, `Unified | Side-by-side` diff layout toggle, vim shortcuts (`j`/`k`, `Ctrl+d`/`u`, `n`/`p`, `s`, `?`), coverage gutter + toggleable missing-coverage warning, Sublime-style minimap (Left / Right / Hidden) with lazy-load progress toward 100% and clickable/draggable navigation that remains active after 100%, inline discussions (reply, resolve, add new comment), automatic continuous scroll + file-seen saving & scroll-through auto-marking with toggleable `localStorage` fallback notice, and Toggl live timer bar (auto-pause/resume on MR switch) + editable pre-filled Toggl log dialog with templates and `max(15 min, ceil(elapsed))` rounding.
5. **Setup Wizard / Settings Modal:** Tabs for GitLab & Auth, Cron Schedules (live crontab.guru-style English translation + VPN warning), Theme & Gaussian Lightness Sliders (Darcula default + presets + live `<canvas>` Gaussian curve above each token slider), CR Viewer & Minimap, and Toggl & Templates.

### 3.4 Exit Criteria for Phase 1
- Owner tests and approves layout density, Kanban column rules, Gaussian slider feel, minimap behavior, CR viewer flow, and Toggl dialog ergonomics.
- Any copy/layout adjustments are captured back into this spec before Phase 2 starts.

---

## 4. Phase 2 — Dashboard Shell, Setup Wizard, Theme & Operations

### 4.1 Auth & Token Model (No OAuth in v1)
Two distinct tokens with strict separation of read vs. write responsibilities:

| Token | Scope | Storage | Usage |
|-------|-------|---------|-------|
| **Shared GitLab Sync Token** | `read_api` (and `read_repository` in Phase 4 for HTTPS bare mirrors) | Server-side: PostgreSQL `app_settings` (encrypted at rest using `APP_SECRET`) or `.env` fallback. Never returned in plaintext to browsers. | All background syncs (`app:sync`, `app:refresh-worker`, `app:rank-users`), Cobertura artifact fetches, and local Git mirror clones/fetches. |
| **Personal GitLab PAT** | `api` (per reviewer) | Browser-only (`localStorage` or `sessionStorage`, opt-in toggle; never stored shared in DB). Sent on write/checkpoint requests via custom header `X-GitLab-Token` over HTTPS/local LAN. | User-attributed actions: Approve MR, Request changes, post/reply/resolve inline discussions, and resolving the user's GitLab `user_id` (cached ephemerally in server session/memory keyed by token hash) for server-side review checkpoints. |

- **No GitLab OAuth** in v1 of v2 redesign; VPN remains the network boundary.
- Read-only browsing works for every team member with zero personal token setup; write controls gracefully prompt to add a personal PAT if missing.

### 4.2 Setup Wizard & Settings
- **Auto-open rule:** Opens automatically as a guided Setup Wizard **only when unconfigured** — specifically when any of `GITLAB_URL`, `GITLAB_GROUP`, or the shared `GITLAB_TOKEN` is missing from both DB settings and environment variables.
- **Always accessible:** Once configured, a **Settings** icon/button in the top header reopens the exact same sections as tabbed settings at any time:
  1. **GitLab & Auth:** Shared GitLab URL, group, optional project filter, `GITLAB_RPS`, `REQUIRED_APPROVALS`, `JIRA_URL`, Slack webhook/token, shared sync token (with live "Test connection" button calling existing probe logic), plus browser-local Personal GitLab PAT input & verification (`GET /api/v4/user`).
  2. **Schedules (Cron):** Live cron configuration (see §4.3).
  3. **Theme & Colors:** Darcula default, presets, Gaussian lightness sliders (see §4.4).
  4. **CR Viewer & Minimap:** Minimap position (`Left | Right | Hidden`), test file placement (`End of each commit (default) | Start of each commit`), test file glob/regex patterns, default diff mode (`Commit-by-commit | Squashed`), and diff layout (`Unified | Side-by-side`).
  5. **Toggl & Templates:** Browser-local Toggl API token, default workspace/project/tags, and reusable entry templates (see §6.7).

### 4.3 Live Cron Schedules (PostgreSQL-Backed, Zero Restart)
- **Jobs managed:**
  - `nightly_sync` — executes `app:sync --refresh-open --notify-slack` (default: `0 3 * * *`).
  - `rank_users` — executes `app:rank-users` (default: `33 4 * * *`).
- **Storage:** PostgreSQL table `scheduled_jobs (job_key PRIMARY KEY, cron_expression, enabled, last_run_at, last_status, last_error, next_run_at, updated_at)`.
- **Live evaluation without container restart:** Replace static `/etc/crontab` app lines with a lightweight `app:scheduler` supervisord process (or tick inside a dedicated scheduler loop) that wakes every 30s, reads `scheduled_jobs` from PostgreSQL, evaluates due expressions using `dragonmantank/cron-expression`, spawns the Symfony command asynchronously (respecting sync locks), and records `last_run_at`, `last_status`, and `last_error`. Editing a schedule in Settings immediately recalculates `next_run_at` with zero container restart.
- **Human-readable cron translation:** Settings UI parses the 5-field cron expression live into plain English in crontab.guru style (e.g., `0 3 * * *` → *"At 03:00 every day"*, `33 4 * * 1-5` → *"At 04:33 on Monday through Friday"*), flagging invalid expressions inline before save.
- **VPN Warning & Failure Notification:**
  - Settings UI prominently warns: *"Scheduled jobs require VPN connectivity to GitLab. Crons will not succeed while the VPN is down."*
  - Whenever a scheduled cron run fails due to network/DNS/timeout/5xx (VPN/GitLab unreachable), the scheduler records the failure and publishes a Mercure `system` event (`{type: "cron_failed", job_key, occurred_at, reason}`). Online users see a dismissible notification banner in the UI with a "Run now" / "Retry" action.

### 4.4 Theme System & Gaussian Color Sliders
- **Default theme:** **Darcula** (JetBrains-inspired dark slate palette: `#2b2b2b` bg, `#3c3f41` panel, `#a9b7c6` text, `#589df6` accent, `#629755` ok, `#cc666e` fail, `#bbb529` warn).
- **Presets:** Built-in switchable presets — `Darcula` (default), `Midnight Slate` (v1 navy), `Nord Dark`, and `Clean Light` — stored in `localStorage`.
- **Per-token tuning:** Users can adjust lightness (and optionally hue/saturation reset) for all 7 core design tokens: `--bg`, `--panel`, `--text`, `--accent`, `--ok`, `--fail`, `--warn` (derived tokens such as `--panel-2`, `--border`, `--text-dim` recalculate automatically from `--bg`/`--panel`/`--text` to preserve legibility).
- **Gaussian Curve Lightness Slider:**
  - Directly above each black→white lightness slider sits a rendered **Gaussian bell curve** (`<canvas>`/`<svg>`) showing the instantaneous rate of change $\frac{dL}{du}$ across the track, with the active thumb position highlighted on the curve.
  - **Transfer function:** Let $u \in [0, 1]$ be the linear slider track position and $\sigma \approx 0.19$. The rate of change follows the Gaussian density:
    $$\frac{dL}{du} \propto \exp\!\left(-\frac{(u - 0.5)^2}{2\sigma^2}\right)$$
    Integrating and normalizing to $[0, 1]$ yields the Gaussian CDF mapping:
    $$L(u) = \frac{\operatorname{erf}\!\left(\frac{u - 0.5}{\sigma\sqrt{2}}\right) - \operatorname{erf}\!\left(\frac{-0.5}{\sigma\sqrt{2}}\right)}{2\,\operatorname{erf}\!\left(\frac{0.5}{\sigma\sqrt{2}}\right)}$$
  - **Ergonomic effect:** Near pure black ($u \to 0$) and pure white ($u \to 1$), $\frac{dL}{du}$ is very small, giving ultra-fine precision for subtle dark surfaces (`#1e1f22` vs `#2b2b2b`) and soft near-white text. In the mid-tones ($u \approx 0.5$), steps are coarser so users traverse the middle range effortlessly.

### 4.5 Table Column Customization & "Request a Column"
- **Local customization (`localStorage`), reordering & 100%-width snapping:**
  - The MR table **always snaps to 100% of the available main-pane width** — on initial load, when the right sidebar is collapsed/expanded/resized, when columns are toggled on/off or reordered, and during/after drag-resizing — eliminating dead empty space on the right and stray horizontal overflow.
  - Column widths are stored as proportional weights normalized to 100% across visible columns. Dragging a column border (`PointerEvent` + `setPointerCapture`, working cleanly with mouse, trackpad, and laptop touchscreen) redistributes width between the adjacent pair while clamping to per-column minimum widths so the total remains strictly 100%.
  - **Column reordering (persisted in `localStorage`):** Users can reorder columns either by dragging table headers directly (with an insertion indicator, separate from the right-edge resize handle) OR inside the **Columns picker** via drag-grip handles and compact move-up / move-down buttons (effortless on laptop touchscreens).
  - **Persistent Columns picker popover:** Checking/unchecking columns, reordering items, or clicking **Reset** (which restores default column order, widths, and visibility) updates the table live while keeping the picker open until clicking outside, pressing `Escape`, or toggling the Columns button.
- **"Request a column" (Shared PostgreSQL Feature):**
  - Lives exclusively inside the **Columns picker** popover (keeping the Table toolbar uncluttered), opening a compact modal (`Column name`, `What data should it show?`, `Requested by` optional).
  - Submits `POST /api/column-requests` → stored in PostgreSQL `column_requests (id, title, description, requested_by, status, created_at, resolved_at)`.
  - Broadcasts via Mercure `system` topic and renders as a **shared persistent notification badge in the top header** (e.g., `1 column request`) visible to all users until marked **Resolved** or **Dismissed** (`PATCH /api/column-requests/{id}`).

### 4.6 VPN Down / GitLab Unreachable Popup
- **Triggers:**
  1. **Immediate:** Any `app:refresh-worker` sync call, `app:sync` run, or browser-triggered CR write/read proxy that hits a network error, DNS failure, connection timeout, or HTTP `5xx` from GitLab.
  2. **Active healthcheck:** A lightweight backend probe (`GET {GITLAB_URL}/api/v4/version` with short 5s timeout) runs every **~30 seconds only while ≥1 user is online** (checked via Mercure presence count). When 0 users are connected, the probe idles to avoid unnecessary traffic.
- **Explicit non-trigger:** HTTP `401 Unauthorized` and `403 Forbidden` NEVER trigger the VPN Down popup — they surface as an authentication/token error pointing to Settings.
- **Delivery & UX:** State transitions (`online` ↔ `unreachable`) publish on Mercure topic `health`. When `unreachable`, a centered modal/popup informs the user (*"GitLab unreachable — VPN may be down"*), shows the last error and timestamp, offers **"Retry now"** (`POST /api/health/retry`), and **auto-closes** immediately when the next healthcheck or retry succeeds.

### 4.7 Manual Refresh Dropdown, Watcher-Aware Queue Priority & Online Presence
- Replace the single "Sync now" button with a compact split button / dropdown beside the auto-refresh countdown:
  - **Incremental refresh** (default click): `POST /api/refresh?mode=incremental&user=<id>` — updates MRs changed since `last_sync - 60s` plus cached open MR sub-resources.
- **Watcher-Aware MR Refresh Priority Order:** Connected tabs heartbeat their selected reviewer + hidden users to `POST /api/presence/watch` (PostgreSQL `active_watchers`, 90s TTL, cleared on `beforeunload` beacon). On every dequeue, `RefreshQueueStore` dynamically ranks queued MRs across all currently watching users:
  1. **Tier 1:** Brand-new MRs discovered in GitLab not yet cached on the dashboard (`is_new = true`).
  2. **Tier 2:** Open MRs authored by any active watcher (non-stale first, then stale).
  3. **Tier 3:** MRs on any active watcher's board left-to-right (excluding that watcher's hidden users; non-stale before stale): **Rejected** → **Needs my review** (**Returned after changes** first, then untouched) → **Approved**.
  4. **Tier 4:** Remaining queued MRs (non-stale open first, then stale/rest). Multi-watcher takes the best (lowest) tier across all online watchers; with no active watchers, Tier 1 (new MRs) precedes active open MRs and the rest.
- **Hidden-Author Skipping on Incremental Refresh:** During incremental refreshes (`POST /api/refresh?mode=incremental`), MRs authored by users present in the **intersection** of `hidden_users` across all active watchers (or `exclude_users` when 0 watchers are active) are skipped without enqueueing or making GitLab API calls (shrinking `Syncing… x/N` accordingly). When multiple teammates watch simultaneously, only authors hidden by *every* online watcher are skipped so no teammate loses data; **Full refresh** (`mode=full`) and nightly `app:sync` remain complete so unhiding a user later always has baseline data.
  - **Full refresh:** `POST /api/refresh?mode=full&user=<id>` — enqueues a full backfill/reconciliation through `app:refresh-worker` (projects, open MRs, merged MRs within `RETENTION_DAYS`, sub-resources, and stale pruning).
- Both modes execute exclusively inside `app:refresh-worker` so `GITLAB_RPS` throttling is strictly honored and live progress streams to all connected clients via Mercure `refresh` / `data` topics.
- **Online Users Counter & Live Activity Indicators:** Preserve existing `● N online` indicator powered by `/api/presence` and Mercure subscriptions. Immediately beside it in a stable-width flex slot (never shifting left or right header buttons):
  - **Live Pull Indicator:** Subtle pulsing pill (`Syncing…` / `Syncing X/Y` / `Full sync X/Y`) shown while a background refresh cycle is active and hidden smoothly when idle.
  - **Independent Transient API Shot Bubbles:** Two completely independent pop-and-fade bubbles (~1.6s) — **`GitLab called`** (warm accent) and **`Toggl called`** (purple accent) — driven by throttled backend Mercure `api_call` events (~300ms per-service coalescing) and user-triggered API actions so both can appear and fade simultaneously without clobbering each other.

---

## 5. Phase 3 — Layout Redesign: Right Sidebar & 3-Column Kanban

### 5.1 Workspace Shell Layout
Replace v1's vertical 55%/45% split with a full-viewport horizontal split:

```
+-----------------------------------------------------------------------------------+
| Topbar: Logo | View [Table|Kanban] | Refresh ▾ | ● 4 online | Col Req (1) | User  |
|         [Hide Drafts] | Settings ⚙ | Sidebar Toggle ◨                             |
+------------------------------------------------------+---+------------------------+
|                                                      | ⋮ | [Leaderboard | Graphs] |
|  MAIN SURFACE (100% height, independent scroll)      | ⋮ | Metric toggle: Mean|Med|
|  - Table View (resizable/toggleable columns,         | ⋮ |                        |
|    returned-after-changes highlight)                 | ⋮ | Leaderboard (30d):     |
|    OR                                                | ⋮ |  7 Directional Metrics |
|  - 3-Column Kanban (for selected user):              | ⋮ |  + 3 Neutral (toggle)  |
|    [Rejected] [Needs my review] [Approved] | ⋮ |          OR            |
|                                                      | ⋮ | Stacked uPlot Graphs   |
|                                                      | ⋮ |  (vertical scroll)     |
+------------------------------------------------------+---+------------------------+
```

- **Collapsible & resizable right sidebar:** Drag handle (`PointerEvent`) resizes sidebar between `300px` and `55%` of viewport width; collapse toggle hides it cleanly so the main workspace takes 100% width. Width, collapsed state, and active tab (`leaderboard | graphs`) persist in `localStorage`.

### 5.2 Right Sidebar: Leaderboard & Stacked Graphs
- **Shared `Mean | Median` toggle:** Lives in the sidebar header and governs both Leaderboard rankings (for the 5 duration/size metrics) and the stacked Graphs tab simultaneously (persisted across reloads).
- **Leaderboard tab (30-day rolling window):**
  - Displays ranked cards/rows per metric with user avatar, value, rank badge (`#1`, `#2`, `#3`), and directional indicator (`Higher is better` / `Lower is better`).
  - **7 Directional Metrics (shown by default):**
    1. `Coverage %` (↑)
    2. `Time to review` (↓, respects mean/median)
    3. `Stale MRs` (↓)
    4. `Time to first approve` (↓, respects mean/median)
    5. `Time to merge` (↓, respects mean/median)
    6. `First response time` (↓, respects mean/median)
    7. `Merged MR count` (↑)
  - **3 Neutral Metrics (visually separated section, collapsible/toggleable "Show neutral metrics"):**
    8. `Approvals given`
    9. `Discussions started`
    10. `MR size` (respects mean/median)
- **Graphs tab:**
  - All 10 existing uPlot charts stacked vertically in a single scrollable column (with comfortable height ~210px per chart, preserving drag-to-zoom, hover tooltips, `(?)` metric explanations, and per-person end-of-line avatars).

### 5.3 Table View Enhancements
- Preserves v1's 12 columns and dense scannability, adding:
  - **Behind master (`commits_behind_target`)** column: configurable, reorderable column showing how many commits the MR is behind its target branch (green `On master` pill when `0`, amber/red `-N behind` pill when `> 0`, `—` when unknown). Computed preferably from the local bare Git mirror (`git rev-list --count <head_sha>..<target_ref>`) with fallback to GitLab's `diverged_commits_count` API field. Also rendered as a compact pill on Kanban cards when `> 0`.
  - Resizable, reorderable & show/hide columns that always snap proportionally to 100% of the available main-pane width (§4.5).
  - **Returned after changes** visual emphasis: subtle highlight tint + distinct `Returned` badge on rows where the selected reviewer previously requested changes or left an unresolved discussion and a newer commit SHA arrived afterward.
  - Clicking an MR title or row opens the **CR Viewer** (Phase 4); an external icon links directly to GitLab in a new tab.

### 5.4 3-Column Reviewer Kanban (Selected User)
When a specific user is selected in **My view**, the Kanban board renders three reviewer columns ordered **left-to-right** as:

1. **Rejected (waiting for fixes)** *(left)*
2. **Needs my review** *(middle — Returned pinned at top + untouched MRs + Show stale)*
3. **Approved** *(open MRs approved by me — with `Clear approved`)*
4. **Merged** *(rightmost — all recently merged MRs regardless of approval, flagging `Approved by me` and `Reviewed`, with independent `Clear merged` via `POST /api/standup/clear-merged`)*

Unified top-bar toggle buttons (`Show my MRs` — selected ON by default — and `Hide drafts`, persisted in the same preference cookie + `localStorage` store as the user selector) control authored-MR visibility and draft filtering consistently across **both Table and Kanban** views (removing duplicate column/toolbar toggles). Active SSE refresh states (`.refresh-queued` / `.refresh-fetching`) apply to both Table rows and Kanban MR cards (rendered on Kanban cards with the same rotating conic-gradient border animation used by `CI: running` pills). When "Everyone" is selected, the Kanban prompts to pick a user (or quick-picks from team avatars).

#### Column Classification Rules (Deterministic & Precedence-Ordered)

For the selected reviewer $U$ and each MR $M$ (where $M.\text{author} \neq U$), evaluation precedence is:

1. **Approved — Right column (Highest Precedence):**
   - **Condition:** $U$ has an active approval on $M$ (OR $M$ was approved by $U$ and subsequently merged, and $M$ has not been cleared by $U$ via **Clear approved**).
   - **Precedence Rule:** Approval **always overrides** open discussions or earlier change requests. If $U$ approves an MR that still has unresolved discussions, it belongs in **Approved**, not Rejected or Needs my review.
   - **Standup retention:** Already-merged MRs approved by $U$ remain visible here (badged `Merged`) so the reviewer has an instant daily standup list until clicking **Clear approved** (persisted per user in PostgreSQL `standup_cleared_at` / cleared MR IDs).

2. **Rejected (waiting for fixes) — Left column:**
   - **Condition:** Not in Approved, $M$ is `opened`, AND $U$ previously issued a negative review signal:
     - Native GitLab reviewer state `requested_changes`, **OR**
     - At least one currently unresolved discussion thread started by $U$ on $M$,
     AND **no newer commit SHA** has been pushed to $M$ since $U$'s latest request-changes / unresolved-discussion timestamp.

3. **Needs my review — Middle column:**
   - **Condition:** Not in Approved, not in Rejected, $M$ is `opened`, respecting both the **Show stale** toggle (default **OFF** — stale MRs older than `STALE_DAYS = 60` do not require the user's review/approval by default, and `/api/kanban` / `/api/data` support `?include_stale=0|1`) and the **Show/Hide Drafts** toggle. Already-approved stale MRs remain unaffected in **Approved** until **Clear approved**.
   - **Two sub-groups inside the column:**
     - **Returned after changes (pinned at the top):** MRs where $U$ gave native GitLab `Request changes` OR started an unresolved discussion thread, **AND a newer commit SHA arrived afterward** (`latest_commit.committed_date > user_last_rejection_at` or `head_sha !== sha_at_rejection`). Rendered with a prominent `Returned after changes` badge + commit delta indicator (e.g., `+2 new commits`).
     - **New / untouched MRs:** Remaining open MRs waiting for $U$'s first review, sorted oldest-waiting or newest-first.

#### Backend Data Additions Required for Phase 3
- Extend `Synchronizer` to capture GitLab MR `reviewers` state (detecting `requested_changes` and timestamp where available via GitLab GraphQL/REST reviewer status), `head_sha`, and per-discussion author/created_at/resolved status.
- Store `user_review_states` (or derive from `approvals`, `discussions`, `reviewer_actions`, and `commits`) plus `standup_clears (user_id, mr_id, cleared_at)`.
- Extend `/api/data` with `leaderboard` (30-day aggregates) and per-MR `kanban_bucket` / `returned_after_changes` / `new_commits_since_review` fields when `?user=<id>` is supplied.

---

## 6. Phase 4 — Local Git Mirrors, Smooth CR Viewer, Coverage, Checkpoints & Toggl

### 6.1 Local Server-Side Bare Git Mirrors
- **Storage path:** Persistent volume `/var/lib/cr-dashboard/repos/<project_id>.git` (bare repos, `git clone --bare`).
- **Authentication:** Cloned lazily per project over **HTTPS using the shared GitLab sync token** (requires `read_repository` scope in addition to `read_api`).
  - **Security rule:** Never write the token into `.git/config` or remote URLs. Pass credentials ephemerally via `GIT_ASKPASS` or `git -c http.extraHeader="Authorization: Bearer <token>"` during `clone`/`fetch`.
- **Update lifecycle:**
  - `git fetch --prune origin '+refs/heads/*:refs/heads/*' '+refs/merge-requests/*/head:refs/merge-requests/*/head'` triggered on sync when an MR's `head_sha` changes, or on-demand when a reviewer opens an MR whose commit SHA is not yet present locally.
  - Serialized per-project with an advisory lock (`flock` or PostgreSQL advisory lock) to prevent concurrent `git fetch` corruption.
- **Why mirrors:** Generates exact commit-by-commit diffs, squashed diffs (`base_sha..head_sha`), file trees, and changed-file lists between checkpoints locally in milliseconds without touching `GITLAB_RPS`.

### 6.2 Smooth CR Viewer
Clicking any MR opens a full-workspace CR Viewer (overlay or dedicated route with quick back-to-board navigation, preserving scroll/filter state).

- **Diff Modes & Layout:**
  - **Commit-by-commit (default):** One continuous vertical stream from the oldest MR commit to the newest commit — zero clicking between commit pages.
  - **Squashed MR diff:** Single click toggles to the combined `base_sha..head_sha` diff.
  - **Unified | Side-by-side layout & Diff Stream Mode (Settings + Shortcuts), Expandable Context Lines & PhpStorm Darcula Syntax Highlighting:** The decluttered CR Viewer header places the shared **Settings cog** (`⚙`) on the far right — opening the exact homepage Settings modal live without closing the CR Viewer or pausing Toggl — where **Default Diff Stream Mode** (`Commit-by-commit | Squashed`) and **Diff Layout** (`Unified | Side-by-side`) apply immediately (and remain toggleable anytime via keyboard shortcuts `c` and `s`, persisted in `localStorage`). All modals (`Settings`, `Approve / Request changes`, `Request a column`, `VPN down`, and `?` shortcuts help overlay) dismiss cleanly on direct outside backdrop clicks while guarding against accidental dismissal when dragging text selections out of inputs. Collapsed hidden context gaps above the first hunk, between consecutive hunks, and below the last hunk expose Darcula-styled expand controls (`↑ Expand 20 lines`, `↕ Expand all N hidden lines`, `↑ Expand 20 up / ↕ Show all / ↓ Expand 20 down`, `↓ Expand 20 lines`) backed by `GET /api/mrs/{id}/file-lines` reading directly from the local bare Git mirror (`git show <sha>:<path>`, zero GitLab API calls); expanded context lines receive PhpStorm Darcula syntax highlighting and Cobertura coverage gutters, preserve scroll position on upward expansion, and persist across DOM virtualization re-hydration. Diff code lines are lazily syntax-highlighted per mounted file (cached per hunk in memory, strictly HTML-escaped) using an authentic PhpStorm Darcula palette (with IntelliJ Light overrides for Light theme) covering PHP (including PHP 8 attributes, variables, properties, methods, escapes, and multiline PHPDoc), JS/TS, HTML/XML/Twig, CSS/SCSS, JSON, YAML/NEON, SQL, Shell, Dockerfile, Makefile, INI/TOML, and Markdown. In **Side-by-side** mode, deletions and additions pair into aligned two-column rows (old line # + code left, new line # + Cobertura coverage gutter + code right) while keeping commit/test separator bars, full-width inline discussions (reply, resolve, add new comment), vim navigation, and the Sublime minimap fully functional.
- **Within-Commit File Ordering & Visual Separators (configurable placement):**
  - **End of each commit (default):**
    1. **Production files** (sorted by path).
    2. **Distinct Test Start Separator Line** — clearly labeled horizontal divider (e.g., `TESTS START · 2 test files`) when a commit includes test files.
    3. **Test files** — matched by configurable patterns in Settings (default: `tests/`, `*Test.*`, `*.spec.*`, `*.test.*`).
  - **Start of each commit (optional setting):**
    1. **Test files** first.
    2. **Distinct Tests End / Production Code Separator Line** (`TESTS END · PRODUCTION CODE · N files`) separating test files from production files.
    3. **Production files** below.
- **Stacked MRs (Non-Default Target Branch):** MRs targeting a non-default branch (comparing `merge_requests.target_branch` against `projects.default_branch`, or `master`/`main` when unset) diff strictly against their target branch in `GitMirrorService` (with parent MR head SHA / GitLab `diff_refs.base_sha` fallback) so only the child MR's own commits and file changes appear in both Commit-by-commit and Squashed views. When a matching parent MR exists (`source_branch = target_branch` in the same project, preferring `opened` over `merged`), `target_mr` is exposed across `/api/data`, `/api/mr/{id}`, `/api/kanban`, and `/api/mrs/{id}/diff`. In the CR diff header `<source_branch> → <target>` indicator, default-branch MRs show a plain non-clickable target branch name (e.g. `master`), non-default MRs with an **open** target MR display the target MR's title as a clickable link opening that target MR's diff (with no duplicate target pill), and non-default MRs without an open target MR show the plain non-clickable target branch name. Kanban cards and Table rows retain the compact `↳ !IID` pill that cross-highlights the target MR card/row on hover/focus (`.is-target-mr-highlighted`) and opens the target diff on click.
- **MR Description at Top of Diff Stream:** Opening an MR in the CR Viewer presents a collapsible, Darcula-styled XSS-safe Markdown **MR Description** panel (headings, GFM pipe tables with column alignment and horizontal scroll wrapper, task checklists, inline/fenced code, blockquotes, and `target="_blank"` safe links; compact `No description provided.` bar when empty) directly above the first commit or squashed diff so reviewers read the MR context first and scroll seamlessly down into the diffs (while restoring mid-diff checkpoints still lands at the saved file/offset). `GET /api/mrs/{id}/diff?manifest=1` lazily backfills missing (`NULL`) descriptions once from GitLab and stores `''` when empty so empty descriptions are not re-fetched.
- **Sticky Commit Boundary & Sticky File Headers** — each commit's files are wrapped in a commit section whose full-width header (commit index `Commit 2 of 3`, short SHA, commit title/message, author, and `+add / -del` stats) sticks at `top: 0` while scrolling through that commit's files until pushed away by the next commit. Clicking the sticky commit bar toggles an expanded commit description panel displaying the full untruncated commit title and multi-line commit body (`%b`), immediately recalculating `--cr-commit-sticky-h` so the sticky file header stays flush beneath it. Directly beneath it, each file's header bar (`.cr-file-head`, displaying the filename, Copy file path button, optional `TEST` badge, `+X/-Y` stats, coverage/thread pills, and `Seen` toggle) sticks flush at `top: var(--cr-commit-sticky-h)` — measured dynamically per commit section via `ResizeObserver` so wrapped commit messages or expanded commit descriptions never cause overlap or gaps — and is pushed out smoothly by the next file's header. In **Squashed** mode (no sticky commit bar), each file header sticks cleanly at `top: 0` of the diff scroll container. Both sticky headers work identically across Unified and Side-by-side layouts, Test File Placement modes, and file-level DOM virtualization, and file-jump offsets (`n`/`p`, checkpoint restore, `scroll-margin-top`) account for the active sticky commit height. Non-test production files render cleanly without a `PROD` badge (only test files show the `TEST` pill alongside the test separator bar).
- **Navigation & Ergonomics:**
  - Smooth native mouse wheel & laptop touchscreen scrolling (`touch-action: pan-y`, inertial scroll).
  - **Prev / Next Commit Jump & Jump to Checkpoint Controls:** Compact `↑ Prev` / `Commit X / N` / `Next ↓` buttons in the CR Viewer toolbar (visible in Commit-by-commit mode, updating live on scroll) plus `]` / `[` shortcuts to jump straight to the next or previous commit section, alongside a compact `↺ Checkpoint` button (and customizable `'` shortcut) that snaps back to the last saved diff checkpoint's exact file & reading row even after scrolling up to the MR description or jumping to another commit.
  - **60fps Key-Held Smooth Scrolling:** Holding `ArrowDown`/`ArrowUp` or `j`/`k` drives a continuous `requestAnimationFrame` delta-time scroll engine (cancelling native OS key-repeat stagger, stopping cleanly on `keyup`/`blur`/`visibilitychange`).
  - **Customizable Keyboard Shortcuts (Settings → Keyboard Shortcuts):** All CR Viewer shortcuts are customizable per browser via an interactive key-capture recorder (with conflict warnings, per-action clear/default, and Reset to defaults) and automatically power the dynamic `?` help overlay:
    - `j` / `ArrowDown` and `k` / `ArrowUp`: 60fps key-held smooth scroll down / up.
    - `Ctrl+d` / `Ctrl+u`: half-page down / up.
    - `n` / `p`: jump to next / previous file.
    - `]` / `[`: jump to next / previous commit.
    - `'`: jump to last saved checkpoint.
    - `s`: toggle Unified / Side-by-side diff layout.
    - `c`: toggle Commit-by-commit / Squashed diff stream.
    - `v`: toggle "Seen" checkmark on the current file.
    - `Escape` / `b`: close help / back to board.
    - `?`: toggle dynamic keyboard shortcut cheat-sheet.
  - **Expand / Uncollapse Hidden Context Lines:** Crisp Darcula expand controls above the first hunk, between hunks (single `Expand all` for gaps ≤ 25 lines, or `Expand 20 up` · `Show all` · `Expand 20 down` for larger gaps), and below the last hunk, reading lines directly from the local bare Git mirror (`GET /api/mrs/{id}/file-lines`) with syntax highlighting, Cobertura coverage bars, virtualization persistence, and upward scroll preservation.
  - Comfortable tap targets (`≥36–40px`) for file-seen checkboxes, comment buttons, and action bars on laptop touchscreens.

### 6.3 Inline GitLab Discussions & Review Actions
- Fetch **all paginated pages** of MR discussions via GitLab API (`per_page=100` + `Link` pagination), preserving all non-system replies, resolved threads, general MR discussions, and `original_position` fallbacks for outdated diff threads.
- **Zero-drop 3-tier discussion placement (for returned & rebased MRs):**
  1. **Inline on diff line:** Anchored directly below its matching `new_line`/`old_line` inside the file hunk (matching across commits even after newer pushes advance `head_sha`), showing full chronological replies.
  2. **File-level fallback (`Outdated / unanchored discussions on this file`):** Discussions referencing a file in the MR diff whose line/hunk no longer appears render clearly badged (`Outdated · line N`) at the top of that file's card with all replies and full Resolve/Reply/Edit/Delete controls.
  3. **MR-level `MR Discussions (N)` panel:** General MR discussions and outdated discussions on files removed from the diff render in a collapsible section right below MR Description so 0 human discussions are ever hidden.
- **Interactive capabilities (using user's personal GitLab PAT):**
  - Click `+` gutter button on any diff line to compose and submit a new inline discussion (`POST /projects/:id/merge_requests/:iid/discussions`).
  - Reply to an existing thread (`POST .../discussions/:discussion_id/notes`).
  - Edit or delete notes authored by the current reviewer (`PUT` / `DELETE /api/mrs/{id}/discussions/{discussionId}/notes/{noteId}` → GitLab `.../discussions/:discussion_id/notes/:note_id`) with inline Darcula editor (`Ctrl+Enter` save / `Escape` cancel), compact inline delete confirmation (`Confirm` / `Cancel`, removing the thread cleanly if its last note is deleted), and automatic updates across virtualization and review modals.
  - Resolve / unresolve thread (`PUT .../discussions/:discussion_id`). Already-resolved threads start collapsed as a slim single-line summary bar (chevron, `Resolved` pill, author, note count, truncated 1-line preview, `Unresolve` button) across inline, file-level, MR-level, and review-modal views; clicking **Resolve** immediately collapses the thread, clicking **Unresolve** expands it, and clicking the summary bar peeks at all replies without changing resolved state.
  - Top-level **Approve** (`POST .../approve`) and **Request changes** (`PUT .../merge_requests/:iid` / GitLab reviewer state + optional summary note), whose confirmation dialog includes a scrollable **"Your discussions on this MR (N)"** panel showing every thread involving the reviewer with **all chronological replies**, per-thread **Resolve / Unresolve**, per-note **Delete** on own notes (with inline confirmation), header **Resolve all** (deduplicated by discussion ID) and **Delete all** (with inline confirmation) synced live with the underlying CR Viewer diff, and `#note_<id>` GitLab links.
  - Backend proxies these requests to GitLab using the request's `X-GitLab-Token` header and never persists the PAT.

### 6.4 Line-Level Coverage Overlay (Cobertura XML)
- **Acquisition:** For the MR's latest pipeline (or pipeline matching `head_sha`), locate jobs producing Cobertura coverage report artifacts (`artifacts_file` / `cobertura` report) via GitLab API, download and parse Cobertura XML, and cache line coverage maps keyed by `(project_id, commit_sha)` in PostgreSQL (`commit_coverage`).
- **Rendering:** Display a thin coverage gutter bar on **production (non-test) files** for added/modified lines (green = covered with hit count on hover, red/amber = uncovered). Test files omit coverage bars to reduce noise.
- **Explicit Missing-Coverage Warning (Mandatory):** Coverage failures must **never be hidden silently**. Whenever coverage cannot be acquired, render a clear, non-blocking warning banner at the top of the CR Viewer explaining the exact reason:
  - *"Coverage unavailable: latest pipeline is still running."*
  - *"Coverage unavailable: no Cobertura XML artifact found in latest pipeline."*
  - *"Coverage unavailable: failed to download or parse coverage report (HTTP 502 / XML error)."*

### 6.5 Sublime-Style Minimap & Background Lazy Cache
- **Progressive Diff Streaming:** Large MRs stream commit/file diff blocks progressively (initial viewport commits first, remaining commits queued in the background) into a client-side cache (in-memory + IndexedDB keyed by `mr_id + head_sha`), displaying a subtle loading percentage (`64% cached` → `100%`).
- **Sublime-Style Minimap:**
  - Renders a scaled miniature overview of the entire vertical diff stream (showing added green lines, removed red lines, prominent visual commit separation gaps + divider bars in Commit-by-commit mode, test separators, inline discussion markers, and pending/unloaded block stripes) using an accurate piecewise-linear mapping so viewport lens sync and click/drag scrubbing stay exact.
  - **Commit Hover Popup:** Hovering over a commit separator or commit section in the minimap displays a non-blocking floating popup (`pointer-events: none`, positioned to the left of a Right minimap or right of a Left minimap and clamped within the viewport) with the commit short SHA, author, timestamp, file count, full untruncated title, and full multi-line commit description.
  - **Remains available and interactive after 100% load:** Clicking or dragging the highlighted viewport lens smoothly scrubs through the entire CR stream (supports mouse and touch via Pointer Events).
  - **User setting:** Configurable in Settings as **Left**, **Right** (default), or **Hidden**, persisted in `localStorage`.

### 6.6 Continuous Review Checkpoints & Automatic File "Seen" Saving
- **Continuous Position Saving:** Debounced (~250ms) and `beforeunload` checkpoint writes track `{mr_id, head_sha, active_commit_sha, active_file_path, scroll_ratio, seen_files: { [path]: blob_sha }}` as the reviewer reads, switches MRs, or reloads the page.
- **Per-File "Seen" Checkmarks & Automatic Saving:**
  - Every change to a file's `Seen` state saves **immediately and automatically** (no manual save button) with a subtle live `Saved` flash in the checkpoint indicator, persisting across MR switches and full page reloads.
  - **Auto-mark on scroll-through:** As the reviewer scrolls cleanly past a file in the CR Viewer, that file is automatically marked `Seen` and persisted without collapsing it mid-scroll (preventing viewport jump). If the reviewer explicitly unchecks a file's `Seen` box, the viewer respects that manual uncheck and will not auto-recheck it during the session.
  - **No collapse or dimming on Seen:** Marking a file `Seen` (either manually or via scroll-through) keeps the file fully expanded at full opacity/brightness — the green `Seen ✓` indicator in the top right of the file header is the sole visual indicator.
- **New-Commit Diff Invalidation:** When a newer `head_sha` arrives on an MR with an existing checkpoint, the backend computes `git diff --name-only <checkpoint.head_sha>..<new_head_sha>` from the local mirror and **automatically unchecks only files modified since the last seen SHA**, keeping all unchanged files checked as "Seen".
- **Persistence & Explicit Fallback Rule:**
  - **Primary:** Always attempt to save to PostgreSQL (`review_checkpoints`, keyed by `(gitlab_user_id, mr_id)` resolved from the user's personal PAT).
  - **Fallback:** If the user has not configured a personal PAT, or if the server save fails (offline/5xx), fall back to `localStorage` AND **explicitly notify the user** via a clear banner/toast (*"Review checkpoint saved locally in browser storage — server sync unavailable / no personal PAT configured"*). Never fall back silently.

### 6.7 Toggl Time Tracking & Entry Templates
- **Configuration (in Settings → Toggl & Templates):**
  - Browser-local Toggl API token (sent per-submit to backend proxy `/api/toggl/time-entries` to avoid browser CORS; never stored on server).
  - Default Workspace ID, default Project, default Tags.
  - **User-defined entry templates** (stored in `localStorage` or user settings), supporting placeholders `{jira}`, `{mr_iid}`, `{mr_title}`, `{project}`, `{extra}`:
    - Example Template 1: **`CR — Issue ID only`** → Project: `cr`, Description: `{jira}`, Tags: `["code-review"]`.
    - Example Template 2: **`Feature — Detailed`** → Project: `feature`, Description: `{jira} {mr_title} — {extra}`, Tags: `["feature", "review"]`.
    - Users can create, edit, reorder (via drag-grip handle with insertion indicator or Move Up / Move Down buttons, matching the Columns picker UX), and delete templates; the custom order persists in `localStorage`, mirrors identically in the CR Viewer Toggl log modal picker, and uses the first template as the default pre-selected template.
- **Automatic Timer Lifecycle:**
  - Opening an MR in the CR Viewer **auto-starts** a round timer for that MR (shown in a compact sticky timer bar with live `MM:SS`, **Pause/Resume**, **Finish & log**, and **Discard** buttons).
  - **Auto-pause / Auto-resume:** Navigating back to the dashboard or switching to another MR **automatically pauses** MR A's timer (preserving accumulated seconds for MR A in the current review round) and starts/resumes MR B's timer. Returning to MR A **automatically resumes** MR A's timer right where it left off.
- **Rounding & Editable Pre-Filled Log Dialog:**
  - Triggered when clicking **Approve**, **Request changes**, or **Finish & log**.
  - Duration formula per review round:
    $$\text{logged\_minutes} = \max\!\big(15,\; \lceil \text{total\_elapsed\_seconds} / 60 \rceil\big)$$
  - Displays the raw elapsed time alongside the rounded billable duration (`e.g., 07:42 elapsed → 15 min minimum`), template selector dropdown, editable Project, Description, Tags, and Duration fields, plus **"Log to Toggl"** and **"Skip logging"** actions. On submit, resets the round accumulator for that MR.

---

## 7. Phase 5 — Infrastructure, PostgreSQL, CI & README

### 7.1 PostgreSQL Migration (Starting Fresh)
- **Decision:** Replace SQLite completely with **PostgreSQL 17** (`postgres:17-alpine`) as the default and only production database. Starting fresh — no SQLite data import migration is required.
- **Backend changes:**
  - Install `pdo_pgsql` (and `libpq-dev` at build / `libpq` at runtime) in `Dockerfile`.
  - Replace `DATABASE_PATH` with standard `DATABASE_URL` (e.g., `postgresql://cr:cr@postgres:5432/cr_dashboard?serverVersion=17&charset=utf8`) in `config/packages/doctrine.yaml`, `docker/entrypoint.sh`, and `.env`.
  - Remove SQLite-specific helpers (`src/Shared/Infrastructure/Persistence/SqliteDateTime.php`, `SqliteRows.php`, SQLite WAL/PRAGMA setup in `ConnectionFactory.php`) and replace with clean PostgreSQL-native DBAL types (`TIMESTAMPTZ`, `JSONB`, `BOOLEAN`, `BIGINT`).
  - Consolidate Doctrine migrations into a clean PostgreSQL baseline migration covering core sync tables plus v2 tables (`app_settings`, `scheduled_jobs`, `column_requests`, `review_checkpoints`, `standup_clears`, `commit_coverage`, `active_watchers`).
  - **PostgreSQL-native analytics (`percentile_cont` / CTEs / Views):** `LeaderboardCalculator::computeFromDatabase()` and `MetricCalculator::allFromDatabase()` compute 30-day mean, exact median (`percentile_cont(0.5) WITHIN GROUP (ORDER BY ...)`), counts with `FILTER (WHERE ...)`, `DISTINCT ON`, `RANK() OVER (...)` competition rankings, rolling bucket series (`jsonb_to_recordset`), and `?exclude_users` filtering directly inside PostgreSQL (using read-only views `v_mr_current_sizes` and `v_mr_first_reviewer_activity`) instead of hydrating large tables into PHP memory.
  - **Atomic `FOR UPDATE SKIP LOCKED` 4-tier priority queue:** `RefreshQueueStore::claimNextJob()` runs inside a PostgreSQL transaction using SQL CTEs (mirroring watcher-aware 4-tier priority + Kanban left-to-right rules) and `SELECT ... FOR UPDATE OF rq SKIP LOCKED LIMIT 1` + `UPDATE refresh_queue SET state = 'fetching', fetching_started_at = :now ... RETURNING`, with automatic stale-lock recovery (`fetching_started_at` older than 300s).
  - **Instant `LISTEN / NOTIFY` wakeups:** Migration `Version20261222000003` installs PostgreSQL triggers that emit `NOTIFY cr_refresh_queue` (on `refresh_queue` insert/reset, `sync_state.refresh_requested = '1'`, and `active_watchers` updates while queued) and `NOTIFY cr_cron_schedules` (on `cron_schedules` insert/update/delete). `PostgresNotificationListener` (dedicated PHP 8.5 `Pdo\Pgsql::getNotify()` connection with automatic reconnect) wakes `app:refresh-worker` and `app:scheduler` in near-0ms while retaining 10s/15s safety fallback timeouts.
  - Add `postgres` service with named volume `cr-dashboard-pgdata` and `pg_isready` healthcheck to `docker-compose.yml` and `docker-compose.dev.yml`.

### 7.2 Reverse-Proxy & Personal/Company Reference Cleanup
Audit and remove all private deployment artifacts so the repository is cleanly self-hostable by anyone:

| File | Previous Reference Cleaned Up | Target v2 State |
|------|-------------------------------|-----------------|
| `docker-compose.yml` | Commented-out `ports: "8080:80"` (assumed private compose override + reverse proxy) | Uncommented `ports: ["8080:80"]`, includes `postgres` service + `repos` volume, clean service names (`cr-dashboard`, `postgres`). |
| `docker-compose.dev.yml` | Comments referencing private hostnames, internal container names, compose overrides, and external reverse proxy | Generic local dev compose binding source + `postgres` service on `8080:80`. |
| `Makefile` | Hardcoded compose override file in `DOCKER_COMPOSE` / `DOCKER_COMPOSE_PROD` | Standard `docker compose -f docker-compose.dev.yml` and `docker compose` without requiring an override file. |
| `public/app.js` | Comment referencing a private hostname | Generic wording (`a returning visitor`). |
| `SPEC.md` | Reference to an internal container name | Updated to generic `cr-dashboard`. |

### 7.3 GitHub Actions CI & Container Publishing
- Add `.github/workflows/docker.yml` replacing/complementing `.gitlab-ci.yml`:
  1. **Test job** (with PostgreSQL 17 service container):
     - Backend: `composer install`, `vendor/bin/phpunit`, `vendor/bin/phpstan analyse --memory-limit=1G`, `vendor/bin/phpcs`.
     - Frontend: `npm ci`, `npm run test:frontend`, `npm run test:smoke` (Playwright).
  2. **Build & Publish job** (runs on `push` to `main` and `v*` tags after `test` passes):
     - Logs in to `ghcr.io` using `GITHUB_TOKEN` (`packages: write`).
     - Builds with `docker/build-push-action` and tags `ghcr.io/<owner>/<repo>:latest`, `:<sha>`, and semver tags on releases.

### 7.4 README.md & Reproducible Playwright Screenshot
- Add a comprehensive root `README.md` covering:
  - What `cr-dashboard` does, key v2 features, and embedded screenshot (`docs/screenshot.png`).
  - 3-command Docker Compose quickstart (`cp .env.example .env.local`, `docker compose up -d`, open `http://localhost:8080` to complete the Setup Wizard).
  - Configuration reference (env vars & dual-token model), local development (`make check`), and architecture overview.
- **Reproducible screenshot generation:** Add `npm run screenshot` (Playwright script against the deterministic fixture server at 1440×900 / 1920×1080) that captures `docs/screenshot.png` cleanly so documentation stays visually up to date without manual screenshots.

---

## 8. Non-Functional Requirements & Guardrails

- **Security:**
  - Never expose `GITLAB_TOKEN` (shared sync token) to the browser or write it into `.git/config`.
  - Never persist personal GitLab PATs or Toggl API tokens in shared server tables or application logs.
  - Render all untrusted GitLab text (MR titles, author names, diffs, commit messages) via `textContent`; sanitize rendered Markdown strictly as in `public/markdown.js`.
- **Rate Limiting:** All GitLab background read traffic funnels through `app:refresh-worker` / `app:sync` obeying `GITLAB_RPS`. Local Git mirrors eliminate API calls for viewing diffs.
- **Transparency over Silence:** Both missing coverage (§6.4) and checkpoint `localStorage` fallback (§6.6), as well as VPN-down cron failures (§4.3) and unreachable GitLab (§4.6), must surface explicit, actionable user notifications.
- **Live Integration Hardening (Post-Phase 5):**
  - **Git Mirror HTTPS Auth:** Uses GitLab's required HTTP Basic `oauth2:<token>` via `-c http.extraHeader=Authorization: Basic <base64>` from live `RuntimeConfig` with optional ephemeral caller PAT (`X-GitLab-Token`) fallback and strict raw + base64 redaction in errors.
  - **Cobertura Report Download:** Downloads GitLab `file_type: "cobertura"` report artifacts via `GET /api/v4/projects/{id}/jobs/{job_id}/artifacts?file_type=cobertura` (with gzip auto-decompression and archive-path fallback).
  - **Toggl Track v9 Discovery:** `GET /api/toggl/metadata` (`/api/toggl/me`) proxies `/api/v9/me?with_related_data=true` using `X-Toggl-Token` so users select real numeric workspaces and projects by name in Settings and the Toggl Log Modal, surfacing sanitized upstream errors clearly.
  - **Live SSE Catch-Up:** `RefreshWorker`, `CronScheduler`, and `SyncCommand` publish `sync_complete` on the `data` Mercure topic (and `RefreshWorker` updates `last_sync` on incremental as well as full cycles and emits `changed` on closed transitions); the frontend reconciles Table rows in place without losing scroll position, keeps `chartData.mrs` / Kanban / Leaderboard synchronized, and catches up automatically on SSE reconnect.
  - **Hidden Users (`Users & Filters`):** Per-browser `localStorage` preference (`cr-dashboard-hidden-users-v2`) with compact single-line 2-column checkbox grid, search, and Reset in Settings; passes `?exclude_users=...` to `/api/data`, `/api/mr/{id}`, `/api/kanban`, and `/api/leaderboard` so hidden users are excluded from open MRs, stacked graphs, 30-day re-ranked leaderboards, and the top-right user selector while `all_users` / `GET /api/users` remains available to unhide them.
  - **Compact Kanban Cards & Refresh Border:** Compact cards (~86px avg) with CI status pills (`CI: pass`, `CI: fail`, `CI: running` with `@property` rotating conic-gradient border, `CI: pending`, `CI: skipped/canceled`), right-aligned author avatar, card-level Approve/Reject buttons removed (actions live in CR Viewer), and live rotating border (`refresh-fetching`) matching the table row SSE refresh condition.
  - **CR Viewer Manifest-First Lazy Diffs & DOM Virtualization:** `GET /api/mrs/{id}/diff?manifest=1&initial_limit=4` returns a lightweight commit/file manifest (via `git diff-tree --numstat -z` + `--raw`) plus full hunks for only the first 4 files; remaining files lazy-load in targeted batches (`?files[]=...&commit_sha=...`) with strict priority for visible/jumped-to/checkpoint files before gentle background caching. `public/cr-viewer.js` + `public/diff-virtualizer.js` mount diff line DOM nodes only for a bounded overscan window (`<= 10` files + pinned open composers), dehydrating off-screen files into exact-height spacers with synchronous scroll-jump compensation and a zero-thrash manifest-driven minimap.
  - **CR Diff Top Bar Branch Flow & End-of-Diff Auto-Seen:** The CR Viewer top bar always displays `<clickable-copy source_branch> → <target_branch>` (including default branches like `master`/`main`, alongside clickable stacked-MR target links when targeting another MR), supports copying `source_branch` on click or via customizable shortcut `copyBranchName` (default `b`, conflict-free with `backToBoard` on `Escape`), renders a subtle `"End of diff"` footer with bottom breathing room, and automatically marks hydrated visible trailing files as Seen when scrolling down to the bottom of a scrollable diff while respecting manually unchecked files.
- **Quality Gate (Phases 2–5):** Every backend PR/commit must pass PHPUnit, PHPStan level 10, `phpcs` (PSR-12 + Slevomat), and Playwright frontend tests.
