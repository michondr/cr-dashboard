import assert from 'node:assert/strict';
import test from 'node:test';
import {
    isPipelineInProgress,
    normalizeCiState,
    renderCiPill,
    renderCiStatusIcon,
    resolvePipelineUrl,
} from '../../public/ci-status.js';
import {
    KANBAN_COLUMN_ORDER,
    VIEW_TABLE,
    VIEW_KANBAN,
    loadWorkspaceView,
    saveWorkspaceView,
    loadShowStale,
    saveShowStale,
    loadShowMyMrs,
    saveShowMyMrs,
    loadHideDraftsPref,
    saveHideDraftsPref,
    prepareKanbanColumns,
    snapshotKanbanPlacement,
    applyOptimisticKanbanMoves,
    formatCiPill,
} from '../../public/kanban.js';
import {
    SIDEBAR_MIN_WIDTH,
    SIDEBAR_DEFAULT_WIDTH,
    SIDEBAR_TAB_LEADERBOARD,
    SIDEBAR_TAB_GRAPHS,
    clampSidebarWidth,
    loadSidebarState,
    saveSidebarState,
} from '../../public/sidebar.js';

function memoryStorage() {
    const map = new Map();
    return {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => map.set(k, String(v)),
        removeItem: (k) => map.delete(k),
    };
}

test('Kanban left-to-right column order is strictly Rejected -> Needs my review -> Approved -> Merged', () => {
    assert.deepEqual(KANBAN_COLUMN_ORDER, ['rejected', 'needs_review', 'approved', 'merged']);
});

test('prepareKanbanColumns pins Returned MRs above untouched, filters drafts, keeps Approved open-only, and isolates Merged column', () => {
    const payload = {
        user_id: 2,
        rejected: [{ id: 1, state: 'opened', draft: false }],
        needs_review: [
            { id: 2, state: 'opened', draft: false, returned_after_changes: false },
            { id: 3, state: 'opened', draft: false, returned_after_changes: true },
            { id: 4, state: 'opened', draft: true, returned_after_changes: false },
        ],
        approved_standup: [
            { id: 5, state: 'opened', draft: false, unresolved_discussions: 1 },
            { id: 6, state: 'merged', draft: false },
        ],
        merged: [
            { id: 9, state: 'merged', draft: false, author: { id: 1 }, approved_by_me: false },
            { id: 6, state: 'merged', draft: false, author: { id: 1 }, approved_by_me: true },
            { id: 10, state: 'merged', draft: false, author: { id: 2 }, approved_by_me: false },
        ],
        authored: [
            { id: 7, state: 'opened', draft: true },
            { id: 8, state: 'opened', draft: false },
        ],
        standup_cleared_at: '2026-12-22T09:00:00+00:00',
        merged_cleared_at: '2026-12-22T08:00:00+00:00',
    };

    const withDrafts = prepareKanbanColumns(payload, false, false, true);
    assert.deepEqual(withDrafts.needsReturned.map((m) => m.id), [3]);
    assert.deepEqual(withDrafts.needsUntouched.map((m) => m.id), [2, 4]);
    assert.deepEqual(withDrafts.approved.map((m) => m.id), [5]);
    assert.deepEqual(withDrafts.merged.map((m) => m.id), [9, 6, 10]);
    assert.deepEqual(withDrafts.authored.map((m) => m.id), [7, 8]);

    const withoutDraftsOrMyMrs = prepareKanbanColumns(payload, true, false, false);
    assert.deepEqual(withoutDraftsOrMyMrs.needsReturned.map((m) => m.id), [3]);
    assert.deepEqual(withoutDraftsOrMyMrs.needsUntouched.map((m) => m.id), [2]);
    assert.deepEqual(withoutDraftsOrMyMrs.approved.map((m) => m.id), [5]);
    assert.deepEqual(withoutDraftsOrMyMrs.merged.map((m) => m.id), [9, 6]);
    assert.deepEqual(withoutDraftsOrMyMrs.authored.map((m) => m.id), [8]);
});

