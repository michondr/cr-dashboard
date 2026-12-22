// Smooth CR Viewer:
// - Commit-by-commit (default) | Squashed diff streaming with progressive block loading
//   into in-memory + IndexedDB cache (visualized live on the Sublime minimap toward 100%)
// - Unified | Side-by-side diff layout toggle (persisted in localStorage)
// - Production files first -> TESTS START dashed amber separator -> test files
// - Distinct commit boundary bars with blue gradient line
// - Cobertura line-level coverage gutter on production files + mandatory non-blocking
//   warning banner whenever coverage is unavailable
// - Inline GitLab discussions (GET/POST/reply/PATCH resolve) in Unified & Side-by-side
// - Continuous review checkpoints (GET/PUT /api/mrs/{id}/checkpoint) with immediate
//   Seen auto-save, scroll-through auto-mark (respecting manual unchecks), beforeunload
//   flush, selective invalidation on new commits, and explicit localStorage fallback banner
// - Sublime-style minimap (Left / Right / Hidden) that remains visible & interactive
//   (click & pointer-drag scrub) after 100% cache load
// - Vim navigation (j/k, Ctrl+d/u, n/p, s, c, ?, Esc) + smooth mouse/touch scroll
// - Toggl live timer bar (auto-start/pause/resume) + Approve / Request changes triggers

import { formatTimerClock, stripJiraPrefix } from './toggl.js';
import {
    loadViewerPrefs,
    saveViewerPrefs,
    buildSplitHunkPairs,
    isTestFilePath,
    orderCommitFiles,
} from './viewer-prefs.js';
import { triggerApiShot } from './activity.js';

const LOCAL_CHECKPOINT_KEY = 'cr-dashboard-checkpoints-v4';
const IDB_NAME = 'cr-dashboard-diff-cache-v1';
const IDB_STORE = 'diffs';
const CHUNK_LIMIT = 1; // Stream 1 commit / block per chunk so minimap preload progresses smoothly

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function loadLocalCheckpoints() {
    try {
        const raw = window.localStorage.getItem(LOCAL_CHECKPOINT_KEY);
        return raw ? JSON.parse(raw) : {};
    } catch {
        return {};
    }
}

function saveLocalCheckpoints(map) {
    try {
        window.localStorage.setItem(LOCAL_CHECKPOINT_KEY, JSON.stringify(map));
    } catch {
        // Ignore storage errors
    }
}

// Lightweight IndexedDB wrapper with graceful memory-only fallback
class DiffBlockCache {
    constructor() {
        this.memory = new Map();
        this.dbPromise = this.openDb();
    }

    openDb() {
        if (typeof window === 'undefined' || !window.indexedDB) {
            return Promise.resolve(null);
        }
        return new Promise((resolve) => {
            try {
                const req = window.indexedDB.open(IDB_NAME, 1);
                req.onupgradeneeded = () => {
                    const db = req.result;
                    if (!db.objectStoreNames.contains(IDB_STORE)) {
                        db.createObjectStore(IDB_STORE);
                    }
                };
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => resolve(null);
            } catch {
                resolve(null);
            }
        });
    }

    async get(key) {
        if (this.memory.has(key)) {
            return this.memory.get(key);
        }
        const db = await this.dbPromise;
        if (!db) return null;
        return new Promise((resolve) => {
            try {
                const tx = db.transaction(IDB_STORE, 'readonly');
                const req = tx.objectStore(IDB_STORE).get(key);
                req.onsuccess = () => {
                    const val = req.result || null;
                    if (val) this.memory.set(key, val);
                    resolve(val);
                };
                req.onerror = () => resolve(null);
            } catch {
                resolve(null);
            }
        });
    }

    async set(key, value) {
        this.memory.set(key, value);
        const db = await this.dbPromise;
        if (!db) return;
        return new Promise((resolve) => {
            try {
                const tx = db.transaction(IDB_STORE, 'readwrite');
                tx.objectStore(IDB_STORE).put(value, key);
                tx.oncomplete = () => resolve();
                tx.onerror = () => resolve();
            } catch {
                resolve();
            }
        });
    }
}

export class CrViewerController {
    constructor(deps) {
        // deps: { root, getPersonalPat, getActiveUser, togglTimer, onClose, onReviewAction, onToast, onVpnDown, onOpenSettings }
        this.deps = deps;
        this.root = deps.root;
        this.cache = new DiffBlockCache();
        this.mr = null;
        this.openToken = 0;

        this.prefs = loadViewerPrefs();
        this.diffMode = this.prefs.defaultDiffMode || 'commits';
        this.diffLayout = this.prefs.diffLayout || 'unified';

        this.diffState = null; // { head_sha, base_sha, target_branch, total_blocks, loaded_blocks, commits[], files[], loading, error }
        this.coverage = null; // { available, reason, files, pipeline_id }
        this.discussions = [];
        this.checkpoint = null; // { head_sha, last_commit_sha, last_file_path, scroll_offset, seen_files, updated_at }
        this.checkpointFallback = false;
        this.checkpointFallbackReason = '';

        this.localCheckpoints = loadLocalCheckpoints();
        this.manuallyUnchecked = new Set();
        this.lastScrollTop = 0;
        this.isRestoringScroll = false;
        this.lastSavedFlashTimer = null;
        this.scrollSaveTimer = null;
        this.activeFileIndex = 0;
        this.fileAnchors = [];
        this.openComposerKey = null;
        this.collapsedDiscussions = new Set();
        this.showVimHelp = false;

        this.boundKeydown = (e) => this.handleKeydown(e);
        window.addEventListener('keydown', this.boundKeydown);
        window.addEventListener('beforeunload', () => this.flushCheckpointBeacon());
    }

    isOpen() {
        return this.mr !== null;
    }

    refreshPrefs() {
        this.prefs = loadViewerPrefs();
        if (this.mr) {
            this.render();
        }
    }

    getSeenCountForMr(mrId) {
        const local = this.localCheckpoints[String(mrId)];
        if (!local || !local.seen_files) return 0;
        return Object.keys(local.seen_files).length;
    }

    async open(mr) {
        if (this.mr && this.mr.id !== mr.id) {
            await this.persistCheckpointImmediate();
        }

        const token = ++this.openToken;
        this.mr = mr;
        this.prefs = loadViewerPrefs();
        this.diffMode = this.prefs.defaultDiffMode || 'commits';
        this.diffLayout = this.prefs.diffLayout || 'unified';
        this.localCheckpoints = loadLocalCheckpoints();
        this.manuallyUnchecked = new Set();
        this.lastScrollTop = 0;
        this.openComposerKey = null;
        this.showVimHelp = false;
        this.collapsedDiscussions = new Set();

        this.diffState = {
            head_sha: mr.head_sha || '',
            base_sha: null,
            target_branch: mr.target_branch || 'master',
            total_blocks: Math.max(1, mr.commit_count || 1),
            loaded_blocks: 0,
            commits: [],
            files: [],
            loading: true,
            error: null,
        };
        this.coverage = null;
        this.discussions = [];
        this.checkpoint = this.getLocalCheckpoint(mr.id);
        this.checkpointFallback = false;
        this.checkpointFallbackReason = '';

        // Auto-start or auto-resume Toggl timer for this MR
        const timerInfo = this.deps.togglTimer.enterMr(mr.id);
        if (timerInfo.resumed) {
            this.deps.onToast(`Toggl timer auto-resumed for !${mr.iid} at ${formatTimerClock(timerInfo.elapsedSec)}`, 'info');
        }

        this.root.hidden = false;
        document.body.classList.add('cr-open');
        this.render();

        // Load checkpoint, coverage, discussions, and progressive diff blocks concurrently
        await Promise.all([
            this.loadCheckpointFromServer(mr, token),
            this.loadCoverage(mr, token),
            this.loadDiscussions(mr, token),
            this.loadDiffProgressive(mr, token),
        ]);

        if (token !== this.openToken || !this.mr) return;

        // Restore saved reading position smoothly without triggering auto-seen
        const scroller = this.root.querySelector('#cr-diff-scroll');
        const savedScroll = Number(this.checkpoint?.scroll_offset || 0);
        if (scroller && savedScroll > 0) {
            this.isRestoringScroll = true;
            requestAnimationFrame(() => {
                scroller.scrollTop = savedScroll;
                this.lastScrollTop = scroller.scrollTop;
                this.syncMinimapViewport();
                setTimeout(() => { this.isRestoringScroll = false; }, 160);
            });
        }
    }

    async close() {
        if (!this.mr) return;
        await this.persistCheckpointImmediate();
        this.openToken++;
        this.deps.togglTimer.leaveViewer();
        this.mr = null;
        this.root.hidden = true;
        document.body.classList.remove('cr-open');
        this.deps.onClose();
    }

    updateTimerDisplay() {
        if (!this.mr) return;
        const clock = this.root.querySelector('#cr-toggl-clock');
        const pauseBtn = this.root.querySelector('#cr-toggl-pause');
        const statusDot = this.root.querySelector('#cr-toggl-dot');
        if (!clock) return;
        const sec = this.deps.togglTimer.getElapsed(this.mr.id);
        const running = this.deps.togglTimer.isRunning(this.mr.id);
        clock.textContent = formatTimerClock(sec);
        if (pauseBtn) pauseBtn.textContent = running ? 'Pause' : 'Resume';
        if (statusDot) statusDot.classList.toggle('is-paused', !running);
    }

