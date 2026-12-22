import assert from 'node:assert/strict';
import test from 'node:test';
import {
    roundBillableMinutes,
    formatTimerClock,
    renderTemplateDescription,
    resolveTogglWorkspaceId,
    resolveTogglProjectId,
    projectsForWorkspace,
    TogglTimerManager,
} from '../../public/toggl.js';
import {
    loadViewerPrefs,
    saveViewerPrefs,
    buildSplitHunkPairs,
    isTestFilePath,
    orderCommitFiles,
} from '../../public/viewer-prefs.js';
import {
    formatPullLabel,
    triggerApiShot,
    resetActivityStateForTest,
} from '../../public/activity.js';
import {
    loadHiddenUsers,
    saveHiddenUsers,
    isUserHidden,
    toggleHiddenUser,
    formatExcludeUsersParam,
    filterVisibleUsers,
} from '../../public/hidden-users.js';
import {
    estimateFileBodyHeight,
    computeVirtualWindow,
    pickNextFetchBatch,
} from '../../public/diff-virtualizer.js';

function memoryStorage() {
    const map = new Map();
    return {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => map.set(k, String(v)),
        removeItem: (k) => map.delete(k),
    };
}

test('Toggl billable rounding enforces max(15 min, ceil(total minutes)) and formats templates', () => {
    assert.equal(roundBillableMinutes(1), 15);
    assert.equal(roundBillableMinutes(7 * 60 + 42), 15);
    assert.equal(roundBillableMinutes(15 * 60), 15);
    assert.equal(roundBillableMinutes(15 * 60 + 1), 16);
    assert.equal(roundBillableMinutes(22 * 60 + 5), 23);

    assert.equal(formatTimerClock(65), '01:05');
    assert.equal(formatTimerClock(3661), '01:01:01');

    const mr = {
        iid: 401,
        jira_ticket: 'REC-401',
        title: 'REC-401 - Optimize query planner',
        project: { name: 'App' },
    };
    assert.equal(renderTemplateDescription('{jira}', mr), 'REC-401');
    assert.equal(
        renderTemplateDescription('{jira} — {mr_title} ({extra})', mr, 'approved'),
        'REC-401 — Optimize query planner (approved)',
    );
});

test('Toggl workspace and project helpers resolve real numeric IDs and never invent workspace 1', () => {
    assert.equal(resolveTogglWorkspaceId({ workspace: '', workspaceId: null, workspaces: [] }), null);
    assert.equal(resolveTogglWorkspaceId({ workspace: 'My Workspace', workspaceId: null, workspaces: [] }), null);
    assert.equal(resolveTogglWorkspaceId({ workspace: '4242', workspaceId: null, workspaces: [] }), 4242);
    assert.equal(
        resolveTogglWorkspaceId({
            workspace: 'Engineering',
            workspaceId: null,
            workspaces: [{ id: 4242, name: 'Engineering' }, { id: 9001, name: 'Personal' }],
        }),
        4242,
    );
    assert.equal(
        resolveTogglWorkspaceId({
            workspace: '',
            workspaceId: null,
            workspaces: [{ id: 4242, name: 'Engineering' }],
        }),
        4242,
    );

    const projects = [
        { id: 7001, workspace_id: 4242, name: 'cr', active: true },
        { id: 7002, workspace_id: 4242, name: 'Feature', active: true },
        { id: 7003, workspace_id: 4242, name: 'Old', active: false },
        { id: 8001, workspace_id: 9001, name: 'cr', active: true },
    ];
    const wsProjects = projectsForWorkspace(projects, 4242);
    assert.deepEqual(wsProjects.map((p) => p.id), [7001, 7002]);
    assert.equal(resolveTogglProjectId('CR', projects, 4242), 7001);
    assert.equal(resolveTogglProjectId('feature', projects, 4242), 7002);
    assert.equal(resolveTogglProjectId('7002', projects, 4242), 7002);
    assert.equal(resolveTogglProjectId('unknown-project', projects, 4242), null);
    assert.equal(resolveTogglProjectId('0', projects, 4242), null);
});