test('prepareKanbanColumns excludes stale MRs from Needs my review by default, respects Show stale, and keeps Approved stale MRs', () => {
    const payload = {
        rejected: [],
        needs_review: [
            { id: 10, state: 'opened', draft: false, stale: false, returned_after_changes: false },
            { id: 11, state: 'opened', draft: false, stale: true, returned_after_changes: false },
            { id: 12, state: 'opened', draft: false, stale: true, returned_after_changes: true },
        ],
        approved_standup: [
            { id: 13, state: 'opened', draft: false, stale: true },
        ],
        authored: [
            { id: 14, state: 'opened', draft: false, stale: true },
        ],
        stale_needs_review_count: 2,
    };

    const hiddenStale = prepareKanbanColumns(payload, false, false);
    assert.deepEqual(hiddenStale.needsReturned.map((m) => m.id), []);
    assert.deepEqual(hiddenStale.needsUntouched.map((m) => m.id), [10]);
    assert.deepEqual(hiddenStale.approved.map((m) => m.id), [13]);
    assert.deepEqual(hiddenStale.authored.map((m) => m.id), [14]);
    assert.equal(hiddenStale.staleNeedsReviewCount, 2);

    const shownStale = prepareKanbanColumns(payload, false, true);
    assert.deepEqual(shownStale.needsReturned.map((m) => m.id), [12]);
    assert.deepEqual(shownStale.needsUntouched.map((m) => m.id), [10, 11]);
    assert.deepEqual(shownStale.approved.map((m) => m.id), [13]);

    const store = memoryStorage();
    assert.equal(loadShowStale(store), false);
    saveShowStale(true, store);
    assert.equal(loadShowStale(store), true);
    saveShowStale(false, store);
    assert.equal(loadShowStale(store), false);
});

test('formatCiPill and normalizeCiState map success, warning, error, running, pending, and canceled cleanly', () => {
    assert.equal(formatCiPill(null), null);
    assert.equal(formatCiPill({ status: '', indicator: 'none' }), null);
    assert.deepEqual(formatCiPill({ status: 'success', indicator: 'check' }), {
        label: 'CI: pass',
        cls: 'pill-ci-pass',
        running: false,
    });
    assert.deepEqual(formatCiPill({ status: 'warning', indicator: 'warning' }), {
        label: 'CI: warn',
        cls: 'pill-ci-warn',
        running: false,
    });
    assert.equal(normalizeCiState({ status: 'success-with-warnings' }).state, 'warning');
    assert.deepEqual(formatCiPill({ status: 'failed', indicator: 'fail' }), {
        label: 'CI: fail',
        cls: 'pill-ci-fail',
        running: false,
    });
    assert.deepEqual(formatCiPill({ status: 'running', indicator: 'spinner' }), {
        label: 'CI: running',
        cls: 'pill-ci-running',
        running: true,
    });
    assert.deepEqual(formatCiPill({ status: 'pending', indicator: 'spinner' }), {
        label: 'CI: pending',
        cls: 'pill-ci-pending',
        running: false,
    });
    assert.deepEqual(formatCiPill({ status: 'canceled', indicator: 'none' }), {
        label: 'CI: canceled',
        cls: 'pill-ci-muted',
        running: false,
    });
});

function createMinimalDom() {
    const makeNode = (tag) => {
        const attrs = new Map();
        const listeners = new Map();
        const node = {
            tagName: tag.toUpperCase(),
            className: '',
            dataset: {},
            children: [],
            textContent: '',
            title: '',
            href: '',
            target: '',
            rel: '',
            setAttribute(k, v) {
                attrs.set(k, String(v));
                if (k === 'title') node.title = String(v);
            },
            getAttribute(k) {
                if (k === 'title') return node.title || null;
                return attrs.has(k) ? attrs.get(k) : null;
            },
            removeAttribute(k) {
                attrs.delete(k);
                if (k === 'title') node.title = '';
            },
            appendChild(child) {
                node.children.push(child);
                return child;
            },
            addEventListener(type, fn) {
                if (!listeners.has(type)) listeners.set(type, []);
                listeners.get(type).push(fn);
            },
            dispatchEvent(type, event) {
                for (const fn of listeners.get(type) || []) fn(event);
            },
        };
        return node;
    };
    return {
        createElement: (tag) => makeNode(tag),
        createElementNS: (_ns, tag) => makeNode(tag),
    };
}

