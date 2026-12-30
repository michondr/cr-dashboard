// 4-Column Reviewer Kanban pure classification/ordering helpers & renderer.
// Owner-locked left-to-right column order:
//   1. Rejected (waiting for fixes)     [left]
//   2. Needs my review                  [Returned pinned at top + Show/Hide Drafts]
//   3. Approved                         [open MRs approved by me + Clear approved]
//   4. Merged                           [rightmost: all merged MRs + Approved by me pill + Clear merged]

import { normalizeCiState, renderCiPill } from './ci-status.js';
import { createTargetMrPill } from './stacked.js';
import { buildJiraIssueUrl, stripJiraPrefix } from './toggl.js';

export const KANBAN_COLUMN_ORDER = ['rejected', 'needs_review', 'approved', 'merged'];

export const VIEW_STORAGE_KEY = 'cr-dashboard-view-v3';
export const SHOW_STALE_STORAGE_KEY = 'cr-dashboard-show-stale-v3';
export const SHOW_MY_MRS_STORAGE_KEY = 'cr-dashboard-show-my-mrs-v3';
export const HIDE_DRAFTS_STORAGE_KEY = 'cr-dashboard-hide-drafts-v3';
export const VIEW_TABLE = 'table';
export const VIEW_KANBAN = 'kanban';

export function loadShowMyMrs(storage = getLocalStorage()) {
    try {
        const raw = storage ? storage.getItem(SHOW_MY_MRS_STORAGE_KEY) : null;
        if (raw === null) {
            return true;
        }
        return raw !== '0' && raw !== 'false';
    } catch {
        return true;
    }
}

export function saveShowMyMrs(showMyMrs, storage = getLocalStorage()) {
    const normalized = Boolean(showMyMrs);
    try {
        if (storage) {
            storage.setItem(SHOW_MY_MRS_STORAGE_KEY, normalized ? '1' : '0');
        }
    } catch {
        // Ignore storage errors
    }
    return normalized;
}

export function loadHideDraftsPref(storage = getLocalStorage()) {
    try {
        const raw = storage ? storage.getItem(HIDE_DRAFTS_STORAGE_KEY) : null;
        if (raw === null) {
            return null;
        }
        return raw === '1' || raw === 'true';
    } catch {
        return null;
    }
}

export function saveHideDraftsPref(hideDrafts, storage = getLocalStorage()) {
    const normalized = Boolean(hideDrafts);
    try {
        if (storage) {
            storage.setItem(HIDE_DRAFTS_STORAGE_KEY, normalized ? '1' : '0');
        }
    } catch {
        // Ignore storage errors
    }
    return normalized;
}

export function loadShowStale(storage = getLocalStorage()) {
    try {
        const raw = storage ? storage.getItem(SHOW_STALE_STORAGE_KEY) : null;
        return raw === '1' || raw === 'true';
    } catch {
        return false;
    }
}

export function saveShowStale(showStale, storage = getLocalStorage()) {
    const normalized = Boolean(showStale);
    try {
        if (storage) {
            storage.setItem(SHOW_STALE_STORAGE_KEY, normalized ? '1' : '0');
        }
    } catch {
        // Ignore storage errors
    }
    return normalized;
}

export function loadWorkspaceView(storage = getLocalStorage()) {
    try {
        const raw = storage ? storage.getItem(VIEW_STORAGE_KEY) : null;
        return raw === VIEW_KANBAN ? VIEW_KANBAN : VIEW_TABLE;
    } catch {
        return VIEW_TABLE;
    }
}

export function saveWorkspaceView(view, storage = getLocalStorage()) {
    const normalized = view === VIEW_KANBAN ? VIEW_KANBAN : VIEW_TABLE;
    try {
        if (storage) {
            storage.setItem(VIEW_STORAGE_KEY, normalized);
        }
    } catch {
        // Ignore storage errors
    }
    return normalized;
}

/**
 * Finds an MR's current Kanban column and index in a server kanban payload so
 * an optimistic move can record its original placement for rollback.
 */
export function snapshotKanbanPlacement(kanbanPayload, mrId) {
    const targetId = Number(mrId);
    if (!kanbanPayload || typeof kanbanPayload !== 'object' || !targetId) {
        return { originalCol: null, originalIndex: -1, mr: null };
    }
    const sources = [
        ['rejected', kanbanPayload.rejected],
        ['needs_review', kanbanPayload.needs_review],
        ['approved', kanbanPayload.approved_standup],
        ['merged', kanbanPayload.merged],
    ];
    for (const [colKey, list] of sources) {
        if (!Array.isArray(list)) continue;
        const idx = list.findIndex((item) => item && Number(item.id) === targetId);
        if (idx !== -1) {
            return { originalCol: colKey, originalIndex: idx, mr: list[idx] };
        }
    }
    return { originalCol: null, originalIndex: -1, mr: null };
}

function getPendingMovesForUser(pendingMoves, activeUserId) {
    if (!pendingMoves) return [];
    const entries = pendingMoves instanceof Map
        ? Array.from(pendingMoves.values())
        : (Array.isArray(pendingMoves) ? pendingMoves : Object.values(pendingMoves));
    return entries.filter((entry) => {
        if (!entry || !entry.mr || entry.mr.id == null) return false;
        if (entry.targetCol !== 'approved' && entry.targetCol !== 'rejected') return false;
        if (activeUserId != null && String(activeUserId) !== '' && entry.userId != null && String(entry.userId) !== '') {
            return String(entry.userId) === String(activeUserId);
        }
        return true;
    });
}

function hasOptimisticMoveForUser(pendingMoves, mrId, activeUserId) {
    if (!pendingMoves || mrId == null) return false;
    const entry = pendingMoves instanceof Map
        ? (pendingMoves.get(Number(mrId)) || pendingMoves.get(String(mrId)))
        : pendingMoves[mrId];
    if (!entry) return false;
    if (activeUserId != null && String(activeUserId) !== '' && entry.userId != null && String(entry.userId) !== '') {
        return String(entry.userId) === String(activeUserId);
    }
    return true;
}