    // --- Backend Data Loading (Diff Blocks, Coverage, Discussions, Checkpoints) ---

    diffCacheKey(mrId, headSha, mode) {
        return `mr:${mrId}:${headSha || 'latest'}:${mode}`;
    }

    async loadDiffProgressive(mr, token) {
        const cacheKey = this.diffCacheKey(mr.id, mr.head_sha, this.diffMode);
        const cached = await this.cache.get(cacheKey);
        if (token !== this.openToken) return;

        if (cached && cached.complete) {
            this.diffState = {
                ...cached,
                loading: false,
                error: null,
            };
            this.renderDiffAreaOnly();
            this.updateCachePill();
            return;
        }

        const patterns = (this.prefs.testPatterns || []).join(',');
        let offset = 0;
        const commits = [];
        const files = [];
        let totalBlocks = 0;
        let headSha = mr.head_sha || '';
        let baseSha = null;
        let targetBranch = mr.target_branch || 'master';

        while (token === this.openToken) {
            const params = new URLSearchParams({
                mode: this.diffMode,
                offset: String(offset),
                limit: String(CHUNK_LIMIT),
            });
            if (patterns) params.set('test_patterns', patterns);

            let resp;
            let body;
            try {
                const pat = this.deps.getPersonalPat ? this.deps.getPersonalPat() : '';
                resp = await fetch(
                    `/api/mrs/${encodeURIComponent(String(mr.id))}/diff?${params.toString()}`,
                    pat ? { headers: { 'X-GitLab-Token': pat } } : undefined,
                );
                body = await resp.json().catch(() => ({}));
            } catch (err) {
                if (token !== this.openToken) return;
                this.diffState = {
                    ...this.diffState,
                    loading: false,
                    error: `Failed to fetch diff: ${err.message}`,
                };
                this.renderDiffAreaOnly();
                return;
            }

            if (token !== this.openToken) return;

            if (!resp.ok) {
                this.diffState = {
                    ...this.diffState,
                    loading: false,
                    error: body.error || `Unable to load diff (HTTP ${resp.status}).`,
                };
                this.renderDiffAreaOnly();
                return;
            }

            headSha = body.head_sha || headSha;
            baseSha = body.base_sha ?? baseSha;
            targetBranch = body.target_branch || targetBranch;
            totalBlocks = Math.max(0, Number(body.total_blocks) || 0);

            if (this.diffMode === 'commits') {
                for (const c of body.commits || []) {
                    commits.push(c);
                }
            } else {
                for (const f of body.files || []) {
                    files.push(f);
                }
            }

            const loadedCount = this.diffMode === 'commits' ? commits.length : files.length;
            const hasMore = Boolean(body.has_more) && loadedCount < totalBlocks;

            this.diffState = {
                head_sha: headSha,
                base_sha: baseSha,
                target_branch: targetBranch,
                total_blocks: Math.max(1, totalBlocks),
                loaded_blocks: totalBlocks === 0 ? 1 : loadedCount,
                commits: [...commits],
                files: [...files],
                loading: hasMore,
                error: null,
                complete: !hasMore,
            };

            // Preserve scroll while appending subsequent streamed blocks
            const prevScroll = this.root.querySelector('#cr-diff-scroll')?.scrollTop || 0;
            this.renderDiffAreaOnly();
            const scrollerAfter = this.root.querySelector('#cr-diff-scroll');
            if (scrollerAfter && offset > 0) {
                scrollerAfter.scrollTop = prevScroll;
            }
            this.updateCachePill();
            this.drawMinimap();
            this.syncMinimapViewport();

            if (!hasMore) {
                await this.cache.set(cacheKey, this.diffState);
                break;
            }
            offset = loadedCount;
        }
    }

    async loadCoverage(mr, token) {
        try {
            triggerApiShot('gitlab');
            const resp = await fetch(`/api/mrs/${encodeURIComponent(String(mr.id))}/coverage`);
            const body = await resp.json().catch(() => null);
            if (token !== this.openToken) return;

            if (!resp.ok || !body) {
                this.coverage = {
                    available: false,
                    reason: `Coverage endpoint returned HTTP ${resp.status}.`,
                    files: {},
                };
            } else {
                this.coverage = {
                    available: Boolean(body.available),
                    reason: body.reason || null,
                    pipeline_id: body.pipeline_id ?? null,
                    files: body.files || {},
                };
                if (body.vpn_down && this.deps.onVpnDown) {
                    this.deps.onVpnDown(body.reason || 'GitLab unreachable while fetching coverage.');
                }
            }
        } catch (err) {
            if (token !== this.openToken) return;
            this.coverage = {
                available: false,
                reason: `Failed to fetch line coverage: ${err.message}`,
                files: {},
            };
        }
        this.renderBannersOnly();
        this.renderDiffAreaOnly();
    }

    async loadDiscussions(mr, token) {
        const headers = {};
        const pat = this.deps.getPersonalPat();
        if (pat) headers['X-GitLab-Token'] = pat;

        try {
            triggerApiShot('gitlab');
            const resp = await fetch(`/api/mrs/${encodeURIComponent(String(mr.id))}/discussions`, { headers });
            const body = await resp.json().catch(() => null);
            if (token !== this.openToken) return;
            if (resp.ok && body && Array.isArray(body.discussions)) {
                this.discussions = body.discussions;
                this.renderDiffAreaOnly();
            } else if (body && body.vpn_down && this.deps.onVpnDown) {
                this.deps.onVpnDown(body.error || 'GitLab unreachable while loading discussions.');
            }
        } catch {
            // Leave discussions empty if offline
        }
    }

    getLocalCheckpoint(mrId) {
        const existing = this.localCheckpoints[String(mrId)];
        if (existing && typeof existing === 'object') {
            return {
                head_sha: existing.head_sha || '',
                last_commit_sha: existing.last_commit_sha || null,
                last_file_path: existing.last_file_path || null,
                scroll_offset: Number(existing.scroll_offset) || 0,
                seen_files: { ...(existing.seen_files || {}) },
                updated_at: existing.updated_at || null,
            };
        }
        return {
            head_sha: this.mr?.head_sha || '',
            last_commit_sha: null,
            last_file_path: null,
            scroll_offset: 0,
            seen_files: {},
            updated_at: null,
        };
    }

    saveLocalCheckpoint(mrId, cp) {
        this.localCheckpoints[String(mrId)] = {
            ...cp,
            updated_at: new Date().toISOString(),
        };
        saveLocalCheckpoints(this.localCheckpoints);
    }

    async loadCheckpointFromServer(mr, token) {
        const pat = this.deps.getPersonalPat();
        if (!pat) {
            if (token !== this.openToken) return;
            this.checkpointFallback = true;
            this.checkpointFallbackReason = 'No personal GitLab PAT configured in Settings — review checkpoints are stored in browser localStorage.';
            this.checkpoint = this.getLocalCheckpoint(mr.id);
            this.renderBannersOnly();
            this.updateCheckpointStatusBadge(false);
            this.renderDiffAreaOnly();
            return;
        }

        const headers = { 'X-GitLab-Token': pat };

        try {
            const resp = await fetch(`/api/mrs/${encodeURIComponent(String(mr.id))}/checkpoint`, { headers });
            const body = await resp.json().catch(() => null);
            if (token !== this.openToken) return;

            if (resp.ok && body && body.ok && body.checkpoint) {
                this.checkpointFallback = false;
                this.checkpointFallbackReason = '';
                const serverCp = body.checkpoint;
                const localCp = this.getLocalCheckpoint(mr.id);
                // Prefer server checkpoint when it exists, merging cleanly
                if (body.exists) {
                    this.checkpoint = {
                        head_sha: serverCp.head_sha || mr.head_sha || '',
                        last_commit_sha: serverCp.last_commit_sha || null,
                        last_file_path: serverCp.last_file_path || null,
                        scroll_offset: Number(serverCp.scroll_offset) || 0,
                        seen_files: { ...(serverCp.seen_files || {}) },
                        updated_at: serverCp.updated_at || null,
                    };
                    this.saveLocalCheckpoint(mr.id, this.checkpoint);
                    if (Array.isArray(serverCp.invalidated_files) && serverCp.invalidated_files.length > 0) {
                        this.deps.onToast(
                            `New commits modified ${serverCp.invalidated_files.length} file(s) — unchecked only changed files.`,
                            'info',
                        );
                    }
                } else {
                    this.checkpoint = localCp;
                }
            } else {
                this.checkpointFallback = true;
                this.checkpointFallbackReason = (body && body.error)
                    || (pat ? `Server checkpoint unavailable (HTTP ${resp.status}).` : 'No personal GitLab PAT configured in Settings.');
                this.checkpoint = this.getLocalCheckpoint(mr.id);
            }
        } catch {
            if (token !== this.openToken) return;
            this.checkpointFallback = true;
            this.checkpointFallbackReason = 'Server checkpoint unreachable — stored locally in browser localStorage.';
            this.checkpoint = this.getLocalCheckpoint(mr.id);
        }

        this.renderBannersOnly();
        this.updateCheckpointStatusBadge(false);
        this.renderDiffAreaOnly();
    }

