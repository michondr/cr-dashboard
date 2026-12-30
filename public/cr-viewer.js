// Smooth CR Viewer:
// - Manifest-first lazy diff loading: fetches lightweight commit/file manifest +
//   first small subset immediately, then priority-fetches visible/jumped-to files
//   and gently preloads remaining chunks into memory + IndexedDB cache.
// - File-level DOM virtualization: only mounts diff line DOM nodes for files
//   within the viewport + overscan window (capped to a bounded subset),
//   dehydrating off-screen files into height-preserving spacers with zero scroll
//   jump and preserved composer drafts / Seen state.
// - Unified | Side-by-side diff layout, Commit-by-commit | Squashed stream,
//   Test File Placement (End/Start), Cobertura line coverage gutter + missing
//   coverage warning, inline GitLab discussions, continuous checkpoints,
//   Sublime-style minimap, Vim shortcuts, and Toggl live timer.

import { formatTimerClock, stripJiraPrefix, buildJiraIssueUrl } from './toggl.js';
import { renderCiPill, isPipelineInProgress, normalizeCiState } from './ci-status.js';
import { formatBranchFlowMeta } from './stacked.js';
import { highlightHunkLines } from './syntax.js';
import { renderMarkdown, stripMarkdownToPlainPreview } from './markdown.js';
import {
    loadViewerPrefs,
    saveViewerPrefs,
    buildSplitHunkPairs,
    orderCommitFiles,
} from './viewer-prefs.js';
import {
    INITIAL_MANIFEST_FILES,
    FETCH_BATCH_SIZE,
    DEFAULT_MAX_MOUNTED_FILES,
    estimateFileBodyHeight,
    computeVirtualWindow,
    pickNextFetchBatch,
    collectAutoSeenItems,
} from './diff-virtualizer.js';
import {
    CR_SHORTCUT_ACTIONS,
    loadShortcuts,
    matchShortcutAction,
    eventToKeyCombo,
    formatKeyCombo,
    computeSmoothScrollStep,
} from './shortcuts.js';
import { triggerApiShot } from './activity.js';

const LOCAL_CHECKPOINT_KEY = 'cr-dashboard-checkpoints-v4';
const IDB_NAME = 'cr-dashboard-diff-cache-v2';
const IDB_STORE = 'diffs';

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

const NOTE_EXTERNAL_SVG = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 2.5h4v4"/><path d="M13.5 2.5L7 9"/><path d="M12 9.5v3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3"/></svg>';
const NOTE_COPY_SVG = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M3.5 10.5h-1a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v1"/></svg>';
const NOTE_CHECK_SVG = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-6.5"/></svg>';
const COMMIT_CHEVRON_SVG = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.2 2.5L7.8 6 4.2 9.5"/></svg>';
const DISCUSSIONS_ICON_SVG = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 3.5h11a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H6.2l-3 2.5V12H2.5a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1z"/></svg>';

/**
 * Counts unresolved resolvable discussion threads on the active MR.
 */
export function countUnresolvedDiscussions(discussions) {
    if (!Array.isArray(discussions) || discussions.length === 0) return 0;
    let count = 0;
    for (const disc of discussions) {
        if (!disc || typeof disc !== 'object') continue;
        if (disc.resolvable === false) continue;
        if (disc.resolved === true) continue;
        if (Array.isArray(disc.notes) && disc.notes.length === 0) continue;
        count++;
    }
    return count;
}

/**
 * Formats the CR Viewer top-bar Discussions icon+count button metadata.
 */
export function formatDiscussionsButton(unresolvedCount, totalCount = null) {
    const unresolved = Number.isFinite(Number(unresolvedCount))
        ? Math.max(0, Math.floor(Number(unresolvedCount)))
        : 0;
    const rawTotal = totalCount == null ? unresolved : Number(totalCount);
    const total = Number.isFinite(rawTotal) ? Math.max(unresolved, Math.floor(rawTotal)) : unresolved;
    const title = total === 0
        ? 'No discussions yet — click to view'
        : `${unresolved} unresolved discussion${unresolved === 1 ? '' : 's'} (${total} total) — click to view all`;
    return {
        count: unresolved,
        total,
        hasUnresolved: unresolved > 0,
        title,
    };
}

/**
 * Formats the CR Viewer "Request changes" button label and tooltip (plain label;
 * the live unresolved count lives in the dedicated Discussions button).
 */
export function formatRequestChangesButton() {
    return {
        label: 'Request changes',
        title: 'Request changes',
    };
}

/**
 * Determines whether a discussion note was authored by the current reviewer
 * (matching session-created note IDs, verified PAT / active username, or numeric user ID).
 */
export function isOwnDiscussionNote(note, currentUser = null, sessionNoteIds = null) {
    if (!note || typeof note !== 'object') return false;
    const noteId = note.id != null ? String(note.id) : '';
    if (noteId && sessionNoteIds && typeof sessionNoteIds.has === 'function' && sessionNoteIds.has(noteId)) {
        return true;
    }
    if (!currentUser || typeof currentUser !== 'object') return false;
    const author = note.author && typeof note.author === 'object' ? note.author : {};
    const curUser = typeof currentUser.username === 'string' ? currentUser.username.trim().toLowerCase() : '';
    const authUser = typeof author.username === 'string' ? author.username.trim().toLowerCase() : '';
    if (curUser && authUser && curUser === authUser) {
        return true;
    }
    const curId = Number(currentUser.id) || 0;
    const authId = Number(author.id) || 0;
    if (curId > 0 && authId > 0 && curId === authId) {
        return true;
    }
    return false;
}

/**
 * Collects all discussion notes authored by the current reviewer for the
 * Approve / Request changes modal summary list.
 */
export function collectMyDiscussions(discussions, currentUser = null, sessionNoteIds = null, mrWebUrl = '') {
    if (!Array.isArray(discussions) || discussions.length === 0) return [];
    const items = [];
    for (const disc of discussions) {
        if (!disc || !Array.isArray(disc.notes)) continue;
        const filePath = typeof disc.file_path === 'string' && disc.file_path.trim() !== ''
            ? disc.file_path.trim()
            : null;
        const lineNo = disc.new_line ?? disc.old_line ?? disc.line_no ?? null;
        const locationLabel = filePath
            ? `${filePath}${lineNo != null ? `:${lineNo}` : ''}`
            : 'General comment';
        const resolved = Boolean(disc.resolved);
        const resolvable = disc.resolvable !== false;

        for (const note of disc.notes) {
            if (!isOwnDiscussionNote(note, currentUser, sessionNoteIds)) continue;
            items.push({
                discussionId: String(disc.id || ''),
                noteId: String(note.id || ''),
                filePath,
                lineNo,
                locationLabel,
                resolvable,
                resolved,
                body: String(note.body || ''),
                webUrl: resolveNoteWebUrl(note, mrWebUrl),
                createdAt: String(note.created_at || ''),
                updatedAt: String(note.updated_at || ''),
            });
        }
    }
    return items;
}

function normalizeDiscussionThread(disc, currentUser, sessionNoteIds, mrWebUrl) {
    if (!disc || !Array.isArray(disc.notes) || disc.notes.length === 0) return null;
    const normalizedNotes = disc.notes.map((note) => {
        const author = note && typeof note.author === 'object' && note.author ? note.author : {};
        return {
            id: String(note?.id || ''),
            body: String(note?.body || ''),
            authorId: Number(author.id) || 0,
            authorName: String(author.name || 'Reviewer'),
            authorUsername: String(author.username || ''),
            authorAvatarUrl: typeof author.avatar_url === 'string' && author.avatar_url.trim() !== ''
                ? author.avatar_url.trim()
                : null,
            createdAt: String(note?.created_at || ''),
            updatedAt: String(note?.updated_at || ''),
            webUrl: resolveNoteWebUrl(note, mrWebUrl),
            isOwn: isOwnDiscussionNote(note, currentUser, sessionNoteIds),
        };
    });
    const ownNotes = normalizedNotes.filter((n) => n.isOwn);
    const filePath = typeof disc.file_path === 'string' && disc.file_path.trim() !== ''
        ? disc.file_path.trim()
        : null;
    const lineNo = disc.new_line ?? disc.old_line ?? disc.line_no ?? null;
    const locationLabel = filePath
        ? `${filePath}${lineNo != null ? `:${lineNo}` : ''}`
        : 'General comment';

    return {
        discussionId: String(disc.id || ''),
        filePath,
        lineNo,
        locationLabel,
        resolvable: disc.resolvable !== false,
        resolved: Boolean(disc.resolved),
        webUrl: normalizedNotes[0]?.webUrl || null,
        notes: normalizedNotes,
        ownNotes,
    };
}

/**
 * Collects ALL human discussion threads on an MR (with unresolved threads
 * ordered ahead of resolved ones) for the top-bar Discussions modal.
 */
export function collectAllDiscussionThreads(discussions, currentUser = null, sessionNoteIds = null, mrWebUrl = '') {
    if (!Array.isArray(discussions) || discussions.length === 0) return [];
    const unresolved = [];
    const resolved = [];
    for (const disc of discussions) {
        const thread = normalizeDiscussionThread(disc, currentUser, sessionNoteIds, mrWebUrl);
        if (!thread) continue;
        if (thread.resolved) {
            resolved.push(thread);
        } else {
            unresolved.push(thread);
        }
    }
    return [...unresolved, ...resolved];
}

/**
 * Collects all discussion threads where the current reviewer authored at least
 * one note (root or reply), preserving the full chronological `notes[]` list
 * (including replies from other participants such as the MR author).
 */
export function collectMyDiscussionThreads(discussions, currentUser = null, sessionNoteIds = null, mrWebUrl = '') {
    if (!Array.isArray(discussions) || discussions.length === 0) return [];
    const threads = [];
    for (const disc of discussions) {
        const thread = normalizeDiscussionThread(disc, currentUser, sessionNoteIds, mrWebUrl);
        if (!thread || thread.ownNotes.length === 0) continue;
        threads.push(thread);
    }
    return threads;
}

function discussionLineMatchesHunks(disc, fileDiff) {
    if (!disc || !fileDiff || !Array.isArray(fileDiff.hunks) || fileDiff.hunks.length === 0) {
        return false;
    }
    for (const hunk of fileDiff.hunks) {
        for (const line of hunk.lines || []) {
            const oldNo = line.old_no ?? line.oldNo ?? null;
            const newNo = line.new_no ?? line.newNo ?? null;
            if (disc.new_line != null) {
                if (newNo != null && disc.new_line === newNo) return true;
            } else if (disc.old_line != null) {
                if (oldNo != null && disc.old_line === oldNo) return true;
            } else if (disc.line_no != null) {
                if (disc.line_no === newNo || (newNo == null && disc.line_no === oldNo)) return true;
            }
        }
    }
    return false;
}

/**
 * Pure 3-tier discussion placement engine guaranteeing 0 dropped human discussions:
 *  - Tier 1 (`inlineByFileKey`): discussions whose file is in `virtualItems` and
 *    whose line matches a rendered hunk line in the chosen file card.
 *  - Tier 2 (`outdatedByFileKey`): discussions whose file is in `virtualItems`
 *    but whose line no longer matches any hunk in the current diff.
 *  - Tier 3 (`mrLevel`): general MR discussions (no file position) AND outdated
 *    discussions whose file is no longer present in the current diff at all.
 */
export function classifyDiscussionPlacements(discussions, virtualItems, fileDiffCache = null, currentHeadSha = '') {
    const assignedByFileKey = new Map();
    const inlineByFileKey = new Map();
    const outdatedByFileKey = new Map();
    const mrLevel = [];

    if (!Array.isArray(discussions) || discussions.length === 0) {
        return { assignedByFileKey, inlineByFileKey, outdatedByFileKey, mrLevel, currentHeadSha };
    }

    const items = Array.isArray(virtualItems) ? virtualItems : [];
    const getCachedFile = (key) => (fileDiffCache && typeof fileDiffCache.get === 'function' ? fileDiffCache.get(key) : null);

    const pushToMap = (map, key, disc) => {
        let arr = map.get(key);
        if (!arr) {
            arr = [];
            map.set(key, arr);
        }
        arr.push(disc);
    };

    for (const disc of discussions) {
        if (!disc || !Array.isArray(disc.notes) || disc.notes.length === 0) continue;

        const candidatePaths = new Set();
        for (const p of [disc.file_path, disc.old_path, disc.position?.new_path, disc.position?.old_path]) {
            if (typeof p === 'string' && p.trim() !== '') {
                candidatePaths.add(p.trim());
            }
        }

        if (candidatePaths.size === 0) {
            mrLevel.push(disc);
            continue;
        }

        const matchingItems = items.filter(
            (it) => candidatePaths.has(it.path) || (it.oldPath && candidatePaths.has(it.oldPath)),
        );
        if (matchingItems.length === 0) {
            mrLevel.push(disc);
            continue;
        }

        // Pick a single best target file card (never duplicate a thread across commits):
        // 1) exact commit SHA match, 2) hydrated card whose hunks contain the line,
        // 3) latest commit card touching that file in the MR.
        let targetItem = null;
        if (disc.head_sha) {
            targetItem = matchingItems.find((it) => it.commitSha === disc.head_sha) || null;
        }
        if (!targetItem) {
            targetItem = matchingItems.find((it) => {
                const cached = getCachedFile(it.key);
                return cached ? discussionLineMatchesHunks(disc, cached) : false;
            }) || null;
        }
        if (!targetItem) {
            targetItem = matchingItems[matchingItems.length - 1];
        }

        pushToMap(assignedByFileKey, targetItem.key, disc);

        const cachedFile = getCachedFile(targetItem.key);
        if (cachedFile) {
            if (discussionLineMatchesHunks(disc, cachedFile)) {
                pushToMap(inlineByFileKey, targetItem.key, disc);
            } else {
                pushToMap(outdatedByFileKey, targetItem.key, disc);
            }
        }
    }

    return {
        assignedByFileKey,
        inlineByFileKey,
        outdatedByFileKey,
        mrLevel,
        currentHeadSha,
    };
}

/**
 * Computes the file-relative checkpoint offset (px from the top of the file card
 * down to the top reading line right beneath the sticky commit bar).
 */
export function computeRelativeCheckpointOffset(scrollTop, stickyOffset, cardTop, cardHeight = 0) {
    const raw = Math.round((Number(scrollTop) || 0) + (Number(stickyOffset) || 0) - (Number(cardTop) || 0));
    const maxOffset = cardHeight > 24 ? Math.round(cardHeight - 24) : Math.max(0, raw);
    return Math.max(0, Math.min(maxOffset, raw));
}

/**
 * Computes the target `scrollTop` to restore a file-relative checkpoint offset
 * so the saved row lands at the exact same reading line beneath the sticky bar.
 * Safeguards legacy checkpoints whose stored raw stream `scroll_offset` exceeds
 * the hydrated file's height by landing cleanly at the top of the saved file.
 */
export function computeRestoredScrollTop(cardTop, stickyOffset, savedOffset, cardHeight = 0, isHydrated = false) {
    const baseTop = Math.max(0, (Number(cardTop) || 0) - (Number(stickyOffset) || 0));
    const rel = Math.max(0, Number(savedOffset) || 0);
    if (isHydrated && cardHeight > 0 && rel > cardHeight) {
        return baseTop;
    }
    const clampedRel = isHydrated && cardHeight > 24 ? Math.min(rel, Math.max(0, cardHeight - 24)) : rel;
    return Math.max(0, Math.round(baseTop + clampedRel));
}

const CONTEXT_EXPAND_STEP = 20;
const CONTEXT_SHOW_ALL_THRESHOLD = 25;

/**
 * Computes the rendered display segments for a diff file, interleaving hunks,
 * previously expanded unchanged context lines (with aligned old/new line numbers),
 * and remaining collapsed gaps (`top`, `between`, `bottom`) with their expand actions.
 */
export function buildFileDisplaySegments(file, expandedLineMap = null, totalLinesOverride = null) {
    const hunks = file && Array.isArray(file.hunks) ? file.hunks : [];
    if (hunks.length === 0) {
        return [];
    }
    const canExpand = !file.binary && file.status !== 'deleted';
    const rawTotal = totalLinesOverride ?? file.total_lines ?? null;
    const totalLines = Number.isInteger(rawTotal) && rawTotal > 0 ? rawTotal : null;
    const expanded = expandedLineMap instanceof Map ? expandedLineMap : null;

    const hunkMeta = hunks.map((hunk, hunkIdx) => {
        const lines = Array.isArray(hunk.lines) ? hunk.lines : [];
        let firstNew = null;
        let lastNew = null;
        let firstOld = null;
        let adds = 0;
        let dels = 0;
        for (const l of lines) {
            const oldNo = l.old_no ?? l.oldNo ?? null;
            const newNo = l.new_no ?? l.newNo ?? null;
            if (newNo != null) {
                if (firstNew === null) firstNew = newNo;
                lastNew = newNo;
            }
            if (oldNo != null && firstOld === null) {
                firstOld = oldNo;
            }
            if (l.type === 'add') adds++;
            else if (l.type === 'del') dels++;
        }
        const newStart = firstNew ?? (Number(hunk.new_start) || 1);
        const newEnd = lastNew ?? newStart;
        const oldStart = firstOld ?? (Number(hunk.old_start) || newStart);
        const deltaBefore = oldStart - newStart;
        const deltaAfter = deltaBefore + (dels - adds);
        return { hunk, hunkIdx, newStart, newEnd, deltaBefore, deltaAfter };
    });

    const buildGapActions = (kind, from, to) => {
        const count = to - from + 1;
        if (count <= 0) return [];
        if (kind === 'top') {
            if (count <= CONTEXT_SHOW_ALL_THRESHOLD) {
                return [{ label: `↑ Show all ${count} hidden lines`, from, to, direction: 'up', kind }];
            }
            return [
                { label: `↑ Expand ${CONTEXT_EXPAND_STEP} lines`, from: to - CONTEXT_EXPAND_STEP + 1, to, direction: 'up', kind },
                { label: `↑ Show all ${count} lines`, from, to, direction: 'up', kind },
            ];
        }
        if (kind === 'bottom') {
            if (count <= CONTEXT_SHOW_ALL_THRESHOLD) {
                return [{ label: `↓ Show all ${count} hidden lines`, from, to, direction: 'down', kind }];
            }
            return [
                { label: `↓ Expand ${CONTEXT_EXPAND_STEP} lines`, from, to: from + CONTEXT_EXPAND_STEP - 1, direction: 'down', kind },
                { label: `↓ Show all ${count} remaining`, from, to, direction: 'down', kind },
            ];
        }
        if (count <= CONTEXT_SHOW_ALL_THRESHOLD) {
            return [{ label: `↕ Expand all ${count} hidden lines`, from, to, direction: 'all', kind }];
        }
        return [
            { label: `↑ Expand ${CONTEXT_EXPAND_STEP} up`, from: to - CONTEXT_EXPAND_STEP + 1, to, direction: 'up', kind },
            { label: `↕ Show all ${count}`, from, to, direction: 'all', kind },
            { label: `↓ Expand ${CONTEXT_EXPAND_STEP} down`, from, to: from + CONTEXT_EXPAND_STEP - 1, direction: 'down', kind },
        ];
    };

    const segments = [];
    const emitRange = (rangeStart, rangeEnd, oldDelta, kind) => {
        if (!canExpand || rangeEnd < rangeStart) return;
        let cursor = rangeStart;
        while (cursor <= rangeEnd) {
            if (expanded && expanded.has(cursor)) {
                const ctxLines = [];
                while (cursor <= rangeEnd && expanded.has(cursor)) {
                    ctxLines.push({
                        type: 'ctx',
                        old_no: cursor + oldDelta,
                        new_no: cursor,
                        text: expanded.get(cursor),
                        expanded: true,
                    });
                    cursor++;
                }
                segments.push({ type: 'context', lines: ctxLines, startLine: ctxLines[0].new_no });
            } else {
                const subStart = cursor;
                while (cursor <= rangeEnd && !(expanded && expanded.has(cursor))) {
                    cursor++;
                }
                const subEnd = cursor - 1;
                const subKind = kind === 'top' && subStart === 1
                    ? 'top'
                    : (kind === 'bottom' && totalLines !== null && subEnd === totalLines ? 'bottom' : 'between');
                segments.push({
                    type: 'gap',
                    kind: subKind,
                    from: subStart,
                    to: subEnd,
                    count: subEnd - subStart + 1,
                    actions: buildGapActions(subKind, subStart, subEnd),
                });
            }
        }
    };

    // 1. Gap above first hunk (lines 1 .. firstHunk.newStart - 1)
    if (hunkMeta[0].newStart > 1) {
        emitRange(1, hunkMeta[0].newStart - 1, hunkMeta[0].deltaBefore, 'top');
    }

    // 2. Each hunk + gap between consecutive hunks
    for (let i = 0; i < hunkMeta.length; i++) {
        const cur = hunkMeta[i];
        const prevSeg = segments[segments.length - 1];
        const showHunkHeader = !(prevSeg && prevSeg.type === 'context' && prevSeg.lines[prevSeg.lines.length - 1].new_no === cur.newStart - 1);
        segments.push({
            type: 'hunk',
            hunk: cur.hunk,
            hunkIdx: cur.hunkIdx,
            showHeader: showHunkHeader,
        });
        if (i + 1 < hunkMeta.length) {
            const next = hunkMeta[i + 1];
            if (next.newStart > cur.newEnd + 1) {
                emitRange(cur.newEnd + 1, next.newStart - 1, next.deltaBefore, 'between');
            }
        }
    }

    // 3. Gap below last hunk (lastHunk.newEnd + 1 .. totalLines)
    const last = hunkMeta[hunkMeta.length - 1];
    if (totalLines !== null && totalLines > last.newEnd) {
        emitRange(last.newEnd + 1, totalLines, last.deltaAfter, 'bottom');
    }

    return segments;
}

/**
 * Builds a piecewise-linear mapping between document scroll Y and minimap
 * canvas Y that inserts a clean visual separation gap between commit sections
 * in Commit-by-commit mode while keeping viewport lens & click/scrub accurate.
 */
export function computeMinimapLayout(totalH, canvasH, commitSections = [], { minGapPx = 4, maxGapPx = 14 } = {}) {
    const safeTotalH = Math.max(1, Number(totalH) || 1);
    const safeCanvasH = Math.max(1, Number(canvasH) || 1);
    const commits = Array.isArray(commitSections)
        ? [...commitSections].sort((a, b) => (a.docTop || 0) - (b.docTop || 0))
        : [];
    const n = commits.length;
    const gapCount = n > 1 ? n - 1 : 0;
    const gapPx = gapCount > 0
        ? Math.max(minGapPx, Math.min(maxGapPx, Math.floor((safeCanvasH * 0.35) / gapCount)))
        : 0;
    const availH = Math.max(1, safeCanvasH - gapCount * gapPx);
    const scaleY = availH / safeTotalH;

    const docYToCanvasY = (docY) => {
        const clamped = Math.max(0, Math.min(safeTotalH, Number(docY) || 0));
        let gapsBefore = 0;
        for (let k = 1; k < n; k++) {
            if (clamped >= commits[k].docTop) {
                gapsBefore++;
            } else {
                break;
            }
        }
        return clamped * scaleY + gapsBefore * gapPx;
    };

    const canvasYToDocY = (canvasY) => {
        const clamped = Math.max(0, Math.min(safeCanvasH, Number(canvasY) || 0));
        if (gapCount === 0) {
            return (clamped / safeCanvasH) * safeTotalH;
        }
        for (let k = 1; k < n; k++) {
            const gapStart = commits[k].docTop * scaleY + (k - 1) * gapPx;
            const gapEnd = gapStart + gapPx;
            if (clamped < gapStart) {
                return Math.max(0, Math.min(safeTotalH, (clamped - (k - 1) * gapPx) / scaleY));
            }
            if (clamped <= gapEnd) {
                return commits[k].docTop;
            }
        }
        return Math.max(0, Math.min(safeTotalH, (clamped - gapCount * gapPx) / scaleY));
    };

    const commitBlocks = commits.map((c, k) => {
        const mapTop = c.docTop * scaleY + k * gapPx;
        const nextDocTop = k + 1 < n ? commits[k + 1].docTop : safeTotalH;
        const mapBottom = nextDocTop * scaleY + k * gapPx;
        const gapTop = k > 0 ? mapTop - gapPx : mapTop;
        return {
            ...c,
            mapTop,
            mapBottom,
            gapTop,
            hitTop: k === 0 ? Math.min(mapTop, 0) : gapTop,
            hitBottom: k + 1 < n ? mapBottom : safeCanvasH,
        };
    });

    const hitTestCommit = (canvasY) => {
        if (commitBlocks.length === 0) return null;
        const y = Math.max(0, Math.min(safeCanvasH, Number(canvasY) || 0));
        for (const block of commitBlocks) {
            if (y >= block.hitTop && y <= block.hitBottom) {
                return block;
            }
        }
        return commitBlocks[commitBlocks.length - 1];
    };

    return {
        totalH: safeTotalH,
        canvasH: safeCanvasH,
        gapPx,
        scaleY,
        commitBlocks,
        docYToCanvasY,
        canvasYToDocY,
        hitTestCommit,
    };
}

