import assert from 'node:assert/strict';
import test from 'node:test';
import {
    KANBAN_COLUMN_ORDER,
    VIEW_TABLE,
    VIEW_KANBAN,
    loadWorkspaceView,
    saveWorkspaceView,
    prepareKanbanColumns,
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

test('Kanban left-to-right column order is strictly Rejected -> Needs my review -> Approved', () => {
    assert.deepEqual(KANBAN_COLUMN_ORDER, ['rejected', 'needs_review', 'approved']);
});

test('prepareKanbanColumns pins Returned MRs above untouched, filters drafts, and keeps merged standup MRs', () => {
    const payload = {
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
        authored: [
            { id: 7, state: 'opened', draft: true },
            { id: 8, state: 'opened', draft: false },
        ],
        standup_cleared_at: '2026-12-22T09:00:00+00:00',
    };

    const withDrafts = prepareKanbanColumns(payload, false);
    assert.deepEqual(withDrafts.needsReturned.map((m) => m.id), [3]);
    assert.deepEqual(withDrafts.needsUntouched.map((m) => m.id), [2, 4]);
    assert.deepEqual(withDrafts.approved.map((m) => m.id), [5, 6]);
    assert.deepEqual(withDrafts.authored.map((m) => m.id), [7, 8]);

    const withoutDrafts = prepareKanbanColumns(payload, true);
    assert.deepEqual(withoutDrafts.needsReturned.map((m) => m.id), [3]);
    assert.deepEqual(withoutDrafts.needsUntouched.map((m) => m.id), [2]);
    assert.deepEqual(withoutDrafts.approved.map((m) => m.id), [5, 6]);
    assert.deepEqual(withoutDrafts.authored.map((m) => m.id), [8]);
});

test('Workspace view preference persists cleanly across Table and Kanban', () => {
    const store = memoryStorage();
    assert.equal(loadWorkspaceView(store), VIEW_TABLE);

    saveWorkspaceView(VIEW_KANBAN, store);
    assert.equal(loadWorkspaceView(store), VIEW_KANBAN);

    saveWorkspaceView('invalid-value', store);
    assert.equal(loadWorkspaceView(store), VIEW_TABLE);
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