    async persistCheckpointImmediate({ flashSaved = false } = {}) {
        if (!this.mr || !this.checkpoint) return;
        const scroller = this.root.querySelector('#cr-diff-scroll');
        const activeAnchor = this.fileAnchors[this.activeFileIndex] || null;
        const payload = {
            head_sha: this.diffState?.head_sha || this.mr.head_sha || '',
            last_commit_sha: activeAnchor?.commitSha || this.checkpoint.last_commit_sha || null,
            last_file_path: activeAnchor?.path || this.checkpoint.last_file_path || null,
            scroll_offset: scroller ? Math.round(scroller.scrollTop) : (this.checkpoint.scroll_offset || 0),
            seen_files: { ...(this.checkpoint.seen_files || {}) },
        };
        this.checkpoint = { ...this.checkpoint, ...payload };
        this.saveLocalCheckpoint(this.mr.id, this.checkpoint);

        const pat = this.deps.getPersonalPat();
        if (!pat) {
            this.checkpointFallback = true;
            this.checkpointFallbackReason = 'No personal GitLab PAT configured in Settings — review checkpoints are stored in browser localStorage.';
            this.renderBannersOnly();
            this.updateCheckpointStatusBadge(flashSaved);
            return;
        }

        const headers = {
            'Content-Type': 'application/json',
            'X-GitLab-Token': pat,
        };

        try {
            const resp = await fetch(`/api/mrs/${encodeURIComponent(String(this.mr.id))}/checkpoint`, {
                method: 'PUT',
                headers,
                body: JSON.stringify(payload),
            });
            const body = await resp.json().catch(() => null);
            if (resp.ok && body && body.ok) {
                this.checkpointFallback = false;
                this.checkpointFallbackReason = '';
            } else {
                this.checkpointFallback = true;
                this.checkpointFallbackReason = (body && body.error)
                    || (pat ? `Server checkpoint save failed (HTTP ${resp.status}).` : 'No personal GitLab PAT configured in Settings.');
            }
        } catch {
            this.checkpointFallback = true;
            this.checkpointFallbackReason = 'Server unreachable — review checkpoint stored in browser localStorage.';
        }

        this.renderBannersOnly();
        this.updateCheckpointStatusBadge(flashSaved);
    }

    flushCheckpointBeacon() {
        if (!this.mr || !this.checkpoint) return;
        const scroller = this.root.querySelector('#cr-diff-scroll');
        const activeAnchor = this.fileAnchors[this.activeFileIndex] || null;
        const payload = {
            head_sha: this.diffState?.head_sha || this.mr.head_sha || '',
            last_commit_sha: activeAnchor?.commitSha || this.checkpoint.last_commit_sha || null,
            last_file_path: activeAnchor?.path || this.checkpoint.last_file_path || null,
            scroll_offset: scroller ? Math.round(scroller.scrollTop) : (this.checkpoint.scroll_offset || 0),
            seen_files: { ...(this.checkpoint.seen_files || {}) },
        };
        this.checkpoint = { ...this.checkpoint, ...payload };
        this.saveLocalCheckpoint(this.mr.id, this.checkpoint);

        const pat = this.deps.getPersonalPat();
        if (pat && typeof fetch === 'function') {
            try {
                fetch(`/api/mrs/${encodeURIComponent(String(this.mr.id))}/checkpoint`, {
                    method: 'PUT',
                    headers: {
                        'Content-Type': 'application/json',
                        'X-GitLab-Token': pat,
                    },
                    body: JSON.stringify(payload),
                    keepalive: true,
                });
            } catch {
                // Local checkpoint already flushed
            }
        }
    }

    // --- Rendering ---

    uniqueFilePaths() {
        const set = new Set();
        if (this.diffState) {
            if (this.diffMode === 'commits') {
                for (const c of this.diffState.commits || []) {
                    for (const f of c.files || []) set.add(f.path);
                }
            } else {
                for (const f of this.diffState.files || []) set.add(f.path);
            }
        }
        return [...set];
    }

    updateCheckpointStatusBadge(flashSaved = false) {
        const badge = this.root.querySelector('#cr-cp-status');
        if (!badge || !this.mr) return;
        const seenCount = Object.keys(this.checkpoint?.seen_files || {}).length;
        const totalUnique = this.uniqueFilePaths().length;
        const suffix = flashSaved ? ' · Saved' : '';
        if (this.checkpointFallback) {
            badge.textContent = `Saved to localStorage · ${seenCount}/${totalUnique} seen${suffix}`;
            badge.className = `cr-cp-pill is-warn ${flashSaved ? 'is-saved-flash' : ''}`;
        } else {
            badge.textContent = `Checkpoint synced · ${seenCount}/${totalUnique} seen${suffix}`;
            badge.className = `cr-cp-pill is-ok ${flashSaved ? 'is-saved-flash' : ''}`;
        }
        if (flashSaved) {
            clearTimeout(this.lastSavedFlashTimer);
            this.lastSavedFlashTimer = setTimeout(() => this.updateCheckpointStatusBadge(false), 1800);
        }
    }

    updateCachePill() {
        const label = this.root.querySelector('#cr-cache-status');
        if (!label || !this.diffState) return;
        const total = Math.max(1, this.diffState.total_blocks || 1);
        const loaded = Math.min(total, this.diffState.loaded_blocks || 0);
        const pct = this.diffState.loading ? Math.min(99, Math.round((loaded / total) * 100)) : 100;
        label.textContent = pct >= 100 ? '100% cached' : `Caching diffs ${pct}%`;
        label.classList.toggle('is-complete', pct >= 100);
    }