test('resolvePipelineUrl accepts valid HTTP(S) URLs and rejects unsafe or missing values', () => {
    assert.equal(
        resolvePipelineUrl({ url: 'https://gitlab.example.test/g/p/-/pipelines/10' }),
        'https://gitlab.example.test/g/p/-/pipelines/10',
    );
    assert.equal(
        resolvePipelineUrl({ pipeline_url: '  http://gitlab.local/g/p/-/pipelines/11  ' }),
        'http://gitlab.local/g/p/-/pipelines/11',
    );
    assert.equal(
        resolvePipelineUrl({ status: 'success' }, 'https://gitlab.example.test/g/p/-/pipelines/12'),
        'https://gitlab.example.test/g/p/-/pipelines/12',
    );
    assert.equal(resolvePipelineUrl({ url: 'javascript:alert(1)' }), null);
    assert.equal(resolvePipelineUrl({ url: '' }, ''), null);
    assert.equal(resolvePipelineUrl(null, null), null);

    // isPipelineInProgress detects active GitLab CI states cleanly
    assert.equal(isPipelineInProgress({ status: 'running', indicator: 'running' }), true);
    assert.equal(isPipelineInProgress({ status: 'pending', indicator: 'running' }), true);
    assert.equal(isPipelineInProgress({ status: 'created' }), true);
    assert.equal(isPipelineInProgress({ status: 'waiting_for_resource' }), true);
    assert.equal(isPipelineInProgress({ status: 'preparing' }), true);
    assert.equal(isPipelineInProgress({ status: 'scheduled' }), true);
    assert.equal(isPipelineInProgress({ status: 'success', indicator: 'check' }), false);
    assert.equal(isPipelineInProgress({ status: 'failed', indicator: 'fail' }), false);
    assert.equal(isPipelineInProgress({ status: 'warning', indicator: 'warn' }), false);
    assert.equal(isPipelineInProgress({ status: 'canceled' }), false);
    assert.equal(isPipelineInProgress(null), false);
});

test('renderCiStatusIcon and renderCiPill render clickable <a> links with stopPropagation when URL exists and <span> fallback when absent', () => {
    const prevDoc = globalThis.document;
    globalThis.document = createMinimalDom();
    try {
        const url = 'https://gitlab.example.test/group/app/-/pipelines/777';

        // Table icon with link: true and URL -> <a> that stops propagation
        const linkedIcon = renderCiStatusIcon(
            { status: 'success', indicator: 'check', url },
            { size: 18, includePipeClasses: true, link: true },
        );
        assert.equal(linkedIcon.tagName, 'A');
        assert.equal(linkedIcon.href, url);
        assert.equal(linkedIcon.target, '_blank');
        assert.equal(linkedIcon.rel, 'noopener noreferrer');
        assert.match(linkedIcon.className, /\bci-icon-link\b/);
        assert.match(linkedIcon.title, /open pipeline in GitLab/);
        assert.equal(linkedIcon.getAttribute('role'), null);
        let stopped = false;
        linkedIcon.dispatchEvent('click', { stopPropagation: () => { stopped = true; } });
        assert.equal(stopped, true);

        // Table icon without URL -> non-clickable <span>
        const plainIcon = renderCiStatusIcon(
            { status: 'failed', indicator: 'fail', url: null },
            { size: 18, includePipeClasses: true, link: true },
        );
        assert.equal(plainIcon.tagName, 'SPAN');
        assert.equal(plainIcon.href, '');
        assert.equal(plainIcon.getAttribute('role'), 'img');

        // Pill with URL (including running animated class) -> <a> wrapping a <span> icon (never nested <a>)
        const linkedPill = renderCiPill(
            { status: 'running', indicator: 'spinner', tint: null },
            { iconSize: 13, fallbackUrl: url },
        );
        assert.equal(linkedPill.tagName, 'A');
        assert.equal(linkedPill.href, url);
        assert.equal(linkedPill.target, '_blank');
        assert.equal(linkedPill.rel, 'noopener noreferrer');
        assert.match(linkedPill.className, /\bpill-ci-running\b/);
        assert.match(linkedPill.className, /\bpill-ci-link\b/);
        assert.equal(linkedPill.children[0].tagName, 'SPAN');
        let pillStopped = false;
        linkedPill.dispatchEvent('click', { stopPropagation: () => { pillStopped = true; } });
        assert.equal(pillStopped, true);

        // Pill without URL -> non-clickable <span>
        const plainPill = renderCiPill({ status: 'success', indicator: 'check', url: null });
        assert.equal(plainPill.tagName, 'SPAN');
        assert.equal(plainPill.href, '');
    } finally {
        globalThis.document = prevDoc;
    }
});

test('Workspace view, Show my MRs, and Hide drafts preferences persist cleanly', () => {
    const store = memoryStorage();
    assert.equal(loadWorkspaceView(store), VIEW_TABLE);

    saveWorkspaceView(VIEW_KANBAN, store);
    assert.equal(loadWorkspaceView(store), VIEW_KANBAN);

    saveWorkspaceView('invalid-value', store);
    assert.equal(loadWorkspaceView(store), VIEW_TABLE);

    assert.equal(loadShowMyMrs(store), true);
    saveShowMyMrs(false, store);
    assert.equal(loadShowMyMrs(store), false);
    saveShowMyMrs(true, store);
    assert.equal(loadShowMyMrs(store), true);

    assert.equal(loadHideDraftsPref(store), null);
    saveHideDraftsPref(true, store);
    assert.equal(loadHideDraftsPref(store), true);
    saveHideDraftsPref(false, store);
    assert.equal(loadHideDraftsPref(store), false);
});