test('TogglTimerManager auto-starts, auto-pauses on MR switch/leave, and auto-resumes on return', () => {
    let nowMs = 1_000_000;
    const mgr = new TogglTimerManager(() => {}, () => nowMs);

    try {
        const enter1 = mgr.enterMr(201);
        assert.equal(enter1.resumed, false);
        assert.equal(mgr.isRunning(201), true);

        nowMs += 45_000;
        assert.equal(mgr.getElapsed(201), 45);

        // Switching to MR 207 auto-pauses MR 201 and starts MR 207
        mgr.enterMr(207);
        assert.equal(mgr.isRunning(201), false);
        assert.equal(mgr.isRunning(207), true);
        nowMs += 30_000;
        assert.equal(mgr.getElapsed(201), 45);
        assert.equal(mgr.getElapsed(207), 30);

        // Returning to MR 201 auto-resumes from 45s and pauses MR 207 at 30s
        const reenter1 = mgr.enterMr(201);
        assert.equal(reenter1.resumed, true);
        assert.equal(mgr.isRunning(201), true);
        assert.equal(mgr.isRunning(207), false);

        nowMs += 15_000;
        assert.equal(mgr.getElapsed(201), 60);

        // Leaving viewer auto-pauses active MR
        mgr.leaveViewer();
        assert.equal(mgr.isRunning(201), false);
        nowMs += 100_000;
        assert.equal(mgr.getElapsed(201), 60);

        // Reset after log clears accumulator
        mgr.resetAfterLog(201);
        assert.equal(mgr.getElapsed(201), 0);
    } finally {
        mgr.destroy();
    }
});

test('Viewer preferences persist minimap position, diff mode, diff layout, test placement, and test patterns', () => {
    const store = memoryStorage();
    const def = loadViewerPrefs(store);
    assert.equal(def.minimapPosition, 'right');
    assert.equal(def.defaultDiffMode, 'commits');
    assert.equal(def.diffLayout, 'unified');
    assert.equal(def.testPlacement, 'end');

    saveViewerPrefs({
        minimapPosition: 'left',
        defaultDiffMode: 'squashed',
        diffLayout: 'split',
        testPlacement: 'start',
        testPatterns: ['tests/', '*.spec.ts'],
    }, store);

    const reloaded = loadViewerPrefs(store);
    assert.deepEqual(reloaded, {
        minimapPosition: 'left',
        defaultDiffMode: 'squashed',
        diffLayout: 'split',
        testPlacement: 'start',
        testPatterns: ['tests/', '*.spec.ts'],
    });
});

test('orderCommitFiles places test files at end (default) or start of each commit with matching separators', () => {
    const files = [
        { path: 'src/Service/Handler.php' },
        { path: 'tests/Unit/HandlerTest.php' },
        { path: 'src/Service/Helper.php' },
    ];
    const patterns = ['tests/', '*Test.*'];

    const atEnd = orderCommitFiles(files, patterns, 'end', 'c201a11');
    assert.deepEqual(atEnd.first.map((f) => f.path), ['src/Service/Handler.php', 'src/Service/Helper.php']);
    assert.equal(atEnd.firstIsTest, false);
    assert.deepEqual(atEnd.second.map((f) => f.path), ['tests/Unit/HandlerTest.php']);
    assert.equal(atEnd.secondIsTest, true);
    assert.match(atEnd.separatorLabel, /TESTS START · 1 test file in c201a11/);

    const atStart = orderCommitFiles(files, patterns, 'start', 'c201a11');
    assert.deepEqual(atStart.first.map((f) => f.path), ['tests/Unit/HandlerTest.php']);
    assert.equal(atStart.firstIsTest, true);
    assert.deepEqual(atStart.second.map((f) => f.path), ['src/Service/Handler.php', 'src/Service/Helper.php']);
    assert.equal(atStart.secondIsTest, false);
    assert.match(atStart.separatorLabel, /TESTS END · PRODUCTION CODE · 2 files in c201a11/);
});

test('buildSplitHunkPairs aligns deletions and additions side by side and isTestFilePath matches patterns', () => {
    const pairs = buildSplitHunkPairs([
        { type: 'ctx', old_no: 1, new_no: 1, text: 'a' },
        { type: 'del', old_no: 2, new_no: null, text: 'old1' },
        { type: 'add', old_no: null, new_no: 2, text: 'new1' },
        { type: 'add', old_no: null, new_no: 3, text: 'new2' },
    ]);
    assert.equal(pairs.length, 3);
    assert.equal(pairs[0].left.text, 'a');
    assert.equal(pairs[0].right.text, 'a');
    assert.equal(pairs[1].left.text, 'old1');
    assert.equal(pairs[1].right.text, 'new1');
    assert.equal(pairs[2].left, null);
    assert.equal(pairs[2].right.text, 'new2');

    assert.equal(isTestFilePath('tests/Unit/HandlerTest.php'), true);
    assert.equal(isTestFilePath('src/foo.spec.ts'), true);
    assert.equal(isTestFilePath('src/Service/Handler.php'), false);
});