    render() {
        const mr = this.mr;
        if (!mr) return;
        const minimapPos = this.prefs.minimapPosition || 'right';
        const authorName = (mr.author && mr.author.name) || 'Author';
        const projectName = (mr.project && (mr.project.name || mr.project.path_with_namespace)) || '';
        const cleanTitle = stripJiraPrefix(mr.title, mr.jira_ticket);

        this.root.textContent = '';

        // 1. Sticky CR Viewer Header
        const header = el('header', 'cr-header');
        const left = el('div', 'cr-header-left');

        const backBtn = el('button', 'btn btn-secondary cr-back-btn');
        backBtn.id = 'btn-cr-back';
        backBtn.type = 'button';
        backBtn.innerHTML = `<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3L5 8l5 5"/></svg><span>Back to board</span>`;
        backBtn.addEventListener('click', () => this.close());

        const meta = el('div', 'cr-title-group');
        const topLine = el('div', 'cr-title-line');
        if (projectName) {
            const projBadge = el('span', 'proj-chip', projectName.slice(0, 2).toUpperCase());
            projBadge.title = mr.project?.path_with_namespace || projectName;
            topLine.appendChild(projBadge);
        }
        if (mr.jira_ticket) {
            topLine.appendChild(el('span', 'mono-key', mr.jira_ticket));
        }
        topLine.appendChild(el('h2', 'cr-title', cleanTitle));
        topLine.appendChild(el('span', 'cr-iid', `!${mr.iid}`));
        if (mr.web_url) {
            const ext = el('a', 'btn btn-ghost btn-xs cr-gitlab-link', 'GitLab ↗');
            ext.href = mr.web_url;
            ext.target = '_blank';
            ext.rel = 'noopener noreferrer';
            topLine.appendChild(ext);
        }

        const subLine = el('div', 'cr-sub-line');
        const cpPill = el('span', 'cr-cp-pill', '');
        cpPill.id = 'cr-cp-status';
        subLine.append(
            el('span', '', authorName),
            el('span', 'sep-dot', '·'),
            el('span', 'mono-sm', `${mr.commit_count ?? 0} commits`),
            el('span', 'sep-dot', '·'),
            el('span', 'changes-add mono-sm', `+${mr.additions ?? 0}`),
            el('span', 'changes-del mono-sm', `-${mr.deletions ?? 0}`),
            el('span', 'sep-dot', '·'),
            cpPill,
        );
        meta.append(topLine, subLine);
        left.append(backBtn, meta);

        // Right header controls: Commit-by-commit|Squashed, Unified|Side-by-side, Request changes, Approve
        const right = el('div', 'cr-header-right');

        const modeGroup = el('div', 'seg-control');
        modeGroup.id = 'cr-diff-mode-switch';
        modeGroup.setAttribute('aria-label', 'Diff stream mode');
        const btnCommits = el('button', `seg-option ${this.diffMode === 'commits' ? 'active' : ''}`, 'Commit-by-commit');
        const btnSquash = el('button', `seg-option ${this.diffMode === 'squashed' ? 'active' : ''}`, 'Squashed');
        btnCommits.type = 'button';
        btnSquash.type = 'button';
        btnCommits.dataset.mode = 'commits';
        btnSquash.dataset.mode = 'squashed';
        const switchMode = async (nextMode) => {
            if (this.diffMode === nextMode) return;
            this.diffMode = nextMode;
            this.prefs = saveViewerPrefs({ ...this.prefs, defaultDiffMode: nextMode });
            this.diffState = {
                ...this.diffState,
                loaded_blocks: 0,
                commits: [],
                files: [],
                loading: true,
                error: null,
            };
            this.render();
            await this.loadDiffProgressive(this.mr, this.openToken);
        };
        btnCommits.addEventListener('click', () => switchMode('commits'));
        btnSquash.addEventListener('click', () => switchMode('squashed'));
        modeGroup.append(btnCommits, btnSquash);

        const layoutGroup = el('div', 'seg-control');
        layoutGroup.id = 'cr-diff-layout-switch';
        layoutGroup.setAttribute('aria-label', 'Diff layout');
        const btnUnified = el('button', `seg-option ${this.diffLayout === 'unified' ? 'active' : ''}`, 'Unified');
        const btnSplit = el('button', `seg-option ${this.diffLayout === 'split' ? 'active' : ''}`, 'Side-by-side');
        btnUnified.type = 'button';
        btnSplit.type = 'button';
        btnUnified.dataset.layout = 'unified';
        btnSplit.dataset.layout = 'split';
        const setLayout = (nextLayout) => {
            if (this.diffLayout === nextLayout) return;
            const prevScroll = this.root.querySelector('#cr-diff-scroll')?.scrollTop || 0;
            this.diffLayout = nextLayout;
            this.prefs = saveViewerPrefs({ ...this.prefs, diffLayout: nextLayout });
            this.render();
            const scrollerAfter = this.root.querySelector('#cr-diff-scroll');
            if (scrollerAfter) {
                scrollerAfter.scrollTop = prevScroll;
                this.syncMinimapViewport();
            }
        };
        btnUnified.addEventListener('click', () => setLayout('unified'));
        btnSplit.addEventListener('click', () => setLayout('split'));
        layoutGroup.append(btnUnified, btnSplit);

        const reqChangesBtn = el('button', 'btn btn-danger-outline');
        reqChangesBtn.id = 'btn-cr-request-changes';
        reqChangesBtn.type = 'button';
        reqChangesBtn.textContent = 'Request changes';
        reqChangesBtn.addEventListener('click', () => this.deps.onReviewAction(this.mr, 'request_changes'));

        const approveBtn = el('button', 'btn btn-success');
        approveBtn.id = 'btn-cr-approve';
        approveBtn.type = 'button';
        approveBtn.textContent = 'Approve';
        approveBtn.addEventListener('click', () => this.deps.onReviewAction(this.mr, 'approve'));

        right.append(modeGroup, layoutGroup, reqChangesBtn, approveBtn);
        header.append(left, right);
        this.root.appendChild(header);

        // 2. Sticky Toggl Timer + CR Tools Subbar
        const subBar = el('div', 'cr-subbar');

        const togglBar = el('div', 'cr-toggl-bar');
        const dot = el('span', 'toggl-live-dot');
        dot.id = 'cr-toggl-dot';
        const clock = el('span', 'toggl-clock mono-sm', formatTimerClock(this.deps.togglTimer.getElapsed(mr.id)));
        clock.id = 'cr-toggl-clock';
        const pauseBtn = el('button', 'btn btn-ghost btn-xs', this.deps.togglTimer.isRunning(mr.id) ? 'Pause' : 'Resume');
        pauseBtn.id = 'cr-toggl-pause';
        pauseBtn.type = 'button';
        pauseBtn.addEventListener('click', () => this.deps.togglTimer.togglePause(mr.id));

        const finishBtn = el('button', 'btn btn-secondary btn-xs', 'Finish & log');
        finishBtn.id = 'cr-toggl-finish';
        finishBtn.type = 'button';
        finishBtn.addEventListener('click', () => this.deps.onReviewAction(this.mr, 'log_only'));

        const discardBtn = el('button', 'btn btn-ghost btn-xs', 'Discard');
        discardBtn.id = 'cr-toggl-discard';
        discardBtn.type = 'button';
        discardBtn.addEventListener('click', () => {
            this.deps.togglTimer.discard(mr.id);
            this.deps.onToast('Discarded current Toggl round timer', 'info');
        });

        togglBar.append(
            dot,
            el('span', 'toggl-label', 'Toggl'),
            clock,
            pauseBtn,
            finishBtn,
            discardBtn,
        );

        const crTools = el('div', 'cr-tools-bar');
        const cachePill = el('span', 'cr-cache-pill mono-sm', 'Caching diffs…');
        cachePill.id = 'cr-cache-status';

        const mapPosSel = document.createElement('select');
        mapPosSel.id = 'cr-minimap-select';
        mapPosSel.className = 'compact-select';
        mapPosSel.title = 'Sublime minimap position';
        [
            ['right', 'Minimap: Right'],
            ['left', 'Minimap: Left'],
            ['hidden', 'Minimap: Hidden'],
        ].forEach(([val, lbl]) => {
            const opt = document.createElement('option');
            opt.value = val;
            opt.textContent = lbl;
            opt.selected = minimapPos === val;
            mapPosSel.appendChild(opt);
        });
        mapPosSel.addEventListener('change', () => {
            this.prefs = saveViewerPrefs({ ...this.prefs, minimapPosition: mapPosSel.value });
            this.render();
        });

        const vimBtn = el('button', 'btn btn-ghost btn-xs mono-sm', '? Vim');
        vimBtn.id = 'btn-cr-vim-help';
        vimBtn.type = 'button';
        vimBtn.addEventListener('click', () => {
            this.showVimHelp = !this.showVimHelp;
            this.renderVimHelpOverlay();
        });

        crTools.append(cachePill, mapPosSel, vimBtn);
        subBar.append(togglBar, crTools);
        this.root.appendChild(subBar);

        // 3. Explicit Banners Container (Missing Coverage + localStorage Fallback)
        const banners = el('div', 'cr-banners');
        banners.id = 'cr-banners';
        this.root.appendChild(banners);
        this.renderBannersOnly();

        // 4. Main CR Body: Diff Stream + Optional Sublime Minimap (Left or Right)
        const body = el('div', `cr-body minimap-${minimapPos}`);
        const scroller = el('div', 'cr-diff-scroll');
        scroller.id = 'cr-diff-scroll';

        scroller.addEventListener('scroll', () => {
            this.syncMinimapViewport();
            this.updateActiveFileFromScroll();
            this.checkAutoSeenOnScroll(scroller);
            clearTimeout(this.scrollSaveTimer);
            this.scrollSaveTimer = setTimeout(() => this.persistCheckpointImmediate({ flashSaved: false }), 250);
        }, { passive: true });

        if (minimapPos !== 'hidden') {
            const minimapWrap = this.buildMinimapShell(minimapPos);
            if (minimapPos === 'left') {
                body.append(minimapWrap, scroller);
            } else {
                body.append(scroller, minimapWrap);
            }
        } else {
            body.appendChild(scroller);
        }

        this.root.appendChild(body);

        // Vim cheat-sheet overlay
        const vimSlot = el('div', 'vim-help-popover');
        vimSlot.id = 'vim-help-popover';
        vimSlot.hidden = !this.showVimHelp;
        this.root.appendChild(vimSlot);
        this.renderVimHelpOverlay();

        this.renderDiffAreaOnly();
        this.updateCachePill();
        this.updateCheckpointStatusBadge(false);
        this.updateTimerDisplay();
    }

    renderBannersOnly() {
        const banners = this.root.querySelector('#cr-banners');
        if (!banners) return;
        banners.textContent = '';

        // Mandatory Missing Coverage Warning Banner (never hide silently!)
        if (this.coverage && this.coverage.available === false) {
            const b = el('div', 'cr-banner is-warn');
            b.id = 'cr-coverage-warning';
            b.setAttribute('role', 'alert');
            b.innerHTML = `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M8 2L1.5 13.5h13L8 2z"/><path d="M8 6v3.5M8 11.7h.01"/></svg>`;
            const txt = el('div', 'cr-banner-text');
            txt.append(
                el('strong', '', 'Line coverage unavailable: '),
                document.createTextNode(this.coverage.reason || 'Could not acquire Cobertura coverage report.'),
            );
            b.appendChild(txt);
            banners.appendChild(b);
        }

        // Mandatory localStorage Checkpoint Fallback Notice Banner
        if (this.checkpointFallback) {
            const b = el('div', 'cr-banner is-info');
            b.id = 'cr-checkpoint-fallback-banner';
            b.innerHTML = `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="8" cy="8" r="6.5"/><path d="M8 7v4M8 5h.01"/></svg>`;
            const txt = el('div', 'cr-banner-text');
            txt.append(
                el('strong', '', 'Checkpoints stored in localStorage: '),
                document.createTextNode(
                    this.checkpointFallbackReason
                        || 'Your reading position and "Seen" checkmarks are being saved locally in browser storage. Add a Personal GitLab PAT in Settings to sync across devices.',
                ),
            );
            b.appendChild(txt);
            banners.appendChild(b);
        }
    }