/**
 * Resolves a safe author avatar URL, preferring `author.avatar_url` and
 * falling back to matching `id` or `username` in the dashboard's `allUsers` list.
 */
export function resolveNoteAuthorAvatarUrl(author, allUsers = null) {
    const normalizeUrl = (val) => {
        if (typeof val !== 'string') return null;
        const trimmed = val.trim();
        if (trimmed === '') return null;
        if (
            /^https?:\/\//i.test(trimmed)
            || /^data:image\//i.test(trimmed)
            || (trimmed.startsWith('/') && !trimmed.startsWith('//'))
        ) {
            return trimmed;
        }
        return null;
    };

    const raw = author && typeof author === 'object' ? author : {};
    const direct = normalizeUrl(raw.avatar_url ?? raw.authorAvatarUrl ?? null);
    if (direct) return direct;

    if (Array.isArray(allUsers) && allUsers.length > 0) {
        const targetId = Number(raw.id ?? raw.authorId) || 0;
        const targetUser = String(raw.username ?? raw.authorUsername ?? '').trim().toLowerCase();
        for (const u of allUsers) {
            if (!u || typeof u !== 'object') continue;
            const idMatch = targetId > 0 && Number(u.id) === targetId;
            const userMatch = targetUser !== '' && String(u.username || '').trim().toLowerCase() === targetUser;
            if (idMatch || userMatch) {
                const found = normalizeUrl(u.avatar_url);
                if (found) return found;
            }
        }
    }

    return null;
}

/**
 * Builds a circular author avatar `<img>` element for discussion notes with
 * automatic fallback to an initials `.avatar-mini` pill when missing or broken.
 */
export function buildNoteAvatarElement(author, allUsers = null, { xs = false } = {}) {
    const raw = author && typeof author === 'object' ? author : {};
    const authorName = String(raw.name ?? raw.authorName ?? 'Reviewer').trim() || 'Reviewer';
    const initials = authorName.split(/\s+/).map((w) => w[0] || '').join('').slice(0, 2).toUpperCase() || '?';
    const makeFallback = () => {
        const pill = el('span', `avatar-mini${xs ? ' is-xs' : ''}`, initials);
        pill.style.background = 'var(--accent)';
        pill.title = authorName;
        return pill;
    };

    const avatarUrl = resolveNoteAuthorAvatarUrl(raw, allUsers);
    if (!avatarUrl) {
        return makeFallback();
    }

    const img = document.createElement('img');
    img.className = `cr-note-avatar${xs ? ' is-xs' : ''}`;
    img.src = avatarUrl;
    img.alt = authorName;
    img.title = authorName;
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => {
        if (img.parentNode) {
            img.replaceWith(makeFallback());
        }
    }, { once: true });
    return img;
}

/**
 * Resolves the canonical file path to copy from a CR Viewer file header
 * (`new_path` -> `path` -> `old_path`).
 */
export function resolveFileCopyPath(fileMeta) {
    if (!fileMeta || typeof fileMeta !== 'object') return '';
    return String(fileMeta.new_path || fileMeta.path || fileMeta.old_path || '').trim();
}

/**
 * Resolves a GitLab note permalink (`<mr.web_url>#note_<id>`) from the note's
 * backend `web_url` field with safe fallback to the MR's `web_url` + numeric ID.
 */
export function resolveNoteWebUrl(note, mrWebUrl = '') {
    if (note && typeof note.web_url === 'string' && note.web_url.trim() !== '') {
        return note.web_url.trim();
    }
    const base = String(mrWebUrl || '').trim().replace(/\/+$/, '');
    const id = note && note.id != null ? String(note.id).trim() : '';
    if (base && /^\d+$/.test(id)) {
        return `${base}#note_${id}`;
    }
    return null;
}

/**
 * Copies text to the clipboard using `navigator.clipboard.writeText` when
 * available in secure contexts, automatically falling back to a temporary
 * `<textarea>` + `document.execCommand('copy')` on plain HTTP origins.
 */
export async function copyTextToClipboard(text, env = {}) {
    const value = String(text ?? '');
    if (!value) return false;
    const nav = env.navigator !== undefined ? env.navigator : (typeof navigator !== 'undefined' ? navigator : null);
    const doc = env.document !== undefined ? env.document : (typeof document !== 'undefined' ? document : null);

    if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
        try {
            await nav.clipboard.writeText(value);
            return true;
        } catch {
            // Fall through to execCommand('copy') fallback (common on non-HTTPS origins)
        }
    }

    if (!doc || typeof doc.createElement !== 'function' || !doc.body) {
        return false;
    }

    const ta = doc.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.left = '-9999px';
    ta.style.opacity = '0';
    doc.body.appendChild(ta);
    try {
        ta.focus();
        ta.select();
        if (typeof ta.setSelectionRange === 'function') {
            ta.setSelectionRange(0, value.length);
        }
        return typeof doc.execCommand === 'function' ? Boolean(doc.execCommand('copy')) : false;
    } catch {
        return false;
    } finally {
        if (ta.parentNode) {
            ta.parentNode.removeChild(ta);
        }
    }
}

export class CrViewerController {
    constructor(deps) {
        this.deps = deps;
        this.root = deps.root;
        this.cache = new DiffBlockCache();
        this.mr = null;
        this.openToken = 0;
        this.diffToken = 0;

        this.prefs = loadViewerPrefs();
        this.diffMode = this.prefs.defaultDiffMode || 'commits';
        this.diffLayout = this.prefs.diffLayout || 'unified';

        this.diffState = null;
        this.manifest = null;
        this.fileDiffCache = new Map(); // fileKey -> full file payload with hunks
        this.syntaxCache = new Map(); // `${fileKey}::${hunkIdx}` -> Map<lineObj, safeHtml>
        this.expandedLinesByFile = new Map(); // fileKey -> Map<newLineNo, text>
        this.fileTotalLinesByKey = new Map(); // fileKey -> total line count
        this.virtualItems = [];
        this.virtualByKey = new Map();
        this.priorityKeys = new Set();
        this.inFlightKeys = new Set();
        this.fetchLoopRunning = false;
        this.userScrolledToBottom = false;
        this.virtualRaf = null;
        this.minimapRaf = null;
        this.commitHeaderObserver = null;
        this.mrDescription = '';
        this.descriptionCollapsed = false;
        this.expandedCommitShas = new Set();
        this.minimapLayout = null;
        this.hoveredCommitSha = null;

        this.coverage = null;
        this.discussions = [];
        this.discussionsLoaded = false;
        this.checkpoint = null;
        this.checkpointFallback = false;
        this.checkpointFallbackReason = '';

        this.localCheckpoints = loadLocalCheckpoints();
        this.manuallyUnchecked = new Set();
        this.lastScrollTop = 0;
        this.userScrolledToBottom = false;
        clearTimeout(this.branchCopyTimer);
        this.branchCopyTimer = null;
        this.isRestoringScroll = false;
        this.checkpointRestored = false;
        this.checkpointLoaded = false;
        this.initialLoadsSettled = false;
        this.pendingRestoreAnchor = null;
        this.savedCheckpointTarget = null;
        this.preserveCheckpointOnJump = false;
        this.restoreScrollUnlockTimer = null;
        this.lastSavedFlashTimer = null;
        this.scrollSaveTimer = null;
        this.scrollSyncRaf = null;
        this.activeFileIndex = 0;
        this.activeCommitIndex = 0;
        this.lockedCommitNavIndex = null;
        this.lockedCommitNavScrollTop = null;
        this.fileAnchors = [];
        this.openComposerKey = null;
        this.composerDrafts = new Map();
        this.discussionCollapsedOverrides = new Map();
        this.sessionNoteIds = new Set();
        this.editingNoteKey = null;
        this.editingNoteFileKey = null;
        this.editingNoteDraft = '';
        this.editingNoteError = '';
        this.confirmDeleteNoteKey = null;
        this.confirmDeleteFileKey = null;
        this.deletingNoteError = '';
        this.showVimHelp = false;
        this.shortcuts = loadShortcuts();
        this.heldScrollKeys = new Map();
        this.keyScrollRaf = null;
        this.keyScrollLastTs = 0;
        this.pipelinePollTimer = null;
        this.pipelinePollInFlight = false;
        this.pipelinePollCount = 0;
        this.pipelinePollMs = Number(deps.pipelinePollMs) > 0 ? Number(deps.pipelinePollMs) : 25_000;
        this.coverageRefreshInFlight = false;

        this.boundKeydown = (e) => this.handleKeydown(e);
        this.boundKeyup = (e) => this.handleKeyup(e);
        this.boundStopKeyScroll = () => this.stopKeyScrollLoop();
        this.boundVisibilityChange = () => {
            this.stopKeyScrollLoop();
            if (!this.mr) return;
            if (document.hidden) {
                this.stopPipelinePolling();
            } else {
                this.syncPipelinePolling();
            }
        };
        this.vimHelpDownOutside = false;
        this.boundVimHelpPointerDown = (e) => {
            if (!this.mr || !this.showVimHelp) {
                this.vimHelpDownOutside = false;
                return;
            }
            const pop = this.root.querySelector('#vim-help-popover');
            const toggleBtn = this.root.querySelector('#btn-cr-vim-help');
            const inPop = Boolean(pop && pop.contains(e.target));
            const inBtn = Boolean(toggleBtn && toggleBtn.contains(e.target));
            this.vimHelpDownOutside = !inPop && !inBtn;
        };
        this.boundVimHelpClick = (e) => {
            if (!this.mr || !this.showVimHelp) {
                this.vimHelpDownOutside = false;
                return;
            }
            const pop = this.root.querySelector('#vim-help-popover');
            const toggleBtn = this.root.querySelector('#btn-cr-vim-help');
            const inPop = Boolean(pop && pop.contains(e.target));
            const inBtn = Boolean(toggleBtn && toggleBtn.contains(e.target));
            const shouldClose = this.vimHelpDownOutside && !inPop && !inBtn;
            this.vimHelpDownOutside = false;
            if (shouldClose) {
                this.showVimHelp = false;
                this.renderVimHelpOverlay();
            }
        };
        this.boundResize = () => {
            if (this.mr) {
                this.syncAllCommitStickyHeights();
                this.scheduleVirtualUpdate();
                this.scheduleMinimapDraw();
            }
        };
        window.addEventListener('keydown', this.boundKeydown);
        window.addEventListener('keyup', this.boundKeyup);
        window.addEventListener('blur', this.boundStopKeyScroll);
        document.addEventListener('visibilitychange', this.boundVisibilityChange);
        document.addEventListener('pointerdown', this.boundVimHelpPointerDown);
        document.addEventListener('mousedown', this.boundVimHelpPointerDown);
        document.addEventListener('click', this.boundVimHelpClick);
        window.addEventListener('resize', this.boundResize);
        window.addEventListener('beforeunload', () => this.flushCheckpointBeacon());
    }

    isOpen() {
        return this.mr !== null;
    }

    getDiscussions() {
        return Array.isArray(this.discussions) ? this.discussions : [];
    }

    rehydrateFilesForPath(filePath) {
        for (const item of this.virtualItems) {
            if (!filePath || item.path === filePath) {
                if (item.mounted) {
                    this.rehydrateSingleItem(item.key);
                }
            }
        }
        this.refreshItemHeaderBadges();
        this.scheduleMinimapDraw();
    }

    async deleteDiscussionNoteById(discussionId, noteId, { silentToast = false } = {}) {
        if (!this.mr) {
            return { ok: false, error: 'No active merge request.' };
        }
        const pat = this.deps.getPersonalPat ? this.deps.getPersonalPat() : '';
        if (!pat) {
            if (this.deps.onOpenSettings) this.deps.onOpenSettings('gitlab');
            return { ok: false, error: 'Personal GitLab PAT required to delete notes.' };
        }
        try {
            triggerApiShot('gitlab');
            const resp = await fetch(
                `/api/mrs/${encodeURIComponent(String(this.mr.id))}/discussions/${encodeURIComponent(String(discussionId))}/notes/${encodeURIComponent(String(noteId))}`,
                {
                    method: 'DELETE',
                    headers: { 'X-GitLab-Token': pat },
                },
            );
            const respBody = await resp.json().catch(() => ({}));
            if (respBody.vpn_down && this.deps.onVpnDown) {
                this.deps.onVpnDown(respBody.error || 'GitLab unreachable.');
                return { ok: false, error: respBody.error || 'GitLab unreachable.' };
            }
            if (!resp.ok || !respBody.ok) {
                return { ok: false, error: respBody.error || `Failed to delete note (HTTP ${resp.status}).` };
            }
            const disc = this.discussions.find((d) => String(d.id) === String(discussionId));
            const filePath = disc && typeof disc.file_path === 'string' ? disc.file_path : null;
            if (disc) {
                disc.notes = (disc.notes || []).filter((n) => String(n.id) !== String(noteId));
                if (disc.notes.length === 0) {
                    this.discussions = this.discussions.filter((d) => String(d.id) !== String(discussionId));
                }
            }
            this.sessionNoteIds.delete(String(noteId));
            if (this.confirmDeleteNoteKey === `${discussionId}::${noteId}`) {
                this.confirmDeleteNoteKey = null;
                this.confirmDeleteFileKey = null;
                this.deletingNoteError = '';
            }
            if (this.editingNoteKey === `${discussionId}::${noteId}`) {
                this.editingNoteKey = null;
                this.editingNoteFileKey = null;
                this.editingNoteDraft = '';
                this.editingNoteError = '';
            }
            this.recomputeDiscussionPlacements();
            this.renderMrDiscussionsSection();
            this.rehydrateFilesForPath(filePath);
            if (!silentToast) {
                this.deps.onToast?.('Discussion note deleted', 'info');
            }
            return { ok: true };
        } catch (err) {
            return { ok: false, error: err && err.message ? err.message : 'Failed to delete note.' };
        }
    }

    async setDiscussionResolvedById(discussionId, nextResolved, { silentToast = false } = {}) {
        if (!this.mr) {
            return { ok: false, error: 'No active merge request.' };
        }
        const pat = this.deps.getPersonalPat ? this.deps.getPersonalPat() : '';
        if (!pat) {
            if (this.deps.onOpenSettings) this.deps.onOpenSettings('gitlab');
            return { ok: false, error: 'Personal GitLab PAT required to resolve discussions.' };
        }
        const resolvedBool = Boolean(nextResolved);
        try {
            triggerApiShot('gitlab');
            const resp = await fetch(
                `/api/mrs/${encodeURIComponent(String(this.mr.id))}/discussions/${encodeURIComponent(String(discussionId))}`,
                {
                    method: 'PATCH',
                    headers: {
                        'Content-Type': 'application/json',
                        'X-GitLab-Token': pat,
                    },
                    body: JSON.stringify({ resolved: resolvedBool }),
                },
            );
            const respBody = await resp.json().catch(() => ({}));
            if (respBody.vpn_down && this.deps.onVpnDown) {
                this.deps.onVpnDown(respBody.error || 'GitLab unreachable.');
                return { ok: false, error: respBody.error || 'GitLab unreachable.' };
            }
            if (!resp.ok || !respBody.ok) {
                return { ok: false, error: respBody.error || `Failed to update discussion (HTTP ${resp.status}).` };
            }
            const disc = this.discussions.find((d) => String(d.id) === String(discussionId));
            const filePath = disc && typeof disc.file_path === 'string' ? disc.file_path : null;
            if (disc) {
                disc.resolved = resolvedBool;
                this.discussionCollapsedOverrides.set(String(disc.id), resolvedBool);
            }
            this.recomputeDiscussionPlacements();
            this.renderMrDiscussionsSection();
            this.rehydrateFilesForPath(filePath);
            if (!silentToast) {
                this.deps.onToast?.(resolvedBool ? 'Discussion thread resolved' : 'Discussion thread reopened', 'info');
            }
            return { ok: true, resolved: resolvedBool };
        } catch (err) {
            return { ok: false, error: err && err.message ? err.message : 'Failed to update discussion.' };
        }
    }

    getCurrentReviewerIdentity() {
        const verified = this.deps.getVerifiedPatUser ? this.deps.getVerifiedPatUser() : null;
        if (verified && (verified.username || verified.id)) {
            return verified;
        }
        const active = this.deps.getActiveUser ? this.deps.getActiveUser() : null;
        return active && (active.username || active.id) ? active : null;
    }

    async setDiffMode(nextMode, { persist = true } = {}) {
        const normalized = nextMode === 'squashed' ? 'squashed' : 'commits';
        if (this.diffMode === normalized) return;
        this.diffMode = normalized;
        if (persist) {
            this.prefs = saveViewerPrefs({ ...this.prefs, defaultDiffMode: normalized });
        }
        if (!this.mr) return;
        const diffToken = ++this.diffToken;
        this.resetDiffRuntimeState(this.mr);
        this.render();
        await this.loadDiffManifestAndStream(this.mr, diffToken);
    }

    setDiffLayout(nextLayout, { persist = true } = {}) {
        const normalized = nextLayout === 'split' ? 'split' : 'unified';
        if (this.diffLayout === normalized) return;
        const prevScroll = this.root.querySelector('#cr-diff-scroll')?.scrollTop || 0;
        this.diffLayout = normalized;
        if (persist) {
            this.prefs = saveViewerPrefs({ ...this.prefs, diffLayout: normalized });
        }
        if (!this.mr) return;
        // Recompute estimates for unmeasured items & rehydrate only mounted files!
        for (const item of this.virtualItems) {
            item.measuredHeight = null;
            item.estimatedHeight = estimateFileBodyHeight(item.meta, normalized);
            if (!item.mounted && !item.collapsed) {
                item.bodyEl.style.minHeight = `${item.estimatedHeight}px`;
            }
        }
        this.rehydrateMountedItems();
        const scrollerAfter = this.root.querySelector('#cr-diff-scroll');
        if (scrollerAfter) {
            scrollerAfter.scrollTop = prevScroll;
            this.updateVirtualWindow();
            this.syncMinimapViewport();
        }
    }

    refreshPrefs() {
        const prevPrefs = this.prefs || {};
        const nextPrefs = loadViewerPrefs();
        this.prefs = nextPrefs;
        if (!this.mr) return;

        const nextMode = nextPrefs.defaultDiffMode === 'squashed' ? 'squashed' : 'commits';
        const nextLayout = nextPrefs.diffLayout === 'split' ? 'split' : 'unified';
        const modeChanged = nextMode !== this.diffMode;
        const layoutChanged = nextLayout !== this.diffLayout;
        const minimapChanged = (nextPrefs.minimapPosition || 'right') !== (prevPrefs.minimapPosition || 'right');
        const placementChanged = (nextPrefs.testPlacement || 'end') !== (prevPrefs.testPlacement || 'end');
        const patternsChanged = JSON.stringify(nextPrefs.testPatterns || []) !== JSON.stringify(prevPrefs.testPatterns || []);

        if (modeChanged) {
            this.diffLayout = nextLayout;
            void this.setDiffMode(nextMode, { persist: false });
            return;
        }

        if (layoutChanged && !minimapChanged && !placementChanged && !patternsChanged) {
            this.setDiffLayout(nextLayout, { persist: false });
            return;
        }

        const prevScroll = this.root.querySelector('#cr-diff-scroll')?.scrollTop || 0;
        this.diffLayout = nextLayout;
        this.render();
        this.renderDiffShell();
        const scrollerAfter = this.root.querySelector('#cr-diff-scroll');
        if (scrollerAfter) {
            scrollerAfter.scrollTop = prevScroll;
        }
        this.updateVirtualWindow();
        this.scheduleMinimapDraw();
    }

