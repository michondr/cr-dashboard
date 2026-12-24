// Interactive Smooth CR Viewer:
// - Continuous vertical commit-by-commit stream (production -> test separator -> test files -> commit boundary)
//   + quick toggle to Squashed MR diff
// - Smooth mouse/touch scroll + Vim navigation (j/k, Ctrl+d/u, n/p, s, ?)
// - Cobertura line-level coverage gutter on production code + toggleable missing-coverage warning banner
// - Sublime-style minimap (Left / Right / Hidden) with background lazy-load simulation toward 100%
//   AND clickable/draggable viewport lens that remains active after 100%
// - Inline GitLab discussions (expand/collapse, reply, resolve/unresolve, add comment on any diff line)
// - Continuous reading-position checkpoints + per-file "Seen" checkmarks + new-commit selective uncheck
//   + toggleable localStorage fallback warning banner
// - Toggl live timer bar (auto-start/pause/resume) + Approve / Request changes actions

import { getUserById, getProjectById, isTestFilePath, stripJiraPrefix } from './data.js';
import { formatTimerClock } from './toggl.js';

const CHECKPOINT_STORAGE_KEY = 'cr-v2-checkpoints-v1';

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function loadCheckpoints() {
    try {
        const raw = localStorage.getItem(CHECKPOINT_STORAGE_KEY);
        return raw ? JSON.parse(raw) : {};
    } catch {
        return {};
    }
}

function saveCheckpoints(map) {
    try {
        localStorage.setItem(CHECKPOINT_STORAGE_KEY, JSON.stringify(map));
    } catch {
        // ignore
    }
}

export class CrViewerController {
    constructor(deps) {
        this.deps = deps; // { root, getSettings, getCurrentUser, togglTimer, onClose, onReviewAction, onToast, onSettingsChange }
        this.root = deps.root;
        this.mr = null;
        this.diffMode = 'commits'; // 'commits' | 'squashed'
        this.diffLayout = 'unified'; // 'unified' | 'split'
        this.simulateMissingCoverage = false;
        this.missingCoverageReason = 'No Cobertura XML artifact was found in the latest pipeline (#98412).';
        this.simulateLocalFallback = false;
        this.showVimHelp = false;
        this.checkpoints = loadCheckpoints();
        this.manuallyUnchecked = new Set();
        this.lastScrollTop = 0;
        this.isRestoringScroll = false;
        this.lastSavedFlashTimer = null;
        this.activeFileIndex = 0;
        this.fileAnchors = [];
        this.loadedBlocks = 0;
        this.totalBlocks = 0;
        this.lazyTimer = null;
        this.scrollSaveTimer = null;
        this.openComposerKey = null; // `${commitSha}::${filePath}::${lineNo}`
        this.collapsedDiscussions = new Set();

        this.boundKeydown = (e) => this.handleKeydown(e);
        window.addEventListener('keydown', this.boundKeydown);
        window.addEventListener('beforeunload', () => this.persistScrollCheckpointImmediate());
    }

    open(mr) {
        this.mr = mr;
        // Always refresh checkpoints from localStorage on open so reloads/switches stay in sync
        this.checkpoints = loadCheckpoints();
        this.manuallyUnchecked = new Set();
        this.lastScrollTop = 0;
        const settings = this.deps.getSettings();
        this.diffMode = settings.defaultDiffMode || 'commits';
        this.diffLayout = settings.diffLayout || 'unified';
        this.openComposerKey = null;
        this.showVimHelp = false;

        // Auto-start or auto-resume Toggl timer for this MR
        const timerInfo = this.deps.togglTimer.enterMr(mr.id);
        if (timerInfo.resumed) {
            this.deps.onToast(`Toggl timer auto-resumed for !${mr.iid} at ${formatTimerClock(timerInfo.elapsedSec)}`, 'info');
        }

        this.root.hidden = false;
        document.body.classList.add('cr-open');
        this.render();
        this.startLazyLoadSimulation();

        // Restore saved scroll checkpoint for this MR without triggering auto-seen on programmatic jump
        const cp = this.getCheckpoint(mr.id);
        const scroller = this.root.querySelector('#cr-diff-scroll');
        if (scroller && cp && cp.scrollTop > 0) {
            this.isRestoringScroll = true;
            requestAnimationFrame(() => {
                scroller.scrollTop = cp.scrollTop;
                this.lastScrollTop = scroller.scrollTop;
                this.syncMinimapViewport();
                setTimeout(() => { this.isRestoringScroll = false; }, 120);
                this.deps.onToast(`Restored reading checkpoint for !${mr.iid} (${Object.keys(cp.seenFiles || {}).length} files seen)`, 'info');
            });
        }
    }

    close() {
        if (!this.mr) return;
        this.persistScrollCheckpointImmediate();
        this.stopLazyLoad();
        this.deps.togglTimer.leaveViewer();
        this.mr = null;
        this.root.hidden = true;
        document.body.classList.remove('cr-open');
        this.deps.onClose();
    }