    renderDiffAreaOnly() {
        const scroller = this.root.querySelector('#cr-diff-scroll');
        if (!scroller || !this.mr) return;
        scroller.textContent = '';
        this.fileAnchors = [];

        if (!this.diffState) return;

        if (this.diffState.error) {
            const errBox = el('div', 'cr-empty-state');
            errBox.append(
                el('strong', '', 'Could not load MR diff'),
                el('p', 'muted-sm', this.diffState.error),
            );
            scroller.appendChild(errBox);
            return;
        }

        const showCoverage = Boolean(this.coverage && this.coverage.available);
        const testPatterns = this.prefs.testPatterns || [];

        if (this.diffMode === 'commits') {
            this.renderCommitByCommitStream(scroller, showCoverage, testPatterns);
        } else {
            this.renderSquashedStream(scroller, showCoverage, testPatterns);
        }

        // Render pending block placeholders while progressive preloading runs
        const total = this.diffState.total_blocks || 0;
        const loaded = this.diffState.loaded_blocks || 0;
        if (this.diffState.loading && loaded < total) {
            for (let i = loaded; i < total; i++) {
                const pendingCard = el('article', 'cr-file-card is-lazy-pending');
                const head = el('div', 'cr-file-head');
                head.appendChild(el('span', 'muted-sm mono-sm', `Preloading diff block ${i + 1} of ${total}…`));
                pendingCard.appendChild(head);
                scroller.appendChild(pendingCard);
            }
        }

        this.updateCheckpointStatusBadge(false);
        requestAnimationFrame(() => {
            this.drawMinimap();
            this.syncMinimapViewport();
        });
    }

    renderCommitByCommitStream(scroller, showCoverage, testPatterns) {
        const commits = this.diffState.commits || [];
        const totalCommits = Math.max(commits.length, this.diffState.total_blocks || 0);

        if (commits.length === 0 && !this.diffState.loading) {
            scroller.appendChild(el('div', 'cr-empty-state', 'No commit diffs found for this merge request.'));
            return;
        }

        commits.forEach((commit, idx) => {
            const boundary = el('div', 'cr-commit-boundary');
            boundary.dataset.commitSha = commit.sha;
            boundary.innerHTML = '<div class="cr-commit-line"></div>';
            const card = el('div', 'cr-commit-card');
            card.append(
                el('span', 'cr-commit-index', `Commit ${(commit.index ?? idx) + 1} of ${totalCommits}`),
                el('span', 'mono-sha', commit.short_sha || String(commit.sha || '').slice(0, 8)),
                el('span', 'cr-commit-title', commit.title || ''),
                el('span', 'cr-commit-meta', `${commit.author_name || ''} · +${commit.additions ?? 0} -${commit.deletions ?? 0}`),
            );
            boundary.appendChild(card);
            scroller.appendChild(boundary);

            const shortSha = commit.short_sha || String(commit.sha || '').slice(0, 8);
            const placement = this.prefs.testPlacement || 'end';
            const ordered = orderCommitFiles(commit.files || [], testPatterns, placement, shortSha);

            for (const file of ordered.first) {
                scroller.appendChild(
                    this.buildFileCard(commit.sha, file, ordered.firstIsTest, ordered.firstIsTest ? false : showCoverage),
                );
            }
            if (ordered.separatorLabel) {
                const sep = el('div', 'cr-test-separator');
                sep.append(
                    el('span', 'cr-test-sep-line'),
                    el('span', 'cr-test-sep-pill', ordered.separatorLabel),
                    el('span', 'cr-test-sep-line'),
                );
                scroller.appendChild(sep);
            }
            for (const file of ordered.second) {
                scroller.appendChild(
                    this.buildFileCard(commit.sha, file, ordered.secondIsTest, ordered.secondIsTest ? false : showCoverage),
                );
            }
        });
    }

    renderSquashedStream(scroller, showCoverage, testPatterns) {
        const files = this.diffState.files || [];
        const banner = el('div', 'cr-commit-boundary is-squashed');
        const badge = el('div', 'cr-commit-card');
        badge.append(
            el('span', 'cr-commit-index', 'Squashed MR Diff'),
            el('span', 'mono-sha', `${String(this.diffState.base_sha || 'base').slice(0, 8)}..${String(this.diffState.head_sha || '').slice(0, 8)}`),
            el('span', 'cr-commit-title', `Combined diff against ${this.diffState.target_branch || 'master'}`),
            el('span', 'cr-commit-meta', `+${this.mr.additions ?? 0} -${this.mr.deletions ?? 0}`),
        );
        banner.appendChild(badge);
        scroller.appendChild(banner);

        if (files.length === 0 && !this.diffState.loading) {
            scroller.appendChild(el('div', 'cr-empty-state', 'No file changes in squashed diff.'));
            return;
        }

        const placement = this.prefs.testPlacement || 'end';
        const ordered = orderCommitFiles(files, testPatterns, placement);

        for (const file of ordered.first) {
            scroller.appendChild(
                this.buildFileCard('squashed', file, ordered.firstIsTest, ordered.firstIsTest ? false : showCoverage),
            );
        }
        if (ordered.separatorLabel) {
            const sep = el('div', 'cr-test-separator');
            sep.append(
                el('span', 'cr-test-sep-line'),
                el('span', 'cr-test-sep-pill', ordered.separatorLabel),
                el('span', 'cr-test-sep-line'),
            );
            scroller.appendChild(sep);
        }
        for (const file of ordered.second) {
            scroller.appendChild(
                this.buildFileCard('squashed', file, ordered.secondIsTest, ordered.secondIsTest ? false : showCoverage),
            );
        }
    }

    lookupCoverageHits(filePath, lineNo) {
        if (!this.coverage || !this.coverage.available || !this.coverage.files || lineNo == null) {
            return null;
        }
        const entry = this.coverage.files[filePath];
        if (!entry || !entry.lines) return null;
        const val = entry.lines[String(lineNo)] ?? entry.lines[lineNo];
        return typeof val === 'number' ? val : null;
    }

    buildFileCard(commitSha, file, isTest, showCoverage) {
        const seenFiles = this.checkpoint?.seen_files || {};
        const seen = Boolean(seenFiles[file.path]);
        const card = el('article', `cr-file-card ${seen ? 'is-seen' : ''} ${isTest ? 'is-test-file' : ''}`);
        card.dataset.filePath = file.path;
        card.dataset.commitSha = commitSha;
        card.dataset.blobSha = file.blob_sha || this.diffState?.head_sha || '';

        this.fileAnchors.push({ el: card, path: file.path, commitSha, blobSha: file.blob_sha || '' });

        const head = el('div', 'cr-file-head');
        const headLeft = el('div', 'cr-file-head-left');
        headLeft.append(
            el('span', `file-kind-pill ${isTest ? 'is-test' : 'is-prod'}`, isTest ? 'TEST' : 'PROD'),
            el('span', 'cr-file-path mono-sm', file.path),
            el('span', 'changes-add mono-sm', `+${file.additions ?? 0}`),
            el('span', 'changes-del mono-sm', `-${file.deletions ?? 0}`),
        );

        const headRight = el('div', 'cr-file-head-right');
        if (!isTest && showCoverage && this.coverage?.files?.[file.path]) {
            headRight.appendChild(el('span', 'cov-pill', 'Cobertura overlay'));
        }

        const seenLabel = el('label', 'seen-checkbox-label');
        const seenCb = document.createElement('input');
        seenCb.type = 'checkbox';
        seenCb.className = 'seen-checkbox-input';
        seenCb.checked = seen;
        seenCb.addEventListener('change', () => {
            this.toggleFileSeen(file.path, seenCb.checked, {
                manual: true,
                collapseOnSeen: true,
                blobSha: file.blob_sha || this.diffState?.head_sha || '',
            });
        });
        const seenText = el('span', 'seen-label-text', seen ? 'Seen ✓' : 'Seen');
        seenLabel.append(seenCb, seenText);
        headRight.appendChild(seenLabel);

        head.append(headLeft, headRight);
        card.appendChild(head);

        const tableWrap = el('div', `cr-hunks ${this.diffLayout === 'split' ? 'is-split-layout' : 'is-unified-layout'}`);
        if (seen) {
            tableWrap.hidden = true;
        }

        for (const hunk of file.hunks || []) {
            tableWrap.appendChild(el('div', 'diff-hunk-header mono-sm', hunk.header));
            if (this.diffLayout === 'split') {
                this.renderSplitHunk(tableWrap, commitSha, file, hunk, isTest, showCoverage);
            } else {
                this.renderUnifiedHunk(tableWrap, commitSha, file, hunk, isTest, showCoverage);
            }
        }

        card.appendChild(tableWrap);
        return card;
    }

    matchingDiscussionsForLine(filePath, oldNo, newNo, commitSha) {
        return this.discussions.filter((d) => {
            if (d.file_path !== filePath) return false;
            if (commitSha !== 'squashed' && d.head_sha && commitSha && d.head_sha !== commitSha && d.head_sha !== this.diffState?.head_sha) {
                return false;
            }
            if (d.new_line != null) {
                return newNo != null && d.new_line === newNo;
            }
            if (d.old_line != null) {
                return oldNo != null && d.old_line === oldNo;
            }
            return d.line_no != null && (d.line_no === newNo || (newNo == null && d.line_no === oldNo));
        });
    }