test('formatPullLabel formats live sync progress and triggerApiShot coalesces independently per service', () => {
    assert.equal(formatPullLabel({ active: true, total: 0, done: 0, mode: 'incremental' }), 'Syncing…');
    assert.equal(formatPullLabel({ active: true, total: 8, done: 3, mode: 'incremental' }), 'Syncing 3/8');
    assert.equal(formatPullLabel({ active: true, total: 12, done: 4, mode: 'full' }), 'Full sync 4/12');
    assert.equal(formatPullLabel({ active: true, total: 0, done: 0, mode: 'full' }), 'Full sync…');

    resetActivityStateForTest();
    assert.equal(triggerApiShot('gitlab', { nowMs: 1000 }), true);
    // Burst within 180ms for same service coalesced
    assert.equal(triggerApiShot('gitlab', { nowMs: 1050 }), false);
    // Simultaneous Toggl shot fires independently without waiting for GitLab
    assert.equal(triggerApiShot('toggl', { nowMs: 1050 }), true);
    assert.equal(triggerApiShot('toggl', { nowMs: 1100 }), false);
    // After coalesce window, both fire again
    assert.equal(triggerApiShot('gitlab', { nowMs: 1250 }), true);
    assert.equal(triggerApiShot('toggl', { nowMs: 1250 }), true);
    resetActivityStateForTest();
});

test('Hidden users preference persists in localStorage and filters users cleanly', () => {
    const store = memoryStorage();
    assert.deepEqual(loadHiddenUsers(store), []);

    const users = [
        { id: 1, name: 'Jane Doe', username: 'jane' },
        { id: 2, name: 'John Roe', username: 'john' },
        { id: 3, name: 'Bot', username: 'renovate' },
    ];

    let hidden = toggleHiddenUser([], users[2]);
    assert.deepEqual(hidden, ['3']);
    saveHiddenUsers(hidden, store);
    assert.deepEqual(loadHiddenUsers(store), ['3']);

    assert.equal(isUserHidden(users[2], hidden), true);
    assert.equal(isUserHidden(users[0], hidden), false);
    assert.equal(formatExcludeUsersParam(hidden), '3');
    assert.deepEqual(filterVisibleUsers(users, hidden).map((u) => u.id), [1, 2]);

    // Toggling again removes the user
    hidden = toggleHiddenUser(hidden, users[2]);
    assert.deepEqual(hidden, []);
    // Username matching works too
    assert.equal(isUserHidden(users[0], ['JANE']), true);
});

test('Diff virtualizer bounds mounted files, keeps pinned composers mounted, and prioritizes visible chunks', () => {
    assert.ok(estimateFileBodyHeight({ additions: 20, deletions: 5 }, 'unified') >= 200);
    assert.ok(estimateFileBodyHeight({ additions: 5000, deletions: 0 }, 'split') <= 2200);

    // 40 stacked files (each 300px tall) scrolled to middle (scrollTop=4500, viewport=900)
    const items = [];
    for (let i = 0; i < 40; i++) {
        items.push({
            key: `c1::src/File${i}.php`,
            commitSha: i < 25 ? 'c1' : 'c2',
            path: `src/File${i}.php`,
            top: i * 300,
            height: 290,
            pinned: i === 2, // open composer far above viewport
            seen: i === 16,  // collapsed seen file inside viewport
        });
    }

    const mounted = computeVirtualWindow(items, 4500, 900, 900, 8);
    // Pinned file #2 stays mounted, seen file #16 stays collapsed, total non-pinned <= 8
    assert.equal(mounted.has('c1::src/File2.php'), true);
    assert.equal(mounted.has('c1::src/File16.php'), false);
    assert.equal(mounted.has('c1::src/File15.php'), true);
    assert.equal(mounted.has('c1::src/File39.php'), false);
    assert.ok(mounted.size <= 9);

    // Priority fetch picks visible jumped-to commit c2 files BEFORE earlier unloaded c1 files
    const loaded = new Set(['c1::src/File0.php', 'c1::src/File1.php']);
    const inFlight = new Set();
    const priorityBatch = pickNextFetchBatch(
        items,
        loaded,
        inFlight,
        ['c1::src/File30.php', 'c1::src/File31.php'],
        4,
    );
    assert.equal(priorityBatch.isPriority, true);
    assert.equal(priorityBatch.commitSha, 'c2');
    assert.deepEqual(
        priorityBatch.items.map((it) => it.path),
        ['src/File30.php', 'src/File31.php', 'src/File32.php', 'src/File33.php'],
    );

    // Without priority keys, falls back to sequential background batching
    const bgBatch = pickNextFetchBatch(items, loaded, inFlight, [], 4);
    assert.equal(bgBatch.isPriority, false);
    assert.equal(bgBatch.commitSha, 'c1');
    assert.deepEqual(
        bgBatch.items.map((it) => it.path),
        ['src/File2.php', 'src/File3.php', 'src/File4.php', 'src/File5.php'],
    );
});
