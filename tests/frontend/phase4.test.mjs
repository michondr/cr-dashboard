import assert from 'node:assert/strict';
import test from 'node:test';
import {
    roundBillableMinutes,
    formatTimerClock,
    renderTemplateDescription,
    TogglTimerManager,
} from '../../public/toggl.js';
import {
    loadViewerPrefs,
    saveViewerPrefs,
    buildSplitHunkPairs,
    isTestFilePath,
} from '../../public/viewer-prefs.js';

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

test('Viewer preferences persist minimap position, diff mode, diff layout, and test patterns', () => {
    const store = memoryStorage();
    const def = loadViewerPrefs(store);
    assert.equal(def.minimapPosition, 'right');
    assert.equal(def.defaultDiffMode, 'commits');
    assert.equal(def.diffLayout, 'unified');

    saveViewerPrefs({
        minimapPosition: 'left',
        defaultDiffMode: 'squashed',
        diffLayout: 'split',
        testPatterns: ['tests/', '*.spec.ts'],
    }, store);

    const reloaded = loadViewerPrefs(store);
    assert.deepEqual(reloaded, {
        minimapPosition: 'left',
        defaultDiffMode: 'squashed',
        diffLayout: 'split',
        testPatterns: ['tests/', '*.spec.ts'],
    });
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