    renderUnifiedHunk(tableWrap, commitSha, file, hunk, isTest, showCoverage) {
        const renderedDiscIds = new Set();
        for (const line of hunk.lines || []) {
            const oldNo = line.old_no ?? line.oldNo ?? null;
            const newNo = line.new_no ?? line.newNo ?? null;
            const lineNo = newNo ?? oldNo;
            const row = el('div', `diff-line diff-${line.type}`);

            const covCell = el('span', 'diff-cov');
            if (showCoverage && !isTest && newNo != null) {
                const hits = this.lookupCoverageHits(file.path, newNo);
                if (hits !== null) {
                    covCell.classList.add(hits > 0 ? 'cov-covered' : 'cov-uncovered');
                    covCell.title = hits > 0
                        ? `Covered by tests (${hits} hits)`
                        : 'Uncovered line (0 hits in Cobertura report)';
                }
            }

            const addCommentBtn = el('button', 'diff-comment-trigger', '+');
            addCommentBtn.type = 'button';
            addCommentBtn.title = `Add inline comment on line ${lineNo}`;
            const composerKey = `${commitSha}::${file.path}::${lineNo}`;
            addCommentBtn.addEventListener('click', () => {
                this.openComposerKey = this.openComposerKey === composerKey ? null : composerKey;
                this.renderDiffAreaOnly();
            });

            const oldCell = el('span', 'diff-ln mono-sm', oldNo ?? '');
            const newCell = el('span', 'diff-ln mono-sm', newNo ?? '');
            const signCell = el('span', 'diff-sign mono-sm', line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ');
            const codeCell = el('span', 'diff-code mono-sm', line.text);

            row.append(covCell, addCommentBtn, oldCell, newCell, signCell, codeCell);
            tableWrap.appendChild(row);

            for (const disc of this.matchingDiscussionsForLine(file.path, oldNo, newNo, commitSha)) {
                if (renderedDiscIds.has(disc.id)) continue;
                renderedDiscIds.add(disc.id);
                tableWrap.appendChild(this.buildInlineDiscussion(disc));
            }

            if (this.openComposerKey === composerKey) {
                tableWrap.appendChild(this.buildNewDiscussionComposer(commitSha, file, oldNo, newNo));
            }
        }
    }

    renderSplitHunk(tableWrap, commitSha, file, hunk, isTest, showCoverage) {
        const pairs = buildSplitHunkPairs(hunk.lines || []);
        const renderedDiscIds = new Set();

        for (const pair of pairs) {
            const row = el('div', 'diff-split-row');
            if (pair.left && pair.left.type === 'del') row.classList.add('has-del');
            if (pair.right && pair.right.type === 'add') row.classList.add('has-add');

            const leftOldNo = pair.left ? (pair.left.old_no ?? pair.left.oldNo ?? null) : null;
            const rightNewNo = pair.right ? (pair.right.new_no ?? pair.right.newNo ?? null) : null;

            // Left pane (old)
            const leftCell = el('div', `diff-split-pane diff-split-left ${pair.left ? `diff-${pair.left.type}` : 'diff-empty'}`);
            if (pair.left) {
                const leftAddBtn = el('button', 'diff-comment-trigger', '+');
                leftAddBtn.type = 'button';
                leftAddBtn.title = `Add inline comment on old line ${leftOldNo}`;
                const leftKey = `${commitSha}::${file.path}::old:${leftOldNo}`;
                leftAddBtn.addEventListener('click', () => {
                    this.openComposerKey = this.openComposerKey === leftKey ? null : leftKey;
                    this.renderDiffAreaOnly();
                });
                leftCell.append(
                    leftAddBtn,
                    el('span', 'diff-ln mono-sm', leftOldNo ?? ''),
                    el('span', 'diff-sign mono-sm', pair.left.type === 'del' ? '-' : ' '),
                    el('span', 'diff-code mono-sm', pair.left.text),
                );
            } else {
                leftCell.append(
                    el('span', 'diff-split-spacer'),
                    el('span', 'diff-ln mono-sm', ''),
                    el('span', 'diff-sign mono-sm', ''),
                    el('span', 'diff-code mono-sm', ''),
                );
            }

            // Right pane (new + Cobertura coverage gutter)
            const rightCell = el('div', `diff-split-pane diff-split-right ${pair.right ? `diff-${pair.right.type}` : 'diff-empty'}`);
            const covCell = el('span', 'diff-cov');
            if (pair.right && showCoverage && !isTest && rightNewNo != null) {
                const hits = this.lookupCoverageHits(file.path, rightNewNo);
                if (hits !== null) {
                    covCell.classList.add(hits > 0 ? 'cov-covered' : 'cov-uncovered');
                    covCell.title = hits > 0
                        ? `Covered by tests (${hits} hits)`
                        : 'Uncovered line (0 hits in Cobertura report)';
                }
            }
            if (pair.right) {
                const rightAddBtn = el('button', 'diff-comment-trigger', '+');
                rightAddBtn.type = 'button';
                rightAddBtn.title = `Add inline comment on line ${rightNewNo}`;
                const rightKey = `${commitSha}::${file.path}::new:${rightNewNo}`;
                rightAddBtn.addEventListener('click', () => {
                    this.openComposerKey = this.openComposerKey === rightKey ? null : rightKey;
                    this.renderDiffAreaOnly();
                });
                rightCell.append(
                    covCell,
                    rightAddBtn,
                    el('span', 'diff-ln mono-sm', rightNewNo ?? ''),
                    el('span', 'diff-sign mono-sm', pair.right.type === 'add' ? '+' : ' '),
                    el('span', 'diff-code mono-sm', pair.right.text),
                );
            } else {
                rightCell.append(
                    covCell,
                    el('span', 'diff-split-spacer'),
                    el('span', 'diff-ln mono-sm', ''),
                    el('span', 'diff-sign mono-sm', ''),
                    el('span', 'diff-code mono-sm', ''),
                );
            }

            row.append(leftCell, rightCell);
            tableWrap.appendChild(row);

            // Inline discussions anchored on either side
            for (const disc of this.matchingDiscussionsForLine(file.path, leftOldNo, rightNewNo, commitSha)) {
                if (renderedDiscIds.has(disc.id)) continue;
                renderedDiscIds.add(disc.id);
                tableWrap.appendChild(this.buildInlineDiscussion(disc));
            }

            if (leftOldNo != null && this.openComposerKey === `${commitSha}::${file.path}::old:${leftOldNo}`) {
                tableWrap.appendChild(this.buildNewDiscussionComposer(commitSha, file, leftOldNo, null));
            } else if (rightNewNo != null && this.openComposerKey === `${commitSha}::${file.path}::new:${rightNewNo}`) {
                tableWrap.appendChild(this.buildNewDiscussionComposer(commitSha, file, null, rightNewNo));
            }
        }
    }

    buildInlineDiscussion(disc) {
        const collapsed = this.collapsedDiscussions.has(disc.id);
        const box = el('div', `inline-disc ${disc.resolved ? 'is-resolved' : ''}`);
        box.dataset.discussionId = String(disc.id);

        const head = el('div', 'inline-disc-head');
        const toggleBtn = el('button', 'btn btn-ghost btn-xs');
        toggleBtn.type = 'button';
        const noteCount = (disc.notes || []).length;
        toggleBtn.textContent = `${collapsed ? '▸' : '▾'} ${noteCount} ${noteCount === 1 ? 'comment' : 'comments'}`;
        toggleBtn.addEventListener('click', () => {
            if (collapsed) this.collapsedDiscussions.delete(disc.id);
            else this.collapsedDiscussions.add(disc.id);
            this.renderDiffAreaOnly();
        });

        const statusBadge = el('span', `disc-status-pill ${disc.resolved ? 'is-resolved' : 'is-open'}`, disc.resolved ? 'Resolved' : 'Unresolved');

        const resolveBtn = el('button', 'btn btn-secondary btn-xs disc-resolve-btn', disc.resolved ? 'Reopen thread' : 'Resolve thread');
        resolveBtn.type = 'button';
        resolveBtn.addEventListener('click', async () => {
            const pat = this.deps.getPersonalPat();
            if (!pat) {
                this.deps.onToast('Personal GitLab PAT required to resolve discussions.', 'warn');
                if (this.deps.onOpenSettings) this.deps.onOpenSettings('gitlab');
                return;
            }
            resolveBtn.disabled = true;
            try {
                const nextResolved = !disc.resolved;
                triggerApiShot('gitlab');
                const resp = await fetch(`/api/mrs/${encodeURIComponent(String(this.mr.id))}/discussions/${encodeURIComponent(String(disc.id))}`, {
                    method: 'PATCH',
                    headers: {
                        'Content-Type': 'application/json',
                        'X-GitLab-Token': pat,
                    },
                    body: JSON.stringify({ resolved: nextResolved }),
                });
                const body = await resp.json().catch(() => ({}));
                if (body.vpn_down && this.deps.onVpnDown) {
                    this.deps.onVpnDown(body.error || 'GitLab unreachable.');
                    return;
                }
                if (!resp.ok || !body.ok) {
                    this.deps.onToast(body.error || `Failed (HTTP ${resp.status})`, 'fail');
                    return;
                }
                disc.resolved = nextResolved;
                this.deps.onToast(nextResolved ? 'Discussion thread resolved' : 'Discussion thread reopened', 'info');
                this.renderDiffAreaOnly();
            } finally {
                resolveBtn.disabled = false;
            }
        });

        head.append(toggleBtn, statusBadge, resolveBtn);
        box.appendChild(head);

        if (!collapsed) {
            const notesWrap = el('div', 'inline-disc-notes');
            for (const note of disc.notes || []) {
                const authorName = (note.author && note.author.name) || 'Reviewer';
                const initials = authorName.split(/\s+/).map((w) => w[0] || '').join('').slice(0, 2).toUpperCase() || '?';
                const item = el('div', 'inline-note');
                const meta = el('div', 'inline-note-meta');
                const av = el('span', 'avatar-mini', initials);
                av.style.background = 'var(--accent)';
                const ts = (note.created_at || '').slice(0, 16).replace('T', ' ');
                meta.append(av, el('strong', '', authorName), el('span', 'muted-sm', ts));
                const body = el('div', 'inline-note-body', note.body || '');
                item.append(meta, body);
                notesWrap.appendChild(item);
            }

            const replyForm = el('form', 'inline-reply-form');
            const input = document.createElement('input');
            input.type = 'text';
            input.className = 'text-input';
            input.placeholder = 'Reply to thread (uses personal GitLab PAT)…';
            const sendBtn = el('button', 'btn btn-primary btn-xs', 'Reply');
            sendBtn.type = 'submit';
            replyForm.append(input, sendBtn);
            replyForm.addEventListener('submit', async (e) => {
                e.preventDefault();
                const text = input.value.trim();
                if (!text) return;
                const pat = this.deps.getPersonalPat();
                if (!pat) {
                    this.deps.onToast('Personal GitLab PAT required to reply.', 'warn');
                    if (this.deps.onOpenSettings) this.deps.onOpenSettings('gitlab');
                    return;
                }
                sendBtn.disabled = true;
                try {
                    triggerApiShot('gitlab');
                    const resp = await fetch(`/api/mrs/${encodeURIComponent(String(this.mr.id))}/discussions/${encodeURIComponent(String(disc.id))}/notes`, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'X-GitLab-Token': pat,
                        },
                        body: JSON.stringify({ body: text }),
                    });
                    const body = await resp.json().catch(() => ({}));
                    if (body.vpn_down && this.deps.onVpnDown) {
                        this.deps.onVpnDown(body.error || 'GitLab unreachable.');
                        return;
                    }
                    if (!resp.ok || !body.ok) {
                        this.deps.onToast(body.error || `Reply failed (HTTP ${resp.status})`, 'fail');
                        return;
                    }
                    disc.notes = disc.notes || [];
                    disc.notes.push(body.note || {
                        id: `n-${Date.now()}`,
                        body: text,
                        created_at: new Date().toISOString(),
                        author: this.deps.getActiveUser() || { id: 0, name: 'You' },
                    });
                    this.deps.onToast('Reply posted to inline discussion', 'ok');
                    this.renderDiffAreaOnly();
                } finally {
                    sendBtn.disabled = false;
                }
            });

            notesWrap.appendChild(replyForm);
            box.appendChild(notesWrap);
        }