    isOpen() {
        return this.mr !== null;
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

    getCheckpoint(mrId) {
        return this.checkpoints[String(mrId)] || {
            headSha: this.mr ? this.mr.headSha : '',
            scrollTop: 0,
            activeFile: '',
            seenFiles: {},
            updatedAt: null,
        };
    }

    saveCheckpoint(mrId, patch, { flashSaved = false } = {}) {
        const prev = this.getCheckpoint(mrId);
        this.checkpoints[String(mrId)] = {
            ...prev,
            ...patch,
            updatedAt: new Date().toISOString(),
        };
        saveCheckpoints(this.checkpoints);
        this.updateCheckpointStatusBadge(flashSaved);
    }

    persistScrollCheckpointImmediate() {
        if (!this.mr) return;
        const scroller = this.root.querySelector('#cr-diff-scroll');
        if (!scroller) return;
        const activeFile = this.fileAnchors[this.activeFileIndex]?.path || '';
        this.saveCheckpoint(this.mr.id, {
            headSha: this.mr.headSha,
            scrollTop: Math.round(scroller.scrollTop),
            activeFile,
        });
    }

    updateCheckpointStatusBadge(flashSaved = false) {
        const badge = this.root.querySelector('#cr-cp-status');
        if (!badge || !this.mr) return;
        const cp = this.getCheckpoint(this.mr.id);
        const seenCount = Object.keys(cp.seenFiles || {}).length;
        const totalUnique = this.uniqueFilePaths().length;
        const suffix = flashSaved ? ' · Saved' : '';
        if (this.simulateLocalFallback) {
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

    uniqueFilePaths() {
        if (!this.mr) return [];
        const set = new Set();
        for (const c of this.mr.diff.commits) {
            for (const f of c.files) set.add(f.path);
        }
        return [...set];
    }

    stopLazyLoad() {
        if (this.lazyTimer) {
            clearInterval(this.lazyTimer);
            this.lazyTimer = null;
        }
    }

    startLazyLoadSimulation() {
        this.stopLazyLoad();
        const blocks = this.root.querySelectorAll('.cr-file-card');
        this.totalBlocks = blocks.length || 1;
        this.loadedBlocks = Math.min(2, this.totalBlocks);
        this.applyLazyBlockVisuals();

        if (this.loadedBlocks < this.totalBlocks) {
            this.lazyTimer = setInterval(() => {
                this.loadedBlocks = Math.min(this.totalBlocks, this.loadedBlocks + 1);
                this.applyLazyBlockVisuals();
                if (this.loadedBlocks >= this.totalBlocks) {
                    this.stopLazyLoad();
                }
            }, 340);
        }
    }

    applyLazyBlockVisuals() {
        const blocks = this.root.querySelectorAll('.cr-file-card');
        blocks.forEach((card, idx) => {
            card.classList.toggle('is-lazy-pending', idx >= this.loadedBlocks);
        });
        const pct = Math.round((this.loadedBlocks / Math.max(1, this.totalBlocks)) * 100);
        const label = this.root.querySelector('#cr-cache-status');
        if (label) {
            label.textContent = pct >= 100 ? '100% cached' : `Caching diffs ${pct}%`;
            label.classList.toggle('is-complete', pct >= 100);
        }
        this.drawMinimap();
    }

    render() {
        const mr = this.mr;
        if (!mr) return;
        const settings = this.deps.getSettings();
        const minimapPos = settings.minimapPosition || 'right'; // 'left' | 'right' | 'hidden'
        const author = getUserById(mr.authorId);
        const project = getProjectById(mr.projectId);
        const cleanTitle = stripJiraPrefix(mr.title, mr.jira_ticket);

        this.root.textContent = '';

        // 1. Sticky CR Viewer Header
        const header = el('header', 'cr-header');
        const left = el('div', 'cr-header-left');

        const backBtn = el('button', 'btn btn-secondary cr-back-btn');
        backBtn.type = 'button';
        backBtn.innerHTML = `<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3L5 8l5 5"/></svg><span>Back to board</span>`;
        backBtn.addEventListener('click', () => this.close());

        const meta = el('div', 'cr-title-group');
        const topLine = el('div', 'cr-title-line');
        const projBadge = el('span', 'proj-chip', project.short);
        projBadge.style.background = project.color;
        topLine.appendChild(projBadge);
        if (mr.jira_ticket) {
            topLine.appendChild(el('span', 'mono-key', mr.jira_ticket));
        }
        topLine.appendChild(el('h2', 'cr-title', cleanTitle));
        topLine.appendChild(el('span', 'cr-iid', `!${mr.iid}`));

        const subLine = el('div', 'cr-sub-line');
        subLine.append(
            el('span', '', `${author.name}`),
            el('span', 'sep-dot', '·'),
            el('span', 'mono-sm', `${mr.diff.commits.length} commits`),
            el('span', 'sep-dot', '·'),
            el('span', 'changes-add mono-sm', `+${mr.additions}`),
            el('span', 'changes-del mono-sm', `-${mr.deletions}`),
            el('span', 'sep-dot', '·'),
            el('span', 'cr-cp-pill', ''),
        );
        subLine.lastElementChild.id = 'cr-cp-status';
        meta.append(topLine, subLine);
        left.append(backBtn, meta);

        // Right header controls: Diff mode, Unified/Side-by-side layout, Approve / Request changes
        const right = el('div', 'cr-header-right');

        const modeGroup = el('div', 'seg-control');
        modeGroup.setAttribute('aria-label', 'Diff stream mode');
        const btnCommits = el('button', `seg-option ${this.diffMode === 'commits' ? 'active' : ''}`, 'Commit-by-commit');
        const btnSquash = el('button', `seg-option ${this.diffMode === 'squashed' ? 'active' : ''}`, 'Squashed');
        btnCommits.type = 'button';
        btnSquash.type = 'button';
        btnCommits.addEventListener('click', () => { this.diffMode = 'commits'; this.render(); this.startLazyLoadSimulation(); });
        btnSquash.addEventListener('click', () => { this.diffMode = 'squashed'; this.render(); this.startLazyLoadSimulation(); });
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
            this.deps.onSettingsChange({ diffLayout: nextLayout });
            this.render();
            this.applyLazyBlockVisuals();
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
        reqChangesBtn.type = 'button';
        reqChangesBtn.textContent = 'Request changes';
        reqChangesBtn.addEventListener('click', () => this.deps.onReviewAction(this.mr, 'request_changes'));

        const approveBtn = el('button', 'btn btn-success');
        approveBtn.type = 'button';
        approveBtn.textContent = 'Approve';
        approveBtn.addEventListener('click', () => this.deps.onReviewAction(this.mr, 'approve'));

        right.append(modeGroup, layoutGroup, reqChangesBtn, approveBtn);
        header.append(left, right);
        this.root.appendChild(header);

        // 2. Sticky Toggl Timer + CR Simulation Toolbar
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

        const plus5Btn = el('button', 'btn btn-ghost btn-xs', '+6m');
        plus5Btn.type = 'button';
        plus5Btn.title = 'Simulate +6 minutes elapsed to test Toggl rounding';
        plus5Btn.addEventListener('click', () => {
            this.deps.togglTimer.addSimulatedSeconds(mr.id, 360);
            this.deps.onToast('Added 6 simulated minutes to current Toggl round', 'info');
        });

        const finishBtn = el('button', 'btn btn-secondary btn-xs', 'Finish & log');
        finishBtn.type = 'button';
        finishBtn.addEventListener('click', () => this.deps.onReviewAction(this.mr, 'log_only'));

        const discardBtn = el('button', 'btn btn-ghost btn-xs', 'Discard');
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
            plus5Btn,
            finishBtn,
            discardBtn,
        );

        // Right side of subbar: CR-specific UX simulators + minimap quick toggle + vim help
        const crTools = el('div', 'cr-tools-bar');

        const cachePill = el('span', 'cr-cache-pill mono-sm', 'Caching diffs…');
        cachePill.id = 'cr-cache-status';

        const replayLazyBtn = el('button', 'btn btn-ghost btn-xs', 'Replay cache');
        replayLazyBtn.type = 'button';
        replayLazyBtn.title = 'Replay progressive background diff caching into minimap';
        replayLazyBtn.addEventListener('click', () => this.startLazyLoadSimulation());

        const newCommitBtn = el('button', 'btn btn-ghost btn-xs', 'Simulate new commit');
        newCommitBtn.type = 'button';
        newCommitBtn.title = 'Simulates a new commit arriving: unchecks only modified files while preserving Seen on unchanged files';
        newCommitBtn.addEventListener('click', () => this.simulateIncomingCommit());

        const covToggle = el('label', 'mini-check');
        const covCb = document.createElement('input');
        covCb.type = 'checkbox';
        covCb.checked = this.simulateMissingCoverage;
        covCb.addEventListener('change', () => {
            this.simulateMissingCoverage = covCb.checked;
            this.render();
            this.applyLazyBlockVisuals();
        });
        covToggle.append(covCb, document.createTextNode('Sim. missing coverage'));

        const lsToggle = el('label', 'mini-check');
        const lsCb = document.createElement('input');
        lsCb.type = 'checkbox';
        lsCb.checked = this.simulateLocalFallback;
        lsCb.addEventListener('change', () => {
            this.simulateLocalFallback = lsCb.checked;
            this.render();
            this.applyLazyBlockVisuals();
        });
        lsToggle.append(lsCb, document.createTextNode('Sim. localStorage fallback'));

        const mapPosSel = document.createElement('select');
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
            this.deps.onSettingsChange({ minimapPosition: mapPosSel.value });
            this.render();
            this.applyLazyBlockVisuals();
        });

        const vimBtn = el('button', 'btn btn-ghost btn-xs mono-sm', '? Vim');
        vimBtn.type = 'button';
        vimBtn.addEventListener('click', () => {
            this.showVimHelp = !this.showVimHelp;
            this.renderVimHelpOverlay();
        });

        crTools.append(cachePill, replayLazyBtn, newCommitBtn, covToggle, lsToggle, mapPosSel, vimBtn);
        subBar.append(togglBar, crTools);
        this.root.appendChild(subBar);

        // 3. Explicit Banners (Missing Coverage + localStorage Fallback)
        const banners = el('div', 'cr-banners');
        const covUnavailable = this.simulateMissingCoverage || !mr.diff.coverageStatus.available;
        if (covUnavailable) {
            const reason = this.simulateMissingCoverage
                ? this.missingCoverageReason
                : mr.diff.coverageStatus.reason;
            const b = el('div', 'cr-banner is-warn');
            b.innerHTML = `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M8 2L1.5 13.5h13L8 2z"/><path d="M8 6v3.5M8 11.7h.01"/></svg>`;
            const txt = el('div', 'cr-banner-text');
            txt.append(
                el('strong', '', 'Line coverage unavailable: '),
                document.createTextNode(reason),
            );
            b.appendChild(txt);
            banners.appendChild(b);
        }

        if (this.simulateLocalFallback) {
            const b = el('div', 'cr-banner is-info');
            b.innerHTML = `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="8" cy="8" r="6.5"/><path d="M8 7v4M8 5h.01"/></svg>`;
            const txt = el('div', 'cr-banner-text');
            txt.append(
                el('strong', '', 'Saved to localStorage (server checkpoint unavailable): '),
                document.createTextNode('Your reading position and "Seen" checkmarks are stored locally in this browser. Configure a Personal GitLab PAT in Settings or check VPN connectivity to sync checkpoints across devices.'),
            );
            b.appendChild(txt);
            banners.appendChild(b);
        }
        if (banners.children.length) {
            this.root.appendChild(banners);
        }

        // 4. Main CR Body: Diff Stream + Optional Sublime Minimap (Left or Right)
        const body = el('div', `cr-body minimap-${minimapPos}`);
        const scroller = el('div', 'cr-diff-scroll');
        scroller.id = 'cr-diff-scroll';

        this.fileAnchors = [];
        const cp = this.getCheckpoint(mr.id);
        const testPatterns = settings.testPatterns || ['tests/', '*Test.*', '*.spec.*', '*.test.*'];

        if (this.diffMode === 'commits') {
            this.renderCommitByCommitStream(scroller, mr, cp, testPatterns, !covUnavailable);
        } else {
            this.renderSquashedStream(scroller, mr, cp, testPatterns, !covUnavailable);
        }

        scroller.addEventListener('scroll', () => {
            this.syncMinimapViewport();
            this.updateActiveFileFromScroll();
            this.checkAutoSeenOnScroll(scroller);
            clearTimeout(this.scrollSaveTimer);
            this.scrollSaveTimer = setTimeout(() => this.persistScrollCheckpointImmediate(), 220);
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

        // Vim cheat-sheet overlay slot
        const vimSlot = el('div', 'vim-help-popover');
        vimSlot.id = 'vim-help-popover';
        vimSlot.hidden = !this.showVimHelp;
        this.root.appendChild(vimSlot);
        this.renderVimHelpOverlay();

        this.updateCheckpointStatusBadge();
        this.updateTimerDisplay();
        requestAnimationFrame(() => {
            this.drawMinimap();
            this.syncMinimapViewport();
        });
    }

    renderCommitByCommitStream(scroller, mr, cp, testPatterns, showCoverage) {
        const commits = mr.diff.commits;
        commits.forEach((commit, cIdx) => {
            // Commit boundary separator line
            const author = getUserById(commit.authorId);
            const boundary = el('div', 'cr-commit-boundary');
            boundary.dataset.commitSha = commit.sha;
            boundary.innerHTML = `<div class="cr-commit-line"></div>`;
            const badge = el('div', 'cr-commit-card');
            badge.append(
                el('span', 'cr-commit-index', `Commit ${cIdx + 1} of ${commits.length}`),
                el('span', 'mono-sha', commit.sha),
                el('span', 'cr-commit-title', commit.title),
                el('span', 'cr-commit-meta', `${author.name} · +${commit.additions} -${commit.deletions}`),
            );
            boundary.appendChild(badge);
            scroller.appendChild(boundary);

            // Split production vs test files
            const prodFiles = commit.files.filter((f) => !isTestFilePath(f.path, testPatterns));
            const testFiles = commit.files.filter((f) => isTestFilePath(f.path, testPatterns));

            for (const file of prodFiles) {
                scroller.appendChild(this.buildFileCard(commit.sha, file, false, cp, showCoverage));
            }

            if (testFiles.length > 0) {
                const sep = el('div', 'cr-test-separator');
                sep.append(
                    el('span', 'cr-test-sep-line'),
                    el('span', 'cr-test-sep-pill', `TESTS START · ${testFiles.length} test ${testFiles.length === 1 ? 'file' : 'files'} in ${commit.sha}`),
                    el('span', 'cr-test-sep-line'),
                );
                scroller.appendChild(sep);

                for (const file of testFiles) {
                    scroller.appendChild(this.buildFileCard(commit.sha, file, true, cp, false));
                }
            }
        });
    }

    renderSquashedStream(scroller, mr, cp, testPatterns, showCoverage) {
        const banner = el('div', 'cr-commit-boundary is-squashed');
        const badge = el('div', 'cr-commit-card');
        badge.append(
            el('span', 'cr-commit-index', 'Squashed MR Diff'),
            el('span', 'mono-sha', `base..${mr.headSha}`),
            el('span', 'cr-commit-title', `Combined diff across all ${mr.diff.commits.length} commits`),
            el('span', 'cr-commit-meta', `+${mr.additions} -${mr.deletions}`),
        );
        banner.appendChild(badge);
        scroller.appendChild(banner);

        // Merge files by path across commits
        const byPath = new Map();
        for (const commit of mr.diff.commits) {
            for (const f of commit.files) {
                if (!byPath.has(f.path)) {
                    byPath.set(f.path, { ...f, hunks: [...f.hunks], sha: commit.sha });
                } else {
                    const existing = byPath.get(f.path);
                    existing.additions += f.additions;
                    existing.deletions += f.deletions;
                    existing.hunks = [...existing.hunks, ...f.hunks];
                }
            }
        }
        const allFiles = [...byPath.values()];
        const prodFiles = allFiles.filter((f) => !isTestFilePath(f.path, testPatterns));
        const testFiles = allFiles.filter((f) => isTestFilePath(f.path, testPatterns));

        for (const file of prodFiles) {
            scroller.appendChild(this.buildFileCard('squashed', file, false, cp, showCoverage));
        }
        if (testFiles.length > 0) {
            const sep = el('div', 'cr-test-separator');
            sep.append(
                el('span', 'cr-test-sep-line'),
                el('span', 'cr-test-sep-pill', `TESTS START · ${testFiles.length} test ${testFiles.length === 1 ? 'file' : 'files'}`),
                el('span', 'cr-test-sep-line'),
            );
            scroller.appendChild(sep);
            for (const file of testFiles) {
                scroller.appendChild(this.buildFileCard('squashed', file, true, cp, false));
            }
        }
    }

    buildFileCard(commitSha, file, isTest, cp, showCoverage) {
        const seen = Boolean(cp.seenFiles && cp.seenFiles[file.path]);
        const card = el('article', `cr-file-card ${seen ? 'is-seen' : ''} ${isTest ? 'is-test-file' : ''}`);
        card.dataset.filePath = file.path;
        card.dataset.commitSha = commitSha;

        this.fileAnchors.push({ el: card, path: file.path, commitSha });

        const head = el('div', 'cr-file-head');
        const headLeft = el('div', 'cr-file-head-left');
        headLeft.append(
            el('span', `file-kind-pill ${isTest ? 'is-test' : 'is-prod'}`, isTest ? 'TEST' : 'PROD'),
            el('span', 'cr-file-path mono-sm', file.path),
            el('span', 'changes-add mono-sm', `+${file.additions}`),
            el('span', 'changes-del mono-sm', `-${file.deletions}`),
        );

        const headRight = el('div', 'cr-file-head-right');
        if (!isTest && showCoverage) {
            headRight.appendChild(el('span', 'cov-pill', 'Cobertura overlay'));
        }

        const seenLabel = el('label', 'seen-checkbox-label');
        const seenCb = document.createElement('input');
        seenCb.type = 'checkbox';
        seenCb.checked = seen;
        seenCb.addEventListener('change', () => this.toggleFileSeen(file.path, seenCb.checked, { manual: true, collapseOnSeen: true }));
        const seenText = el('span', 'seen-label-text', seen ? 'Seen ✓' : 'Seen');
        seenLabel.append(seenCb, seenText);
        headRight.appendChild(seenLabel);

        head.append(headLeft, headRight);
        card.appendChild(head);

        const tableWrap = el('div', `cr-hunks ${this.diffLayout === 'split' ? 'is-split-layout' : 'is-unified-layout'}`);
        if (seen) {
            tableWrap.hidden = true;
        }

        for (const hunk of file.hunks) {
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

    renderUnifiedHunk(tableWrap, commitSha, file, hunk, isTest, showCoverage) {
        for (const line of hunk.lines) {
            const lineNo = line.newNo ?? line.oldNo;
            const row = el('div', `diff-line diff-${line.type}`);

            // Coverage gutter bar on production files
            const covCell = el('span', 'diff-cov');
            if (showCoverage && !isTest && line.cov) {
                covCell.classList.add(`cov-${line.cov}`);
                covCell.title = line.cov === 'covered'
                    ? `Covered by tests (${line.hits} hits)`
                    : 'Uncovered line (0 hits in Cobertura report)';
            }

            const addCommentBtn = el('button', 'diff-comment-trigger', '+');
            addCommentBtn.type = 'button';
            addCommentBtn.title = `Add inline comment on line ${lineNo}`;
            const composerKey = `${commitSha}::${file.path}::${lineNo}`;
            addCommentBtn.addEventListener('click', () => {
                this.openComposerKey = this.openComposerKey === composerKey ? null : composerKey;
                this.render();
                this.applyLazyBlockVisuals();
            });

            const oldCell = el('span', 'diff-ln mono-sm', line.oldNo ?? '');
            const newCell = el('span', 'diff-ln mono-sm', line.newNo ?? '');
            const signCell = el('span', 'diff-sign mono-sm', line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ');
            const codeCell = el('span', 'diff-code mono-sm', line.text);

            row.append(covCell, addCommentBtn, oldCell, newCell, signCell, codeCell);
            tableWrap.appendChild(row);

            // Existing inline discussions anchored on this line
            const matchingDiscussions = this.mr.diff.discussions.filter((d) =>
                d.filePath === file.path
                && d.lineNo === lineNo
                && (commitSha === 'squashed' || d.commitSha === commitSha),
            );
            for (const disc of matchingDiscussions) {
                tableWrap.appendChild(this.buildInlineDiscussion(disc));
            }

            // Inline composer if open for this line
            if (this.openComposerKey === composerKey) {
                tableWrap.appendChild(this.buildNewDiscussionComposer(commitSha, file.path, lineNo));
            }
        }
    }

    buildSplitHunkPairs(lines) {
        const pairs = [];
        let i = 0;
        while (i < lines.length) {
            if (lines[i].type === 'ctx') {
                pairs.push({ left: lines[i], right: lines[i] });
                i += 1;
                continue;
            }
            const dels = [];
            const adds = [];
            while (i < lines.length && lines[i].type === 'del') {
                dels.push(lines[i]);
                i += 1;
            }
            while (i < lines.length && lines[i].type === 'add') {
                adds.push(lines[i]);
                i += 1;
            }
            const count = Math.max(dels.length, adds.length);
            for (let k = 0; k < count; k++) {
                pairs.push({ left: dels[k] || null, right: adds[k] || null });
            }
        }
        return pairs;
    }

    renderSplitHunk(tableWrap, commitSha, file, hunk, isTest, showCoverage) {
        const pairs = this.buildSplitHunkPairs(hunk.lines);
        const renderedDiscIds = new Set();

        for (const pair of pairs) {
            const row = el('div', 'diff-split-row');
            if (pair.left && pair.left.type === 'del') row.classList.add('has-del');
            if (pair.right && pair.right.type === 'add') row.classList.add('has-add');

            // Left pane (old)
            const leftCell = el('div', `diff-split-pane diff-split-left ${pair.left ? `diff-${pair.left.type}` : 'diff-empty'}`);
            if (pair.left) {
                const leftLineNo = pair.left.oldNo;
                const leftAddBtn = el('button', 'diff-comment-trigger', '+');
                leftAddBtn.type = 'button';
                leftAddBtn.title = `Add inline comment on old line ${leftLineNo}`;
                const leftKey = `${commitSha}::${file.path}::${leftLineNo}`;
                leftAddBtn.addEventListener('click', () => {
                    this.openComposerKey = this.openComposerKey === leftKey ? null : leftKey;
                    this.render();
                    this.applyLazyBlockVisuals();
                });
                leftCell.append(
                    leftAddBtn,
                    el('span', 'diff-ln mono-sm', pair.left.oldNo ?? ''),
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
            if (pair.right && showCoverage && !isTest && pair.right.cov) {
                covCell.classList.add(`cov-${pair.right.cov}`);
                covCell.title = pair.right.cov === 'covered'
                    ? `Covered by tests (${pair.right.hits} hits)`
                    : 'Uncovered line (0 hits in Cobertura report)';
            }
            if (pair.right) {
                const rightLineNo = pair.right.newNo;
                const rightAddBtn = el('button', 'diff-comment-trigger', '+');
                rightAddBtn.type = 'button';
                rightAddBtn.title = `Add inline comment on line ${rightLineNo}`;
                const rightKey = `${commitSha}::${file.path}::${rightLineNo}`;
                rightAddBtn.addEventListener('click', () => {
                    this.openComposerKey = this.openComposerKey === rightKey ? null : rightKey;
                    this.render();
                    this.applyLazyBlockVisuals();
                });
                rightCell.append(
                    covCell,
                    rightAddBtn,
                    el('span', 'diff-ln mono-sm', pair.right.newNo ?? ''),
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

            // Inline discussions anchored on either side of this paired row
            const candidateLines = new Set();
            if (pair.left?.oldNo != null) candidateLines.add(pair.left.oldNo);
            if (pair.right?.newNo != null) candidateLines.add(pair.right.newNo);

            const matchingDiscussions = this.mr.diff.discussions.filter((d) =>
                !renderedDiscIds.has(d.id)
                && d.filePath === file.path
                && candidateLines.has(d.lineNo)
                && (commitSha === 'squashed' || d.commitSha === commitSha),
            );
            for (const disc of matchingDiscussions) {
                renderedDiscIds.add(disc.id);
                tableWrap.appendChild(this.buildInlineDiscussion(disc));
            }

            // Inline composer if open for either line in this paired row
            for (const ln of candidateLines) {
                const key = `${commitSha}::${file.path}::${ln}`;
                if (this.openComposerKey === key) {
                    tableWrap.appendChild(this.buildNewDiscussionComposer(commitSha, file.path, ln));
                    break;
                }
            }
        }
    }

    buildInlineDiscussion(disc) {
        const collapsed = this.collapsedDiscussions.has(disc.id);
        const box = el('div', `inline-disc ${disc.resolved ? 'is-resolved' : ''}`);
        const head = el('div', 'inline-disc-head');

        const toggleBtn = el('button', 'btn btn-ghost btn-xs');
        toggleBtn.type = 'button';
        toggleBtn.textContent = `${collapsed ? '▸' : '▾'} ${disc.notes.length} ${disc.notes.length === 1 ? 'comment' : 'comments'}`;
        toggleBtn.addEventListener('click', () => {
            if (collapsed) this.collapsedDiscussions.delete(disc.id);
            else this.collapsedDiscussions.add(disc.id);
            this.render();
            this.applyLazyBlockVisuals();
        });

        const statusBadge = el('span', `disc-status-pill ${disc.resolved ? 'is-resolved' : 'is-open'}`, disc.resolved ? 'Resolved' : 'Unresolved');

        const resolveBtn = el('button', 'btn btn-secondary btn-xs', disc.resolved ? 'Reopen thread' : 'Resolve thread');
        resolveBtn.type = 'button';
        resolveBtn.addEventListener('click', () => {
            disc.resolved = !disc.resolved;
            this.recalcMrDiscussionCount();
            this.deps.onToast(disc.resolved ? 'Discussion thread resolved' : 'Discussion thread reopened', 'info');
            this.render();
            this.applyLazyBlockVisuals();
        });

        head.append(toggleBtn, statusBadge, resolveBtn);
        box.appendChild(head);

        if (!collapsed) {
            const notesWrap = el('div', 'inline-disc-notes');
            for (const note of disc.notes) {
                const author = getUserById(note.authorId);
                const item = el('div', 'inline-note');
                const meta = el('div', 'inline-note-meta');
                const av = el('span', 'avatar-mini', author.initials);
                av.style.background = author.color;
                meta.append(av, el('strong', '', author.name), el('span', 'muted-sm', note.createdAt.slice(0, 16).replace('T', ' ')));
                const body = el('div', 'inline-note-body', note.body);
                item.append(meta, body);
                notesWrap.appendChild(item);
            }

            // Reply form
            const replyForm = el('form', 'inline-reply-form');
            const input = document.createElement('input');
            input.type = 'text';
            input.className = 'text-input';
            input.placeholder = 'Reply to thread (uses personal GitLab PAT)…';
            const sendBtn = el('button', 'btn btn-primary btn-xs', 'Reply');
            sendBtn.type = 'submit';
            replyForm.append(input, sendBtn);
            replyForm.addEventListener('submit', (e) => {
                e.preventDefault();
                const text = input.value.trim();
                if (!text) return;
                const me = this.deps.getCurrentUser();
                disc.notes.push({
                    id: `n-${Date.now()}`,
                    authorId: me.id,
                    createdAt: new Date().toISOString(),
                    body: text,
                });
                this.deps.onToast('Reply posted to inline discussion', 'ok');
                this.render();
                this.applyLazyBlockVisuals();
            });

            notesWrap.appendChild(replyForm);
            box.appendChild(notesWrap);
        }

        return box;
    }

    buildNewDiscussionComposer(commitSha, filePath, lineNo) {
        const form = el('form', 'inline-composer');
        form.appendChild(el('div', 'inline-composer-title', `New inline discussion on ${filePath}:${lineNo}`));
        const textarea = document.createElement('textarea');
        textarea.className = 'text-area';
        textarea.rows = 3;
        textarea.placeholder = 'Write a review comment (submitted with your personal GitLab PAT)…';
        const actions = el('div', 'inline-composer-actions');
        const cancelBtn = el('button', 'btn btn-ghost btn-sm', 'Cancel');
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', () => {
            this.openComposerKey = null;
            this.render();
            this.applyLazyBlockVisuals();
        });
        const submitBtn = el('button', 'btn btn-primary btn-sm', 'Start thread');
        submitBtn.type = 'submit';
        actions.append(cancelBtn, submitBtn);
        form.append(textarea, actions);

        form.addEventListener('submit', (e) => {
            e.preventDefault();
            const text = textarea.value.trim();
            if (!text) return;
            const me = this.deps.getCurrentUser();
            const effectiveSha = commitSha === 'squashed' ? this.mr.diff.commits[0].sha : commitSha;
            this.mr.diff.discussions.push({
                id: `d-${Date.now()}`,
                commitSha: effectiveSha,
                filePath,
                lineNo,
                resolved: false,
                notes: [{
                    id: `n-${Date.now()}`,
                    authorId: me.id,
                    createdAt: new Date().toISOString(),
                    body: text,
                }],
            });
            this.openComposerKey = null;
            this.recalcMrDiscussionCount();
            this.deps.onToast(`Started inline discussion on line ${lineNo}`, 'ok');
            this.render();
            this.applyLazyBlockVisuals();
        });
        requestAnimationFrame(() => textarea.focus());
        return form;
    }

    recalcMrDiscussionCount() {
        if (!this.mr) return;
        this.mr.unresolved_discussions = this.mr.diff.discussions.filter((d) => !d.resolved).length;
    }

    toggleFileSeen(filePath, checked, { manual = true, collapseOnSeen = true } = {}) {
        if (!this.mr) return;
        if (manual) {
            if (checked) this.manuallyUnchecked.delete(filePath);
            else this.manuallyUnchecked.add(filePath);
        }
        const cp = this.getCheckpoint(this.mr.id);
        const seenFiles = { ...(cp.seenFiles || {}) };
        if (checked) seenFiles[filePath] = this.mr.headSha;
        else delete seenFiles[filePath];
        this.saveCheckpoint(this.mr.id, { headSha: this.mr.headSha, seenFiles }, { flashSaved: true });

        // Update matching DOM cards immediately without losing scroll
        this.root.querySelectorAll(`.cr-file-card[data-file-path="${CSS.escape(filePath)}"]`).forEach((card) => {
            card.classList.toggle('is-seen', checked);
            const hunks = card.querySelector('.cr-hunks');
            if (hunks && collapseOnSeen) {
                hunks.hidden = checked;
            }
            const cb = card.querySelector('.seen-checkbox-label input');
            if (cb) cb.checked = checked;
            const txt = card.querySelector('.seen-label-text');
            if (txt) txt.textContent = checked ? (manual ? 'Seen ✓' : 'Seen · Auto') : 'Seen';
        });
        this.drawMinimap();
        this.syncMinimapViewport();
    }

    /**
     * Auto-marks files as Seen as the user scrolls cleanly past them (without collapsing mid-scroll
     * to avoid layout jump, and always respecting files the user explicitly unchecked).
     */
    checkAutoSeenOnScroll(scroller) {
        if (!this.mr || this.isRestoringScroll) return;
        const curTop = scroller.scrollTop;
        const scrolledDown = curTop > this.lastScrollTop;
        this.lastScrollTop = curTop;
        if (!scrolledDown) return;

        const scrollerTop = scroller.getBoundingClientRect().top;
        const cp = this.getCheckpoint(this.mr.id);
        const seenFiles = cp.seenFiles || {};

        for (const anchor of this.fileAnchors) {
            if (seenFiles[anchor.path] || this.manuallyUnchecked.has(anchor.path)) continue;
            if (anchor.el.classList.contains('is-lazy-pending')) continue;
            const rect = anchor.el.getBoundingClientRect();
            // File has completely passed above the top edge of the scroll viewport
            if (rect.height > 20 && rect.bottom <= scrollerTop + 48) {
                this.toggleFileSeen(anchor.path, true, { manual: false, collapseOnSeen: false });
            }
        }
    }

    simulateIncomingCommit() {
        if (!this.mr) return;
        const firstProdFile = this.mr.diff.commits[0]?.files[0]?.path;
        const newSha = `e${Math.floor(100000 + Math.random() * 899999).toString(16).slice(0, 6)}`;
        this.mr.headSha = newSha;
        this.mr.commit_count += 1;
        this.mr.additions += 6;
        this.mr.diff.commits.push({
            sha: newSha,
            title: 'fix: address reviewer feedback on edge-case guard',
            authorId: this.mr.authorId,
            committedAt: new Date().toISOString(),
            additions: 6,
            deletions: 1,
            files: [
                {
                    path: firstProdFile || 'src/Service/Handler.php',
                    status: 'modified',
                    additions: 6,
                    deletions: 1,
                    hunks: [
                        {
                            header: '@@ -30,4 +30,9 @@ // follow-up commit',
                            lines: [
                                { type: 'ctx', oldNo: 30, newNo: 30, text: '        // Added in follow-up commit' },
                                { type: 'add', oldNo: null, newNo: 31, cov: 'covered', hits: 5, text: '        if ($now <= 0) {' },
                                { type: 'add', oldNo: null, newNo: 32, cov: 'covered', hits: 2, text: '            throw new \\InvalidArgumentException(\'Timestamp must be positive\');' },
                                { type: 'add', oldNo: null, newNo: 33, cov: 'covered', hits: 5, text: '        }' },
                            ],
                        },
                    ],
                },
            ],
        });

        // Auto-uncheck ONLY the file modified in the new commit; preserve "Seen" on untouched files!
        const cp = this.getCheckpoint(this.mr.id);
        const seenFiles = { ...(cp.seenFiles || {}) };
        const wasSeen = Boolean(firstProdFile && seenFiles[firstProdFile]);
        if (firstProdFile) {
            delete seenFiles[firstProdFile];
            this.manuallyUnchecked.delete(firstProdFile);
        }
        this.saveCheckpoint(this.mr.id, { headSha: newSha, seenFiles }, { flashSaved: true });

        this.deps.onToast(
            wasSeen
                ? `New commit ${newSha} arrived: auto-unchecked modified file (${firstProdFile}), preserved Seen on unchanged files.`
                : `New commit ${newSha} appended to stream (modified: ${firstProdFile}).`,
            'info',
        );
        this.render();
        this.startLazyLoadSimulation();
    }

    // --- Sublime-Style Minimap (interactive click & pointer-drag, stays active at 100%) ---

    buildMinimapShell(pos) {
        const wrap = el('aside', `cr-minimap is-${pos}`);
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

        // Pointer drag & click scrubbing (mouse + touchscreen)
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
            canvasWrap.setPointerCapture(e.pointerId);
            scrubToClientY(e.clientY);
        });
        canvasWrap.addEventListener('pointermove', (e) => {
            if (!dragging) return;
            scrubToClientY(e.clientY);
        });
        canvasWrap.addEventListener('pointerup', (e) => {
            if (dragging) {
                dragging = false;
                try { canvasWrap.releasePointerCapture(e.pointerId); } catch {}
            }
        });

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
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);

        const totalH = Math.max(1, scroller.scrollHeight);
        const scaleY = h / totalH;
        const scrollerTop = scroller.getBoundingClientRect().top;

        // Draw commit boundaries
        scroller.querySelectorAll('.cr-commit-boundary').forEach((node) => {
            const y = (node.getBoundingClientRect().top - scrollerTop + scroller.scrollTop) * scaleY;
            ctx.fillStyle = 'rgba(88, 157, 246, 0.75)';
            ctx.fillRect(0, y, w, 2.5);
        });

        // Draw test separators
        scroller.querySelectorAll('.cr-test-separator').forEach((node) => {
            const y = (node.getBoundingClientRect().top - scrollerTop + scroller.scrollTop) * scaleY;
            ctx.fillStyle = 'rgba(209, 154, 102, 0.85)';
            ctx.fillRect(4, y, w - 8, 2);
        });

        // Draw file blocks (loaded code lines vs pending stripes)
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

        // Draw inline discussion markers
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
        // Let modals handle Escape first if a modal is open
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
                const cp = this.getCheckpoint(this.mr.id);
                const currentlySeen = Boolean(cp.seenFiles && cp.seenFiles[cur.path]);
                this.toggleFileSeen(cur.path, !currentlySeen);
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