test('Sidebar width clamping and state persistence work reliably', () => {
    const store = memoryStorage();
    const initial = loadSidebarState(store);
    assert.equal(initial.collapsed, false);
    assert.equal(initial.width, SIDEBAR_DEFAULT_WIDTH);
    assert.equal(initial.tab, SIDEBAR_TAB_LEADERBOARD);
    assert.equal(initial.showNeutral, true);

    assert.equal(clampSidebarWidth(100, 1440), SIDEBAR_MIN_WIDTH);
    assert.equal(clampSidebarWidth(1200, 1440), Math.round(1440 * 0.55));
    assert.equal(clampSidebarWidth(460, 1440), 460);

    saveSidebarState({
        collapsed: true,
        width: 480,
        tab: SIDEBAR_TAB_GRAPHS,
        showNeutral: false,
    }, store);

    const reloaded = loadSidebarState(store);
    assert.deepEqual(reloaded, {
        collapsed: true,
        width: 480,
        tab: SIDEBAR_TAB_GRAPHS,
        showNeutral: false,
    });
});

test('snapshotKanbanPlacement and applyOptimisticKanbanMoves move cards immediately, survive SSE refresh, isolate by userId, and roll back cleanly', () => {
    const serverPayload = {
        user_id: 2,
        rejected: [{ id: 10, state: 'opened', title: 'Rejected MR' }],
        needs_review: [
            { id: 20, state: 'opened', title: 'Returned MR', returned_after_changes: true, new_commits_since_review: 3 },
            { id: 21, state: 'opened', title: 'Fresh MR', returned_after_changes: false },
        ],
        approved_standup: [{ id: 30, state: 'opened', title: 'Already approved' }],
        merged: [{ id: 40, state: 'merged', title: 'Merged MR' }],
    };

    assert.deepEqual(snapshotKanbanPlacement(serverPayload, 20), {
        originalCol: 'needs_review',
        originalIndex: 0,
        mr: serverPayload.needs_review[0],
    });
    assert.deepEqual(snapshotKanbanPlacement(serverPayload, 40), {
        originalCol: 'merged',
        originalIndex: 0,
        mr: serverPayload.merged[0],
    });
    assert.deepEqual(snapshotKanbanPlacement(serverPayload, 999), {
        originalCol: null,
        originalIndex: -1,
        mr: null,
    });

    // 1. Optimistic Approve moves MR 20 -> approved_standup without mutating serverPayload
    const moves = new Map();
    moves.set(20, {
        mr: serverPayload.needs_review[0],
        action: 'approve',
        targetCol: 'approved',
        userId: '2',
        originalCol: 'needs_review',
        originalIndex: 0,
    });
    const afterApprove = applyOptimisticKanbanMoves(serverPayload, moves, '2');
    assert.deepEqual(afterApprove.needs_review.map((m) => m.id), [21]);
    assert.deepEqual(afterApprove.approved_standup.map((m) => m.id), [20, 30]);
    assert.equal(afterApprove.approved_standup[0].approved_by_me, true);
    assert.equal(afterApprove.approved_standup[0].returned_after_changes, false);
    // Original server payload remains completely untouched for instant exact rollback!
    assert.deepEqual(serverPayload.needs_review.map((m) => m.id), [20, 21]);

    // 2. Optimistic Request changes moves MR 21 -> rejected and clears returned flag
    moves.set(21, {
        mr: serverPayload.needs_review[1],
        action: 'request_changes',
        targetCol: 'rejected',
        userId: '2',
        originalCol: 'needs_review',
        originalIndex: 1,
    });
    const afterBoth = applyOptimisticKanbanMoves(serverPayload, moves, '2');
    assert.deepEqual(afterBoth.needs_review.map((m) => m.id), []);
    assert.deepEqual(afterBoth.rejected.map((m) => m.id), [21, 10]);
    assert.equal(afterBoth.rejected[0].reviewer_requested_changes, true);

    // 3. Different userId does NOT see user 2's in-flight optimistic moves
    const forOtherUser = applyOptimisticKanbanMoves(serverPayload, moves, '9');
    assert.deepEqual(forOtherUser.needs_review.map((m) => m.id), [20, 21]);

    // 4. Clearing the map entry rolls back to exact original server placement
    moves.delete(20);
    moves.delete(21);
    const rolledBack = applyOptimisticKanbanMoves(serverPayload, moves, '2');
    assert.deepEqual(rolledBack.needs_review.map((m) => m.id), [20, 21]);
    assert.deepEqual(rolledBack.approved_standup.map((m) => m.id), [30]);
    assert.deepEqual(rolledBack.rejected.map((m) => m.id), [10]);
});