/**
 * Pure non-mutating overlay that applies in-flight optimistic Approve / Request
 * changes moves onto a server `/api/kanban` payload. Preserves optimistic
 * placement across background SSE refreshes until the GitLab call settles, and
 * makes rollback instant & exact simply by removing the entry from `pendingMoves`.
 */
export function applyOptimisticKanbanMoves(kanbanPayload, pendingMoves, activeUserId = null) {
    if (!kanbanPayload || typeof kanbanPayload !== 'object') {
        return kanbanPayload;
    }
    const activeMoves = getPendingMovesForUser(pendingMoves, activeUserId);
    if (activeMoves.length === 0) {
        return kanbanPayload;
    }

    let rejected = Array.isArray(kanbanPayload.rejected) ? [...kanbanPayload.rejected] : [];
    let needsReview = Array.isArray(kanbanPayload.needs_review) ? [...kanbanPayload.needs_review] : [];
    let approvedStandup = Array.isArray(kanbanPayload.approved_standup) ? [...kanbanPayload.approved_standup] : [];
    let merged = Array.isArray(kanbanPayload.merged) ? [...kanbanPayload.merged] : [];

    for (const move of activeMoves) {
        const moveId = Number(move.mr.id);
        let freshest = null;
        for (const list of [rejected, needsReview, approvedStandup, merged]) {
            const found = list.find((item) => item && Number(item.id) === moveId);
            if (found) {
                freshest = found;
                break;
            }
        }
        rejected = rejected.filter((item) => !item || Number(item.id) !== moveId);
        needsReview = needsReview.filter((item) => !item || Number(item.id) !== moveId);
        approvedStandup = approvedStandup.filter((item) => !item || Number(item.id) !== moveId);
        merged = merged.filter((item) => !item || Number(item.id) !== moveId);

        const baseMr = freshest ? { ...move.mr, ...freshest } : { ...move.mr };
        if (move.targetCol === 'approved') {
            approvedStandup.unshift({
                ...baseMr,
                returned_after_changes: false,
                new_commits_since_review: 0,
                approved_by_me: true,
                reviewed_by_me: true,
            });
        } else if (move.targetCol === 'rejected') {
            rejected.unshift({
                ...baseMr,
                returned_after_changes: false,
                new_commits_since_review: 0,
                approved_by_me: false,
                reviewed_by_me: true,
                reviewer_requested_changes: true,
            });
        }
    }

    return {
        ...kanbanPayload,
        rejected,
        needs_review: needsReview,
        approved_standup: approvedStandup,
        merged,
    };
}

/**
 * Pure helper to prepare 4-column Kanban columns from an API `/api/data` or
 * `/api/kanban` payload for given `hideDrafts`, `showStale`, and `showMyMrs`
 * settings. Guarantees:
 *  - Stale MRs (>60 days old) are excluded from `needs_review` by default unless `showStale` is true.
 *  - Returned-after-changes MRs are pinned strictly above untouched MRs in `needs_review`.
 *  - Draft MRs are filtered out of `needs_review` (and `authored`) when `hideDrafts` is true.
 *  - Approved contains ONLY open (not yet merged) MRs approved by the selected user.
 *  - Merged (rightmost) contains all recently merged MRs regardless of approval,
 *    respecting the `showMyMrs` toggle for self-authored merged MRs.
 */
export function prepareKanbanColumns(
    kanbanPayload,
    hideDrafts = false,
    showStale = false,
    showMyMrs = true,
    userId = null,
) {
    if (!kanbanPayload || typeof kanbanPayload !== 'object') {
        return {
            rejected: [],
            needsReturned: [],
            needsUntouched: [],
            approved: [],
            merged: [],
            authored: [],
            standupClearedAt: null,
            mergedClearedAt: null,
            staleNeedsReviewCount: 0,
        };
    }

    const rejected = Array.isArray(kanbanPayload.rejected) ? [...kanbanPayload.rejected] : [];
    const rawNeeds = Array.isArray(kanbanPayload.needs_review) ? kanbanPayload.needs_review : [];
    const filteredNeeds = rawNeeds.filter((mr) => {
        if (hideDrafts && mr.draft === true) return false;
        if (!showStale && mr.stale === true) return false;
        return true;
    });

    const needsReturned = filteredNeeds.filter((mr) => mr.returned_after_changes === true);
    const needsUntouched = filteredNeeds.filter((mr) => mr.returned_after_changes !== true);

    const rawApproved = Array.isArray(kanbanPayload.approved_standup) ? kanbanPayload.approved_standup : [];
    const approved = rawApproved.filter((mr) => mr.state !== 'merged');
    const rawMerged = Array.isArray(kanbanPayload.merged) ? kanbanPayload.merged : [];
    const effectiveUserId = (userId != null && String(userId) !== '')
        ? userId
        : (kanbanPayload.user_id != null && String(kanbanPayload.user_id) !== '' ? kanbanPayload.user_id : null);
    const merged = (!showMyMrs && effectiveUserId != null)
        ? rawMerged.filter((mr) => String(mr.author && mr.author.id) !== String(effectiveUserId))
        : [...rawMerged];
    const rawAuthored = Array.isArray(kanbanPayload.authored) ? kanbanPayload.authored : [];
    const authored = hideDrafts ? rawAuthored.filter((mr) => mr.draft !== true) : [...rawAuthored];
    const staleCountFromPayload = Number(kanbanPayload.stale_needs_review_count);
    const staleNeedsReviewCount = Number.isFinite(staleCountFromPayload) && staleCountFromPayload >= 0
        ? staleCountFromPayload
        : rawNeeds.filter((mr) => mr.stale === true).length;

    return {
        rejected,
        needsReturned,
        needsUntouched,
        approved,
        merged,
        authored,
        standupClearedAt: kanbanPayload.standup_cleared_at || null,
        mergedClearedAt: kanbanPayload.merged_cleared_at || null,
        staleNeedsReviewCount,
    };
}