        return box;
    }

    buildNewDiscussionComposer(commitSha, file, oldLine, newLine) {
        const displayLine = newLine ?? oldLine;
        const form = el('form', 'inline-composer');
        form.appendChild(el('div', 'inline-composer-title', `New inline discussion on ${file.path}:${displayLine}`));

        const textarea = document.createElement('textarea');
        textarea.className = 'text-area';
        textarea.rows = 3;
        textarea.placeholder = 'Write a review comment (submitted with your personal GitLab PAT)…';

        const actions = el('div', 'inline-composer-actions');
        const cancelBtn = el('button', 'btn btn-ghost btn-sm', 'Cancel');
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', () => {
            this.openComposerKey = null;
            this.renderDiffAreaOnly();
        });
        const submitBtn = el('button', 'btn btn-primary btn-sm', 'Start thread');
        submitBtn.type = 'submit';
        actions.append(cancelBtn, submitBtn);
        form.append(textarea, actions);

        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            const text = textarea.value.trim();
            if (!text) return;
            const pat = this.deps.getPersonalPat();
            if (!pat) {
                this.deps.onToast('Personal GitLab PAT required to post inline comments.', 'warn');
                if (this.deps.onOpenSettings) this.deps.onOpenSettings('gitlab');
                return;
            }
            submitBtn.disabled = true;
            try {
                triggerApiShot('gitlab');
                const resp = await fetch(`/api/mrs/${encodeURIComponent(String(this.mr.id))}/discussions`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'X-GitLab-Token': pat,
                    },
                    body: JSON.stringify({
                        body: text,
                        file_path: file.path,
                        old_path: file.old_path || file.path,
                        old_line: oldLine,
                        new_line: newLine,
                        line_no: displayLine,
                        head_sha: commitSha === 'squashed' ? (this.diffState?.head_sha || this.mr.head_sha || '') : commitSha,
                        base_sha: this.diffState?.base_sha || this.mr.head_sha || '',
                    }),
                });
                const body = await resp.json().catch(() => ({}));
                if (body.vpn_down && this.deps.onVpnDown) {
                    this.deps.onVpnDown(body.error || 'GitLab unreachable.');
                    return;
                }
                if (!resp.ok || !body.ok) {
                    this.deps.onToast(body.error || `Failed to create discussion (HTTP ${resp.status})`, 'fail');
                    return;
                }
                if (body.discussion) {
                    this.discussions.push(body.discussion);
                }
                this.openComposerKey = null;
                this.deps.onToast(`Started inline discussion on line ${displayLine}`, 'ok');
                this.renderDiffAreaOnly();
            } finally {
                submitBtn.disabled = false;
            }
        });

        requestAnimationFrame(() => textarea.focus());
        return form;
    }

    // --- Auto-Saving "Seen" Flags & Scroll-Through Auto-Mark ---

    toggleFileSeen(filePath, checked, { manual = true, collapseOnSeen = true, blobSha = '' } = {}) {
        if (!this.mr || !this.checkpoint) return;
        if (manual) {
            if (checked) this.manuallyUnchecked.delete(filePath);
            else this.manuallyUnchecked.add(filePath);
        }

        const seenFiles = { ...(this.checkpoint.seen_files || {}) };
        if (checked) {
            seenFiles[filePath] = blobSha || this.diffState?.head_sha || this.mr.head_sha || 'seen';
        } else {
            delete seenFiles[filePath];
        }
        this.checkpoint = { ...this.checkpoint, seen_files: seenFiles };

        // Update matching DOM cards immediately without losing scroll
        this.root.querySelectorAll(`.cr-file-card[data-file-path="${CSS.escape(filePath)}"]`).forEach((card) => {
            card.classList.toggle('is-seen', checked);
            const hunks = card.querySelector('.cr-hunks');
            if (hunks && collapseOnSeen) {
                hunks.hidden = checked;
            }
            const cb = card.querySelector('.seen-checkbox-input');
            if (cb) cb.checked = checked;
            const txt = card.querySelector('.seen-label-text');
            if (txt) txt.textContent = checked ? (manual ? 'Seen ✓' : 'Seen · Auto') : 'Seen';
        });

        this.drawMinimap();
        this.syncMinimapViewport();
        this.persistCheckpointImmediate({ flashSaved: true });
    }

    checkAutoSeenOnScroll(scroller) {
        if (!this.mr || !this.checkpoint || this.isRestoringScroll) return;
        const curTop = scroller.scrollTop;
        const scrolledDown = curTop > this.lastScrollTop;
        this.lastScrollTop = curTop;
        if (!scrolledDown) return;

        const scrollerTop = scroller.getBoundingClientRect().top;
        const seenFiles = this.checkpoint.seen_files || {};

        for (const anchor of this.fileAnchors) {
            if (seenFiles[anchor.path] || this.manuallyUnchecked.has(anchor.path)) continue;
            if (anchor.el.classList.contains('is-lazy-pending')) continue;
            const rect = anchor.el.getBoundingClientRect();
            if (rect.height > 20 && rect.bottom <= scrollerTop + 48) {
                this.toggleFileSeen(anchor.path, true, {
                    manual: false,
                    collapseOnSeen: false,
                    blobSha: anchor.blobSha,
                });
            }
        }
    }

    // --- Sublime-Style Minimap (Left / Right / Hidden, Interactive After 100%) ---

    buildMinimapShell(pos) {
        const wrap = el('aside', `cr-minimap is-${pos}`);
        wrap.id = 'cr-minimap';
        wrap.setAttribute('aria-label', 'Diff minimap navigation');
        const head = el('div', 'minimap-head', 'MINIMAP');
        const canvasWrap = el('div', 'minimap-canvas-wrap');
        const canvas = document.createElement('canvas');
        canvas.className = 'minimap-canvas';
        canvas.id = 'cr-minimap-canvas';

        const lens = el('div', 'minimap-lens');
        lens.id = 'cr-minimap-lens';

        canvasWrap.append(canvas, lens);
        wrap.append(head, canvasWrap);

        const scrubToClientY = (clientY) => {
            const rect = canvasWrap.getBoundingClientRect();
            const scroller = this.root.querySelector('#cr-diff-scroll');
            if (!scroller || rect.height <= 0) return;
            const ratio = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
            const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
            scroller.scrollTop = ratio * maxScroll;
            this.syncMinimapViewport();
        };

        let dragging = false;
        canvasWrap.addEventListener('pointerdown', (e) => {
            dragging = true;
            try { canvasWrap.setPointerCapture(e.pointerId); } catch {}
            scrubToClientY(e.clientY);
        });
        canvasWrap.addEventListener('pointermove', (e) => {
            if (!dragging) return;
            scrubToClientY(e.clientY);
        });
        const stopDrag = (e) => {
            if (!dragging) return;
            dragging = false;
            try { canvasWrap.releasePointerCapture(e.pointerId); } catch {}
        };
        canvasWrap.addEventListener('pointerup', stopDrag);
        canvasWrap.addEventListener('pointercancel', stopDrag);

        return wrap;
    }

    drawMinimap() {
        const canvas = this.root.querySelector('#cr-minimap-canvas');
        const scroller = this.root.querySelector('#cr-diff-scroll');
        if (!canvas || !scroller) return;

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const rect = canvas.getBoundingClientRect();
        const w = Math.max(76, Math.round(rect.width || 96));
        const h = Math.max(200, Math.round(rect.height || 480));
        if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
            canvas.width = w * dpr;
            canvas.height = h * dpr;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);

        const totalH = Math.max(1, scroller.scrollHeight);
        const scaleY = h / totalH;
        const scrollerTop = scroller.getBoundingClientRect().top;

        scroller.querySelectorAll('.cr-commit-boundary').forEach((node) => {
            const y = (node.getBoundingClientRect().top - scrollerTop + scroller.scrollTop) * scaleY;
            ctx.fillStyle = 'rgba(88, 157, 246, 0.75)';
            ctx.fillRect(0, y, w, 2.5);
        });

        scroller.querySelectorAll('.cr-test-separator').forEach((node) => {
            const y = (node.getBoundingClientRect().top - scrollerTop + scroller.scrollTop) * scaleY;
            ctx.fillStyle = 'rgba(209, 154, 102, 0.85)';
            ctx.fillRect(4, y, w - 8, 2);
        });

        scroller.querySelectorAll('.cr-file-card').forEach((card) => {
            const r = card.getBoundingClientRect();
            const topY = (r.top - scrollerTop + scroller.scrollTop) * scaleY;
            const blockH = Math.max(3, r.height * scaleY);

            if (card.classList.contains('is-lazy-pending')) {
                ctx.fillStyle = 'rgba(169, 183, 198, 0.12)';
                ctx.fillRect(4, topY, w - 8, blockH);
                ctx.strokeStyle = 'rgba(169, 183, 198, 0.25)';
                ctx.setLineDash([3, 3]);
                ctx.strokeRect(4.5, topY + 0.5, w - 9, Math.max(2, blockH - 1));
                ctx.setLineDash([]);
                return;
            }

            if (card.classList.contains('is-seen')) {
                ctx.fillStyle = 'rgba(98, 151, 85, 0.25)';
                ctx.fillRect(4, topY, w - 8, Math.max(3, blockH));
                return;
            }

            const lines = card.querySelectorAll('.diff-line, .diff-split-row');
            lines.forEach((lineEl) => {
                const lr = lineEl.getBoundingClientRect();
                const ly = (lr.top - scrollerTop + scroller.scrollTop) * scaleY;
                const lh = Math.max(1.5, lr.height * scaleY);
                const textLen = (lineEl.querySelector('.diff-code')?.textContent || '').trim().length;
                const barW = Math.min(w - 14, Math.max(10, textLen * 0.95));

                if (lineEl.classList.contains('diff-add') || lineEl.classList.contains('has-add')) {
                    ctx.fillStyle = 'rgba(98, 151, 85, 0.78)';
                } else if (lineEl.classList.contains('diff-del') || lineEl.classList.contains('has-del')) {
                    ctx.fillStyle = 'rgba(204, 102, 110, 0.78)';
                } else {
                    ctx.fillStyle = 'rgba(169, 183, 198, 0.22)';
                }
                ctx.fillRect(8, ly, barW, lh);
            });
        });

        scroller.querySelectorAll('.inline-disc').forEach((disc) => {
            const dr = disc.getBoundingClientRect();
            const dy = (dr.top - scrollerTop + scroller.scrollTop) * scaleY;
            ctx.fillStyle = disc.classList.contains('is-resolved') ? 'rgba(98, 151, 85, 0.8)' : '#b388eb';
            ctx.fillRect(2, dy, 4, Math.max(4, dr.height * scaleY));
        });
    }

    syncMinimapViewport() {
        const lens = this.root.querySelector('#cr-minimap-lens');
        const scroller = this.root.querySelector('#cr-diff-scroll');
        const wrap = this.root.querySelector('.minimap-canvas-wrap');
        if (!lens || !scroller || !wrap) return;

        const totalH = Math.max(1, scroller.scrollHeight);
        const viewH = scroller.clientHeight;
        const mapH = wrap.clientHeight;

        const lensH = Math.max(24, Math.min(mapH, (viewH / totalH) * mapH));
        const maxScroll = Math.max(1, totalH - viewH);
        const ratio = scroller.scrollTop / maxScroll;
        const lensTop = ratio * Math.max(0, mapH - lensH);

        lens.style.height = `${lensH}px`;
        lens.style.transform = `translateY(${lensTop}px)`;
    }

    updateActiveFileFromScroll() {
        const scroller = this.root.querySelector('#cr-diff-scroll');
        if (!scroller || !this.fileAnchors.length) return;
        const topEdge = scroller.getBoundingClientRect().top + 48;
        let bestIdx = 0;
        this.fileAnchors.forEach((a, idx) => {
            if (a.el.getBoundingClientRect().top <= topEdge) {
                bestIdx = idx;
            }
        });
        this.activeFileIndex = bestIdx;
    }

    // --- Vim Keyboard Shortcuts ---

    handleKeydown(e) {
        if (!this.mr) return;
        const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
        if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
        if (document.querySelector('.modal-backdrop:not([hidden])')) return;

        const scroller = this.root.querySelector('#cr-diff-scroll');
        if (!scroller) return;

        if (e.key === 'Escape') {
            if (this.showVimHelp) {
                this.showVimHelp = false;
                this.renderVimHelpOverlay();
            } else {
                this.close();
            }
            return;
        }
        if (e.key === '?') {
            e.preventDefault();
            this.showVimHelp = !this.showVimHelp;
            this.renderVimHelpOverlay();
            return;
        }
        if (e.key === 'j' && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            scroller.scrollBy({ top: 96, behavior: 'smooth' });
            return;
        }
        if (e.key === 'k' && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            scroller.scrollBy({ top: -96, behavior: 'smooth' });
            return;
        }
        if (e.ctrlKey && e.key.toLowerCase() === 'd') {
            e.preventDefault();
            scroller.scrollBy({ top: Math.round(scroller.clientHeight * 0.5), behavior: 'smooth' });
            return;
        }
        if (e.ctrlKey && e.key.toLowerCase() === 'u') {
            e.preventDefault();
            scroller.scrollBy({ top: -Math.round(scroller.clientHeight * 0.5), behavior: 'smooth' });
            return;
        }
        if (e.key === 'n' && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            this.jumpToFile(Math.min(this.fileAnchors.length - 1, this.activeFileIndex + 1));
            return;
        }
        if (e.key === 'p' && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            this.jumpToFile(Math.max(0, this.activeFileIndex - 1));
            return;
        }
        if (e.key === 's' && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            const cur = this.fileAnchors[this.activeFileIndex];
            if (cur) {
                const currentlySeen = Boolean(this.checkpoint?.seen_files?.[cur.path]);
                this.toggleFileSeen(cur.path, !currentlySeen, {
                    manual: true,
                    collapseOnSeen: true,
                    blobSha: cur.blobSha,
                });
                this.deps.onToast(`${!currentlySeen ? 'Marked seen' : 'Unmarked'}: ${cur.path}`, 'info');
            }
        }
    }

    jumpToFile(idx) {
        const target = this.fileAnchors[idx];
        if (!target) return;
        this.activeFileIndex = idx;
        target.el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        target.el.classList.add('is-vim-flash');
        setTimeout(() => target.el.classList.remove('is-vim-flash'), 650);
    }

    renderVimHelpOverlay() {
        const slot = this.root.querySelector('#vim-help-popover');
        if (!slot) return;
        slot.hidden = !this.showVimHelp;
        if (!this.showVimHelp) return;
        slot.innerHTML = `
            <div class="vim-help-head">
                <strong>CR Viewer Keyboard Shortcuts</strong>
                <button type="button" class="btn btn-ghost btn-xs" id="vim-help-close">Esc</button>
            </div>
            <dl class="vim-help-grid">
                <dt><kbd>j</kbd> / <kbd>k</kbd></dt><dd>Smooth scroll down / up</dd>
                <dt><kbd>Ctrl+d</kbd> / <kbd>Ctrl+u</kbd></dt><dd>Half-page down / up</dd>
                <dt><kbd>n</kbd> / <kbd>p</kbd></dt><dd>Jump to next / previous file</dd>
                <dt><kbd>s</kbd></dt><dd>Toggle "Seen" on current file</dd>
                <dt><kbd>?</kbd></dt><dd>Toggle this shortcut panel</dd>
                <dt><kbd>Esc</kbd></dt><dd>Close help / back to board</dd>
            </dl>
        `;
        slot.querySelector('#vim-help-close')?.addEventListener('click', () => {
            this.showVimHelp = false;
            this.renderVimHelpOverlay();
        });
    }
}