    refreshShortcuts() {
        this.shortcuts = loadShortcuts();
        this.stopKeyScrollLoop();
        if (this.mr) {
            this.renderBranchFlow();
            if (this.showVimHelp) {
                this.renderVimHelpOverlay();
            }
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
        const diffToken = ++this.diffToken;
        this.mr = mr;
        this.prefs = loadViewerPrefs();
        this.shortcuts = loadShortcuts();
        this.stopKeyScrollLoop();
        this.stopPipelinePolling();
        this.pipelinePollCount = 0;
        this.coverageRefreshInFlight = false;
        this.diffMode = this.prefs.defaultDiffMode || 'commits';
        this.diffLayout = this.prefs.diffLayout || 'unified';
        this.activeCommitIndex = 0;
        this.lockedCommitNavIndex = null;
        this.lockedCommitNavScrollTop = null;
        this.localCheckpoints = loadLocalCheckpoints();
        this.manuallyUnchecked = new Set();
        this.lastScrollTop = 0;
        this.userScrolledToBottom = false;
        clearTimeout(this.branchCopyTimer);
        this.branchCopyTimer = null;
        this.checkpointRestored = false;
        this.checkpointLoaded = false;
        this.initialLoadsSettled = false;
        this.pendingRestoreAnchor = null;
        this.savedCheckpointTarget = null;
        this.preserveCheckpointOnJump = false;
        clearTimeout(this.restoreScrollUnlockTimer);
        clearTimeout(this.scrollSaveTimer);
        this.openComposerKey = null;
        this.composerDrafts = new Map();
        this.showVimHelp = false;
        this.discussionCollapsedOverrides = new Map();
        this.sessionNoteIds = new Set();
        this.editingNoteKey = null;
        this.editingNoteFileKey = null;
        this.editingNoteDraft = '';
        this.editingNoteError = '';
        this.confirmDeleteNoteKey = null;
        this.confirmDeleteFileKey = null;
        this.deletingNoteError = '';
        this.mrDescription = typeof mr.description === 'string' ? mr.description : '';
        this.descriptionCollapsed = false;
        this.mrDiscussionsCollapsed = null;
        this.discussionPlacements = null;
        this.expandedCommitShas = new Set();
        this.minimapLayout = null;
        this.hoveredCommitSha = null;
        this.resetDiffRuntimeState(mr);

        this.coverage = null;
        this.discussions = [];
        this.discussionsLoaded = false;
        this.checkpoint = this.getLocalCheckpoint(mr.id);
        this.checkpointFallback = false;
        this.checkpointFallbackReason = '';

        const timerInfo = this.deps.togglTimer.enterMr(mr.id);
        if (timerInfo.resumed) {
            this.deps.onToast(`Toggl timer auto-resumed for !${mr.iid} at ${formatTimerClock(timerInfo.elapsedSec)}`, 'info');
        }

        this.root.hidden = false;
        document.body.classList.add('cr-open');
        this.render();
        this.syncPipelinePolling();

        await Promise.all([
            this.loadCheckpointFromServer(mr, token),
            this.loadCoverage(mr, token),
            this.loadDiscussions(mr, token),
            this.loadDiffManifestAndStream(mr, diffToken),
        ]);

        if (token !== this.openToken || !this.mr) return;
        this.initialLoadsSettled = true;
        this.syncSeenStateToShell();
        this.updateCheckpointStatusBadge(false);
        this.restoreCheckpointPosition();
        this.settlePendingRestoreIfReady();
    }

    resetDiffRuntimeState(mr) {
        this.disconnectCommitHeaderObserver();
        this.manifest = null;
        this.fileDiffCache = new Map();
        this.syntaxCache = new Map();
        this.expandedLinesByFile = new Map();
        this.fileTotalLinesByKey = new Map();
        this.virtualItems = [];
        this.virtualByKey = new Map();
        this.fileAnchors = [];
        this.priorityKeys = new Set();
        this.inFlightKeys = new Set();
        this.fetchLoopRunning = false;
        this.userScrolledToBottom = false;
        this.diffState = {
            head_sha: mr?.head_sha || '',
            base_sha: null,
            target_branch: mr?.target_branch || 'master',
            total_blocks: Math.max(1, mr?.commit_count || 1),
            loaded_blocks: 0,
            loading: true,
            error: null,
            complete: false,
        };
    }

    async close({ immediate = false, historyMode = 'push' } = {}) {
        if (!this.mr) return;
        this.stopKeyScrollLoop();
        this.stopPipelinePolling();
        this.coverageRefreshInFlight = false;
        clearTimeout(this.scrollSaveTimer);
        clearTimeout(this.restoreScrollUnlockTimer);
        clearTimeout(this.branchCopyTimer);
        this.branchCopyTimer = null;
        this.userScrolledToBottom = false;
        this.pendingRestoreAnchor = null;
        this.savedCheckpointTarget = null;
        this.preserveCheckpointOnJump = false;
        if (this.checkpointLoaded && !this.isRestoringScroll) {
            if (immediate) {
                if (this.checkpoint) {
                    const payload = this.buildCheckpointPayload();
                    this.checkpoint = { ...this.checkpoint, ...payload };
                    this.saveLocalCheckpoint(this.mr.id, this.checkpoint);
                }
                this.flushCheckpointBeacon();
            } else {
                await this.persistCheckpointImmediate();
            }
        }
        this.openToken++;
        this.diffToken++;
        this.disconnectCommitHeaderObserver();
        this.hideMinimapCommitPopover();
        if (this.scrollSyncRaf !== null) {
            cancelAnimationFrame(this.scrollSyncRaf);
            this.scrollSyncRaf = null;
        }
        if (this.virtualRaf !== null) {
            cancelAnimationFrame(this.virtualRaf);
            this.virtualRaf = null;
        }
        if (this.minimapRaf !== null) {
            cancelAnimationFrame(this.minimapRaf);
            this.minimapRaf = null;
        }
        this.deps.togglTimer.leaveViewer();
        this.mr = null;
        this.virtualItems = [];
        this.virtualByKey = new Map();
        this.fileAnchors = [];
        this.root.hidden = true;
        document.body.classList.remove('cr-open');
        this.deps.onClose({ historyMode });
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

    // --- Backend Data Loading (Manifest-First + Lazy Per-File Chunk Queue) ---

    diffCacheKey(mrId, headSha, mode, targetBranch = '') {
        return `mr:${mrId}:${headSha || 'latest'}:${targetBranch || 'master'}:${mode}:manifest-v4`;
    }

    async loadDiffManifestAndStream(mr, token) {
        const cacheKey = this.diffCacheKey(mr.id, mr.head_sha, this.diffMode, mr.target_branch);
        const cached = await this.cache.get(cacheKey);
        if (token !== this.diffToken) return;

        if (cached && cached.manifest && cached.complete && cached.filesByKey) {
            this.manifest = cached.manifest;
            if (typeof cached.manifest.description === 'string') {
                this.mrDescription = cached.manifest.description;
            }
            this.syncMrTargetMetaFromManifest(cached.manifest);
            this.fileDiffCache = new Map(Object.entries(cached.filesByKey));
            const totalFiles = Math.max(0, Number(this.manifest.total_files) || this.fileDiffCache.size);
            this.diffState = {
                head_sha: this.manifest.head_sha || mr.head_sha || '',
                base_sha: this.manifest.base_sha ?? null,
                target_branch: this.manifest.target_branch || mr.target_branch || 'master',
                total_blocks: Math.max(1, totalFiles),
                loaded_blocks: Math.max(1, totalFiles),
                loading: false,
                error: null,
                complete: true,
            };
            this.renderDiffShell();
            this.restoreCheckpointPosition();
            this.updateVirtualWindow();
            this.updateCachePill();
            this.scheduleMinimapDraw();
            return;
        }

        const patterns = (this.prefs.testPatterns || []).join(',');
        const params = new URLSearchParams({
            manifest: '1',
            mode: this.diffMode,
            initial_limit: String(INITIAL_MANIFEST_FILES),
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
            if (token !== this.diffToken) return;
            this.diffState = {
                ...this.diffState,
                loading: false,
                error: `Failed to fetch diff manifest: ${err.message}`,
            };
            this.renderDiffShell();
            return;
        }

        if (token !== this.diffToken) return;
        if (!resp.ok) {
            this.diffState = {
                ...this.diffState,
                loading: false,
                error: body.error || `Unable to load diff (HTTP ${resp.status}).`,
            };
            this.renderDiffShell();
            return;
        }

        if (typeof body.description === 'string') {
            this.mrDescription = body.description;
        }
        this.manifest = {
            mode: body.mode || this.diffMode,
            head_sha: body.head_sha || mr.head_sha || '',
            base_sha: body.base_sha ?? null,
            target_branch: body.target_branch || mr.target_branch || 'master',
            source_branch: body.source_branch ?? mr.source_branch ?? null,
            is_non_default_target: typeof body.is_non_default_target === 'boolean'
                ? body.is_non_default_target
                : Boolean(mr.is_non_default_target),
            target_mr: body.target_mr ?? mr.target_mr ?? null,
            description: this.mrDescription,
            total_files: Math.max(0, Number(body.total_files ?? body.total_blocks) || 0),
            commits: Array.isArray(body.commits) ? body.commits : [],
            files: Array.isArray(body.files) ? body.files : [],
        };
        this.syncMrTargetMetaFromManifest(this.manifest);

        this.fileDiffCache = new Map();
        if (body.initial_files && typeof body.initial_files === 'object') {
            for (const [k, filePayload] of Object.entries(body.initial_files)) {
                this.fileDiffCache.set(k, filePayload);
            }
        }

        // Render lightweight virtual shell immediately (zero diff line DOM nodes yet!)
        this.renderDiffShell();

        const totalFiles = this.virtualItems.length;
        const allLoaded = totalFiles === 0 || this.fileDiffCache.size >= totalFiles;
        this.diffState = {
            head_sha: this.manifest.head_sha,
            base_sha: this.manifest.base_sha,
            target_branch: this.manifest.target_branch,
            total_blocks: Math.max(1, totalFiles),
            loaded_blocks: totalFiles === 0 ? 1 : this.fileDiffCache.size,
            loading: !allLoaded,
            error: null,
            complete: allLoaded,
        };

        // Restore checkpoint before first virtual window calculation so checkpoint files fetch first
        this.restoreCheckpointPosition();
        this.updateVirtualWindow();
        this.updateCachePill();
        this.scheduleMinimapDraw();

        if (allLoaded) {
            await this.persistCompleteDiffCache();
        } else {
            this.pumpFetchQueue(token);
        }
    }

    async persistCompleteDiffCache() {
        if (!this.mr || !this.manifest) return;
        const cacheKey = this.diffCacheKey(
            this.mr.id,
            this.manifest.head_sha || this.mr.head_sha,
            this.diffMode,
            this.manifest.target_branch || this.mr.target_branch,
        );
        await this.cache.set(cacheKey, {
            manifest: this.manifest,
            filesByKey: Object.fromEntries(this.fileDiffCache),
            complete: true,
        });
    }

    syncMrTargetMetaFromManifest(manifest) {
        if (!this.mr || !manifest) return;
        if (typeof manifest.target_branch === 'string' && manifest.target_branch) {
            this.mr = { ...this.mr, target_branch: manifest.target_branch };
        }
        if (typeof manifest.source_branch === 'string' && manifest.source_branch) {
            this.mr = { ...this.mr, source_branch: manifest.source_branch };
        }
        if (typeof manifest.is_non_default_target === 'boolean') {
            this.mr = { ...this.mr, is_non_default_target: manifest.is_non_default_target };
        }
        if (manifest.target_mr !== undefined) {
            this.mr = { ...this.mr, target_mr: manifest.target_mr };
        }
        this.renderBranchFlow();
    }

    renderBranchFlow() {
        this.renderTargetBranchPill();
    }

    formatShortcutLabelForAction(actionId) {
        const list = this.shortcuts && Array.isArray(this.shortcuts[actionId]) ? this.shortcuts[actionId] : [];
        return list.map(formatKeyCombo).filter(Boolean).join(' / ');
    }

    async copySourceBranchName() {
        const branch = String(this.mr?.source_branch || this.manifest?.source_branch || '').trim();
        if (!branch) {
            this.deps.onToast?.('Source branch name is not available yet.', 'info');
            return false;
        }
        const ok = await copyTextToClipboard(branch);
        if (!ok) {
            this.deps.onToast?.('Could not copy branch name to clipboard.', 'warn');
            return false;
        }
        const btn = this.root.querySelector('#btn-cr-copy-branch');
        if (btn) {
            clearTimeout(this.branchCopyTimer);
            const nameEl = btn.querySelector('.cr-branch-name');
            btn.classList.add('is-copied');
            if (nameEl) {
                nameEl.textContent = '✓ Copied';
            }
            this.branchCopyTimer = setTimeout(() => {
                btn.classList.remove('is-copied');
                const currentBranch = String(this.mr?.source_branch || this.manifest?.source_branch || '').trim();
                if (nameEl && currentBranch) {
                    nameEl.textContent = currentBranch;
                }
            }, 1500);
        }
        this.deps.onToast?.(`Copied branch: ${branch}`, 'ok');
        return true;
    }

    renderTargetBranchPill() {
        const flowSlot = this.root.querySelector('#cr-branch-flow');
        if (!this.mr || !flowSlot) return;

        const info = formatBranchFlowMeta(this.mr);
        flowSlot.textContent = '';
        const hasBranches = Boolean(info.sourceBranch || info.targetBranch);
        flowSlot.hidden = !hasBranches;
        if (!hasBranches) return;

        flowSlot.appendChild(el('span', 'sep-dot', '·'));
        if (info.sourceBranch) {
            const shortcutHint = this.formatShortcutLabelForAction('copyBranchName');
            const copyBtn = el('button', 'cr-branch-copy-btn');
            copyBtn.type = 'button';
            copyBtn.id = 'btn-cr-copy-branch';
            copyBtn.dataset.sourceBranch = info.sourceBranch;
            copyBtn.title = shortcutHint
                ? `Click to copy branch name (${info.sourceBranch}) · Shortcut: ${shortcutHint}`
                : `Click to copy branch name (${info.sourceBranch})`;
            copyBtn.setAttribute('aria-label', `Copy source branch ${info.sourceBranch}`);
            copyBtn.innerHTML = `<svg class="cr-branch-icon" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="4.5" cy="3.5" r="1.8"/><circle cx="11.5" cy="5.5" r="1.8"/><circle cx="4.5" cy="12.5" r="1.8"/><path d="M4.5 5.3v5.4M11.5 7.3c0 2.6-2 3.4-7 3.4"/></svg>`;
            const nameSpan = el('span', 'cr-branch-name', info.sourceBranch);
            copyBtn.appendChild(nameSpan);
            copyBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.copySourceBranchName();
            });
            flowSlot.appendChild(copyBtn);
            flowSlot.appendChild(el('span', 'cr-branch-arrow', '→'));
        }

        if (info.targetClickable && info.openTargetMr) {
            const targetBtn = el('button', 'cr-target-branch-chip is-non-default is-clickable', info.targetLabel);
            targetBtn.type = 'button';
            targetBtn.id = 'cr-target-branch-name';
            targetBtn.dataset.targetBranch = info.targetBranch;
            targetBtn.dataset.targetMrId = String(info.openTargetMr.id);
            targetBtn.dataset.targetMrIid = String(info.openTargetMr.iid ?? '');
            targetBtn.title = info.targetTooltip;
            targetBtn.setAttribute('aria-label', info.targetTooltip);
            targetBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (this.deps.onOpenTargetMr) {
                    this.deps.onOpenTargetMr(info.openTargetMr);
                } else if (info.openTargetMr.web_url) {
                    window.open(info.openTargetMr.web_url, '_blank', 'noopener,noreferrer');
                }
            });
            flowSlot.appendChild(targetBtn);
            return;
        }