function getLocalStorage() {
    return typeof window !== 'undefined' ? window.localStorage : null;
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) {
        node.className = className;
    }
    if (text !== undefined) {
        node.textContent = text;
    }
    return node;
}

function formatCompactDuration(seconds) {
    if (seconds == null || !Number.isFinite(Number(seconds))) {
        return '—';
    }
    const s = Math.max(0, Math.floor(Number(seconds)));
    if (s < 3600) {
        return `${Math.max(1, Math.floor(s / 60))}m`;
    }
    if (s < 86400) {
        return `${Math.floor(s / 3600)}h`;
    }
    return `${Math.floor(s / 86400)}d`;
}

/**
 * Formats the compact returned-after-changes pill label (`+N`) and its
 * descriptive tooltip text for both Kanban cards and Table rows.
 */
export function formatReturnedPill(mr) {
    const raw = Number(mr && mr.new_commits_since_review);
    const delta = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 1;
    const commitWord = delta === 1 ? 'commit' : 'commits';
    return {
        text: `+${delta}`,
        tooltip: `Returned after changes · +${delta} new ${commitWord} since your review`,
    };
}

/**
 * Captures the scroll position and top visible item anchor inside a scrollable
 * container so DOM updates above or inside the viewport never reset scrollTop
 * or jump the user's visible cards/rows.
 */
export function captureScrollAnchor(scrollEl, itemSelector = '.k-card[data-mr-id]') {
    if (!scrollEl) {
        return { scrollTop: 0, scrollLeft: 0, anchorId: null, anchorOffset: 0 };
    }
    const scrollTop = Number(scrollEl.scrollTop) || 0;
    const scrollLeft = Number(scrollEl.scrollLeft) || 0;
    if (scrollTop <= 0 || typeof scrollEl.getBoundingClientRect !== 'function' || typeof scrollEl.querySelectorAll !== 'function') {
        return { scrollTop, scrollLeft, anchorId: null, anchorOffset: 0 };
    }
    const containerRect = scrollEl.getBoundingClientRect();
    if (!containerRect || containerRect.height <= 0) {
        return { scrollTop, scrollLeft, anchorId: null, anchorOffset: 0 };
    }
    let anchorId = null;
    let anchorOffset = 0;
    for (const item of scrollEl.querySelectorAll(itemSelector)) {
        const rect = item.getBoundingClientRect();
        if (rect.bottom > containerRect.top + 1) {
            anchorId = item.dataset ? item.dataset.mrId || null : null;
            anchorOffset = rect.top - containerRect.top;
            break;
        }
    }
    return { scrollTop, scrollLeft, anchorId, anchorOffset };
}

/**
 * Restores a previously captured scroll snapshot, compensating for height
 * changes or insertions/removals above the anchored visible item.
 */
export function restoreScrollAnchor(scrollEl, snapshot, itemSelector = '.k-card[data-mr-id]') {
    if (!scrollEl || !snapshot) {
        return;
    }
    scrollEl.scrollLeft = snapshot.scrollLeft || 0;
    const savedTop = Number(snapshot.scrollTop) || 0;
    if (savedTop <= 0) {
        scrollEl.scrollTop = 0;
        return;
    }
    scrollEl.scrollTop = savedTop;
    if (!snapshot.anchorId || typeof scrollEl.getBoundingClientRect !== 'function' || typeof scrollEl.querySelectorAll !== 'function') {
        return;
    }
    let anchoredEl = null;
    for (const item of scrollEl.querySelectorAll(itemSelector)) {
        if (item.dataset && item.dataset.mrId === String(snapshot.anchorId)) {
            anchoredEl = item;
            break;
        }
    }
    if (!anchoredEl) {
        return;
    }
    const containerRect = scrollEl.getBoundingClientRect();
    if (!containerRect || containerRect.height <= 0) {
        return;
    }
    const newOffset = anchoredEl.getBoundingClientRect().top - containerRect.top;
    const delta = newOffset - snapshot.anchorOffset;
    if (Math.abs(delta) >= 0.5) {
        scrollEl.scrollTop = Math.max(0, scrollEl.scrollTop + delta);
    }
}

function buildCardSignature(mr, variant, {
    jiraUrl,
    busy = false,
    optimisticPending = false,
    refreshQueued = false,
    refreshFetching = false,
    elapsedSec = 0,
    seenCount = 0,
}) {
    const ci = formatCiPill(mr.pipeline);
    const targetMr = mr.target_mr && typeof mr.target_mr === 'object' ? mr.target_mr : null;
    return JSON.stringify([
        mr.id,
        mr.iid,
        variant,
        mr.updated_at || '',
        mr.head_sha || '',
        mr.title || '',
        mr.jira_ticket || '',
        jiraUrl || '',
        mr.web_url || '',
        mr.state || '',
        mr.merged_at || '',
        Boolean(mr.approved_by_me),
        Boolean(mr.reviewed_by_me),
        Boolean(mr.draft),
        Boolean(mr.stale),
        Boolean(mr.needs_rebase),
        Boolean(mr.ready),
        Boolean(mr.returned_after_changes),
        mr.new_commits_since_review || 0,
        mr.unresolved_discussions || 0,
        mr.commits_behind_target ?? null,
        mr.additions ?? null,
        mr.deletions ?? null,
        formatCompactDuration(mr.age_seconds),
        mr.project ? [mr.project.id, mr.project.name, mr.project.avatar_url] : null,
        mr.author ? [mr.author.id, mr.author.name, mr.author.avatar_url] : null,
        ci ? [ci.label, ci.cls, ci.running, mr.pipeline_url || (mr.pipeline && mr.pipeline.url) || ''] : null,
        mr.is_non_default_target ? [mr.target_branch || '', targetMr ? [targetMr.id, targetMr.iid, targetMr.title || ''] : null] : null,
        Boolean(busy),
        Boolean(optimisticPending),
        Boolean(refreshQueued),
        Boolean(refreshFetching),
        seenCount || 0,
        Math.floor(Math.max(0, Number(elapsedSec) || 0)),
    ]);
}

function copyRefreshProgressVar(fromNode, toNode) {
    if (!fromNode || !toNode || !fromNode.style || !toNode.style) {
        return;
    }
    if (toNode.classList && toNode.classList.contains('refresh-fetching')) {
        const val = fromNode.style.getPropertyValue('--refresh-progress');
        if (val) {
            toNode.style.setProperty('--refresh-progress', val);
        }
    }
}

/**
 * Reconciles a column body's children in-place by stable `data-reconcile-key`
 * without wiping `parentEl.textContent = ''`. Unchanged cards stay mounted as
 * the exact same DOM node; changed cards replace in-place while preserving any
 * active `--refresh-progress` CSS variable.
 */
export function reconcileKeyedChildren(parentEl, desiredEntries) {
    const desiredKeys = new Set(desiredEntries.map((entry) => entry.key));
    const existingByKey = new Map();

    for (const child of [...parentEl.children]) {
        const key = child.dataset ? child.dataset.reconcileKey : null;
        if (!key || !desiredKeys.has(key) || existingByKey.has(key)) {
            child.remove();
        } else {
            existingByKey.set(key, child);
        }
    }

    for (let i = 0; i < desiredEntries.length; i += 1) {
        const entry = desiredEntries[i];
        const existing = existingByKey.get(entry.key) || null;
        let nodeToPlace = null;

        if (existing && entry.sig !== undefined && existing.dataset && existing.dataset.reconcileSig === entry.sig) {
            nodeToPlace = existing;
        } else {
            nodeToPlace = entry.create();
            nodeToPlace.dataset.reconcileKey = entry.key;
            if (entry.sig !== undefined) {
                nodeToPlace.dataset.reconcileSig = entry.sig;
            }
            if (existing) {
                copyRefreshProgressVar(existing, nodeToPlace);
                if (existing.parentNode === parentEl) {
                    parentEl.replaceChild(nodeToPlace, existing);
                    existingByKey.set(entry.key, nodeToPlace);
                }
            }
        }

        const currentAtSlot = parentEl.children[i] || null;
        if (currentAtSlot !== nodeToPlace) {
            parentEl.insertBefore(nodeToPlace, currentAtSlot);
        }
    }
}

function makeSubheadEntry(key, className, text) {
    return {
        key,
        sig: `${className}|${text}`,
        create: () => el('div', className, text),
    };
}

function makeEmptyEntry(text) {
    return {
        key: 'empty',
        sig: text,
        create: () => el('div', 'kanban-col-empty', text),
    };
}

function makeCardEntry(mr, variant, opts) {
    return {
        key: `mr:${mr.id}`,
        sig: buildCardSignature(mr, variant, opts),
        create: () => buildKanbanCard(mr, variant, opts),
    };
}

function reconcileColumnWithScroll(bodyEl, desiredEntries) {
    const snap = captureScrollAnchor(bodyEl, '.k-card[data-mr-id]');
    reconcileKeyedChildren(bodyEl, desiredEntries);
    restoreScrollAnchor(bodyEl, snap, '.k-card[data-mr-id]');
}

/**
 * Patches an already-mounted Kanban card in-place (for immediate SSE `changed`
 * feedback) without tearing down its column container or disturbing scrollTop.
 * Returns true if at least one matching card was patched.
 */
export function patchKanbanCardInPlace(container, mr, opts) {
    if (!container || !mr || mr.id == null) {
        return false;
    }
    const selector = `.k-card[data-mr-id="${String(mr.id)}"]`;
    const cards = [...container.querySelectorAll(selector)];
    if (cards.length === 0) {
        return false;
    }
    for (const oldCard of cards) {
        const variant = oldCard.dataset.variant || 'new';
        const sig = buildCardSignature(mr, variant, opts);
        if (oldCard.dataset.reconcileSig === sig) {
            continue;
        }
        const scrollParent = oldCard.closest('.kanban-col-body, .authored-strip-cards');
        const snap = captureScrollAnchor(scrollParent, '.k-card[data-mr-id]');
        const nextCard = buildKanbanCard(mr, variant, opts);
        nextCard.dataset.reconcileKey = `mr:${mr.id}`;
        nextCard.dataset.reconcileSig = sig;
        copyRefreshProgressVar(oldCard, nextCard);
        oldCard.replaceWith(nextCard);
        restoreScrollAnchor(scrollParent, snap, '.k-card[data-mr-id]');
    }
    return true;
}

/**
 * Renders the 4-column Kanban board in the owner-locked left-to-right order:
 * Rejected -> Needs my review -> Approved -> Merged.
 *
 * When re-rendering for the same active reviewer, preserves the persistent
 * board shell and scrollable column containers, reconciling cards in-place
 * while anchoring and restoring scroll positions.
 */