        const targetChip = el(
            'span',
            `cr-target-branch-chip${info.isNonDefaultTarget ? ' is-non-default' : ''}`,
            info.targetLabel,
        );
        targetChip.id = 'cr-target-branch-name';
        targetChip.dataset.targetBranch = info.targetBranch;
        targetChip.title = info.targetTooltip;
        flowSlot.appendChild(targetChip);
    }

    async pumpFetchQueue(token) {
        if (this.fetchLoopRunning || token !== this.diffToken || !this.mr || !this.manifest) {
            return;
        }
        this.fetchLoopRunning = true;
        const mr = this.mr;
        const mode = this.diffMode;
        const patterns = (this.prefs.testPatterns || []).join(',');

        try {
            while (token === this.diffToken && this.mr && this.mr.id === mr.id && this.diffMode === mode) {
                const batch = pickNextFetchBatch(
                    this.virtualItems,
                    this.fileDiffCache,
                    this.inFlightKeys,
                    this.priorityKeys,
                    FETCH_BATCH_SIZE,
                );

                if (!batch) {
                    const total = this.virtualItems.length;
                    this.diffState = {
                        ...this.diffState,
                        total_blocks: Math.max(1, total),
                        loaded_blocks: Math.max(1, total),
                        loading: false,
                        complete: true,
                    };
                    this.updateCachePill();
                    this.scheduleMinimapDraw();
                    await this.persistCompleteDiffCache();
                    break;
                }

                // Gentle yield for background preloads so scroll & input stay 60fps
                if (!batch.isPriority) {
                    await new Promise((resolve) => setTimeout(resolve, 45));
                    if (token !== this.diffToken || this.diffMode !== mode) break;
                }

                for (const item of batch.items) {
                    this.inFlightKeys.add(item.key);
                }

                const params = new URLSearchParams({ mode });
                if (mode === 'commits' && batch.commitSha && batch.commitSha !== 'squashed') {
                    params.set('commit_sha', batch.commitSha);
                }
                if (patterns) params.set('test_patterns', patterns);
                for (const item of batch.items) {
                    params.append('files[]', item.path);
                    if (item.oldPath && item.oldPath !== item.path) {
                        params.append('files[]', item.oldPath);
                    }
                }

                let fetched = null;
                try {
                    const pat = this.deps.getPersonalPat ? this.deps.getPersonalPat() : '';
                    const resp = await fetch(
                        `/api/mrs/${encodeURIComponent(String(mr.id))}/diff?${params.toString()}`,
                        pat ? { headers: { 'X-GitLab-Token': pat } } : undefined,
                    );
                    if (resp.ok) {
                        fetched = await resp.json().catch(() => null);
                    }
                } catch {
                    fetched = null;
                }

                if (token !== this.diffToken || this.diffMode !== mode) {
                    break;
                }

                const returnedByPath = new Map();
                for (const fileObj of (fetched && Array.isArray(fetched.files) ? fetched.files : [])) {
                    if (fileObj && fileObj.path) {
                        returnedByPath.set(fileObj.path, fileObj);
                    }
                }

                for (const item of batch.items) {
                    this.inFlightKeys.delete(item.key);
                    this.priorityKeys.delete(item.key);
                    const payload = returnedByPath.get(item.path) || {
                        ...item.meta,
                        hunks: [],
                    };
                    this.fileDiffCache.set(item.key, payload);
                }

                const total = this.virtualItems.length;
                const loadedCount = this.fileDiffCache.size;
                const done = loadedCount >= total;
                this.diffState = {
                    ...this.diffState,
                    total_blocks: Math.max(1, total),
                    loaded_blocks: Math.min(Math.max(1, total), loadedCount),
                    loading: !done,
                    complete: done,
                };

                this.updateCachePill();
                this.updateVirtualWindow();
                this.scheduleMinimapDraw();

                if (done) {
                    await this.persistCompleteDiffCache();
                    break;
                }
            }
        } finally {
            this.fetchLoopRunning = false;
        }
    }

    async loadCoverage(mr, token, { refresh = false } = {}) {
        try {
            triggerApiShot('gitlab');
            const qs = refresh ? '?refresh=1' : '';
            const resp = await fetch(`/api/mrs/${encodeURIComponent(String(mr.id))}/coverage${qs}`);
            const body = await resp.json().catch(() => null);
            if (token !== this.openToken) return;

            if (!resp.ok || !body) {
                if (refresh && this.coverage && this.coverage.available) {
                    return;
                }
                this.coverage = {
                    available: false,
                    reason: `Coverage endpoint returned HTTP ${resp.status}.`,
                    files: {},
                };
            } else {
                if (refresh && !body.available && this.coverage && this.coverage.available) {
                    return;
                }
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
            if (refresh && this.coverage && this.coverage.available) {
                return;
            }
            this.coverage = {
                available: false,
                reason: `Failed to fetch line coverage: ${err.message}`,
                files: {},
            };
        }
        const scroller = this.root.querySelector('#cr-diff-scroll');
        const prevScroll = scroller ? scroller.scrollTop : null;
        this.renderBannersOnly();
        this.refreshItemHeaderBadges();
        this.rehydrateMountedItems();
        if (this.pendingRestoreAnchor) {
            this.reapplyPendingRestoreAnchor();
        } else if (scroller && prevScroll !== null && Math.abs(scroller.scrollTop - prevScroll) > 1) {
            scroller.scrollTop = prevScroll;
        }
    }

    async refreshCoverageInPlace() {
        if (!this.mr || this.coverageRefreshInFlight) return;
        const mr = this.mr;
        const token = this.openToken;
        this.coverageRefreshInFlight = true;
        try {
            await this.loadCoverage(mr, token, { refresh: true });
        } finally {
            this.coverageRefreshInFlight = false;
        }
    }

    getPipelinePollIntervalMs() {
        if (typeof window !== 'undefined' && Number(window.__crPipelinePollMs) > 0) {
            return Number(window.__crPipelinePollMs);
        }
        return this.pipelinePollMs;
    }

    stopPipelinePolling() {
        if (this.pipelinePollTimer !== null) {
            clearInterval(this.pipelinePollTimer);
            this.pipelinePollTimer = null;
        }
        this.pipelinePollInFlight = false;
    }

    syncPipelinePolling() {
        if (!this.mr || (typeof document !== 'undefined' && document.hidden) || !isPipelineInProgress(this.mr.pipeline)) {
            this.stopPipelinePolling();
            return;
        }
        if (this.pipelinePollTimer !== null) {
            return;
        }
        this.pipelinePollTimer = setInterval(() => {
            void this.pollPipelineStatusOnce();
        }, this.getPipelinePollIntervalMs());
    }

    async pollPipelineStatusOnce() {
        if (!this.mr || this.pipelinePollInFlight) return;
        if (typeof document !== 'undefined' && document.hidden) return;
        if (!isPipelineInProgress(this.mr.pipeline)) {
            this.stopPipelinePolling();
            return;
        }

        const mr = this.mr;
        const token = this.openToken;
        this.pipelinePollInFlight = true;
        try {
            triggerApiShot('gitlab');
            const resp = await fetch(`/api/mrs/${encodeURIComponent(String(mr.id))}/pipeline-status`);
            const body = await resp.json().catch(() => null);
            if (token !== this.openToken || !this.mr || Number(this.mr.id) !== Number(mr.id)) {
                return;
            }
            if (body && body.vpn_down && this.deps.onVpnDown) {
                this.deps.onVpnDown(body.error || 'GitLab unreachable while checking pipeline status.');
                return;
            }
            if (!resp.ok || !body || !body.ok) {
                return;
            }
            this.pipelinePollCount++;
            const patched = {
                ...this.mr,
                pipeline: body.pipeline ?? this.mr.pipeline ?? null,
                pipeline_url: body.pipeline_url !== undefined ? body.pipeline_url : (this.mr.pipeline_url ?? null),
            };
            const wasInProgress = isPipelineInProgress(this.mr.pipeline);
            const isStillInProgress = isPipelineInProgress(patched.pipeline);
            this.syncOpenMrMetadata(patched);
            if (this.deps.onMrMetadataUpdated) {
                this.deps.onMrMetadataUpdated(patched);
            }
            if (body.changed && this.deps.onPipelineUpdated) {
                this.deps.onPipelineUpdated(mr.id);
            }
            // If pipeline is still running (e.g. deploy/e2e stage) and coverage is not yet available,
            // probe coverage on poll ticks so an early-finished Cobertura job resolves automatically.
            if (wasInProgress && isStillInProgress && this.coverage && !this.coverage.available) {
                void this.refreshCoverageInPlace();
            }
        } catch {
            // Silent retry on next poll interval
        } finally {
            this.pipelinePollInFlight = false;
        }
    }

    renderHeaderCiPill() {
        const slot = this.root.querySelector('#cr-ci-slot');
        if (!slot || !this.mr) return;
        slot.textContent = '';
        const headerCiPill = renderCiPill(this.mr.pipeline, {
            iconSize: 14,
            fallbackUrl: this.mr.pipeline_url || null,
        });
        if (!headerCiPill) {
            slot.hidden = true;
            return;
        }
        slot.hidden = false;
        slot.append(el('span', 'sep-dot', '·'), headerCiPill);
    }

    renderHeaderJiraLink() {
        const slot = this.root.querySelector('#cr-jira-slot');
        if (!slot || !this.mr) return;
        slot.textContent = '';
        const jiraBase = this.deps.getJiraUrl ? this.deps.getJiraUrl() : '';
        const jiraHref = buildJiraIssueUrl(jiraBase, this.mr.jira_ticket);
        if (!jiraHref || !this.mr.jira_ticket) {
            slot.hidden = true;
            return;
        }
        slot.hidden = false;
        const jiraExt = el('a', 'btn btn-ghost btn-xs cr-jira-link', 'Jira ↗');
        jiraExt.id = 'btn-cr-jira-link';
        jiraExt.href = jiraHref;
        jiraExt.target = '_blank';
        jiraExt.rel = 'noopener noreferrer';
        jiraExt.title = `Open ${this.mr.jira_ticket} in Jira`;
        slot.appendChild(jiraExt);
    }

    syncOpenMrMetadata(updatedMr) {
        if (!this.mr || !updatedMr || Number(updatedMr.id) !== Number(this.mr.id)) {
            return false;
        }
        const prevPipeline = this.mr.pipeline ?? null;
        const prevPipelineUrl = this.mr.pipeline_url ?? null;
        const prevInProgress = isPipelineInProgress(prevPipeline);

        this.mr = {
            ...this.mr,
            ...updatedMr,
        };

        const nextPipeline = this.mr.pipeline ?? null;
        const nextPipelineUrl = this.mr.pipeline_url ?? null;
        const nextInProgress = isPipelineInProgress(nextPipeline);
        const ciChanged = normalizeCiState(prevPipeline) !== normalizeCiState(nextPipeline)
            || String(prevPipelineUrl || '') !== String(nextPipelineUrl || '');

        if (ciChanged) {
            this.renderHeaderCiPill();
        }
        this.renderHeaderJiraLink();
        this.updateRequestChangesButton();
        this.syncPipelinePolling();

        if (
            (prevInProgress && !nextInProgress)
            || (!nextInProgress && ciChanged && this.coverage && !this.coverage.available)
        ) {
            void this.refreshCoverageInPlace();
        }
        return ciChanged;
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
                this.discussionsLoaded = true;
                this.recomputeDiscussionPlacements();
                this.renderMrDiscussionsSection();
                this.refreshItemHeaderBadges();
                this.rehydrateMountedItems();
                this.reapplyPendingRestoreAnchor();
                this.scheduleMinimapDraw();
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
            this.checkpointLoaded = true;
            this.setSavedCheckpointTarget(this.checkpoint);
            this.renderBannersOnly();
            this.syncSeenStateToShell();
            this.updateCheckpointStatusBadge(false);
            this.restoreCheckpointPosition();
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

        this.checkpointLoaded = true;
        this.setSavedCheckpointTarget(this.checkpoint);
        this.renderBannersOnly();
        this.syncSeenStateToShell();
        this.updateCheckpointStatusBadge(false);
        this.restoreCheckpointPosition();
    }

    setSavedCheckpointTarget(cp) {
        if (cp && (cp.last_file_path || Number(cp.scroll_offset) > 0)) {
            this.savedCheckpointTarget = {
                last_commit_sha: cp.last_commit_sha || null,
                last_file_path: cp.last_file_path || null,
                scroll_offset: Math.max(0, Number(cp.scroll_offset) || 0),
            };
        }
        this.updateCheckpointJumpButton();
    }

    snapshotCheckpointBeforeJump() {
        if (!this.mr || !this.checkpointLoaded) return;
        if (!this.preserveCheckpointOnJump) {
            const current = this.buildCheckpointPayload();
            if (current.last_file_path) {
                this.setSavedCheckpointTarget(current);
            }
        }
        this.preserveCheckpointOnJump = true;
    }

    updateCheckpointJumpButton() {
        const btn = this.root.querySelector('#btn-cr-jump-checkpoint');
        if (!btn) return;
        const target = this.savedCheckpointTarget;
        const hasTarget = Boolean(target && (target.last_file_path || target.scroll_offset > 0));
        btn.disabled = !hasTarget;
        if (!hasTarget) {
            btn.title = 'No saved checkpoint for this MR yet';
            return;
        }
        if (target.last_file_path) {
            const commitHint = target.last_commit_sha && target.last_commit_sha !== 'squashed'
                ? ` (${String(target.last_commit_sha).slice(0, 8)})`
                : '';
            btn.title = `Jump to last saved checkpoint: ${target.last_file_path}${commitHint}`;
        } else {
            btn.title = 'Jump to last saved checkpoint';
        }
    }

    jumpToSavedCheckpoint() {
        if (!this.mr) return;
        const target = this.savedCheckpointTarget;
        if (!target || (!target.last_file_path && !(target.scroll_offset > 0))) {
            this.deps.onToast('No saved checkpoint for this MR yet.', 'info');
            return;
        }
        const scroller = this.root.querySelector('#cr-diff-scroll');
        if (!scroller) return;

        this.preserveCheckpointOnJump = false;
        this.lockedCommitNavIndex = null;
        this.lockedCommitNavScrollTop = null;

        const savedOffset = Math.max(0, Number(target.scroll_offset) || 0);
        const match = this.findCheckpointTargetItem(target.last_commit_sha, target.last_file_path);

        if (match) {
            this.pendingRestoreAnchor = {
                key: match.key,
                commitSha: match.commitSha,
                path: match.path,
                relativeOffset: savedOffset,
                fallbackScroll: savedOffset,
            };
            if (!this.fileDiffCache.has(match.key)) {
                this.priorityKeys.add(match.key);
                this.pumpFetchQueue(this.diffToken);
            }
            const stickyOffset = this.getStickyOffsetForCard(match.cardEl);
            const targetScroll = computeRestoredScrollTop(
                match.cardEl.offsetTop,
                stickyOffset,
                savedOffset,
                match.cardEl.offsetHeight,
                match.mounted,
            );
            this.applyScrollWithoutSave(scroller, targetScroll);
            this.updateVirtualWindow();
            this.reapplyPendingRestoreAnchor();
            this.settlePendingRestoreIfReady();
            match.cardEl.classList.add('is-vim-flash');
            setTimeout(() => match.cardEl.classList.remove('is-vim-flash'), 650);
            return;
        }

        if (savedOffset > 0) {
            this.pendingRestoreAnchor = {
                key: null,
                commitSha: null,
                path: null,
                relativeOffset: 0,
                fallbackScroll: savedOffset,
            };
            this.applyScrollWithoutSave(scroller, savedOffset);
            this.updateVirtualWindow();
            this.settlePendingRestoreIfReady();
        }
    }

    findCheckpointTargetItem(commitSha, filePath) {
        if (!filePath || this.virtualItems.length === 0) return null;
        if (commitSha) {
            const exact = this.virtualItems.find((it) => it.commitSha === commitSha && it.path === filePath);
            if (exact) return exact;
        }
        return this.virtualItems.find((it) => it.path === filePath) || null;
    }

    clearPendingRestoreAnchor() {
        this.pendingRestoreAnchor = null;
    }

    applyScrollWithoutSave(scroller, targetScroll) {
        this.isRestoringScroll = true;
        clearTimeout(this.scrollSaveTimer);
        clearTimeout(this.restoreScrollUnlockTimer);
        this.userScrolledToBottom = false;
        scroller.scrollTop = Math.max(0, Math.round(targetScroll));
        this.lastScrollTop = scroller.scrollTop;
        this.updateActiveFileFromScroll();
        this.syncMinimapViewport();
        this.restoreScrollUnlockTimer = setTimeout(() => {
            this.isRestoringScroll = false;
        }, 180);
    }

    reapplyPendingRestoreAnchor() {
        const anchor = this.pendingRestoreAnchor;
        if (!anchor || !this.mr) return;
        const scroller = this.root.querySelector('#cr-diff-scroll');
        if (!scroller) return;

        if (anchor.key) {
            const match = this.virtualByKey.get(anchor.key) || this.findCheckpointTargetItem(anchor.commitSha, anchor.path);
            if (!match) return;
            const stickyOffset = this.getStickyOffsetForCard(match.cardEl);
            const targetScroll = computeRestoredScrollTop(
                match.cardEl.offsetTop,
                stickyOffset,
                anchor.relativeOffset,
                match.cardEl.offsetHeight,
                match.mounted,
            );
            this.applyScrollWithoutSave(scroller, targetScroll);
            if (match.mounted) {
                this.settlePendingRestoreIfReady();
            }
        } else if (anchor.fallbackScroll > 0) {
            this.applyScrollWithoutSave(scroller, anchor.fallbackScroll);
        }
    }

    settlePendingRestoreIfReady() {
        const anchor = this.pendingRestoreAnchor;
        if (!anchor || !this.checkpointLoaded || !this.initialLoadsSettled) return;
        const match = anchor.key ? this.virtualByKey.get(anchor.key) : null;
        if (match && !match.mounted) return;
        // Lock in one final frame after layout/hydration settles, then release
        requestAnimationFrame(() => {
            if (!this.pendingRestoreAnchor || this.pendingRestoreAnchor !== anchor) return;
            const scroller = this.root.querySelector('#cr-diff-scroll');
            if (scroller && match && match.mounted) {
                const stickyOffset = this.getStickyOffsetForCard(match.cardEl);
                const targetScroll = computeRestoredScrollTop(
                    match.cardEl.offsetTop,
                    stickyOffset,
                    anchor.relativeOffset,
                    match.cardEl.offsetHeight,
                    true,
                );
                this.applyScrollWithoutSave(scroller, targetScroll);
            }
            this.pendingRestoreAnchor = null;
        });
    }

    restoreCheckpointPosition() {
        if (!this.checkpointLoaded || !this.mr || !this.checkpoint || this.virtualItems.length === 0) {
            return;
        }
        if (this.checkpointRestored && !this.pendingRestoreAnchor) {
            return;
        }
        const scroller = this.root.querySelector('#cr-diff-scroll');
        if (!scroller) return;

        const savedOffset = Math.max(0, Number(this.checkpoint.scroll_offset || 0));
        const savedPath = this.checkpoint.last_file_path || null;
        const savedCommit = this.checkpoint.last_commit_sha || null;
        const match = this.findCheckpointTargetItem(savedCommit, savedPath);

        if (!match && savedOffset <= 0) {
            this.checkpointRestored = true;
            this.pendingRestoreAnchor = null;
            return;
        }

        this.checkpointRestored = true;

        if (match) {
            this.pendingRestoreAnchor = {
                key: match.key,
                commitSha: match.commitSha,
                path: match.path,
                relativeOffset: savedOffset,
                fallbackScroll: savedOffset,
            };
            if (!this.fileDiffCache.has(match.key)) {
                this.priorityKeys.add(match.key);
                this.pumpFetchQueue(this.diffToken);
            }
            const stickyOffset = this.getStickyOffsetForCard(match.cardEl);
            const targetScroll = computeRestoredScrollTop(
                match.cardEl.offsetTop,
                stickyOffset,
                savedOffset,
                match.cardEl.offsetHeight,
                match.mounted,
            );
            this.applyScrollWithoutSave(scroller, targetScroll);
            this.updateVirtualWindow();
            this.reapplyPendingRestoreAnchor();
            return;
        }

        this.pendingRestoreAnchor = {
            key: null,
            commitSha: null,
            path: null,
            relativeOffset: 0,
            fallbackScroll: savedOffset,
        };
        this.applyScrollWithoutSave(scroller, savedOffset);
        this.updateVirtualWindow();
        this.settlePendingRestoreIfReady();
    }

    buildCheckpointPayload() {
        const scroller = this.root.querySelector('#cr-diff-scroll');
        const scrollTop = scroller ? scroller.scrollTop : 0;
        let anchorItem = null;
        if (scroller && this.virtualItems.length > 0) {
            const firstItem = this.virtualItems[0];
            const firstSticky = this.getStickyOffsetForCard(firstItem.cardEl);
            if (scrollTop + firstSticky + 8 >= firstItem.cardEl.offsetTop) {
                for (let i = 0; i < this.virtualItems.length; i++) {
                    const candidate = this.virtualItems[i];
                    const stickyOffset = this.getStickyOffsetForCard(candidate.cardEl);
                    if (candidate.cardEl.offsetTop <= scrollTop + stickyOffset + 8) {
                        anchorItem = candidate;
                    } else {
                        break;
                    }
                }
            }
        }

        if (anchorItem) {
            const stickyOffset = this.getStickyOffsetForCard(anchorItem.cardEl);
            const relativeOffset = computeRelativeCheckpointOffset(
                scrollTop,
                stickyOffset,
                anchorItem.cardEl.offsetTop,
                anchorItem.cardEl.offsetHeight,
            );
            return {
                head_sha: this.diffState?.head_sha || this.mr.head_sha || '',
                last_commit_sha: anchorItem.commitSha || null,
                last_file_path: anchorItem.path || null,
                scroll_offset: relativeOffset,
                seen_files: { ...(this.checkpoint?.seen_files || {}) },
            };
        }

        return {
            head_sha: this.diffState?.head_sha || this.mr.head_sha || '',
            last_commit_sha: null,
            last_file_path: null,
            scroll_offset: scroller ? Math.max(0, Math.round(scrollTop)) : (this.checkpoint?.scroll_offset || 0),
            seen_files: { ...(this.checkpoint?.seen_files || {}) },
        };
    }

    async persistCheckpointImmediate({ flashSaved = false } = {}) {
        if (!this.mr || !this.checkpoint) return;
        const payload = this.buildCheckpointPayload();
        this.checkpoint = { ...this.checkpoint, ...payload };
        this.saveLocalCheckpoint(this.mr.id, this.checkpoint);
        if (!this.preserveCheckpointOnJump && payload.last_file_path) {
            this.setSavedCheckpointTarget(payload);
        }

        const pat = this.deps.getPersonalPat();
        if (!pat) {
            this.checkpointFallback = true;
            this.checkpointFallbackReason = 'No personal GitLab PAT configured in Settings — review checkpoints are stored in browser localStorage.';
            this.renderBannersOnly();
            this.updateCheckpointStatusBadge(flashSaved);
            return;
        }

        try {
            const resp = await fetch(`/api/mrs/${encodeURIComponent(String(this.mr.id))}/checkpoint`, {
                method: 'PUT',
                headers: {
                    'Content-Type': 'application/json',
                    'X-GitLab-Token': pat,
                },
                body: JSON.stringify(payload),
            });
            const body = await resp.json().catch(() => null);
            if (resp.ok && body && body.ok) {
                this.checkpointFallback = false;
                this.checkpointFallbackReason = '';
            } else {
                this.checkpointFallback = true;
                this.checkpointFallbackReason = (body && body.error)
                    || `Server checkpoint save failed (HTTP ${resp.status}).`;
            }
        } catch {
            this.checkpointFallback = true;
            this.checkpointFallbackReason = 'Server unreachable — review checkpoint stored in browser localStorage.';
        }

        this.renderBannersOnly();
        this.updateCheckpointStatusBadge(flashSaved);
    }

    flushCheckpointBeacon() {
        if (!this.mr || !this.checkpoint || !this.checkpointLoaded || this.isRestoringScroll || this.pendingRestoreAnchor) return;
        const payload = this.buildCheckpointPayload();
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

    // --- Shell Rendering & Status Badges ---

    uniqueFilePaths() {
        const set = new Set();
        for (const item of this.virtualItems) {
            set.add(item.path);
        }
        return [...set];
    }

    updateCheckpointStatusBadge(flashSaved = false) {
        const badge = this.root.querySelector('#cr-cp-status');
        if (!badge || !this.mr) return;
        const uniquePaths = this.uniqueFilePaths();
        const seenMap = this.checkpoint?.seen_files || {};
        const seenCount = uniquePaths.length > 0
            ? uniquePaths.filter((p) => Boolean(seenMap[p])).length
            : Object.keys(seenMap).length;
        const totalUnique = uniquePaths.length;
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
        const stateSlot = el('span', 'cr-mr-state-slot');
        stateSlot.id = 'cr-mr-state-slot';
        stateSlot.hidden = true;
        topLine.appendChild(stateSlot);
        if (mr.web_url) {
            const ext = el('a', 'btn btn-ghost btn-xs cr-gitlab-link', 'GitLab ↗');
            ext.href = mr.web_url;
            ext.target = '_blank';
            ext.rel = 'noopener noreferrer';
            topLine.appendChild(ext);
        }
        const jiraSlot = el('span', 'cr-jira-slot');
        jiraSlot.id = 'cr-jira-slot';
        jiraSlot.hidden = true;
        topLine.appendChild(jiraSlot);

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
        );
        const ciSlot = el('span', 'cr-ci-slot');
        ciSlot.id = 'cr-ci-slot';
        ciSlot.hidden = true;
        subLine.appendChild(ciSlot);
        const branchFlow = el('span', 'cr-branch-flow');
        branchFlow.id = 'cr-branch-flow';
        branchFlow.hidden = true;
        subLine.append(el('span', 'sep-dot', '·'), cpPill, branchFlow);
        meta.append(topLine, subLine);
        left.append(backBtn, meta);

        // Right header controls
        const right = el('div', 'cr-header-right');

        const discBtn = el('button', 'btn btn-secondary cr-discussions-btn');
        discBtn.id = 'btn-cr-discussions';
        discBtn.type = 'button';
        discBtn.innerHTML = `${DISCUSSIONS_ICON_SVG}<span class="cr-discussions-count mono-sm">0</span>`;
        discBtn.setAttribute('aria-label', 'View discussions');
        discBtn.addEventListener('click', () => {
            if (this.deps.onOpenDiscussions) {
                this.deps.onOpenDiscussions(this.mr);
            }
        });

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

        const settingsBtn = el('button', 'icon-btn');
        settingsBtn.id = 'btn-cr-settings';
        settingsBtn.type = 'button';
        settingsBtn.title = 'Settings & Setup';
        settingsBtn.setAttribute('aria-label', 'Settings');
        settingsBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="2.4"/><path d="M13.2 8a5.2 5.2 0 0 0-.1-.9l1.4-1.1-1.3-2.2-1.7.7a5 5 0 0 0-1.5-.9L9.7 1.8H7.1l-.3 1.8a5 5 0 0 0-1.5.9l-1.7-.7-1.3 2.2 1.4 1.1a5.2 5.2 0 0 0 0 1.8l-1.4 1.1 1.3 2.2 1.7-.7a5 5 0 0 0 1.5.9l.3 1.8h2.6l.3-1.8a5 5 0 0 0 1.5-.9l1.7.7 1.3-2.2-1.4-1.1c.1-.3.1-.6.1-.9z"/></svg>`;
        settingsBtn.addEventListener('click', () => {
            if (this.deps.onOpenSettings) {
                this.deps.onOpenSettings();
            }
        });

        right.append(discBtn, reqChangesBtn, approveBtn, settingsBtn);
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

        const commitNav = el('div', 'cr-commit-nav');
        commitNav.id = 'cr-commit-nav';
        commitNav.hidden = this.diffMode !== 'commits';
        const prevCommitBtn = el('button', 'btn btn-ghost btn-xs cr-commit-nav-btn', '↑ Prev');
        prevCommitBtn.id = 'btn-cr-prev-commit';
        prevCommitBtn.type = 'button';
        prevCommitBtn.title = 'Jump to previous commit';
        prevCommitBtn.addEventListener('click', () => {
            this.clearPendingRestoreAnchor();
            this.jumpToCommit(this.activeCommitIndex - 1);
        });
        const commitCounter = el('span', 'cr-commit-counter mono-xs', 'Commit 1 / 1');
        commitCounter.id = 'cr-commit-counter';
        const nextCommitBtn = el('button', 'btn btn-ghost btn-xs cr-commit-nav-btn', 'Next ↓');
        nextCommitBtn.id = 'btn-cr-next-commit';
        nextCommitBtn.type = 'button';
        nextCommitBtn.title = 'Jump to next commit';
        nextCommitBtn.addEventListener('click', () => {
            this.clearPendingRestoreAnchor();
            this.jumpToCommit(this.activeCommitIndex + 1);
        });
        commitNav.append(prevCommitBtn, commitCounter, nextCommitBtn);

        const checkpointJumpBtn = el('button', 'btn btn-ghost btn-xs cr-checkpoint-jump-btn', '↺ Checkpoint');
        checkpointJumpBtn.id = 'btn-cr-jump-checkpoint';
        checkpointJumpBtn.type = 'button';
        checkpointJumpBtn.disabled = true;
        checkpointJumpBtn.title = 'No saved checkpoint for this MR yet';
        checkpointJumpBtn.addEventListener('click', () => {
            this.jumpToSavedCheckpoint();
        });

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
            const prevScroll = this.root.querySelector('#cr-diff-scroll')?.scrollTop || 0;
            this.prefs = saveViewerPrefs({ ...this.prefs, minimapPosition: mapPosSel.value });
            this.render();
            this.renderDiffShell();
            const scrollerAfter = this.root.querySelector('#cr-diff-scroll');
            if (scrollerAfter) scrollerAfter.scrollTop = prevScroll;
            this.updateVirtualWindow();
            this.scheduleMinimapDraw();
        });

        const vimBtn = el('button', 'btn btn-ghost btn-xs mono-sm', '? Shortcuts');
        vimBtn.id = 'btn-cr-vim-help';
        vimBtn.type = 'button';
        vimBtn.addEventListener('click', () => {
            this.showVimHelp = !this.showVimHelp;
            this.renderVimHelpOverlay();
        });

        crTools.append(commitNav, checkpointJumpBtn, cachePill, mapPosSel, vimBtn);
        subBar.append(togglBar, crTools);
        this.root.appendChild(subBar);

        // 3. Explicit Banners Container
        const banners = el('div', 'cr-banners');
        banners.id = 'cr-banners';
        this.root.appendChild(banners);
        this.renderBannersOnly();

        // 4. Main CR Body: Virtualized Diff Stream + Optional Sublime Minimap
        const body = el('div', `cr-body minimap-${minimapPos}`);
        const scroller = el('div', 'cr-diff-scroll');
        scroller.id = 'cr-diff-scroll';

        scroller.addEventListener('wheel', () => {
            this.clearPendingRestoreAnchor();
            this.preserveCheckpointOnJump = false;
        }, { passive: true });
        scroller.addEventListener('touchstart', () => {
            this.clearPendingRestoreAnchor();
            this.preserveCheckpointOnJump = false;
        }, { passive: true });
        scroller.addEventListener('pointerdown', () => {
            this.clearPendingRestoreAnchor();
            this.preserveCheckpointOnJump = false;
        }, { passive: true });

        scroller.addEventListener('scroll', () => {
            this.scheduleVirtualUpdate();
            if (this.scrollSyncRaf === null) {
                this.scrollSyncRaf = requestAnimationFrame(() => {
                    this.scrollSyncRaf = null;
                    this.syncMinimapViewport();
                    this.updateActiveFileFromScroll();
                    this.checkAutoSeenOnScroll(scroller);
                });
            }
            if (!this.isRestoringScroll && this.checkpointLoaded && !this.pendingRestoreAnchor) {
                clearTimeout(this.scrollSaveTimer);
                this.scrollSaveTimer = setTimeout(() => this.persistCheckpointImmediate({ flashSaved: false }), 250);
            }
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

        const vimSlot = el('div', 'vim-help-popover');
        vimSlot.id = 'vim-help-popover';
        vimSlot.hidden = !this.showVimHelp;
        this.root.appendChild(vimSlot);
        this.renderVimHelpOverlay();

        const minimapPopover = el('div', 'minimap-commit-popover');
        minimapPopover.id = 'cr-minimap-commit-popover';
        minimapPopover.hidden = true;
        minimapPopover.setAttribute('role', 'tooltip');
        this.root.appendChild(minimapPopover);

        this.updateCachePill();
        this.updateCheckpointStatusBadge(false);
        this.updateCheckpointJumpButton();
        this.renderHeaderCiPill();
        this.renderHeaderJiraLink();
        this.renderTargetBranchPill();
        this.updateRequestChangesButton();
        this.updateTimerDisplay();
    }

    updateRequestChangesButton() {
        const reqBtn = this.root.querySelector('#btn-cr-request-changes');
        const approveBtn = this.root.querySelector('#btn-cr-approve');
        const stateSlot = this.root.querySelector('#cr-mr-state-slot');
        const mrState = typeof this.mr?.state === 'string' ? this.mr.state.toLowerCase().trim() : 'opened';
        const isMerged = mrState === 'merged';
        const isClosed = mrState === 'closed';
        const isFinalized = isMerged || isClosed;

        if (stateSlot) {
            stateSlot.textContent = '';
            if (isFinalized) {
                stateSlot.hidden = false;
                const pill = el('span', `cr-state-pill ${isMerged ? 'is-merged' : 'is-closed'}`, isMerged ? 'Merged' : 'Closed');
                pill.id = 'cr-mr-state-pill';
                pill.title = isMerged
                    ? 'This MR is already merged on GitLab.'
                    : 'This MR is already closed on GitLab.';
                stateSlot.appendChild(pill);
            } else {
                stateSlot.hidden = true;
            }
        }

        const unresolvedCount = this.discussionsLoaded
            ? countUnresolvedDiscussions(this.discussions)
            : Math.max(0, Number(this.mr?.unresolved_discussions) || 0);
        const totalCount = this.discussionsLoaded
            ? (Array.isArray(this.discussions) ? this.discussions.filter((d) => d && Array.isArray(d.notes) && d.notes.length > 0).length : 0)
            : unresolvedCount;
        const discInfo = formatDiscussionsButton(unresolvedCount, totalCount);

        const discBtn = this.root.querySelector('#btn-cr-discussions');
        if (discBtn) {
            const countSpan = discBtn.querySelector('.cr-discussions-count');
            if (countSpan) countSpan.textContent = String(discInfo.count);
            discBtn.classList.toggle('has-unresolved', discInfo.hasUnresolved);
            discBtn.dataset.unresolvedCount = String(discInfo.count);
            discBtn.dataset.totalCount = String(discInfo.total);
            discBtn.title = discInfo.title;
            discBtn.setAttribute('aria-label', discInfo.title);
        }

        const formatted = formatRequestChangesButton();

        if (reqBtn) {
            reqBtn.textContent = formatted.label;
            reqBtn.disabled = isFinalized;
            reqBtn.title = isMerged
                ? 'This MR is already merged on GitLab and cannot be marked for changes.'
                : isClosed
                    ? 'This MR is already closed on GitLab and cannot be marked for changes.'
                    : formatted.title;
        }
        if (approveBtn) {
            approveBtn.disabled = isFinalized;
            approveBtn.title = isMerged
                ? 'This MR is already merged on GitLab and cannot be approved.'
                : isClosed
                    ? 'This MR is already closed on GitLab and cannot be approved.'
                    : 'Approve merge request';
        }
        if (this.deps.onDiscussionsUpdated) {
            this.deps.onDiscussionsUpdated();
        }
    }

    renderBannersOnly() {
        const banners = this.root.querySelector('#cr-banners');
        if (!banners) return;
        banners.textContent = '';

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

    // --- Lightweight Virtual Shell & File-Level DOM Virtualization ---

    isFileSeen(filePath) {
        return Boolean(this.checkpoint?.seen_files?.[filePath]);
    }

    recomputeDiscussionPlacements() {
        this.discussionPlacements = classifyDiscussionPlacements(
            this.discussions,
            this.virtualItems,
            this.fileDiffCache,
            this.diffState?.head_sha || this.mr?.head_sha || '',
        );
        this.updateRequestChangesButton();
        return this.discussionPlacements;
    }

    discussionsCountForFile(filePath, commitSha) {
        if (!this.discussionPlacements) {
            this.recomputeDiscussionPlacements();
        }
        const key = `${commitSha}::${filePath}`;
        const assigned = this.discussionPlacements?.assignedByFileKey?.get(key);
        return assigned ? assigned.length : 0;
    }

    renderMrDiscussionsSection() {
        const slot = this.root.querySelector('#cr-mr-discussions-slot');
        if (!slot) return;
        if (!this.discussionPlacements) {
            this.recomputeDiscussionPlacements();
        }
        const mrDiscs = this.discussionPlacements?.mrLevel || [];
        slot.textContent = '';
        if (mrDiscs.length === 0) {
            slot.hidden = true;
            return;
        }

        const unresolvedCount = mrDiscs.filter((d) => !d.resolved).length;
        const isCollapsed = this.mrDiscussionsCollapsed !== null
            ? this.mrDiscussionsCollapsed
            : unresolvedCount === 0;

        slot.hidden = false;
        const section = el('section', `cr-mr-discussions${isCollapsed ? ' is-collapsed' : ''}`);
        section.id = 'cr-mr-discussions';
        section.setAttribute('aria-label', 'Merge request discussions');

        const head = el('div', 'cr-mr-disc-head');
        const titleWrap = el('div', 'cr-mr-disc-title-wrap');
        titleWrap.appendChild(el('span', 'cr-mr-desc-label', `MR Discussions (${mrDiscs.length})`));
        if (unresolvedCount > 0) {
            titleWrap.appendChild(el('span', 'disc-status-pill is-open', `${unresolvedCount} unresolved`));
        } else {
            titleWrap.appendChild(el('span', 'disc-status-pill is-resolved', 'All resolved'));
        }

        const toggle = el('button', 'btn btn-ghost btn-xs cr-mr-desc-toggle', isCollapsed ? 'Expand' : 'Collapse');
        toggle.id = 'btn-cr-mr-disc-toggle';
        toggle.type = 'button';
        toggle.setAttribute('aria-expanded', String(!isCollapsed));
        toggle.setAttribute('aria-controls', 'cr-mr-discussions-body');

        const body = el('div', 'cr-mr-disc-body');
        body.id = 'cr-mr-discussions-body';
        body.hidden = isCollapsed;

        toggle.addEventListener('click', () => {
            this.mrDiscussionsCollapsed = !isCollapsed;
            this.renderMrDiscussionsSection();
            this.scheduleVirtualUpdate();
            this.scheduleMinimapDraw();
        });

        for (const disc of mrDiscs) {
            const linePart = disc.new_line != null
                ? `:${disc.new_line}`
                : (disc.old_line != null ? `:${disc.old_line}` : (disc.line_no != null ? `:${disc.line_no}` : ''));
            const badgeLabel = disc.file_path
                ? `Outdated · ${disc.file_path}${linePart}`
                : 'General discussion';
            body.appendChild(this.buildInlineDiscussion(disc, null, {
                outdatedLabel: badgeLabel,
                onAfterMutate: () => {
                    this.recomputeDiscussionPlacements();
                    this.renderMrDiscussionsSection();
                    this.refreshItemHeaderBadges();
                    this.scheduleMinimapDraw();
                },
            }));
        }

        head.append(titleWrap, toggle);
        section.append(head, body);
        slot.appendChild(section);
    }

    disconnectCommitHeaderObserver() {
        if (this.commitHeaderObserver) {
            this.commitHeaderObserver.disconnect();
            this.commitHeaderObserver = null;
        }
    }

    updateCommitStickyHeight(sectionEl, boundaryEl) {
        if (!sectionEl) return;
        if (sectionEl.classList.contains('is-squashed')) {
            sectionEl.style.setProperty('--cr-commit-sticky-h', '0px');
            return;
        }
        const boundary = boundaryEl || sectionEl.querySelector('.cr-commit-boundary');
        if (!boundary) {
            sectionEl.style.setProperty('--cr-commit-sticky-h', '0px');
            return;
        }
        const rect = boundary.getBoundingClientRect();
        const height = rect.height > 0 ? rect.height : boundary.offsetHeight;
        if (height > 0) {
            const rounded = Math.round(height * 100) / 100;
            sectionEl.style.setProperty('--cr-commit-sticky-h', `${rounded}px`);
        }
    }

    syncAllCommitStickyHeights() {
        const scroller = this.root.querySelector('#cr-diff-scroll');
        if (!scroller) return;
        scroller.querySelectorAll('.cr-commit-section').forEach((sectionEl) => {
            this.updateCommitStickyHeight(sectionEl);
        });
    }

    observeCommitHeaders(scroller) {
        this.disconnectCommitHeaderObserver();
        if (!scroller) return;
        const sections = [...scroller.querySelectorAll('.cr-commit-section')];
        for (const sectionEl of sections) {
            this.updateCommitStickyHeight(sectionEl);
        }
        if (typeof ResizeObserver !== 'function') return;
        const observer = new ResizeObserver((entries) => {
            for (const entry of entries) {
                const boundaryEl = entry.target;
                const sectionEl = boundaryEl.closest('.cr-commit-section');
                if (sectionEl) {
                    this.updateCommitStickyHeight(sectionEl, boundaryEl);
                }
            }
        });
        for (const sectionEl of sections) {
            if (sectionEl.classList.contains('is-squashed')) continue;
            const boundaryEl = sectionEl.querySelector('.cr-commit-boundary');
            if (boundaryEl) {
                observer.observe(boundaryEl);
            }
        }
        this.commitHeaderObserver = observer;
    }

    getStickyOffsetForCard(cardEl) {
        const sectionEl = cardEl?.closest('.cr-commit-section');
        if (!sectionEl || sectionEl.classList.contains('is-squashed')) {
            return 0;
        }
        const boundaryEl = sectionEl.querySelector('.cr-commit-boundary');
        if (!boundaryEl) return 0;
        const rect = boundaryEl.getBoundingClientRect();
        const h = rect.height > 0 ? rect.height : boundaryEl.offsetHeight;
        return h > 0 ? h : 0;
    }

    buildMrDescriptionSection() {
        const raw = typeof this.mrDescription === 'string' ? this.mrDescription : '';
        const trimmed = raw.trim();

        if (trimmed === '') {
            const emptySection = el('section', 'cr-mr-desc is-empty');
            emptySection.id = 'cr-mr-desc';
            emptySection.setAttribute('aria-label', 'Merge request description');
            emptySection.append(
                el('span', 'cr-mr-desc-label', 'MR Description'),
                el('span', 'muted-sm', 'No description provided.'),
            );
            return emptySection;
        }

        const section = el('section', `cr-mr-desc ${this.descriptionCollapsed ? 'is-collapsed' : ''}`);
        section.id = 'cr-mr-desc';
        section.setAttribute('aria-label', 'Merge request description');

        const head = el('div', 'cr-mr-desc-head');
        const label = el('span', 'cr-mr-desc-label', 'MR Description');
        const toggle = el('button', 'btn btn-ghost btn-xs cr-mr-desc-toggle', this.descriptionCollapsed ? 'Expand' : 'Collapse');
        toggle.id = 'btn-cr-desc-toggle';
        toggle.type = 'button';
        toggle.setAttribute('aria-expanded', String(!this.descriptionCollapsed));
        toggle.setAttribute('aria-controls', 'cr-mr-desc-body');

        const body = el('div', 'cr-mr-desc-body');
        body.id = 'cr-mr-desc-body';
        body.hidden = this.descriptionCollapsed;
        const projectId = Number(this.mr?.project?.id || this.mr?.project_id || 0) || null;
        body.innerHTML = renderMarkdown(raw, {
            externalLinks: true,
            highlightCode: true,
            renderImages: true,
            projectId,
        });
        body.addEventListener('toggle', () => {
            this.scheduleVirtualUpdate();
            this.scheduleMinimapDraw();
        }, true);

        toggle.addEventListener('click', () => {
            this.descriptionCollapsed = !this.descriptionCollapsed;
            body.hidden = this.descriptionCollapsed;
            section.classList.toggle('is-collapsed', this.descriptionCollapsed);
            toggle.textContent = this.descriptionCollapsed ? 'Expand' : 'Collapse';
            toggle.setAttribute('aria-expanded', String(!this.descriptionCollapsed));
            this.scheduleVirtualUpdate();
            this.scheduleMinimapDraw();
        });

        head.append(label, toggle);
        section.append(head, body);
        return section;
    }

    renderDiffShell() {
        const scroller = this.root.querySelector('#cr-diff-scroll');
        if (!scroller || !this.mr) return;
        this.disconnectCommitHeaderObserver();
        this.hideMinimapCommitPopover();
        scroller.textContent = '';
        this.virtualItems = [];
        this.virtualByKey = new Map();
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

        if (!this.manifest) {
            const loadingBox = el('div', 'cr-empty-state');
            loadingBox.appendChild(el('span', 'muted-sm mono-sm', 'Loading diff manifest…'));
            scroller.appendChild(loadingBox);
            return;
        }

        const testPatterns = this.prefs.testPatterns || [];
        const placement = this.prefs.testPlacement || 'end';
        const frag = document.createDocumentFragment();
        frag.appendChild(this.buildMrDescriptionSection());
        const mrDiscSlot = el('div', 'cr-mr-discussions-slot');
        mrDiscSlot.id = 'cr-mr-discussions-slot';
        mrDiscSlot.hidden = true;
        frag.appendChild(mrDiscSlot);

        if (this.diffMode === 'commits') {
            const commits = this.manifest.commits || [];
            if (commits.length === 0) {
                if (this.virtualItems.length > 0) {
            const endFooter = el('div', 'cr-diff-end-footer');
            endFooter.id = 'cr-diff-end-footer';
            endFooter.append(
                el('span', 'cr-diff-end-line'),
                el('span', 'cr-diff-end-label', 'End of diff'),
                el('span', 'cr-diff-end-line'),
            );
            frag.appendChild(endFooter);
        }

        scroller.appendChild(frag);
                scroller.appendChild(el('div', 'cr-empty-state', 'No commit diffs found for this merge request.'));
                return;
            }
            commits.forEach((commit, idx) => {
                const section = el('section', 'cr-commit-section');
                section.dataset.commitSha = commit.sha;
                section.dataset.commitIndex = String(idx);

                const commitDesc = String(commit.description ?? commit.body ?? '').trim();
                const hasDesc = commitDesc !== '';
                const isExpanded = this.expandedCommitShas.has(commit.sha);
                const descPanelId = `cr-commit-desc-${idx}`;

                const boundary = el('div', `cr-commit-boundary${hasDesc ? ' has-flow-desc' : ''}`);
                boundary.dataset.commitSha = commit.sha;
                boundary.innerHTML = '<div class="cr-commit-line"></div>';

                const card = el('div', `cr-commit-card ${hasDesc ? 'has-description' : ''} ${isExpanded ? 'is-expanded' : ''}`);
                const toggle = el('button', 'cr-commit-card-toggle');
                toggle.type = 'button';
                toggle.setAttribute('aria-expanded', String(isExpanded));
                toggle.setAttribute('aria-controls', descPanelId);
                toggle.title = hasDesc
                    ? 'Click to toggle full commit title and description'
                    : 'Click to view full commit message';

                const chevron = el('span', 'cr-commit-chevron');
                chevron.innerHTML = COMMIT_CHEVRON_SVG;

                const titleSpan = el('span', 'cr-commit-title', commit.title || '');
                toggle.append(
                    chevron,
                    el('span', 'cr-commit-index', `Commit ${(commit.index ?? idx) + 1} of ${commits.length}`),
                    el('span', 'mono-sha', commit.short_sha || String(commit.sha || '').slice(0, 8)),
                    titleSpan,
                );
                if (hasDesc) {
                    const descBadge = el('span', 'cr-commit-desc-badge', '⋯');
                    descBadge.title = 'Commit has description';
                    toggle.appendChild(descBadge);
                }
                toggle.appendChild(
                    el('span', 'cr-commit-meta', `${commit.author_name || ''} · +${commit.additions ?? 0} -${commit.deletions ?? 0}`),
                );

                const descPanel = el('div', 'cr-commit-desc-panel');
                descPanel.id = descPanelId;
                descPanel.hidden = !isExpanded;
                const fullTitleEl = el('div', 'cr-commit-desc-full-title', commit.title || '');
                fullTitleEl.hidden = hasDesc;
                descPanel.appendChild(fullTitleEl);
                if (hasDesc) {
                    descPanel.appendChild(el('div', 'cr-commit-desc-body', commitDesc));
                } else {
                    descPanel.appendChild(el('div', 'cr-commit-desc-empty muted-xs', 'No additional commit description.'));
                }

                let flowBody = null;
                if (hasDesc) {
                    flowBody = el('div', 'cr-commit-body-flow');
                    flowBody.dataset.commitSha = commit.sha;
                    flowBody.appendChild(el('div', 'cr-commit-desc-body', commitDesc));
                }

                toggle.addEventListener('click', (e) => {
                    if (e.target.closest('a, input, [data-no-commit-toggle]')) return;
                    // When the normal-flow description is currently visible right below
                    // the unstuck commit bar, collapse/re-expand it directly instead of
                    // showing a duplicate copy inside the sticky bar.
                    if (flowBody) {
                        const bRect = boundary.getBoundingClientRect();
                        const fRect = flowBody.getBoundingClientRect();
                        const flowVisibleBelow = !flowBody.hidden && fRect.bottom > bRect.bottom + 8;
                        const flowManuallyCollapsed = flowBody.hidden && !this.expandedCommitShas.has(commit.sha);
                        if (flowVisibleBelow) {
                            flowBody.hidden = true;
                            boundary.classList.remove('has-flow-desc');
                            toggle.setAttribute('aria-expanded', 'false');
                            this.updateCommitStickyHeight(section, boundary);
                            this.scheduleMinimapDraw();
                            return;
                        }
                        if (flowManuallyCollapsed && bRect.top >= (this.root.querySelector('#cr-diff-scroll')?.getBoundingClientRect().top ?? 0) - 2) {
                            // Re-open the in-flow description only if we are still at the top of the commit
                            const firstFile = section.querySelector('.cr-file-card');
                            const firstFileTop = firstFile ? firstFile.getBoundingClientRect().top : bRect.bottom;
                            if (firstFileTop >= bRect.bottom - 4) {
                                flowBody.hidden = false;
                                boundary.classList.add('has-flow-desc');
                                this.updateCommitStickyHeight(section, boundary);
                                this.scheduleMinimapDraw();
                                return;
                            }
                        }
                    }

                    const nextExpanded = !this.expandedCommitShas.has(commit.sha);
                    if (nextExpanded) {
                        this.expandedCommitShas.add(commit.sha);
                    } else {
                        this.expandedCommitShas.delete(commit.sha);
                    }
                    // Only repeat the full commit title in the peek drawer when the header
                    // title is actually truncated (or when there is no body description).
                    const isTitleTruncated = titleSpan.scrollWidth > titleSpan.clientWidth + 2;
                    fullTitleEl.hidden = hasDesc && !isTitleTruncated;
                    descPanel.hidden = !nextExpanded;
                    toggle.setAttribute('aria-expanded', String(nextExpanded));
                    card.classList.toggle('is-expanded', nextExpanded);
                    this.updateCommitStickyHeight(section, boundary);
                    this.scheduleMinimapDraw();
                });

                card.append(toggle, descPanel);
                boundary.appendChild(card);
                section.appendChild(boundary);
                if (flowBody) {
                    section.appendChild(flowBody);
                }

                const shortSha = commit.short_sha || String(commit.sha || '').slice(0, 8);
                const ordered = orderCommitFiles(commit.files || [], testPatterns, placement, shortSha);

                for (const fileMeta of ordered.first) {
                    section.appendChild(this.createVirtualFileShell(commit.sha, fileMeta, ordered.firstIsTest));
                }
                if (ordered.separatorLabel) {
                    const sep = el('div', 'cr-test-separator');
                    sep.append(
                        el('span', 'cr-test-sep-line'),
                        el('span', 'cr-test-sep-pill', ordered.separatorLabel),
                        el('span', 'cr-test-sep-line'),
                    );
                    section.appendChild(sep);
                }
                for (const fileMeta of ordered.second) {
                    section.appendChild(this.createVirtualFileShell(commit.sha, fileMeta, ordered.secondIsTest));
                }

                frag.appendChild(section);
            });
        } else {
            const files = this.manifest.files || [];
            const section = el('section', 'cr-commit-section is-squashed');
            const banner = el('div', 'cr-commit-boundary is-squashed');
            const badge = el('div', 'cr-commit-card');
            badge.append(
                el('span', 'cr-commit-index', 'Squashed MR Diff'),
                el('span', 'mono-sha', `${String(this.manifest.base_sha || 'base').slice(0, 8)}..${String(this.manifest.head_sha || '').slice(0, 8)}`),
                el('span', 'cr-commit-title', `Combined diff against ${this.manifest.target_branch || 'master'}`),
                el('span', 'cr-commit-meta', `+${this.mr.additions ?? 0} -${this.mr.deletions ?? 0}`),
            );
            banner.appendChild(badge);
            section.appendChild(banner);

            if (files.length === 0) {
                scroller.appendChild(el('div', 'cr-empty-state', 'No file changes in squashed diff.'));
                return;
            }

            const ordered = orderCommitFiles(files, testPatterns, placement);
            for (const fileMeta of ordered.first) {
                section.appendChild(this.createVirtualFileShell('squashed', fileMeta, ordered.firstIsTest));
            }
            if (ordered.separatorLabel) {
                const sep = el('div', 'cr-test-separator');
                sep.append(
                    el('span', 'cr-test-sep-line'),
                    el('span', 'cr-test-sep-pill', ordered.separatorLabel),
                    el('span', 'cr-test-sep-line'),
                );
                section.appendChild(sep);
            }
            for (const fileMeta of ordered.second) {
                section.appendChild(this.createVirtualFileShell('squashed', fileMeta, ordered.secondIsTest));
            }
            frag.appendChild(section);
        }

        if (this.virtualItems.length > 0) {
            const endFooter = el('div', 'cr-diff-end-footer');
            endFooter.id = 'cr-diff-end-footer';
            endFooter.append(
                el('span', 'cr-diff-end-line'),
                el('span', 'cr-diff-end-label', 'End of diff'),
                el('span', 'cr-diff-end-line'),
            );
            frag.appendChild(endFooter);
        }

        scroller.appendChild(frag);
        this.recomputeDiscussionPlacements();
        this.renderMrDiscussionsSection();
        this.observeCommitHeaders(scroller);
        this.refreshItemHeaderBadges();
        this.updateCheckpointStatusBadge(false);
        this.updateActiveFileFromScroll();
        this.updateCommitNavUi();
    }

    createVirtualFileShell(commitSha, fileMeta, isTest) {
        const key = `${commitSha}::${fileMeta.path}`;
        const seen = this.isFileSeen(fileMeta.path);
        const estimatedHeight = estimateFileBodyHeight(fileMeta, this.diffLayout);

        const card = el('article', `cr-file-card ${seen ? 'is-seen' : ''} ${isTest ? 'is-test-file' : ''}`);
        card.dataset.fileKey = key;
        card.dataset.filePath = fileMeta.path;
        card.dataset.commitSha = commitSha;
        card.dataset.blobSha = fileMeta.blob_sha || this.diffState?.head_sha || '';
        card.dataset.virtualState = 'dehydrated';

        const head = el('div', 'cr-file-head');
        const headLeft = el('div', 'cr-file-head-left');
        if (isTest) {
            headLeft.appendChild(el('span', 'file-kind-pill is-test', 'TEST'));
        }
        const copyPath = resolveFileCopyPath(fileMeta);
        const copyFileBtn = el('button', 'note-action-btn cr-file-copy-btn');
        copyFileBtn.type = 'button';
        copyFileBtn.title = 'Copy file path';
        copyFileBtn.setAttribute('aria-label', copyPath ? `Copy file path ${copyPath}` : 'Copy file path');
        copyFileBtn.dataset.filePath = copyPath;
        copyFileBtn.innerHTML = NOTE_COPY_SVG;
        let copyResetTimer = null;
        copyFileBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const ok = await copyTextToClipboard(copyPath);
            if (ok) {
                copyFileBtn.classList.add('is-copied');
                copyFileBtn.innerHTML = `${NOTE_CHECK_SVG}<span class="note-copied-label">Copied</span>`;
                clearTimeout(copyResetTimer);
                copyResetTimer = setTimeout(() => {
                    copyFileBtn.classList.remove('is-copied');
                    copyFileBtn.innerHTML = NOTE_COPY_SVG;
                }, 1500);
            } else {
                this.deps.onToast('Could not copy file path to clipboard.', 'warn');
            }
        });

        headLeft.append(
            el('span', 'cr-file-path mono-sm', fileMeta.path),
            copyFileBtn,
            el('span', 'changes-add mono-sm', `+${fileMeta.additions ?? 0}`),
            el('span', 'changes-del mono-sm', `-${fileMeta.deletions ?? 0}`),
        );

        const headRight = el('div', 'cr-file-head-right');
        const badgesSlot = el('span', 'cr-file-head-badges');
        const seenLabel = el('label', 'seen-checkbox-label');
        const seenCb = document.createElement('input');
        seenCb.type = 'checkbox';
        seenCb.className = 'seen-checkbox-input';
        seenCb.checked = seen;
        seenCb.addEventListener('change', () => {
            this.toggleFileSeen(fileMeta.path, seenCb.checked, {
                manual: true,
                collapseOnSeen: false,
                blobSha: fileMeta.blob_sha || this.diffState?.head_sha || '',
            });
        });
        const seenText = el('span', 'seen-label-text', seen ? 'Seen ✓' : 'Seen');
        seenLabel.append(seenCb, seenText);
        headRight.append(badgesSlot, seenLabel);

        head.append(headLeft, headRight);
        card.appendChild(head);

        const bodyEl = el('div', 'cr-hunks-host');
        bodyEl.style.minHeight = `${estimatedHeight}px`;
        card.appendChild(bodyEl);

        const item = {
            key,
            commitSha,
            path: fileMeta.path,
            oldPath: fileMeta.old_path || null,
            blobSha: fileMeta.blob_sha || '',
            isTest,
            meta: fileMeta,
            cardEl: card,
            bodyEl,
            badgesSlot,
            collapsed: false,
            mounted: false,
            loadingSkeleton: false,
            measuredHeight: null,
            estimatedHeight,
        };

        this.virtualItems.push(item);
        this.virtualByKey.set(key, item);
        this.fileAnchors.push({ el: card, key, path: fileMeta.path, commitSha, blobSha: item.blobSha });

        return card;
    }

    refreshItemHeaderBadges() {
        const showCoverage = Boolean(this.coverage && this.coverage.available);
        for (const item of this.virtualItems) {
            item.badgesSlot.textContent = '';
            const discCount = this.discussionsCountForFile(item.path, item.commitSha);
            if (discCount > 0) {
                item.badgesSlot.appendChild(
                    el('span', 'disc-count-pill', `${discCount} ${discCount === 1 ? 'thread' : 'threads'}`),
                );
            }
            if (!item.isTest && showCoverage && this.coverage?.files?.[item.path]) {
                item.badgesSlot.appendChild(el('span', 'cov-pill', 'Cobertura overlay'));
            }
        }
    }

    syncSeenStateToShell() {
        for (const item of this.virtualItems) {
            const seen = this.isFileSeen(item.path);
            item.cardEl.classList.toggle('is-seen', seen);
            const cb = item.cardEl.querySelector('.seen-checkbox-input');
            if (cb) cb.checked = seen;
            const txt = item.cardEl.querySelector('.seen-label-text');
            if (txt) txt.textContent = seen ? 'Seen ✓' : 'Seen';
        }
        this.scheduleMinimapDraw();
    }

    scheduleVirtualUpdate() {
        if (this.virtualRaf !== null) return;
        this.virtualRaf = requestAnimationFrame(() => {
            this.virtualRaf = null;
            this.updateVirtualWindow();
        });
    }

    pinnedFileKey() {
        if (this.editingNoteFileKey) return this.editingNoteFileKey;
        if (this.confirmDeleteFileKey) return this.confirmDeleteFileKey;
        if (!this.openComposerKey) return null;
        const parts = this.openComposerKey.split('::');
        return parts.length >= 2 ? `${parts[0]}::${parts[1]}` : null;
    }

    updateVirtualWindow() {
        const scroller = this.root.querySelector('#cr-diff-scroll');
        if (!scroller || this.virtualItems.length === 0) return;

        const scrollTop = scroller.scrollTop;
        const viewH = Math.max(300, scroller.clientHeight || 800);
        const overscan = Math.max(700, Math.round(viewH * 1.4));
        const pinnedKey = this.pinnedFileKey();
        const restoreKey = this.pendingRestoreAnchor?.key || null;

        const measureInput = this.virtualItems.map((item) => ({
            key: item.key,
            top: item.cardEl.offsetTop,
            height: item.cardEl.offsetHeight || (item.measuredHeight || item.estimatedHeight),
            pinned: item.key === pinnedKey || item.key === restoreKey,
            seen: item.collapsed,
        }));

        const activeSet = computeVirtualWindow(
            measureInput,
            scrollTop,
            viewH,
            overscan,
            DEFAULT_MAX_MOUNTED_FILES,
        );

        // 1. Dehydrate files leaving the active window (preserves exact measured height -> 0 scroll jump)
        for (const item of this.virtualItems) {
            if (!activeSet.has(item.key) && (item.mounted || item.loadingSkeleton)) {
                this.dehydrateItem(item);
            }
        }

        // 2. Hydrate files entering the active window (or enqueue priority fetch if unloaded)
        let addedPriority = false;
        let mountedAny = false;
        for (const item of this.virtualItems) {
            if (!activeSet.has(item.key)) continue;
            if (item.collapsed) {
                item.bodyEl.hidden = true;
                item.bodyEl.textContent = '';
                item.bodyEl.style.minHeight = '';
                item.mounted = false;
                item.loadingSkeleton = false;
                item.cardEl.dataset.virtualState = 'collapsed';
                continue;
            }
            if (this.fileDiffCache.has(item.key)) {
                if (!item.mounted) {
                    this.mountFileBody(item, scroller);
                    mountedAny = true;
                }
            } else {
                this.priorityKeys.add(item.key);
                addedPriority = true;
                if (!item.loadingSkeleton) {
                    this.renderLoadingSkeleton(item);
                }
            }
        }

        if (addedPriority && this.diffState && !this.diffState.complete) {
            this.pumpFetchQueue(this.diffToken);
        }
        if (mountedAny && this.userScrolledToBottom) {
            this.checkAutoSeenOnScroll(scroller, { includeBottomTrailing: true });
        }
        this.syncMinimapViewport();
    }

    dehydrateItem(item) {
        if (!item.collapsed && item.mounted) {
            const h = item.bodyEl.offsetHeight;
            if (h > 20) {
                item.measuredHeight = h;
            }
        }
        item.bodyEl.textContent = '';
        item.mounted = false;
        item.loadingSkeleton = false;
        if (item.collapsed) {
            item.bodyEl.hidden = true;
            item.bodyEl.style.minHeight = '';
            item.cardEl.dataset.virtualState = 'collapsed';
        } else {
            item.bodyEl.hidden = false;
            item.bodyEl.style.minHeight = `${item.measuredHeight || item.estimatedHeight}px`;
            item.cardEl.dataset.virtualState = 'dehydrated';
        }
    }

    renderLoadingSkeleton(item) {
        item.bodyEl.hidden = false;
        item.bodyEl.style.minHeight = `${item.measuredHeight || item.estimatedHeight}px`;
        item.bodyEl.textContent = '';
        const skel = el('div', 'cr-diff-skeleton');
        const widths = ['62%', '84%', '48%', '76%'];
        for (const w of widths) {
            const bar = el('div', 'cr-skel-line');
            bar.style.width = w;
            skel.appendChild(bar);
        }
        item.bodyEl.appendChild(skel);
        item.loadingSkeleton = true;
        item.mounted = false;
        item.cardEl.dataset.virtualState = 'loading';
    }

    mountFileBody(item, scroller) {
        const file = this.fileDiffCache.get(item.key);
        if (!file) return;

        const showCoverage = !item.isTest && Boolean(this.coverage && this.coverage.available);
        const beforeHeight = item.cardEl.offsetHeight;
        const aboveViewport = scroller && (item.cardEl.offsetTop + beforeHeight <= scroller.scrollTop + 4);

        const tableWrap = el('div', `cr-hunks ${this.diffLayout === 'split' ? 'is-split-layout' : 'is-unified-layout'}`);
        const renderedDiscIds = new Set();
        const hunks = file.hunks || [];
        if (hunks.length === 0) {
            const emptyNote = el(
                'div',
                'diff-hunk-header mono-sm',
                file.binary ? 'Binary file changed (no text diff)' : 'No text hunks changed (mode/rename only)',
            );
            tableWrap.appendChild(emptyNote);
        } else {
            const expandedMap = this.expandedLinesByFile.get(item.key) || null;
            const totalLinesOverride = this.fileTotalLinesByKey.get(item.key) ?? null;
            const segments = buildFileDisplaySegments(file, expandedMap, totalLinesOverride);
            segments.forEach((seg, segIdx) => {
                if (seg.type === 'gap') {
                    tableWrap.appendChild(this.buildContextExpandRow(item, file, seg));
                } else if (seg.type === 'context') {
                    const ctxHunk = { lines: seg.lines };
                    const highlightedMap = this.getHighlightedHunkMap(item.key, `ctx-${seg.startLine}-${seg.lines.length}`, ctxHunk, file.path);
                    if (this.diffLayout === 'split') {
                        this.renderSplitHunk(tableWrap, item.commitSha, file, ctxHunk, item.isTest, showCoverage, highlightedMap, renderedDiscIds);
                    } else {
                        this.renderUnifiedHunk(tableWrap, item.commitSha, file, ctxHunk, item.isTest, showCoverage, highlightedMap, renderedDiscIds);
                    }
                } else if (seg.type === 'hunk') {
                    if (seg.showHeader) {
                        tableWrap.appendChild(el('div', 'diff-hunk-header mono-sm', seg.hunk.header));
                    }
                    const highlightedMap = this.getHighlightedHunkMap(item.key, seg.hunkIdx ?? segIdx, seg.hunk, file.path);
                    if (this.diffLayout === 'split') {
                        this.renderSplitHunk(tableWrap, item.commitSha, file, seg.hunk, item.isTest, showCoverage, highlightedMap, renderedDiscIds);
                    } else {
                        this.renderUnifiedHunk(tableWrap, item.commitSha, file, seg.hunk, item.isTest, showCoverage, highlightedMap, renderedDiscIds);
                    }
                }
            });
        }

        // Tier 2 fallback: any discussion assigned to this file card whose exact
        // line no longer appears in the rendered hunks (outdated / shifted after
        // rework) renders cleanly at the top of this file card — never dropped!
        if (!this.discussionPlacements) {
            this.recomputeDiscussionPlacements();
        }
        const assignedForFile = this.discussionPlacements?.assignedByFileKey?.get(item.key) || [];
        const unanchored = assignedForFile.filter((d) => !renderedDiscIds.has(d.id));
        if (unanchored.length > 0) {
            const outdatedWrap = el('div', 'cr-file-outdated-discs');
            outdatedWrap.appendChild(el(
                'div',
                'cr-file-outdated-head',
                `Outdated / unanchored discussions on this file (${unanchored.length})`,
            ));
            for (const disc of unanchored) {
                const lineText = disc.new_line != null
                    ? `Outdated · line ${disc.new_line}`
                    : (disc.old_line != null
                        ? `Outdated · old line ${disc.old_line}`
                        : (disc.line_no != null ? `Outdated · line ${disc.line_no}` : 'Outdated'));
                outdatedWrap.appendChild(this.buildInlineDiscussion(disc, item.key, { outdatedLabel: lineText }));
            }
            tableWrap.prepend(outdatedWrap);
        }

        item.bodyEl.hidden = false;
        item.bodyEl.style.minHeight = '';
        item.bodyEl.textContent = '';
        item.bodyEl.appendChild(tableWrap);

        const afterHeight = item.cardEl.offsetHeight;
        const bodyH = item.bodyEl.offsetHeight;
        if (bodyH > 20) {
            item.measuredHeight = bodyH;
        }
        if (aboveViewport && afterHeight !== beforeHeight && !this.pendingRestoreAnchor) {
            scroller.scrollTop += (afterHeight - beforeHeight);
            this.lastScrollTop = scroller.scrollTop;
        }

        item.mounted = true;
        item.loadingSkeleton = false;
        item.cardEl.dataset.virtualState = 'mounted';

        if (this.pendingRestoreAnchor) {
            this.reapplyPendingRestoreAnchor();
        }
    }

    buildContextExpandRow(item, file, seg) {
        const row = el('div', `diff-expand-row is-${seg.kind}`);
        row.dataset.gapKind = seg.kind;
        row.dataset.gapFrom = String(seg.from);
        row.dataset.gapTo = String(seg.to);

        const actionsWrap = el('div', 'diff-expand-actions');
        for (const action of seg.actions) {
            const btn = el('button', 'diff-expand-btn mono-xs', action.label);
            btn.type = 'button';
            btn.dataset.expandDir = action.direction;
            btn.dataset.expandFrom = String(action.from);
            btn.dataset.expandTo = String(action.to);
            btn.addEventListener('click', () => {
                this.expandFileContext(item, file, action, row);
            });
            actionsWrap.appendChild(btn);
        }
        row.appendChild(actionsWrap);
        return row;
    }

    async expandFileContext(item, file, action, rowEl) {
        if (!this.mr || !item || !file) return;
        const buttons = rowEl ? [...rowEl.querySelectorAll('button')] : [];
        buttons.forEach((b) => { b.disabled = true; });
        rowEl?.classList.add('is-loading');

        const refSha = item.commitSha === 'squashed'
            ? (this.diffState?.head_sha || this.mr.head_sha || '')
            : item.commitSha;
        const params = new URLSearchParams({
            sha: refSha,
            path: file.path,
            from: String(action.from),
            to: String(action.to),
        });

        try {
            const resp = await fetch(`/api/mrs/${encodeURIComponent(String(this.mr.id))}/file-lines?${params.toString()}`);
            const body = await resp.json().catch(() => null);
            if (!resp.ok || !body || !Array.isArray(body.lines)) {
                this.deps.onToast((body && body.error) || `Could not expand context lines (HTTP ${resp.status}).`, 'warn');
                buttons.forEach((b) => { b.disabled = false; });
                rowEl?.classList.remove('is-loading');
                return;
            }

            let map = this.expandedLinesByFile.get(item.key);
            if (!map) {
                map = new Map();
                this.expandedLinesByFile.set(item.key, map);
            }
            for (const entry of body.lines) {
                if (entry && Number.isInteger(entry.line)) {
                    map.set(entry.line, String(entry.text ?? ''));
                }
            }
            if (Number.isInteger(body.total_lines) && body.total_lines >= 0) {
                this.fileTotalLinesByKey.set(item.key, body.total_lines);
            }

            const scroller = this.root.querySelector('#cr-diff-scroll');
            const beforeCardH = item.cardEl.offsetHeight;
            this.mountFileBody(item, scroller);
            const afterCardH = item.cardEl.offsetHeight;

            if (scroller && action.direction === 'up' && afterCardH > beforeCardH) {
                scroller.scrollTop += (afterCardH - beforeCardH);
                this.lastScrollTop = scroller.scrollTop;
            }
            this.scheduleMinimapDraw();
        } catch (err) {
            this.deps.onToast(`Failed to load context lines: ${err.message}`, 'warn');
            buttons.forEach((b) => { b.disabled = false; });
            rowEl?.classList.remove('is-loading');
        }
    }

    rehydrateMountedItems() {
        const scroller = this.root.querySelector('#cr-diff-scroll');
        if (!scroller) return;
        for (const item of this.virtualItems) {
            if (item.mounted && this.fileDiffCache.has(item.key) && !item.collapsed) {
                this.mountFileBody(item, scroller);
            }
        }
        this.syncMinimapViewport();
    }

    rehydrateSingleItem(fileKey) {
        const scroller = this.root.querySelector('#cr-diff-scroll');
        const item = this.virtualByKey.get(fileKey);
        if (!scroller || !item || !this.fileDiffCache.has(item.key)) return;
        if (!item.collapsed) {
            this.mountFileBody(item, scroller);
        }
        this.refreshItemHeaderBadges();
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

    matchingDiscussionsForLine(filePath, oldNo, newNo, commitSha) {
        if (!this.discussionPlacements) {
            this.recomputeDiscussionPlacements();
        }
        const assigned = this.discussionPlacements?.assignedByFileKey?.get(`${commitSha}::${filePath}`) || [];
        return assigned.filter((d) => {
            if (d.new_line != null) {
                return newNo != null && d.new_line === newNo;
            }
            if (d.old_line != null) {
                return oldNo != null && d.old_line === oldNo;
            }
            return d.line_no != null && (d.line_no === newNo || (newNo == null && d.line_no === oldNo));
        });
    }

    getHighlightedHunkMap(fileKey, hunkIdx, hunk, filePath) {
        const cacheKey = `${fileKey}::${hunkIdx}`;
        const lines = hunk.lines || [];
        let htmlList = this.syntaxCache.get(cacheKey);
        if (!Array.isArray(htmlList) || htmlList.length !== lines.length) {
            htmlList = highlightHunkLines(lines, filePath);
            this.syntaxCache.set(cacheKey, htmlList);
        }
        const byLine = new Map();
        for (let i = 0; i < lines.length; i++) {
            byLine.set(lines[i], htmlList[i]);
        }
        return byLine;
    }

    renderUnifiedHunk(tableWrap, commitSha, file, hunk, isTest, showCoverage, highlightedMap, sharedRenderedDiscIds = null) {
        const fileKey = `${commitSha}::${file.path}`;
        const renderedDiscIds = sharedRenderedDiscIds || new Set();
        for (const line of hunk.lines || []) {
            const oldNo = line.old_no ?? line.oldNo ?? null;
            const newNo = line.new_no ?? line.newNo ?? null;
            const lineNo = newNo ?? oldNo;
            const row = el('div', `diff-line diff-${line.type}${line.expanded ? ' diff-expanded-ctx' : ''}`);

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
            const composerKey = `${commitSha}::${file.path}::${newNo != null ? `new:${newNo}` : `old:${oldNo}`}`;
            addCommentBtn.addEventListener('click', () => {
                this.openComposerKey = this.openComposerKey === composerKey ? null : composerKey;
                this.rehydrateSingleItem(fileKey);
            });

            const oldCell = el('span', 'diff-ln mono-sm', oldNo ?? '');
            const newCell = el('span', 'diff-ln mono-sm', newNo ?? '');
            const signCell = el('span', 'diff-sign mono-sm', line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ');
            const codeCell = el('span', 'diff-code mono-sm');
            const html = highlightedMap ? highlightedMap.get(line) : null;
            if (html != null) {
                codeCell.innerHTML = html;
            } else {
                codeCell.textContent = line.text;
            }

            row.append(covCell, addCommentBtn, oldCell, newCell, signCell, codeCell);
            tableWrap.appendChild(row);

            for (const disc of this.matchingDiscussionsForLine(file.path, oldNo, newNo, commitSha)) {
                if (renderedDiscIds.has(disc.id)) continue;
                renderedDiscIds.add(disc.id);
                tableWrap.appendChild(this.buildInlineDiscussion(disc, fileKey));
            }

            if (this.openComposerKey === composerKey) {
                tableWrap.appendChild(this.buildNewDiscussionComposer(commitSha, file, oldNo, newNo, composerKey, fileKey));
            }
        }
    }

    renderSplitHunk(tableWrap, commitSha, file, hunk, isTest, showCoverage, highlightedMap, sharedRenderedDiscIds = null) {
        const fileKey = `${commitSha}::${file.path}`;
        const pairs = buildSplitHunkPairs(hunk.lines || []);
        const renderedDiscIds = sharedRenderedDiscIds || new Set();

        for (const pair of pairs) {
            const row = el('div', `diff-split-row${(pair.left?.expanded || pair.right?.expanded) ? ' diff-expanded-ctx' : ''}`);
            if (pair.left && pair.left.type === 'del') row.classList.add('has-del');
            if (pair.right && pair.right.type === 'add') row.classList.add('has-add');

            const leftOldNo = pair.left ? (pair.left.old_no ?? pair.left.oldNo ?? null) : null;
            const rightNewNo = pair.right ? (pair.right.new_no ?? pair.right.newNo ?? null) : null;

            const leftCell = el('div', `diff-split-pane diff-split-left ${pair.left ? `diff-${pair.left.type}` : 'diff-empty'}`);
            if (pair.left) {
                const leftAddBtn = el('button', 'diff-comment-trigger', '+');
                leftAddBtn.type = 'button';
                leftAddBtn.title = `Add inline comment on old line ${leftOldNo}`;
                const leftKey = `${commitSha}::${file.path}::old:${leftOldNo}`;
                leftAddBtn.addEventListener('click', () => {
                    this.openComposerKey = this.openComposerKey === leftKey ? null : leftKey;
                    this.rehydrateSingleItem(fileKey);
                });
                const leftCode = el('span', 'diff-code mono-sm');
                const leftHtml = highlightedMap ? highlightedMap.get(pair.left) : null;
                if (leftHtml != null) {
                    leftCode.innerHTML = leftHtml;
                } else {
                    leftCode.textContent = pair.left.text;
                }
                leftCell.append(
                    leftAddBtn,
                    el('span', 'diff-ln mono-sm', leftOldNo ?? ''),
                    el('span', 'diff-sign mono-sm', pair.left.type === 'del' ? '-' : ' '),
                    leftCode,
                );
            } else {
                leftCell.append(
                    el('span', 'diff-split-spacer'),
                    el('span', 'diff-ln mono-sm', ''),
                    el('span', 'diff-sign mono-sm', ''),
                    el('span', 'diff-code mono-sm', ''),
                );
            }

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
                    this.rehydrateSingleItem(fileKey);
                });
                const rightCode = el('span', 'diff-code mono-sm');
                const rightHtml = highlightedMap ? highlightedMap.get(pair.right) : null;
                if (rightHtml != null) {
                    rightCode.innerHTML = rightHtml;
                } else {
                    rightCode.textContent = pair.right.text;
                }
                rightCell.append(
                    covCell,
                    rightAddBtn,
                    el('span', 'diff-ln mono-sm', rightNewNo ?? ''),
                    el('span', 'diff-sign mono-sm', pair.right.type === 'add' ? '+' : ' '),
                    rightCode,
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

            for (const disc of this.matchingDiscussionsForLine(file.path, leftOldNo, rightNewNo, commitSha)) {
                if (renderedDiscIds.has(disc.id)) continue;
                renderedDiscIds.add(disc.id);
                tableWrap.appendChild(this.buildInlineDiscussion(disc, fileKey));
            }

            const leftComposerKey = `${commitSha}::${file.path}::old:${leftOldNo}`;
            const rightComposerKey = `${commitSha}::${file.path}::new:${rightNewNo}`;
            if (leftOldNo != null && this.openComposerKey === leftComposerKey) {
                tableWrap.appendChild(this.buildNewDiscussionComposer(commitSha, file, leftOldNo, null, leftComposerKey, fileKey));
            } else if (rightNewNo != null && this.openComposerKey === rightComposerKey) {
                tableWrap.appendChild(this.buildNewDiscussionComposer(commitSha, file, null, rightNewNo, rightComposerKey, fileKey));
            }
        }
    }

    isDiscussionCollapsed(disc) {
        const key = String(disc?.id ?? '');
        if (key && this.discussionCollapsedOverrides.has(key)) {
            return Boolean(this.discussionCollapsedOverrides.get(key));
        }
        return Boolean(disc?.resolved);
    }

    buildInlineDiscussion(disc, fileKey, { outdatedLabel = '', onAfterMutate = null } = {}) {
        const refreshAfterMutate = () => {
            if (onAfterMutate) {
                onAfterMutate();
            } else if (fileKey) {
                this.recomputeDiscussionPlacements();
                this.rehydrateSingleItem(fileKey);
                this.refreshItemHeaderBadges();
                this.scheduleMinimapDraw();
            }
        };
        const discKey = String(disc.id);
        const collapsed = this.isDiscussionCollapsed(disc);
        const box = el('div', `inline-disc${disc.resolved ? ' is-resolved' : ''}${collapsed ? ' is-collapsed' : ''}${outdatedLabel ? ' is-outdated' : ''}`);
        box.dataset.discussionId = discKey;

        const toggleCollapsed = () => {
            this.discussionCollapsedOverrides.set(discKey, !collapsed);
            refreshAfterMutate();
        };

        const head = el('div', 'inline-disc-head');
        head.addEventListener('click', (e) => {
            if (e.target.closest('button, a, input, textarea')) return;
            toggleCollapsed();
        });

        const toggleBtn = el('button', 'btn btn-ghost btn-xs disc-toggle-btn');
        toggleBtn.type = 'button';
        toggleBtn.setAttribute('aria-expanded', String(!collapsed));
        const notesArr = Array.isArray(disc.notes) ? disc.notes : [];
        const noteCount = notesArr.length;
        toggleBtn.textContent = `${collapsed ? '▸' : '▾'} ${noteCount} ${noteCount === 1 ? 'comment' : 'comments'}`;
        toggleBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleCollapsed();
        });

        const statusBadge = el('span', `disc-status-pill ${disc.resolved ? 'is-resolved' : 'is-open'}`, disc.resolved ? 'Resolved' : 'Unresolved');

        const resolveBtn = el('button', 'btn btn-secondary btn-xs disc-resolve-btn', disc.resolved ? 'Unresolve' : 'Resolve thread');
        resolveBtn.type = 'button';
        resolveBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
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
                this.discussionCollapsedOverrides.set(discKey, nextResolved);
                this.deps.onToast(nextResolved ? 'Discussion thread resolved' : 'Discussion thread reopened', 'info');
                refreshAfterMutate();
            } finally {
                resolveBtn.disabled = false;
            }
        });

        head.append(toggleBtn, statusBadge);
        if (outdatedLabel) {
            head.appendChild(el('span', 'disc-outdated-pill mono-xs', outdatedLabel));
        } else {
            const curHeadSha = this.diffState?.head_sha || this.mr?.head_sha || '';
            const commitPrefix = fileKey ? `${fileKey.split('::')[0]}` : '';
            if (disc.head_sha && curHeadSha && disc.head_sha !== curHeadSha && disc.head_sha !== commitPrefix) {
                head.appendChild(el('span', 'disc-revision-pill mono-xs', 'From earlier revision'));
            }
        }
        const allUsers = this.deps.getAllUsers ? this.deps.getAllUsers() : [];
        if (collapsed && notesArr.length > 0) {
            const rootNote = notesArr[0];
            const rootAuthor = (rootNote.author && rootNote.author.name) || 'Reviewer';
            const previewText = stripMarkdownToPlainPreview(rootNote.body || '');
            const previewWrap = el('span', 'inline-disc-collapsed-preview');
            previewWrap.title = `${rootAuthor}: ${previewText}`;
            previewWrap.append(
                buildNoteAvatarElement(rootNote.author, allUsers, { xs: true }),
                el('strong', 'inline-disc-preview-author', rootAuthor),
                el('span', 'inline-disc-preview-body', previewText),
            );
            head.appendChild(previewWrap);
        }
        head.appendChild(resolveBtn);
        box.appendChild(head);

        if (!collapsed) {
            const notesWrap = el('div', 'inline-disc-notes');
            const mrWebUrl = (this.mr && this.mr.web_url) || '';
            const currentUser = this.getCurrentReviewerIdentity();
            for (const note of disc.notes || []) {
                const authorName = (note.author && note.author.name) || 'Reviewer';
                const noteKey = `${disc.id}::${note.id}`;
                const isOwn = isOwnDiscussionNote(note, currentUser, this.sessionNoteIds);
                const canMutate = isOwn && note.id != null && /^\d+$/.test(String(note.id));
                const isEditing = this.editingNoteKey === noteKey;
                const isConfirmingDelete = this.confirmDeleteNoteKey === noteKey;

                const item = el('div', `inline-note${isEditing ? ' is-editing' : ''}`);
                item.dataset.noteId = String(note.id || '');
                const meta = el('div', 'inline-note-meta');
                const av = buildNoteAvatarElement(note.author, allUsers);
                const ts = (note.created_at || '').slice(0, 16).replace('T', ' ');
                meta.append(av, el('strong', '', authorName), el('span', 'muted-sm', ts));
                if (note.updated_at && note.created_at && note.updated_at !== note.created_at) {
                    meta.appendChild(el('span', 'muted-xs note-edited-tag', '(edited)'));
                }

                const noteUrl = resolveNoteWebUrl(note, mrWebUrl);
                if (noteUrl || canMutate) {
                    const noteActions = el('div', 'inline-note-actions');

                    if (canMutate) {
                        const editBtn = el('button', 'note-action-btn note-edit-btn', 'Edit');
                        editBtn.type = 'button';
                        editBtn.title = 'Edit note';
                        editBtn.setAttribute('aria-label', 'Edit note');
                        editBtn.addEventListener('click', () => {
                            this.confirmDeleteNoteKey = null;
                            this.confirmDeleteFileKey = null;
                            this.deletingNoteError = '';
                            this.editingNoteKey = noteKey;
                            this.editingNoteFileKey = fileKey;
                            this.editingNoteDraft = note.body || '';
                            this.editingNoteError = '';
                            refreshAfterMutate();
                        });

                        const delBtn = el('button', 'note-action-btn note-delete-btn', 'Delete');
                        delBtn.type = 'button';
                        delBtn.title = 'Delete note';
                        delBtn.setAttribute('aria-label', 'Delete note');
                        delBtn.addEventListener('click', () => {
                            this.editingNoteKey = null;
                            this.editingNoteFileKey = null;
                            this.editingNoteError = '';
                            this.confirmDeleteNoteKey = isConfirmingDelete ? null : noteKey;
                            this.confirmDeleteFileKey = isConfirmingDelete ? null : fileKey;
                            this.deletingNoteError = '';
                            refreshAfterMutate();
                        });

                        noteActions.append(editBtn, delBtn);
                    }

                    if (noteUrl) {
                        const openLink = el('a', 'note-action-btn note-open-gitlab');
                        openLink.href = noteUrl;
                        openLink.target = '_blank';
                        openLink.rel = 'noopener noreferrer';
                        openLink.title = 'Open note in GitLab';
                        openLink.setAttribute('aria-label', 'Open note in GitLab');
                        openLink.innerHTML = NOTE_EXTERNAL_SVG;

                        const copyBtn = el('button', 'note-action-btn note-copy-link');
                        copyBtn.type = 'button';
                        copyBtn.title = 'Copy GitLab link';
                        copyBtn.setAttribute('aria-label', 'Copy GitLab link');
                        copyBtn.dataset.noteUrl = noteUrl;
                        copyBtn.innerHTML = NOTE_COPY_SVG;
                        let resetTimer = null;
                        copyBtn.addEventListener('click', async () => {
                            const ok = await copyTextToClipboard(noteUrl);
                            if (ok) {
                                copyBtn.classList.add('is-copied');
                                copyBtn.innerHTML = `${NOTE_CHECK_SVG}<span class="note-copied-label">Copied</span>`;
                                clearTimeout(resetTimer);
                                resetTimer = setTimeout(() => {
                                    copyBtn.classList.remove('is-copied');
                                    copyBtn.innerHTML = NOTE_COPY_SVG;
                                }, 1500);
                            } else {
                                this.deps.onToast('Could not copy link to clipboard.', 'warn');
                            }
                        });

                        noteActions.append(openLink, copyBtn);
                    }

                    meta.appendChild(noteActions);
                }

                item.appendChild(meta);

                if (isEditing) {
                    const editForm = el('form', 'inline-note-edit-form');
                    const editArea = document.createElement('textarea');
                    editArea.className = 'text-area inline-note-edit-textarea';
                    editArea.rows = 3;
                    editArea.value = this.editingNoteDraft;
                    editArea.addEventListener('input', () => {
                        this.editingNoteDraft = editArea.value;
                    });
                    const cancelEdit = () => {
                        this.editingNoteKey = null;
                        this.editingNoteFileKey = null;
                        this.editingNoteDraft = '';
                        this.editingNoteError = '';
                        refreshAfterMutate();
                    };
                    editArea.addEventListener('keydown', (e) => {
                        if (e.key === 'Escape') {
                            e.preventDefault();
                            e.stopPropagation();
                            cancelEdit();
                        } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                            e.preventDefault();
                            if (!saveBtn.disabled) {
                                editForm.requestSubmit();
                            }
                        }
                    });
                    editForm.appendChild(editArea);

                    if (this.editingNoteError) {
                        const errEl = el('div', 'inline-note-error', this.editingNoteError);
                        errEl.setAttribute('role', 'alert');
                        editForm.appendChild(errEl);
                    }

                    const editActions = el('div', 'inline-note-edit-actions');
                    editActions.appendChild(el('span', 'inline-composer-hint muted-xs', 'Ctrl+Enter to save · Esc to cancel'));
                    const cancelBtn = el('button', 'btn btn-ghost btn-xs note-edit-cancel', 'Cancel');
                    cancelBtn.type = 'button';
                    cancelBtn.addEventListener('click', cancelEdit);
                    const saveBtn = el('button', 'btn btn-primary btn-xs note-edit-save', 'Save');
                    saveBtn.type = 'submit';
                    editActions.append(cancelBtn, saveBtn);
                    editForm.appendChild(editActions);

                    editForm.addEventListener('submit', async (e) => {
                        e.preventDefault();
                        const nextText = editArea.value.trim();
                        if (!nextText) {
                            this.editingNoteError = 'Note body cannot be empty.';
                            refreshAfterMutate();
                            return;
                        }
                        const pat = this.deps.getPersonalPat();
                        if (!pat) {
                            this.editingNoteError = 'Personal GitLab PAT required to edit notes.';
                            refreshAfterMutate();
                            if (this.deps.onOpenSettings) this.deps.onOpenSettings('gitlab');
                            return;
                        }
                        saveBtn.disabled = true;
                        try {
                            triggerApiShot('gitlab');
                            const resp = await fetch(
                                `/api/mrs/${encodeURIComponent(String(this.mr.id))}/discussions/${encodeURIComponent(String(disc.id))}/notes/${encodeURIComponent(String(note.id))}`,
                                {
                                    method: 'PUT',
                                    headers: {
                                        'Content-Type': 'application/json',
                                        'X-GitLab-Token': pat,
                                    },
                                    body: JSON.stringify({ body: nextText }),
                                },
                            );
                            const respBody = await resp.json().catch(() => ({}));
                            if (respBody.vpn_down && this.deps.onVpnDown) {
                                this.deps.onVpnDown(respBody.error || 'GitLab unreachable.');
                                return;
                            }
                            if (!resp.ok || !respBody.ok) {
                                this.editingNoteError = respBody.error || `Failed to update note (HTTP ${resp.status}).`;
                                refreshAfterMutate();
                                return;
                            }
                            note.body = (respBody.note && typeof respBody.note.body === 'string') ? respBody.note.body : nextText;
                            if (respBody.note && respBody.note.updated_at) {
                                note.updated_at = respBody.note.updated_at;
                            }
                            if (respBody.note && respBody.note.web_url) {
                                note.web_url = respBody.note.web_url;
                            }
                            this.editingNoteKey = null;
                            this.editingNoteFileKey = null;
                            this.editingNoteDraft = '';
                            this.editingNoteError = '';
                            this.deps.onToast('Discussion note updated', 'ok');
                            refreshAfterMutate();
                        } finally {
                            saveBtn.disabled = false;
                        }
                    });

                    item.appendChild(editForm);
                    requestAnimationFrame(() => {
                        editArea.focus();
                        editArea.setSelectionRange(editArea.value.length, editArea.value.length);
                    });
                } else {
                    const body = el('div', 'inline-note-body cr-md-content');
                    const projectId = Number(this.mr?.project?.id || this.mr?.project_id || 0) || null;
                    body.innerHTML = renderMarkdown(note.body || '', {
                        externalLinks: true,
                        highlightCode: true,
                        renderImages: true,
                        projectId,
                    });
                    item.appendChild(body);
                }

                if (isConfirmingDelete) {
                    const confirmBar = el('div', 'inline-note-delete-confirm');
                    confirmBar.appendChild(el('span', 'inline-note-delete-label', 'Delete this note?'));
                    const confirmBtn = el('button', 'btn btn-danger-outline btn-xs note-delete-confirm-btn', 'Confirm');
                    confirmBtn.type = 'button';
                    const cancelDelBtn = el('button', 'btn btn-ghost btn-xs note-delete-cancel-btn', 'Cancel');
                    cancelDelBtn.type = 'button';
                    cancelDelBtn.addEventListener('click', () => {
                        this.confirmDeleteNoteKey = null;
                        this.confirmDeleteFileKey = null;
                        this.deletingNoteError = '';
                        refreshAfterMutate();
                    });
                    confirmBtn.addEventListener('click', async () => {
                        const pat = this.deps.getPersonalPat();
                        if (!pat) {
                            this.deletingNoteError = 'Personal GitLab PAT required to delete notes.';
                            refreshAfterMutate();
                            if (this.deps.onOpenSettings) this.deps.onOpenSettings('gitlab');
                            return;
                        }
                        confirmBtn.disabled = true;
                        try {
                            triggerApiShot('gitlab');
                            const resp = await fetch(
                                `/api/mrs/${encodeURIComponent(String(this.mr.id))}/discussions/${encodeURIComponent(String(disc.id))}/notes/${encodeURIComponent(String(note.id))}`,
                                {
                                    method: 'DELETE',
                                    headers: { 'X-GitLab-Token': pat },
                                },
                            );
                            const respBody = await resp.json().catch(() => ({}));
                            if (respBody.vpn_down && this.deps.onVpnDown) {
                                this.deps.onVpnDown(respBody.error || 'GitLab unreachable.');
                                return;
                            }
                            if (!resp.ok || !respBody.ok) {
                                this.deletingNoteError = respBody.error || `Failed to delete note (HTTP ${resp.status}).`;
                                refreshAfterMutate();
                                return;
                            }
                            disc.notes = (disc.notes || []).filter((n) => String(n.id) !== String(note.id));
                            if (disc.notes.length === 0) {
                                this.discussions = this.discussions.filter((d) => String(d.id) !== String(disc.id));
                            }
                            this.sessionNoteIds.delete(String(note.id));
                            this.confirmDeleteNoteKey = null;
                            this.confirmDeleteFileKey = null;
                            this.deletingNoteError = '';
                            this.deps.onToast('Discussion note deleted', 'info');
                            refreshAfterMutate();
                        } finally {
                            confirmBtn.disabled = false;
                        }
                    });
                    confirmBar.append(confirmBtn, cancelDelBtn);
                    if (this.deletingNoteError) {
                        const errEl = el('div', 'inline-note-error', this.deletingNoteError);
                        errEl.setAttribute('role', 'alert');
                        confirmBar.appendChild(errEl);
                    }
                    item.appendChild(confirmBar);
                }

                notesWrap.appendChild(item);
            }

            const replyForm = el('form', 'inline-reply-form');
            const input = document.createElement('textarea');
            input.className = 'text-area inline-reply-textarea';
            input.rows = 2;
            input.placeholder = 'Reply to thread (Ctrl+Enter to submit)…';
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    if (!sendBtn.disabled) {
                        replyForm.requestSubmit();
                    }
                }
            });
            const replyActions = el('div', 'inline-reply-actions');
            replyActions.appendChild(el('span', 'inline-composer-hint muted-xs', 'Ctrl+Enter to reply'));
            const sendBtn = el('button', 'btn btn-primary btn-xs', 'Reply');
            sendBtn.type = 'submit';
            sendBtn.title = 'Post reply (Ctrl+Enter)';
            replyActions.appendChild(sendBtn);
            replyForm.append(input, replyActions);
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
                    const createdNote = body.note || {
                        id: `n-${Date.now()}`,
                        body: text,
                        created_at: new Date().toISOString(),
                        author: this.getCurrentReviewerIdentity() || { id: 0, name: 'You' },
                    };
                    if (createdNote.id != null) {
                        this.sessionNoteIds.add(String(createdNote.id));
                    }
                    disc.notes.push(createdNote);
                    this.deps.onToast('Reply posted to inline discussion', 'ok');
                    refreshAfterMutate();
                } finally {
                    sendBtn.disabled = false;
                }
            });

            notesWrap.appendChild(replyForm);
            box.appendChild(notesWrap);
        }

        return box;
    }

    buildNewDiscussionComposer(commitSha, file, oldLine, newLine, composerKey, fileKey) {
        const displayLine = newLine ?? oldLine;
        const form = el('form', 'inline-composer');
        form.appendChild(el('div', 'inline-composer-title', `New inline discussion on ${file.path}:${displayLine}`));

        const textarea = document.createElement('textarea');
        textarea.className = 'text-area';
        textarea.rows = 3;
        textarea.placeholder = 'Write a review comment (Ctrl+Enter to submit)…';
        textarea.value = this.composerDrafts.get(composerKey) || '';
        textarea.addEventListener('input', () => {
            this.composerDrafts.set(composerKey, textarea.value);
        });
        textarea.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                if (!submitBtn.disabled) {
                    form.requestSubmit();
                }
            }
        });

        const actions = el('div', 'inline-composer-actions');
        actions.appendChild(el('span', 'inline-composer-hint muted-xs', 'Ctrl+Enter to submit'));
        const cancelBtn = el('button', 'btn btn-ghost btn-sm', 'Cancel');
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', () => {
            this.composerDrafts.delete(composerKey);
            this.openComposerKey = null;
            this.rehydrateSingleItem(fileKey);
        });
        const submitBtn = el('button', 'btn btn-primary btn-sm', 'Start thread');
        submitBtn.type = 'submit';
        submitBtn.title = 'Start thread (Ctrl+Enter)';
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
                    for (const n of body.discussion.notes || []) {
                        if (n && n.id != null) {
                            this.sessionNoteIds.add(String(n.id));
                        }
                    }
                    this.discussions.push(body.discussion);
                }
                this.composerDrafts.delete(composerKey);
                this.openComposerKey = null;
                this.deps.onToast(`Started inline discussion on line ${displayLine}`, 'ok');
                this.recomputeDiscussionPlacements();
                this.renderMrDiscussionsSection();
                this.rehydrateSingleItem(fileKey);
                this.refreshItemHeaderBadges();
                this.scheduleMinimapDraw();
            } finally {
                submitBtn.disabled = false;
            }
        });

        requestAnimationFrame(() => textarea.focus());
        return form;
    }

    // --- Auto-Saving "Seen" Flags & Scroll-Through Auto-Mark ---

    toggleFileSeen(filePath, checked, { manual = true, collapseOnSeen = false, blobSha = '', deferPersist = false } = {}) {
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

        for (const item of this.virtualItems) {
            if (item.path !== filePath) continue;
            item.cardEl.classList.toggle('is-seen', checked);
            const cb = item.cardEl.querySelector('.seen-checkbox-input');
            if (cb) cb.checked = checked;
            const txt = item.cardEl.querySelector('.seen-label-text');
            if (txt) txt.textContent = checked ? (manual ? 'Seen ✓' : 'Seen · Auto') : 'Seen';

            if (checked && collapseOnSeen) {
                item.collapsed = true;
                item.bodyEl.hidden = true;
                item.bodyEl.textContent = '';
                item.bodyEl.style.minHeight = '';
                item.mounted = false;
                item.loadingSkeleton = false;
                item.cardEl.dataset.virtualState = 'collapsed';
            } else if (!checked) {
                item.collapsed = false;
                item.bodyEl.hidden = false;
                item.bodyEl.style.minHeight = `${item.measuredHeight || item.estimatedHeight}px`;
                item.cardEl.dataset.virtualState = item.mounted ? 'mounted' : 'dehydrated';
            }
        }

        if (collapseOnSeen || !checked) {
            this.updateVirtualWindow();
        }
        if (!deferPersist) {
            this.scheduleMinimapDraw();
            this.persistCheckpointImmediate({ flashSaved: true });
        }
    }

    checkAutoSeenOnScroll(scroller, { includeBottomTrailing = false } = {}) {
        if (!this.mr || !this.checkpoint || !this.manifest || this.isRestoringScroll) return;
        const prevTop = this.lastScrollTop;
        const curTop = scroller.scrollTop;
        const delta = curTop - prevTop;
        if (!includeBottomTrailing) {
            this.lastScrollTop = curTop;
        }

        const items = this.virtualItems.map((item) => ({
            key: item.key,
            path: item.path,
            blobSha: item.blobSha,
            top: item.cardEl.offsetTop,
            height: item.cardEl.offsetHeight,
            stickyOffset: this.getStickyOffsetForCard(item.cardEl),
            isHydrated: !item.loadingSkeleton && (item.mounted || item.measuredHeight !== null),
        }));

        const { toMark, atBottom } = collectAutoSeenItems({
            items,
            scrollTop: curTop,
            prevScrollTop: includeBottomTrailing ? curTop : prevTop,
            clientHeight: scroller.clientHeight || 800,
            scrollHeight: scroller.scrollHeight || 0,
            seenFiles: this.checkpoint.seen_files || {},
            manuallyUnchecked: this.manuallyUnchecked,
            cachedKeys: this.fileDiffCache,
            bottomThresholdPx: 32,
            includeBottomTrailing,
        });

        if (atBottom && delta > 0) {
            this.userScrolledToBottom = true;
        } else if (!atBottom) {
            this.userScrolledToBottom = false;
        }

        if (toMark.length === 0) return;
        for (const entry of toMark) {
            this.toggleFileSeen(entry.path, true, {
                manual: false,
                collapseOnSeen: false,
                blobSha: entry.blobSha,
                deferPersist: true,
            });
        }
        this.scheduleMinimapDraw();
        this.persistCheckpointImmediate({ flashSaved: true });
    }

    // --- Manifest-Driven Sublime Minimap (Zero Layout Thrash) ---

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
            const localY = Math.max(0, Math.min(rect.height, clientY - rect.top));
            const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
            if (this.minimapLayout && this.minimapLayout.gapPx > 0) {
                const docY = this.minimapLayout.canvasYToDocY(localY);
                const centered = docY - scroller.clientHeight * 0.2;
                scroller.scrollTop = Math.max(0, Math.min(maxScroll, centered));
            } else {
                const ratio = localY / rect.height;
                scroller.scrollTop = ratio * maxScroll;
            }
            this.scheduleVirtualUpdate();
            this.syncMinimapViewport();
        };

        let dragging = false;
        canvasWrap.addEventListener('pointerdown', (e) => {
            dragging = true;
            this.snapshotCheckpointBeforeJump();
            this.clearPendingRestoreAnchor();
            this.hideMinimapCommitPopover();
            try { canvasWrap.setPointerCapture(e.pointerId); } catch {}
            scrubToClientY(e.clientY);
        });
        canvasWrap.addEventListener('pointermove', (e) => {
            if (dragging) {
                scrubToClientY(e.clientY);
                return;
            }
            this.updateMinimapCommitHover(e, canvasWrap, wrap);
        });
        canvasWrap.addEventListener('pointerleave', () => {
            if (!dragging) {
                this.hideMinimapCommitPopover();
            }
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

    hideMinimapCommitPopover() {
        this.hoveredCommitSha = null;
        const pop = this.root.querySelector('#cr-minimap-commit-popover');
        if (pop) {
            pop.hidden = true;
        }
    }

    updateMinimapCommitHover(e, canvasWrap, minimapWrap) {
        const pop = this.root.querySelector('#cr-minimap-commit-popover');
        if (!pop || this.diffMode !== 'commits' || !this.minimapLayout || this.minimapLayout.commitBlocks.length === 0) {
            this.hideMinimapCommitPopover();
            return;
        }
        const wrapRect = canvasWrap.getBoundingClientRect();
        if (wrapRect.height <= 0) {
            this.hideMinimapCommitPopover();
            return;
        }
        const localY = e.clientY - wrapRect.top;
        const block = this.minimapLayout.hitTestCommit(localY);
        if (!block) {
            this.hideMinimapCommitPopover();
            return;
        }

        if (this.hoveredCommitSha !== block.sha) {
            this.hoveredCommitSha = block.sha;
            pop.textContent = '';

            const head = el('div', 'minimap-pop-head');
            head.append(
                el('span', 'cr-commit-index', `Commit ${block.index + 1} of ${block.totalCommits}`),
                el('span', 'mono-sha', block.shortSha || String(block.sha || '').slice(0, 8)),
                el('span', 'muted-xs mono-sm', `${block.fileCount} ${block.fileCount === 1 ? 'file' : 'files'}`),
            );

            const meta = el('div', 'minimap-pop-meta muted-xs');
            const dateStr = block.committedAt ? String(block.committedAt).slice(0, 16).replace('T', ' ') : '';
            const authorParts = [block.authorName || 'Author'];
            if (dateStr) authorParts.push(dateStr);
            meta.append(
                el('span', '', authorParts.join(' · ')),
                el('span', 'changes-add mono-xs', `+${block.additions}`),
                el('span', 'changes-del mono-xs', `-${block.deletions}`),
            );

            const titleEl = el('div', 'minimap-pop-title', block.title || '(no commit title)');
            pop.append(head, meta, titleEl);

            if (block.description) {
                pop.appendChild(el('div', 'minimap-pop-body', block.description));
            }
        }

        pop.hidden = false;
        const minimapRect = minimapWrap.getBoundingClientRect();
        const popRect = pop.getBoundingClientRect();
        const isLeft = (this.prefs.minimapPosition || 'right') === 'left';
        const left = isLeft
            ? Math.min(window.innerWidth - popRect.width - 12, minimapRect.right + 10)
            : Math.max(12, minimapRect.left - popRect.width - 10);
        const top = Math.max(12, Math.min(window.innerHeight - popRect.height - 12, e.clientY - 24));
        pop.style.left = `${Math.round(left)}px`;
        pop.style.top = `${Math.round(top)}px`;
    }

    scheduleMinimapDraw() {
        if (this.minimapRaf !== null) return;
        this.minimapRaf = requestAnimationFrame(() => {
            this.minimapRaf = null;
            this.drawMinimap();
            this.syncMinimapViewport();
        });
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
        const manifestCommits = this.diffMode === 'commits' && this.manifest && Array.isArray(this.manifest.commits)
            ? this.manifest.commits
            : [];
        const commitSections = [];
        if (manifestCommits.length > 0) {
            const sectionNodes = [...scroller.querySelectorAll('.cr-commit-section:not(.is-squashed)')];
            sectionNodes.forEach((secNode, idx) => {
                const c = manifestCommits[idx];
                if (!c) return;
                commitSections.push({
                    sha: c.sha,
                    shortSha: c.short_sha || String(c.sha || '').slice(0, 8),
                    index: c.index ?? idx,
                    totalCommits: manifestCommits.length,
                    title: c.title || '',
                    description: String(c.description ?? c.body ?? '').trim(),
                    authorName: c.author_name || '',
                    committedAt: c.committed_at || '',
                    fileCount: Array.isArray(c.files) ? c.files.length : 0,
                    additions: Number(c.additions) || 0,
                    deletions: Number(c.deletions) || 0,
                    docTop: secNode.offsetTop,
                    docBottom: secNode.offsetTop + secNode.offsetHeight,
                });
            });
        }

        const layout = computeMinimapLayout(totalH, h, commitSections);
        this.minimapLayout = layout;

        // Subtle muted band for the MR Description panel at the top
        const descNode = scroller.querySelector('#cr-mr-desc');
        if (descNode && descNode.offsetHeight > 0) {
            const descTop = layout.docYToCanvasY(descNode.offsetTop);
            const descBot = layout.docYToCanvasY(descNode.offsetTop + descNode.offsetHeight);
            ctx.fillStyle = 'rgba(169, 183, 198, 0.14)';
            ctx.fillRect(4, descTop, w - 8, Math.max(2, descBot - descTop));
        }

        // Draw commit blocks & generous visual commit separation bands
        for (let k = 0; k < layout.commitBlocks.length; k++) {
            const block = layout.commitBlocks[k];
            if (k > 0 && layout.gapPx > 0) {
                ctx.fillStyle = 'rgba(0, 0, 0, 0.34)';
                ctx.fillRect(0, block.gapTop, w, layout.gapPx);
                const dividerY = block.mapTop - 2;
                ctx.fillStyle = 'rgba(88, 157, 246, 0.92)';
                ctx.fillRect(0, dividerY, w, 2.5);
            } else {
                ctx.fillStyle = 'rgba(88, 157, 246, 0.85)';
                ctx.fillRect(0, block.mapTop, w, 2.5);
            }
        }

        scroller.querySelectorAll('.cr-test-separator').forEach((node) => {
            const y = layout.docYToCanvasY(node.offsetTop);
            ctx.fillStyle = 'rgba(209, 154, 102, 0.85)';
            ctx.fillRect(4, y, w - 8, 2);
        });

        for (const item of this.virtualItems) {
            const topY = layout.docYToCanvasY(item.cardEl.offsetTop);
            const botY = layout.docYToCanvasY(item.cardEl.offsetTop + item.cardEl.offsetHeight);
            const blockH = Math.max(3, botY - topY);
            const loaded = this.fileDiffCache.has(item.key);
            const seen = this.isFileSeen(item.path);

            if (seen) {
                ctx.fillStyle = 'rgba(98, 151, 85, 0.28)';
                ctx.fillRect(4, topY, w - 8, blockH);
                continue;
            }

            if (!loaded) {
                ctx.fillStyle = 'rgba(169, 183, 198, 0.10)';
                ctx.fillRect(5, topY, w - 10, blockH);
                ctx.strokeStyle = 'rgba(169, 183, 198, 0.25)';
                ctx.setLineDash([2, 2]);
                ctx.strokeRect(5.5, topY + 0.5, w - 11, Math.max(2, blockH - 1));
                ctx.setLineDash([]);
                continue;
            }

            const add = Number(item.meta.additions) || 0;
            const del = Number(item.meta.deletions) || 0;
            const totalDelta = Math.max(1, add + del);
            const addShare = add / totalDelta;
            const delShare = del / totalDelta;

            ctx.fillStyle = 'rgba(169, 183, 198, 0.16)';
            ctx.fillRect(6, topY, w - 12, blockH);

            if (add > 0) {
                ctx.fillStyle = 'rgba(98, 151, 85, 0.72)';
                ctx.fillRect(8, topY + 1, Math.max(4, (w - 18) * addShare), Math.max(1.5, blockH * 0.45));
            }
            if (del > 0) {
                ctx.fillStyle = 'rgba(204, 102, 110, 0.72)';
                ctx.fillRect(8, topY + Math.max(2, blockH * 0.5), Math.max(4, (w - 18) * delShare), Math.max(1.5, blockH * 0.4));
            }

            if (this.discussionsCountForFile(item.path, item.commitSha) > 0) {
                ctx.fillStyle = '#b388eb';
                ctx.fillRect(2, topY, 3.5, Math.max(4, blockH));
            }
        }
    }

    syncMinimapViewport() {
        const lens = this.root.querySelector('#cr-minimap-lens');
        const scroller = this.root.querySelector('#cr-diff-scroll');
        const wrap = this.root.querySelector('.minimap-canvas-wrap');
        if (!lens || !scroller || !wrap) return;

        const totalH = Math.max(1, scroller.scrollHeight);
        const viewH = scroller.clientHeight;
        const mapH = wrap.clientHeight;

        let lensTop;
        let lensH;
        if (this.minimapLayout && this.minimapLayout.canvasH > 0) {
            const topY = this.minimapLayout.docYToCanvasY(scroller.scrollTop);
            const botY = this.minimapLayout.docYToCanvasY(scroller.scrollTop + viewH);
            const scaleToWrap = mapH / this.minimapLayout.canvasH;
            lensH = Math.max(24, Math.min(mapH, (botY - topY) * scaleToWrap));
            lensTop = Math.max(0, Math.min(mapH - lensH, topY * scaleToWrap));
        } else {
            lensH = Math.max(24, Math.min(mapH, (viewH / totalH) * mapH));
            const maxScroll = Math.max(1, totalH - viewH);
            const ratio = scroller.scrollTop / maxScroll;
            lensTop = ratio * Math.max(0, mapH - lensH);
        }

        lens.style.height = `${lensH}px`;
        lens.style.transform = `translateY(${lensTop}px)`;
    }

    updateActiveFileFromScroll() {
        const scroller = this.root.querySelector('#cr-diff-scroll');
        if (!scroller) return;
        const scrollTop = scroller.scrollTop;
        if (this.virtualItems.length > 0) {
            let bestIdx = 0;
            for (let i = 0; i < this.virtualItems.length; i++) {
                const cardEl = this.virtualItems[i].cardEl;
                const stickyOffset = this.getStickyOffsetForCard(cardEl);
                if (cardEl.offsetTop <= scrollTop + stickyOffset + 24) {
                    bestIdx = i;
                }
            }
            this.activeFileIndex = bestIdx;
        }
        if (this.diffMode === 'commits') {
            const sections = [...scroller.querySelectorAll('.cr-commit-section:not(.is-squashed)')];
            if (sections.length > 0) {
                if (
                    this.lockedCommitNavIndex !== null
                    && this.lockedCommitNavScrollTop !== null
                    && Math.abs(scrollTop - this.lockedCommitNavScrollTop) <= 4
                ) {
                    this.activeCommitIndex = Math.max(0, Math.min(sections.length - 1, this.lockedCommitNavIndex));
                } else {
                    this.lockedCommitNavIndex = null;
                    this.lockedCommitNavScrollTop = null;
                    let bestCommit = 0;
                    for (let i = 0; i < sections.length; i++) {
                        if (sections[i].offsetTop <= scrollTop + 28) {
                            bestCommit = i;
                        }
                    }
                    this.activeCommitIndex = bestCommit;
                }
            } else {
                this.activeCommitIndex = 0;
            }
            this.updateCommitNavUi();
            this.reconcileStickyCommitDescPanels(scroller);
        }
    }

    /**
     * When scrolling back up to a commit whose normal-flow description glides
     * back into view beneath the sticky bar, auto-close its sticky peek drawer
     * so the description is never duplicated on screen.
     */
    reconcileStickyCommitDescPanels(scroller) {
        if (!scroller || this.expandedCommitShas.size === 0) return;
        for (const section of scroller.querySelectorAll('.cr-commit-section:not(.is-squashed)')) {
            const sha = section.dataset.commitSha || '';
            if (!sha || !this.expandedCommitShas.has(sha)) continue;
            const flowBody = section.querySelector('.cr-commit-body-flow');
            if (!flowBody || flowBody.hidden) continue;
            const boundary = section.querySelector('.cr-commit-boundary');
            if (!boundary) continue;
            const bRect = boundary.getBoundingClientRect();
            const fRect = flowBody.getBoundingClientRect();
            if (fRect.bottom > bRect.bottom + 12) {
                this.expandedCommitShas.delete(sha);
                const descPanel = boundary.querySelector('.cr-commit-desc-panel');
                const card = boundary.querySelector('.cr-commit-card');
                const toggle = boundary.querySelector('.cr-commit-card-toggle');
                if (descPanel) descPanel.hidden = true;
                if (card) card.classList.remove('is-expanded');
                if (toggle) toggle.setAttribute('aria-expanded', 'false');
                this.updateCommitStickyHeight(section, boundary);
            }
        }
    }

    updateCommitNavUi() {
        const nav = this.root.querySelector('#cr-commit-nav');
        if (!nav) return;
        const commits = this.diffMode === 'commits' && this.manifest && Array.isArray(this.manifest.commits)
            ? this.manifest.commits
            : [];
        if (this.diffMode !== 'commits' || commits.length === 0) {
            nav.hidden = true;
            return;
        }
        nav.hidden = false;
        const clampedIdx = Math.max(0, Math.min(commits.length - 1, this.activeCommitIndex));
        this.activeCommitIndex = clampedIdx;
        const counter = nav.querySelector('#cr-commit-counter');
        const prevBtn = nav.querySelector('#btn-cr-prev-commit');
        const nextBtn = nav.querySelector('#btn-cr-next-commit');
        if (counter) counter.textContent = `Commit ${clampedIdx + 1} / ${commits.length}`;
        if (prevBtn) prevBtn.disabled = clampedIdx <= 0;
        if (nextBtn) nextBtn.disabled = clampedIdx >= commits.length - 1;
    }

    jumpToCommit(idx) {
        if (this.diffMode !== 'commits') return;
        const scroller = this.root.querySelector('#cr-diff-scroll');
        if (!scroller) return;
        const sections = [...scroller.querySelectorAll('.cr-commit-section:not(.is-squashed)')];
        if (sections.length === 0) return;
        const clampedIdx = Math.max(0, Math.min(sections.length - 1, idx));
        const sectionEl = sections[clampedIdx];
        if (!sectionEl) return;

        this.snapshotCheckpointBeforeJump();
        this.activeCommitIndex = clampedIdx;
        const commitSha = sectionEl.dataset.commitSha || '';
        if (commitSha) {
            const firstItem = this.virtualItems.find((it) => it.commitSha === commitSha);
            if (firstItem && !this.fileDiffCache.has(firstItem.key)) {
                this.priorityKeys.add(firstItem.key);
                this.pumpFetchQueue(this.diffToken);
            }
        }

        scroller.scrollTop = Math.max(0, sectionEl.offsetTop);
        this.lockedCommitNavIndex = clampedIdx;
        this.lockedCommitNavScrollTop = scroller.scrollTop;
        this.lastScrollTop = scroller.scrollTop;
        this.updateVirtualWindow();
        this.syncMinimapViewport();
        this.updateCommitNavUi();

        const commitCard = sectionEl.querySelector('.cr-commit-card');
        if (commitCard) {
            commitCard.classList.add('is-vim-flash');
            setTimeout(() => commitCard.classList.remove('is-vim-flash'), 650);
        }
    }

    // --- 60fps Key-Held Smooth Scroll Engine & Customizable Keyboard Shortcuts ---

    isEditableTarget(target) {
        if (!target || typeof target !== 'object') return false;
        if (target.isContentEditable) return true;
        const tag = target.tagName ? target.tagName.toLowerCase() : '';
        return tag === 'input' || tag === 'textarea' || tag === 'select';
    }

    startKeyScrollLoop() {
        if (this.keyScrollRaf !== null) return;
        this.keyScrollLastTs = performance.now();
        const tick = (now) => {
            if (!this.mr || this.heldScrollKeys.size === 0) {
                this.keyScrollRaf = null;
                return;
            }
            const scroller = this.root.querySelector('#cr-diff-scroll');
            if (!scroller) {
                this.stopKeyScrollLoop();
                return;
            }
            const dt = now - this.keyScrollLastTs;
            this.keyScrollLastTs = now;

            // Use most recently pressed scroll direction so opposing keys feel crisp
            let activeEntry = null;
            for (const entry of this.heldScrollKeys.values()) {
                if (!activeEntry || entry.startedAt >= activeEntry.startedAt) {
                    activeEntry = entry;
                }
            }
            if (activeEntry) {
                const delta = computeSmoothScrollStep(now - activeEntry.startedAt, dt, activeEntry.direction);
                if (delta !== 0) {
                    scroller.scrollTop += delta;
                }
            }
            this.keyScrollRaf = requestAnimationFrame(tick);
        };
        this.keyScrollRaf = requestAnimationFrame(tick);
    }

    stopKeyScrollLoop() {
        this.heldScrollKeys.clear();
        if (this.keyScrollRaf !== null) {
            cancelAnimationFrame(this.keyScrollRaf);
            this.keyScrollRaf = null;
        }
    }

    handleKeyup(e) {
        if (this.heldScrollKeys.size === 0) return;
        const combo = eventToKeyCombo(e);
        if (combo && this.heldScrollKeys.has(combo)) {
            this.heldScrollKeys.delete(combo);
        }
        // Also clear by raw lowercased key if modifiers changed before keyup
        const rawKey = typeof e.key === 'string' ? e.key.toLowerCase() : '';
        for (const key of [...this.heldScrollKeys.keys()]) {
            if (key.toLowerCase() === rawKey || key.toLowerCase().endsWith(`+${rawKey}`)) {
                this.heldScrollKeys.delete(key);
            }
        }
        if (this.heldScrollKeys.size === 0 && this.keyScrollRaf !== null) {
            cancelAnimationFrame(this.keyScrollRaf);
            this.keyScrollRaf = null;
        }
    }

    handleKeydown(e) {
        if (!this.mr) return;
        if (this.isEditableTarget(e.target)) return;
        if (document.querySelector('.modal-backdrop:not([hidden])')) return;

        const scroller = this.root.querySelector('#cr-diff-scroll');
        if (!scroller) return;

        const action = matchShortcutAction(e, this.shortcuts);
        if (!action) return;

        if (action === 'scrollDown' || action === 'scrollUp') {
            e.preventDefault();
            this.clearPendingRestoreAnchor();
            this.preserveCheckpointOnJump = false;
            const combo = eventToKeyCombo(e) || action;
            const direction = action === 'scrollDown' ? 1 : -1;
            if (!this.heldScrollKeys.has(combo)) {
                this.heldScrollKeys.set(combo, { direction, startedAt: performance.now() });
                // Immediate crisp nudge so even a very short single tap moves smoothly
                scroller.scrollTop += direction * 18;
                this.startKeyScrollLoop();
            }
            return;
        }

        if (action === 'backToBoard') {
            e.preventDefault();
            this.stopKeyScrollLoop();
            if (this.showVimHelp) {
                this.showVimHelp = false;
                this.renderVimHelpOverlay();
            } else {
                this.close();
            }
            return;
        }
        if (action === 'showHelp') {
            e.preventDefault();
            this.showVimHelp = !this.showVimHelp;
            this.renderVimHelpOverlay();
            return;
        }
        if (action === 'halfPageDown') {
            e.preventDefault();
            this.clearPendingRestoreAnchor();
            scroller.scrollBy({ top: Math.round(scroller.clientHeight * 0.5), behavior: 'smooth' });
            return;
        }
        if (action === 'halfPageUp') {
            e.preventDefault();
            this.clearPendingRestoreAnchor();
            scroller.scrollBy({ top: -Math.round(scroller.clientHeight * 0.5), behavior: 'smooth' });
            return;
        }
        if (action === 'nextFile') {
            e.preventDefault();
            this.clearPendingRestoreAnchor();
            this.jumpToFile(Math.min(this.virtualItems.length - 1, this.activeFileIndex + 1));
            return;
        }
        if (action === 'prevFile') {
            e.preventDefault();
            this.clearPendingRestoreAnchor();
            this.jumpToFile(Math.max(0, this.activeFileIndex - 1));
            return;
        }
        if (action === 'nextCommit') {
            e.preventDefault();
            this.clearPendingRestoreAnchor();
            this.jumpToCommit(this.activeCommitIndex + 1);
            return;
        }
        if (action === 'prevCommit') {
            e.preventDefault();
            this.clearPendingRestoreAnchor();
            this.jumpToCommit(this.activeCommitIndex - 1);
            return;
        }
        if (action === 'jumpToCheckpoint') {
            e.preventDefault();
            this.jumpToSavedCheckpoint();
            return;
        }
        if (action === 'toggleDiffLayout') {
            e.preventDefault();
            const nextLayout = this.diffLayout === 'unified' ? 'split' : 'unified';
            this.setDiffLayout(nextLayout);
            return;
        }
        if (action === 'toggleDiffMode') {
            e.preventDefault();
            const nextMode = this.diffMode === 'commits' ? 'squashed' : 'commits';
            void this.setDiffMode(nextMode);
            return;
        }
        if (action === 'copyBranchName') {
            e.preventDefault();
            this.copySourceBranchName();
            return;
        }
        if (action === 'toggleSeenCurrent') {
            e.preventDefault();
            const cur = this.virtualItems[this.activeFileIndex];
            if (cur) {
                const currentlySeen = this.isFileSeen(cur.path);
                this.toggleFileSeen(cur.path, !currentlySeen, {
                    manual: true,
                    collapseOnSeen: false,
                    blobSha: cur.blobSha,
                });
                this.deps.onToast(`${!currentlySeen ? 'Marked seen' : 'Unmarked'}: ${cur.path}`, 'info');
            }
        }
    }

    jumpToDiscussionLocation(filePath, lineNo = null) {
        if (!filePath || !Array.isArray(this.virtualItems) || this.virtualItems.length === 0) {
            return false;
        }
        const normalized = String(filePath).trim();
        let idx = this.virtualItems.findIndex((item) => item && item.path === normalized);
        if (idx === -1) {
            idx = this.virtualItems.findIndex((item) => item && item.oldPath === normalized);
        }
        if (idx === -1) return false;

        this.jumpToFile(idx);
        const target = this.virtualItems[idx];
        const scroller = this.root.querySelector('#cr-diff-scroll');
        if (lineNo != null && target && target.cardEl && scroller) {
            const targetLine = String(lineNo);
            const focusLine = () => {
                const lineEl = target.cardEl.querySelector(
                    `.diff-line[data-new-line="${targetLine}"], .diff-line[data-old-line="${targetLine}"]`,
                );
                if (!lineEl) return false;
                const scrollerRect = scroller.getBoundingClientRect();
                const lineRect = lineEl.getBoundingClientRect();
                const stickyOffset = this.getStickyOffsetForCard(target.cardEl) + 42;
                scroller.scrollTop = Math.max(0, scroller.scrollTop + (lineRect.top - scrollerRect.top) - stickyOffset);
                lineEl.classList.add('is-vim-flash');
                setTimeout(() => lineEl.classList.remove('is-vim-flash'), 900);
                return true;
            };
            if (!focusLine()) {
                setTimeout(() => { focusLine(); }, 250);
            }
        }
        return true;
    }

    jumpToFile(idx) {
        const target = this.virtualItems[idx];
        const scroller = this.root.querySelector('#cr-diff-scroll');
        if (!target || !scroller) return;
        this.snapshotCheckpointBeforeJump();
        this.activeFileIndex = idx;
        if (!this.fileDiffCache.has(target.key)) {
            this.priorityKeys.add(target.key);
            this.pumpFetchQueue(this.diffToken);
        }
        const topOffset = this.getStickyOffsetForCard(target.cardEl) + 6;
        scroller.scrollTop = Math.max(0, target.cardEl.offsetTop - topOffset);
        this.updateVirtualWindow();
        target.cardEl.classList.add('is-vim-flash');
        setTimeout(() => target.cardEl.classList.remove('is-vim-flash'), 650);
    }

    renderVimHelpOverlay() {
        const slot = this.root.querySelector('#vim-help-popover');
        if (!slot) return;
        slot.hidden = !this.showVimHelp;
        if (!this.showVimHelp) return;
        slot.textContent = '';

        const head = el('div', 'vim-help-head');
        head.appendChild(el('strong', '', 'CR Viewer Keyboard Shortcuts'));
        const closeBtn = el('button', 'btn btn-ghost btn-xs', 'Esc');
        closeBtn.id = 'vim-help-close';
        closeBtn.type = 'button';
        closeBtn.addEventListener('click', () => {
            this.showVimHelp = false;
            this.renderVimHelpOverlay();
        });
        head.appendChild(closeBtn);

        const dl = el('dl', 'vim-help-grid');
        for (const action of CR_SHORTCUT_ACTIONS) {
            const dt = document.createElement('dt');
            const bindings = Array.isArray(this.shortcuts[action.id]) ? this.shortcuts[action.id] : [];
            if (bindings.length === 0) {
                dt.appendChild(el('span', 'muted-xs', 'Unbound'));
            } else {
                bindings.forEach((combo, idx) => {
                    if (idx > 0) dt.appendChild(document.createTextNode(' / '));
                    const kbd = document.createElement('kbd');
                    kbd.textContent = formatKeyCombo(combo);
                    dt.appendChild(kbd);
                });
            }
            const dd = document.createElement('dd');
            dd.textContent = action.label;
            dl.append(dt, dd);
        }

        const foot = el('div', 'muted-xs');
        foot.style.marginTop = '8px';
        foot.textContent = 'Customize bindings in Settings → Keyboard Shortcuts.';
        slot.append(head, dl, foot);
    }
}