export function renderKanbanBoard(container, {
    data,
    userId,
    hideDrafts,
    showStale = false,
    showAuthoredStrip,
    jiraUrl,
    busyMrIds,
    optimisticMoves = null,
    refreshQueuedIds,
    refreshFetchingIds,
    onSelectUser,
    onToggleHideDrafts,
    onToggleShowStale,
    onToggleAuthoredStrip,
    onClearApproved,
    onClearMerged,
    onApproveMr,
    onRequestChangesMr,
    onOpenMr,
    onOpenTargetMr,
    getMrTimerElapsed,
    getMrSeenCount,
    renderPipeline,
    avatarImage,
}) {
    // Store latest callbacks on the container so persistent header controls
    // always invoke the newest closures without recreating the shell.
    container._kanbanCallbacks = {
        onToggleShowStale,
        onClearApproved,
        onClearMerged,
    };

    // When "Everyone" is selected, offer a clean one-click reviewer picker
    if (!userId) {
        delete container.dataset.kanbanUserId;
        container.textContent = '';
        const prompt = el('div', 'kanban-empty-user');
        prompt.append(
            el('h2', 'kanban-empty-title', 'Select a reviewer for the 4-Column Kanban'),
            el(
                'p',
                'muted-sm',
                'Kanban classifies MRs relative to your personal review queue (Rejected, Needs my review with Returned pinned at top, Approved open MRs, and Merged MRs). Pick a reviewer below or switch to Table view.',
            ),
        );
        const picks = el('div', 'user-quick-picks');
        for (const user of (data && data.users) || []) {
            const btn = el('button', 'btn btn-secondary btn-sm');
            btn.type = 'button';
            btn.dataset.quickUserId = String(user.id);
            btn.append(avatarImage(user, 'avatar'), document.createTextNode(user.name));
            btn.addEventListener('click', () => onSelectUser(String(user.id)));
            picks.appendChild(btn);
        }
        prompt.appendChild(picks);
        container.appendChild(prompt);
        return;
    }

    const activeUser = ((data && data.users) || []).find((u) => String(u.id) === String(userId)) || {
        id: Number(userId),
        name: `User #${userId}`,
    };

    const effectiveKanban = applyOptimisticKanbanMoves(data && data.kanban, optimisticMoves, userId);
    const cols = prepareKanbanColumns(
        effectiveKanban,
        hideDrafts,
        showStale,
        showAuthoredStrip !== false,
        userId,
    );

    const cardOpts = (mr) => ({
        jiraUrl,
        busy: busyMrIds && busyMrIds.has(mr.id),
        optimisticPending: hasOptimisticMoveForUser(optimisticMoves, mr.id, userId),
        refreshQueued: refreshQueuedIds && refreshQueuedIds.has(String(mr.id)),
        refreshFetching: refreshFetchingIds && refreshFetchingIds.has(String(mr.id)),
        onApproveMr,
        onRequestChangesMr,
        onOpenMr,
        onOpenTargetMr,
        elapsedSec: getMrTimerElapsed ? getMrTimerElapsed(mr.id) : 0,
        seenCount: getMrSeenCount ? getMrSeenCount(mr.id) : 0,
        renderPipeline,
        avatarImage,
    });

    const userKey = String(userId);
    const existingGrid = container.dataset.kanbanUserId === userKey
        ? container.querySelector('#kanban-grid')
        : null;
    const existingColRejected = existingGrid ? existingGrid.querySelector('.kanban-col[data-col="rejected"] .kanban-col-body') : null;
    const existingColNeeds = existingGrid ? existingGrid.querySelector('.kanban-col[data-col="needs_review"] .kanban-col-body') : null;
    const existingColApproved = existingGrid ? existingGrid.querySelector('.kanban-col[data-col="approved"] .kanban-col-body') : null;
    const existingColMerged = existingGrid ? existingGrid.querySelector('.kanban-col[data-col="merged"] .kanban-col-body') : null;
    const canReuseShell = Boolean(
        existingGrid && existingColRejected && existingColNeeds && existingColApproved && existingColMerged,
    );

    const buildAuthoredEntries = () => {
        if (cols.authored.length === 0) {
            return [makeEmptyEntry(`No open MRs authored by ${activeUser.name}.`)];
        }
        return cols.authored.map((mr) => makeCardEntry(mr, 'authored', cardOpts(mr)));
    };

    const buildRejectedEntries = () => {
        if (cols.rejected.length === 0) {
            return [makeEmptyEntry('No MRs currently waiting on author fixes.')];
        }
        return cols.rejected.map((mr) => makeCardEntry(mr, 'rejected', cardOpts(mr)));
    };

    const buildNeedsEntries = () => {
        const entries = [];
        if (cols.needsReturned.length > 0) {
            entries.push(makeSubheadEntry(
                'subhead:returned',
                'kanban-subhead is-returned',
                `Returned after changes (${cols.needsReturned.length}) · pinned`,
            ));
            for (const mr of cols.needsReturned) {
                entries.push(makeCardEntry(mr, 'returned', cardOpts(mr)));
            }
        }
        if (cols.needsUntouched.length > 0) {
            if (cols.needsReturned.length > 0) {
                entries.push(makeSubheadEntry(
                    'subhead:untouched',
                    'kanban-subhead',
                    `New / untouched (${cols.needsUntouched.length})`,
                ));
            }
            for (const mr of cols.needsUntouched) {
                entries.push(makeCardEntry(mr, 'new', cardOpts(mr)));
            }
        }
        if (entries.length === 0) {
            entries.push(makeEmptyEntry('Inbox zero — no MRs waiting for your review.'));
        }
        return entries;
    };

    const buildApprovedEntries = () => {
        if (cols.approved.length === 0) {
            return [makeEmptyEntry('No open approved MRs. Open MRs you approve appear here until merged or cleared.')];
        }
        return cols.approved.map((mr) => makeCardEntry(mr, 'approved', cardOpts(mr)));
    };

    const buildMergedEntries = () => {
        if (cols.merged.length === 0) {
            return [makeEmptyEntry('Merged shelf cleared. Newly merged MRs appear here until cleared.')];
        }
        return cols.merged.map((mr) => makeCardEntry(mr, 'merged', cardOpts(mr)));
    };

    if (canReuseShell) {
        const containerScrollTop = container.scrollTop;
        const containerScrollLeft = container.scrollLeft;
        const gridScrollLeft = existingGrid.scrollLeft;

        const headingEl = container.querySelector('.kanban-toolbar .toolbar-heading');
        if (headingEl) {
            headingEl.textContent = `${activeUser.name}'s Review Board`;
        }

        // Update or toggle the Authored-by-me strip in-place
        let strip = container.querySelector('#kanban-authored-strip');
        if (showAuthoredStrip) {
            if (!strip) {
                strip = el('div', 'authored-strip');
                strip.id = 'kanban-authored-strip';
                strip.append(el('div', 'authored-strip-label', ''), el('div', 'authored-strip-cards'));
                container.insertBefore(strip, existingGrid);
            }
            const labelEl = strip.querySelector('.authored-strip-label');
            if (labelEl) {
                labelEl.textContent = `Authored by ${activeUser.name} (${cols.authored.length})`;
            }
            let cardsWrap = strip.querySelector('.authored-strip-cards');
            if (!cardsWrap) {
                cardsWrap = el('div', 'authored-strip-cards');
                strip.appendChild(cardsWrap);
            }
            const stripScrollLeft = cardsWrap.scrollLeft;
            reconcileKeyedChildren(cardsWrap, buildAuthoredEntries());
            cardsWrap.scrollLeft = stripScrollLeft;
        } else if (strip) {
            strip.remove();
        }

        // Update column header counts & controls in-place
        const rejCount = existingGrid.querySelector('.kanban-col[data-col="rejected"] .col-count');
        if (rejCount) {
            rejCount.textContent = String(cols.rejected.length);
        }
        const needsCount = existingGrid.querySelector('.kanban-col[data-col="needs_review"] .col-count');
        if (needsCount) {
            needsCount.textContent = String(cols.needsReturned.length + cols.needsUntouched.length);
        }
        const staleBtn = existingGrid.querySelector('#btn-kanban-stale-toggle');
        if (staleBtn) {
            staleBtn.classList.toggle('is-active', Boolean(showStale));
            staleBtn.setAttribute('aria-pressed', String(Boolean(showStale)));
            staleBtn.textContent = showStale
                ? 'Hide stale'
                : (cols.staleNeedsReviewCount > 0 ? `Show stale (${cols.staleNeedsReviewCount})` : 'Show stale');
        }
        const appCount = existingGrid.querySelector('.kanban-col[data-col="approved"] .col-count');
        if (appCount) {
            appCount.textContent = String(cols.approved.length);
        }
        const clearBtn = existingGrid.querySelector('#btn-clear-approved');
        if (clearBtn) {
            clearBtn.disabled = cols.approved.length === 0;
        }
        const mergedCount = existingGrid.querySelector('.kanban-col[data-col="merged"] .col-count');
        if (mergedCount) {
            mergedCount.textContent = String(cols.merged.length);
        }
        const clearMergedBtn = existingGrid.querySelector('#btn-clear-merged');
        if (clearMergedBtn) {
            clearMergedBtn.disabled = cols.merged.length === 0;
        }

        // Reconcile each column body in-place with scroll anchor preservation
        reconcileColumnWithScroll(existingColRejected, buildRejectedEntries());
        reconcileColumnWithScroll(existingColNeeds, buildNeedsEntries());
        reconcileColumnWithScroll(existingColApproved, buildApprovedEntries());
        reconcileColumnWithScroll(existingColMerged, buildMergedEntries());

        existingGrid.scrollLeft = gridScrollLeft;
        container.scrollTop = containerScrollTop;
        container.scrollLeft = containerScrollLeft;
        return;
    }

    // Initial mount (or switched to a different reviewer): build persistent shell
    container.textContent = '';
    container.dataset.kanbanUserId = userKey;

    // Sub-toolbar above the 3 columns
    const toolbar = el('div', 'surface-toolbar kanban-toolbar');
    const left = el('div', 'toolbar-left kanban-toolbar-left');
    left.append(
        el('span', 'toolbar-heading', `${activeUser.name}'s Review Board`),
        el('span', 'toolbar-hint', 'Click any MR card to open the smooth CR Viewer'),
    );
    toolbar.append(left);
    container.appendChild(toolbar);

    // Authored-by-me strip controlled by unified top-bar "Show my MRs" button
    if (showAuthoredStrip) {
        const strip = el('div', 'authored-strip');
        strip.id = 'kanban-authored-strip';
        strip.appendChild(el('div', 'authored-strip-label', `Authored by ${activeUser.name} (${cols.authored.length})`));
        const list = el('div', 'authored-strip-cards');
        reconcileKeyedChildren(list, buildAuthoredEntries());
        strip.appendChild(list);
        container.appendChild(strip);
    }

    const board = el('div', 'kanban-grid');
    board.id = 'kanban-grid';

    // Column 1 (LEFT): Rejected (waiting for fixes)
    const colRejected = el('section', 'kanban-col');
    colRejected.dataset.col = 'rejected';
    colRejected.setAttribute('aria-label', 'Rejected');
    const rejHead = el('div', 'kanban-col-head');
    const rejTitleWrap = el('div', 'kanban-col-title-wrap');
    rejTitleWrap.append(
        el('span', 'col-dot dot-fail'),
        el('h2', 'kanban-col-title', 'Rejected (waiting for fixes)'),
        el('span', 'col-count', String(cols.rejected.length)),
    );
    rejHead.append(rejTitleWrap);
    colRejected.appendChild(rejHead);

    const rejBody = el('div', 'kanban-col-body');
    reconcileKeyedChildren(rejBody, buildRejectedEntries());
    colRejected.appendChild(rejBody);

    // Column 2 (MIDDLE): Needs my review (Returned pinned at top + Show stale & Show/Hide Drafts toggles)
    const colNeeds = el('section', 'kanban-col');
    colNeeds.dataset.col = 'needs_review';
    colNeeds.setAttribute('aria-label', 'Needs my review');
    const needsHead = el('div', 'kanban-col-head');
    const needsTitleWrap = el('div', 'kanban-col-title-wrap');
    needsTitleWrap.append(
        el('span', 'col-dot dot-accent'),
        el('h2', 'kanban-col-title', 'Needs my review'),
        el('span', 'col-count', String(cols.needsReturned.length + cols.needsUntouched.length)),
    );
    const needsControls = el('div', 'kanban-col-controls');
    const staleBtn = el('button', `btn btn-ghost btn-xs kanban-stale-toggle${showStale ? ' is-active' : ''}`);
    staleBtn.type = 'button';
    staleBtn.id = 'btn-kanban-stale-toggle';
    staleBtn.setAttribute('aria-pressed', String(Boolean(showStale)));
    staleBtn.textContent = showStale
        ? 'Hide stale'
        : (cols.staleNeedsReviewCount > 0 ? `Show stale (${cols.staleNeedsReviewCount})` : 'Show stale');
    staleBtn.title = 'Show or hide stale MRs (>60 days old) in Needs my review';
    staleBtn.addEventListener('click', () => {
        if (container._kanbanCallbacks && container._kanbanCallbacks.onToggleShowStale) {
            container._kanbanCallbacks.onToggleShowStale();
        }
    });
    needsControls.append(staleBtn);
    needsHead.append(needsTitleWrap, needsControls);
    colNeeds.appendChild(needsHead);

    const needsBody = el('div', 'kanban-col-body');
    reconcileKeyedChildren(needsBody, buildNeedsEntries());
    colNeeds.appendChild(needsBody);

    // Column 3: Approved (open MRs approved by selected user) with Clear approved button
    const colApproved = el('section', 'kanban-col');
    colApproved.dataset.col = 'approved';
    colApproved.setAttribute('aria-label', 'Approved');
    const appHead = el('div', 'kanban-col-head');
    const appTitleWrap = el('div', 'kanban-col-title-wrap');
    appTitleWrap.append(
        el('span', 'col-dot dot-ok'),
        el('h2', 'kanban-col-title', 'Approved'),
        el('span', 'col-count', String(cols.approved.length)),
    );
    const clearBtn = el('button', 'btn btn-ghost btn-xs', 'Clear approved');
    clearBtn.type = 'button';
    clearBtn.id = 'btn-clear-approved';
    clearBtn.disabled = cols.approved.length === 0;
    clearBtn.title = 'Clear open approved MRs from this column';
    clearBtn.addEventListener('click', () => {
        if (container._kanbanCallbacks && container._kanbanCallbacks.onClearApproved) {
            container._kanbanCallbacks.onClearApproved();
        }
    });
    appHead.append(appTitleWrap, clearBtn);
    colApproved.appendChild(appHead);

    const appBody = el('div', 'kanban-col-body');
    reconcileKeyedChildren(appBody, buildApprovedEntries());
    colApproved.appendChild(appBody);

    // Column 4 (RIGHTMOST): Merged (all merged MRs regardless of approval) with Clear merged button
    const colMerged = el('section', 'kanban-col');
    colMerged.dataset.col = 'merged';
    colMerged.setAttribute('aria-label', 'Merged');
    const mergedHead = el('div', 'kanban-col-head');
    const mergedTitleWrap = el('div', 'kanban-col-title-wrap');
    mergedTitleWrap.append(
        el('span', 'col-dot dot-merged'),
        el('h2', 'kanban-col-title', 'Merged'),
        el('span', 'col-count', String(cols.merged.length)),
    );
    const clearMergedBtn = el('button', 'btn btn-ghost btn-xs', 'Clear merged');
    clearMergedBtn.type = 'button';
    clearMergedBtn.id = 'btn-clear-merged';
    clearMergedBtn.disabled = cols.merged.length === 0;
    clearMergedBtn.title = 'Clear merged list (hides merged MRs up to now from this column)';
    clearMergedBtn.addEventListener('click', () => {
        if (container._kanbanCallbacks && container._kanbanCallbacks.onClearMerged) {
            container._kanbanCallbacks.onClearMerged();
        }
    });
    mergedHead.append(mergedTitleWrap, clearMergedBtn);
    colMerged.appendChild(mergedHead);

    const mergedBody = el('div', 'kanban-col-body');
    reconcileKeyedChildren(mergedBody, buildMergedEntries());
    colMerged.appendChild(mergedBody);

    // Strictly locked left-to-right order: Rejected -> Needs my review -> Approved -> Merged
    board.append(colRejected, colNeeds, colApproved, colMerged);
    container.appendChild(board);
}

function formatClockMini(seconds) {
    const s = Math.max(0, Math.floor(seconds));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

/**
 * Formats a GitLab pipeline summary into a compact Kanban CI status pill.
 * Returns null when the MR has no pipeline yet.
 */
export function formatCiPill(pipeline) {
    const info = normalizeCiState(pipeline);
    if (!info) {
        return null;
    }
    return {
        label: info.label,
        cls: info.pillClass,
        running: info.running,
    };
}

function buildKanbanCard(mr, variant, {
    jiraUrl,
    optimisticPending = false,
    refreshQueued = false,
    refreshFetching = false,
    onOpenMr,
    onOpenTargetMr,
    elapsedSec,
    seenCount,
    avatarImage,
}) {
    const refreshCls = refreshFetching ? ' refresh-fetching' : (refreshQueued ? ' refresh-queued' : '');
    const optimisticCls = optimisticPending ? ' is-optimistic-pending' : '';
    const card = el(
        'article',
        `k-card k-variant-${variant}${mr.state === 'merged' ? ' is-merged' : ''}${refreshCls}${optimisticCls}`,
    );
    card.dataset.mrId = String(mr.id);
    card.dataset.variant = variant;
    if (optimisticPending) {
        card.dataset.optimisticPending = 'true';
    }
    card.tabIndex = 0;

    if (onOpenMr) {
        card.addEventListener('click', (e) => {
            if (e.target.closest('button, a')) return;
            onOpenMr(mr);
        });
        card.addEventListener('keydown', (e) => {
            if (e.target !== card && e.target.closest('button, a')) return;
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onOpenMr(mr);
            }
        });
    }

    const main = el('div', 'k-card-main');

    // Top row: project avatar + Jira + !iid
    const top = el('div', 'k-card-top');
    const ids = el('div', 'k-card-ids');
    if (mr.project) {
        const projAv = avatarImage(mr.project, 'project-avatar');
        projAv.title = mr.project.path_with_namespace || mr.project.name || '';
        ids.appendChild(projAv);
    }
    if (mr.jira_ticket) {
        const jiraHref = buildJiraIssueUrl(jiraUrl, mr.jira_ticket);
        if (jiraHref) {
            const jLink = el('a', 'k-jira-link mono-key', mr.jira_ticket);
            jLink.href = jiraHref;
            jLink.target = '_blank';
            jLink.rel = 'noopener noreferrer';
            jLink.title = `Open ${mr.jira_ticket} in Jira`;
            ids.appendChild(jLink);
        } else {
            ids.appendChild(el('span', 'k-jira-link mono-key', mr.jira_ticket));
        }
    }
    ids.appendChild(el('span', 'muted-xs mono-sm', `!${mr.iid}`));
    top.appendChild(ids);

    // Title opens Smooth CR Viewer on normal click (Ctrl/Cmd/middle-click opens GitLab)
    const titleWrap = el('h3', 'k-card-title');
    const cleanTitle = stripJiraPrefix(mr.title, mr.jira_ticket);
    const titleLink = el('a', 'k-card-title-link', cleanTitle);
    titleLink.href = mr.web_url || '#';
    titleLink.title = cleanTitle;
    titleLink.target = '_blank';
    titleLink.rel = 'noopener noreferrer';
    if (onOpenMr) {
        titleLink.addEventListener('click', (e) => {
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
            e.preventDefault();
            e.stopPropagation();
            onOpenMr(mr);
        });
    }
    titleWrap.appendChild(titleLink);

    // Status & CI pills (compact single flex-wrap strip)
    const badges = el('div', 'k-card-badges');
    const ciEl = renderCiPill(mr.pipeline, { iconSize: 13, fallbackUrl: mr.pipeline_url || null });
    if (ciEl) {
        badges.appendChild(ciEl);
    }
    const targetPill = createTargetMrPill(mr, { compact: true, onOpenTargetMr });
    if (targetPill) {
        badges.appendChild(targetPill);
    }
    if (variant === 'returned') {
        const ret = formatReturnedPill(mr);
        const pill = el('span', 'status-pill pill-returned', ret.text);
        pill.title = ret.tooltip;
        pill.setAttribute('aria-label', ret.tooltip);
        badges.appendChild(pill);
    }
    if (variant === 'merged') {
        if (mr.approved_by_me === true) {
            const approvedPill = el('span', 'status-pill pill-approved-by-me', 'Approved by me');
            approvedPill.title = 'You approved this merge request';
            badges.appendChild(approvedPill);
        } else if (mr.reviewed_by_me === true) {
            const reviewedPill = el('span', 'status-pill pill-reviewed-by-me', 'Reviewed');
            reviewedPill.title = 'You left review comments on this merge request without approving';
            badges.appendChild(reviewedPill);
        }
    } else if (mr.state === 'merged') {
        badges.appendChild(el('span', 'status-pill pill-merged', 'Merged'));
    }
    if (typeof mr.commits_behind_target === 'number' && mr.commits_behind_target > 0) {
        const cls = mr.commits_behind_target > 5 ? 'pill-fail' : 'pill-warn';
        badges.appendChild(el('span', `status-pill ${cls} pill-behind`, `-${mr.commits_behind_target} behind`));
    }
    if (mr.draft) {
        badges.appendChild(el('span', 'status-pill pill-dim', 'Draft'));
    }
    if (mr.needs_rebase) {
        badges.appendChild(el('span', 'status-pill pill-fail', 'Rebase'));
    }
    if (mr.stale) {
        badges.appendChild(el('span', 'status-pill pill-warn', 'Stale'));
    }
    if (mr.unresolved_discussions > 0) {
        const label = variant === 'approved'
            ? `${mr.unresolved_discussions} open disc · Approved`
            : `${mr.unresolved_discussions} unresolved`;
        badges.appendChild(el('span', 'status-pill pill-purple', label));
    }
    if (mr.ready && mr.state === 'opened') {
        badges.appendChild(el('span', 'status-pill pill-ok', 'Ready'));
    }
    if (seenCount > 0) {
        badges.appendChild(el('span', 'status-pill pill-seen-progress mono-sm', `${seenCount} seen`));
    }
    if (elapsedSec > 0) {
        badges.appendChild(el('span', 'status-pill pill-timer mono-sm', `⏸ ${formatClockMini(elapsedSec)}`));
    }

    main.append(top, titleWrap);
    if (badges.children.length > 0) {
        main.appendChild(badges);
    }
    card.appendChild(main);

    // Right column: diff +/- & age at top-right, author avatar anchored at bottom-right
    const aside = el('div', 'k-card-aside');
    const topRight = el('div', 'k-card-right');
    if (mr.additions != null || mr.deletions != null) {
        topRight.append(
            el('span', 'changes-add mono-sm', `+${mr.additions ?? 0}`),
            el('span', 'changes-del mono-sm', `-${mr.deletions ?? 0}`),
        );
    }
    topRight.appendChild(el('span', 'muted-xs mono-sm', formatCompactDuration(mr.age_seconds)));
    aside.appendChild(topRight);

    if (mr.author) {
        const av = avatarImage(mr.author, 'k-card-author-avatar');
        av.title = mr.author.name || '';
        av.setAttribute('aria-label', `Author: ${mr.author.name || ''}`);
        aside.appendChild(av);
    }
    card.appendChild(aside);

    return card;
}
