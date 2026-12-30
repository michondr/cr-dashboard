import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
    loadTogglConfig,
    saveTogglConfig,
    roundBillableMinutes,
    formatTimerClock,
    renderTemplateDescription,
    resolveTogglWorkspaceId,
    resolveTogglProjectId,
    projectsForWorkspace,
    stepTogglTemplateOrder,
    moveTogglTemplateOrder,
    normalizeJiraBrowseBaseUrl,
    buildJiraIssueUrl,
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
    collectAutoSeenItems,
} from '../../public/diff-virtualizer.js';
import {
    detectLanguage,
    highlightLine,
    highlightHunkLines,
} from '../../public/syntax.js';
import {
    resolveNoteWebUrl,
    resolveFileCopyPath,
    copyTextToClipboard,
    computeMinimapLayout,
    computeRelativeCheckpointOffset,
    computeRestoredScrollTop,
    buildFileDisplaySegments,
    isOwnDiscussionNote,
    collectMyDiscussions,
    collectAllDiscussionThreads,
    collectMyDiscussionThreads,
    classifyDiscussionPlacements,
    countUnresolvedDiscussions,
    formatDiscussionsButton,
    formatRequestChangesButton,
} from '../../public/cr-viewer.js';
import {
    CR_SHORTCUT_ACTIONS,
    DEFAULT_CR_SHORTCUTS,
    normalizeKeyCombo,
    eventToKeyCombo,
    loadShortcuts,
    saveShortcuts,
    resetShortcuts,
    matchShortcutAction,
    findShortcutConflicts,
    formatKeyCombo,
    computeSmoothScrollStep,
} from '../../public/shortcuts.js';
import {
    isNonDefaultTargetMr,
    formatTargetBadgeInfo,
    formatBranchFlowMeta,
} from '../../public/stacked.js';
import {
    formatReturnedPill,
    captureScrollAnchor,
    restoreScrollAnchor,
    reconcileKeyedChildren,
} from '../../public/kanban.js';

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

test('Toggl template reordering helpers step/drag cleanly, preserve immutability, and persist in localStorage', () => {
    const base = [
        { id: 'tpl-a', name: 'A', project: 'cr', description: '{jira}', tags: 'cr' },
        { id: 'tpl-b', name: 'B', project: 'feat', description: '{jira} {mr_title}', tags: 'feat' },
        { id: 'tpl-c', name: 'C', project: 'hotfix', description: '{jira} fix', tags: 'fix' },
    ];

    // Boundary no-ops
    assert.equal(stepTogglTemplateOrder(base, 'tpl-a', -1).moved, false);
    assert.equal(stepTogglTemplateOrder(base, 'tpl-c', 1).moved, false);
    assert.equal(stepTogglTemplateOrder(base, 'missing', 1).moved, false);

    // Step up and down without mutating original array
    const up = stepTogglTemplateOrder(base, 'tpl-c', -1);
    assert.equal(up.moved, true);
    assert.deepEqual(up.templates.map((t) => t.id), ['tpl-a', 'tpl-c', 'tpl-b']);
    assert.deepEqual(base.map((t) => t.id), ['tpl-a', 'tpl-b', 'tpl-c']);

    const down = stepTogglTemplateOrder(up.templates, 'tpl-a', 1);
    assert.equal(down.moved, true);
    assert.deepEqual(down.templates.map((t) => t.id), ['tpl-c', 'tpl-a', 'tpl-b']);

    // Drag move before / after and no-op moves
    const movedTop = moveTogglTemplateOrder(base, 'tpl-c', 'tpl-a', false);
    assert.equal(movedTop.moved, true);
    assert.deepEqual(movedTop.templates.map((t) => t.id), ['tpl-c', 'tpl-a', 'tpl-b']);

    const movedAfter = moveTogglTemplateOrder(base, 'tpl-a', 'tpl-c', true);
    assert.equal(movedAfter.moved, true);
    assert.deepEqual(movedAfter.templates.map((t) => t.id), ['tpl-b', 'tpl-c', 'tpl-a']);

    // Moving an item to its existing slot reports moved=false
    assert.equal(moveTogglTemplateOrder(base, 'tpl-a', 'tpl-b', false).moved, false);
    assert.equal(moveTogglTemplateOrder(base, 'tpl-a', 'tpl-a', false).moved, false);

    // Persists exact custom order through saveTogglConfig -> loadTogglConfig
    const store = memoryStorage();
    const cfg = loadTogglConfig(store);
    cfg.templates = movedTop.templates;
    saveTogglConfig(cfg, store);
    const reloaded = loadTogglConfig(store);
    assert.deepEqual(reloaded.templates.map((t) => t.id), ['tpl-c', 'tpl-a', 'tpl-b']);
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

        // Snapshot & restore preserves tracked seconds across optimistic failure rollback
        const snap = mgr.snapshotSession(201);
        assert.deepEqual(snap, { elapsedSec: 60, manuallyPaused: false });

        // Reset after log clears accumulator
        mgr.resetAfterLog(201);
        assert.equal(mgr.getElapsed(201), 0);

        mgr.restoreSession(201, snap);
        assert.equal(mgr.getElapsed(201), 60);
        assert.equal(mgr.isRunning(201), false);
        const resumedAfterRestore = mgr.enterMr(201);
        assert.equal(resumedAfterRestore.resumed, true);
        assert.equal(mgr.isRunning(201), true);
        nowMs += 5_000;
        assert.equal(mgr.getElapsed(201), 65);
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

test('PhpStorm Darcula syntax highlighter detects languages, tokenizes PHP/JS/JSON/YAML/HTML, handles multiline PHPDoc, and strictly escapes XSS', () => {
    assert.equal(detectLanguage('src/Controller/DiffController.php'), 'php');
    assert.equal(detectLanguage('public/cr-viewer.js'), 'js');
    assert.equal(detectLanguage('templates/mail.html.twig'), 'markup');
    assert.equal(detectLanguage('public/style.css'), 'css');
    assert.equal(detectLanguage('composer.json'), 'json');
    assert.equal(detectLanguage('phpstan.neon'), 'yaml');
    assert.equal(detectLanguage('config/packages/doctrine.yaml'), 'yaml');
    assert.equal(detectLanguage('Dockerfile'), 'dockerfile');
    assert.equal(detectLanguage('Makefile'), 'makefile');
    assert.equal(detectLanguage('README.md'), 'markdown');
    assert.equal(detectLanguage('notes.unknownext'), 'plain');

    // PHP: attribute, visibility keyword, function name, variable, method call, property, string + escape, number
    const attrHtml = highlightLine("#[Route('/api/diff', methods: ['GET'])]", 'php').html;
    assert.match(attrHtml, /<span class="tok-attr">#\[Route<\/span>/);
    assert.match(attrHtml, /<span class="tok-string">&#39;\/api\/diff&#39;<\/span>/);

    const phpFnHtml = highlightLine('public function run(int $limit = 42): string', 'php').html;
    assert.match(phpFnHtml, /<span class="tok-keyword">public<\/span>/);
    assert.match(phpFnHtml, /<span class="tok-keyword">function<\/span>/);
    assert.match(phpFnHtml, /<span class="tok-function">run<\/span>/);
    assert.match(phpFnHtml, /<span class="tok-variable">\$limit<\/span>/);
    assert.match(phpFnHtml, /<span class="tok-number">42<\/span>/);

    const phpCallHtml = highlightLine('return $this->db->query("SELECT $name\\n");', 'php').html;
    assert.match(phpCallHtml, /<span class="tok-variable">\$this<\/span>/);
    assert.match(phpCallHtml, /<span class="tok-variable">db<\/span>/);
    assert.match(phpCallHtml, /<span class="tok-function">query<\/span>/);
    assert.match(phpCallHtml, /<span class="tok-escape">\\n<\/span>/);
    assert.match(phpCallHtml, /<span class="tok-variable">\$name<\/span>/);

    // Multiline PHPDoc across diff hunk lines
    const docHunk = highlightHunkLines([
        { type: 'add', text: '/**' },
        { type: 'add', text: ' * @param int $userId Active reviewer' },
        { type: 'add', text: ' */' },
        { type: 'add', text: 'const MAX_ITEMS = 10;' },
    ], 'src/Service.php');
    assert.match(docHunk[1], /<span class="tok-doc">/);
    assert.match(docHunk[1], /<span class="tok-doc-tag">@param<\/span>/);
    assert.match(docHunk[1], /<span class="tok-variable">\$userId<\/span>/);
    assert.match(docHunk[3], /<span class="tok-keyword">const<\/span>/);
    assert.match(docHunk[3], /<span class="tok-variable">MAX_ITEMS<\/span>/);

    // JS, JSON, YAML, Twig/HTML
    const jsHtml = highlightLine('export async function fetchDiff(url) { return await fetch(url); }', 'js').html;
    assert.match(jsHtml, /<span class="tok-keyword">async<\/span>/);
    assert.match(jsHtml, /<span class="tok-function">fetchDiff<\/span>/);

    const jsonHtml = highlightLine('  "timeout": 300, "enabled": true', 'json').html;
    assert.match(jsonHtml, /<span class="tok-variable">&quot;timeout&quot;<\/span>/);
    assert.match(jsonHtml, /<span class="tok-number">300<\/span>/);
    assert.match(jsonHtml, /<span class="tok-keyword">true<\/span>/);

    const yamlHtml = highlightLine('database_url: "postgresql://localhost/db" # comment', 'yaml').html;
    assert.match(yamlHtml, /<span class="tok-variable">database_url<\/span>/);
    assert.match(yamlHtml, /<span class="tok-string">&quot;postgresql:\/\/localhost\/db&quot;<\/span>/);
    assert.match(yamlHtml, /<span class="tok-comment"># comment<\/span>/);

    const htmlOut = highlightLine('<div class="card">{{ user.name }}</div>', 'markup').html;
    assert.match(htmlOut, /<span class="tok-tag">&lt;div<\/span>/);
    assert.match(htmlOut, /<span class="tok-tag-attr">class<\/span>/);
    assert.match(htmlOut, /<span class="tok-meta">\{\{<\/span>/);

    // Strict XSS escaping: raw tags, quotes, and ampersands can NEVER inject markup
    const xss = highlightLine('$html = "<script>alert(\'xss\') & <b>bad</b></script>";', 'php').html;
    assert.equal(xss.includes('<script>'), false);
    assert.equal(xss.includes('<b>'), false);
    assert.ok(xss.includes('&lt;script&gt;'));
    assert.ok(xss.includes('&amp;'));

    // Unknown file extension falls back to safe escaped plain text
    const plain = highlightHunkLines([{ type: 'context', text: '<raw>&"text"' }], 'data.unknown');
    assert.equal(plain[0], '&lt;raw&gt;&amp;&quot;text&quot;');
});

test('resolveNoteWebUrl builds #note_<id> links and copyTextToClipboard supports Clipboard API + HTTP execCommand fallback', async () => {
    assert.equal(
        resolveNoteWebUrl({ id: '123', web_url: 'https://gitlab.example/mr/1#note_123' }, 'https://other/mr/1'),
        'https://gitlab.example/mr/1#note_123',
    );
    assert.equal(
        resolveNoteWebUrl({ id: 456 }, 'https://gitlab.example/group/app/-/merge_requests/9/'),
        'https://gitlab.example/group/app/-/merge_requests/9#note_456',
    );
    assert.equal(resolveNoteWebUrl({ id: 'non-numeric' }, 'https://gitlab.example/mr/1'), null);

    // Path 1: modern navigator.clipboard.writeText
    let written = null;
    const okModern = await copyTextToClipboard('https://gitlab.example/mr/9#note_456', {
        navigator: {
            clipboard: {
                writeText: async (txt) => {
                    written = txt;
                },
            },
        },
        document: null,
    });
    assert.equal(okModern, true);
    assert.equal(written, 'https://gitlab.example/mr/9#note_456');

    // Path 2: non-secure plain HTTP fallback via temporary textarea + document.execCommand('copy')
    let copiedViaExec = null;
    let appended = false;
    let removed = false;
    const fakeTa = {
        value: '',
        style: {},
        parentNode: null,
        setAttribute() {},
        focus() {},
        select() {},
        setSelectionRange() {},
    };
    const fakeDoc = {
        body: {
            appendChild(node) {
                appended = true;
                node.parentNode = fakeDoc.body;
            },
            removeChild(node) {
                removed = true;
                node.parentNode = null;
            },
        },
        createElement() {
            return fakeTa;
        },
        execCommand(cmd) {
            if (cmd === 'copy') {
                copiedViaExec = fakeTa.value;
                return true;
            }
            return false;
        },
    };
    const okFallback = await copyTextToClipboard('https://gitlab.example/mr/9#note_789', {
        navigator: {},
        document: fakeDoc,
    });
    assert.equal(okFallback, true);
    assert.equal(appended, true);
    assert.equal(removed, true);
    assert.equal(copiedViaExec, 'https://gitlab.example/mr/9#note_789');

    // File header path resolver prefers new_path -> path -> old_path
    assert.equal(
        resolveFileCopyPath({ new_path: 'src/New.php', path: 'src/Path.php', old_path: 'src/Old.php' }),
        'src/New.php',
    );
    assert.equal(
        resolveFileCopyPath({ path: 'src/Service/Sort.php', old_path: 'src/Legacy/Sort.php' }),
        'src/Service/Sort.php',
    );
    assert.equal(resolveFileCopyPath({ old_path: 'src/Deleted.php' }), 'src/Deleted.php');
    assert.equal(resolveFileCopyPath(null), '');
});

test('nginx serves Cache-Control: no-cache for HTML/CSS/JS and index.html busts cached CSS and ES modules', () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const nginxConf = fs.readFileSync(path.join(repoRoot, 'docker/nginx.conf'), 'utf8');
    const indexHtml = fs.readFileSync(path.join(repoRoot, 'public/index.html'), 'utf8');

    assert.match(nginxConf, /location\s*=\s*\/index\.html\s*\{[^}]*Cache-Control\s+"no-cache"/s);
    assert.match(nginxConf, /location\s*~\*\s*\\\.\(\?:css\|js\)\$\s*\{[^}]*Cache-Control\s+"no-cache"/s);

    assert.match(indexHtml, /href="style\.css\?v=[a-zA-Z0-9._-]+"/);
    assert.match(indexHtml, /src="app\.js\?v=[a-zA-Z0-9._-]+"/);

    const importMapMatch = indexHtml.match(/<script type="importmap">([\s\S]*?)<\/script>/);
    assert.ok(importMapMatch, 'index.html should define an ES module importmap for cache busting');
    const importMap = JSON.parse(importMapMatch[1]);
    const publicJsFiles = fs.readdirSync(path.join(repoRoot, 'public'))
        .filter((f) => f.endsWith('.js') && f !== 'app.js');
    for (const file of publicJsFiles) {
        const key = `./${file}`;
        assert.match(
            importMap.imports[key] || '',
            new RegExp(`^\\./${file.replace('.', '\\.')}\\?v=[a-zA-Z0-9._-]+$`),
            `importmap should cache-bust ${key}`,
        );
    }
});

test('computeMinimapLayout inserts clear visual gaps between commits with accurate bi-directional mapping and hit-testing', () => {
    const layout = computeMinimapLayout(4000, 400, [
        { sha: 'c1', shortSha: 'c1', index: 0, totalCommits: 3, title: 'Commit 1', description: 'Body 1', docTop: 200, docBottom: 1500 },
        { sha: 'c2', shortSha: 'c2', index: 1, totalCommits: 3, title: 'Commit 2', description: 'Body 2', docTop: 1500, docBottom: 2800 },
        { sha: 'c3', shortSha: 'c3', index: 2, totalCommits: 3, title: 'Commit 3', description: '', docTop: 2800, docBottom: 4000 },
    ]);

    assert.equal(layout.gapPx, 14);
    assert.equal(layout.commitBlocks.length, 3);
    assert.equal(layout.docYToCanvasY(0), 0);
    assert.ok(Math.abs(layout.docYToCanvasY(4000) - 400) < 0.001);

    // Visual gap between end of commit 0 and start of commit 1 equals gapPx
    const beforeC2 = layout.docYToCanvasY(1499.999);
    const atC2 = layout.docYToCanvasY(1500);
    assert.ok(atC2 - beforeC2 >= 13.5);

    // Clicking inside the gap before commit 2 snaps cleanly to commit 2's docTop
    const midGapY = layout.commitBlocks[1].gapTop + layout.gapPx / 2;
    assert.equal(layout.canvasYToDocY(midGapY), 1500);
    assert.equal(layout.hitTestCommit(midGapY).sha, 'c2');

    // Round-trip doc -> canvas -> doc inside commit 3 stays exact
    const c3CanvasY = layout.docYToCanvasY(3400);
    assert.ok(Math.abs(layout.canvasYToDocY(c3CanvasY) - 3400) < 0.5);
    assert.equal(layout.hitTestCommit(c3CanvasY).sha, 'c3');

    // Squashed mode (0 commits) uses clean linear mapping with 0 gap
    const squashed = computeMinimapLayout(2000, 500, []);
    assert.equal(squashed.gapPx, 0);
    assert.equal(squashed.docYToCanvasY(1000), 250);
    assert.equal(squashed.canvasYToDocY(250), 1000);
    assert.equal(squashed.hitTestCommit(250), null);
});

test('file-relative checkpoint anchor math restores the exact same reading row regardless of earlier placeholder heights', () => {
    // Suppose file card #10 is at offsetTop=12000 (after earlier files were measured), sticky bar=59px,
    // and user scrolled 260px into file #10 (so scrollTop = 12000 - 59 + 260 = 12201).
    const rel = computeRelativeCheckpointOffset(12201, 59, 12000, 900);
    assert.equal(rel, 260);

    // After full page reload, unmeasured earlier placeholder cards shift file #10's offsetTop to 7400!
    // Restoring using the file-relative offset lands at 7400 - 59 + 260 = 7601 -> exact same row 260px into file #10!
    assert.equal(computeRestoredScrollTop(7400, 59, rel, 900, true), 7601);

    // Legacy raw-stream checkpoint (savedOffset=14500 > hydrated card height 900) clamps cleanly to top of saved file
    assert.equal(computeRestoredScrollTop(7400, 59, 14500, 900, true), 7341);
});

test('buildFileDisplaySegments produces top/between/bottom expand actions, aligns old/new line numbers, and skips deleted/binary files', () => {
    const file = {
        path: 'src/Demo.php',
        status: 'modified',
        binary: false,
        total_lines: 100,
        hunks: [
            {
                header: '@@ -10,3 +10,5 @@',
                old_start: 10,
                new_start: 10,
                lines: [
                    { type: 'ctx', old_no: 10, new_no: 10, text: 'a' },
                    { type: 'add', old_no: null, new_no: 11, text: 'b1' },
                    { type: 'add', old_no: null, new_no: 12, text: 'b2' },
                    { type: 'ctx', old_no: 11, new_no: 13, text: 'c' },
                ],
            },
            {
                header: '@@ -25,2 +27,2 @@',
                old_start: 25,
                new_start: 27,
                lines: [
                    { type: 'ctx', old_no: 25, new_no: 27, text: 'd' },
                    { type: 'ctx', old_no: 26, new_no: 28, text: 'e' },
                ],
            },
            {
                header: '@@ -68,2 +70,2 @@',
                old_start: 68,
                new_start: 70,
                lines: [
                    { type: 'ctx', old_no: 68, new_no: 70, text: 'f' },
                    { type: 'ctx', old_no: 69, new_no: 71, text: 'g' },
                ],
            },
        ],
    };

    const segs = buildFileDisplaySegments(file, null);
    const gaps = segs.filter((s) => s.type === 'gap');
    assert.equal(gaps.length, 4);
    // Top gap 1..9 (<=25 -> single Show all)
    assert.equal(gaps[0].kind, 'top');
    assert.equal(gaps[0].actions.length, 1);
    assert.match(gaps[0].actions[0].label, /Show all 9/);
    // Small between gap 14..26 (13 lines <=25 -> single Expand all)
    assert.equal(gaps[1].kind, 'between');
    assert.equal(gaps[1].actions.length, 1);
    assert.match(gaps[1].actions[0].label, /Expand all 13/);
    // Large between gap 29..69 (41 lines >25 -> up / all / down)
    assert.equal(gaps[2].kind, 'between');
    assert.equal(gaps[2].actions.length, 3);
    assert.equal(gaps[2].actions[0].from, 50);
    assert.equal(gaps[2].actions[0].to, 69);
    assert.equal(gaps[2].actions[2].from, 29);
    assert.equal(gaps[2].actions[2].to, 48);
    // Bottom gap 72..100 (29 lines >25 -> Expand 20 + Show all)
    assert.equal(gaps[3].kind, 'bottom');
    assert.equal(gaps[3].actions.length, 2);

    // Expanding lines 14..26 aligns old_no = new_no - 2 and removes the gap + redundant hunk header
    const expanded = new Map();
    for (let ln = 14; ln <= 26; ln++) expanded.set(ln, `line ${ln}`);
    const after = buildFileDisplaySegments(file, expanded);
    const ctxSeg = after.find((s) => s.type === 'context');
    assert.ok(ctxSeg);
    assert.equal(ctxSeg.lines[0].new_no, 14);
    assert.equal(ctxSeg.lines[0].old_no, 12);
    assert.equal(after.filter((s) => s.type === 'gap').length, 3);
    const secondHunkSeg = after.find((s) => s.type === 'hunk' && s.hunkIdx === 1);
    assert.equal(secondHunkSeg.showHeader, false);

    // Deleted & binary files omit expand controls
    const deletedSegs = buildFileDisplaySegments({ ...file, status: 'deleted' }, null);
    assert.equal(deletedSegs.filter((s) => s.type === 'gap').length, 0);
});

test('shortcuts module normalizes, persists, matches, detects conflicts, and computes smooth rAF scroll steps', () => {
    assert.equal(CR_SHORTCUT_ACTIONS.length, 15);
    assert.deepEqual(DEFAULT_CR_SHORTCUTS.nextCommit, [']']);
    assert.deepEqual(DEFAULT_CR_SHORTCUTS.prevCommit, ['[']);
    assert.deepEqual(DEFAULT_CR_SHORTCUTS.jumpToCheckpoint, ["'"]);
    assert.deepEqual(DEFAULT_CR_SHORTCUTS.copyBranchName, ['b']);
    assert.deepEqual(DEFAULT_CR_SHORTCUTS.backToBoard, ['Escape']);
    assert.deepEqual(DEFAULT_CR_SHORTCUTS.scrollDown, ['j', 'ArrowDown']);

    // Verify zero conflicts across ALL default shortcuts
    for (const action of CR_SHORTCUT_ACTIONS) {
        for (const combo of action.defaults) {
            assert.deepEqual(findShortcutConflicts(DEFAULT_CR_SHORTCUTS, action.id, combo), []);
        }
    }

    // Legacy localStorage migration: old saved `backToBoard: ['Escape', 'b']` without `copyBranchName`
    // strips `b` from `backToBoard` cleanly so `copyBranchName` gets conflict-free `b`
    const legacyStore = memoryStorage();
    legacyStore.setItem('cr-dashboard-shortcuts-v1', JSON.stringify({ backToBoard: ['Escape', 'b'] }));
    const migrated = loadShortcuts(legacyStore);
    assert.deepEqual(migrated.copyBranchName, ['b']);
    assert.deepEqual(migrated.backToBoard, ['Escape']);

    assert.equal(normalizeKeyCombo('ctrl+D'), 'Ctrl+d');
    assert.equal(normalizeKeyCombo('shift+N'), 'Shift+n');
    assert.equal(normalizeKeyCombo('Shift+?'), '?');
    assert.equal(normalizeKeyCombo('Control'), '');
    assert.equal(formatKeyCombo('ArrowDown'), '↓');
    assert.equal(formatKeyCombo('Escape'), 'Esc');

    assert.equal(eventToKeyCombo({ key: 'Shift', shiftKey: true }), null);
    assert.equal(eventToKeyCombo({ key: 'd', ctrlKey: true }), 'Ctrl+d');
    assert.equal(eventToKeyCombo({ key: ']', shiftKey: false }), ']');
    assert.equal(eventToKeyCombo({ key: '?', shiftKey: true }), '?');

    const store = memoryStorage();
    const loaded = loadShortcuts(store);
    assert.deepEqual(loaded.nextCommit, [']']);

    const saved = saveShortcuts({ ...loaded, nextCommit: ['Alt+n'] }, store);
    assert.deepEqual(saved.nextCommit, ['Alt+n']);
    assert.deepEqual(loadShortcuts(store).nextCommit, ['Alt+n']);
    assert.equal(matchShortcutAction({ key: 'n', altKey: true }, saved), 'nextCommit');
    assert.equal(matchShortcutAction({ key: ']', altKey: false }, saved), null);

    const conflicts = findShortcutConflicts(saved, 'prevCommit', 'Alt+n');
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].actionId, 'nextCommit');

    const restored = resetShortcuts(store);
    assert.deepEqual(restored.nextCommit, [']']);

    // Smooth rAF scroll step math: respects direction, clamps huge dt spikes, ramps up over hold duration
    const stepEarly = computeSmoothScrollStep(0, 16, 1);
    const stepRamped = computeSmoothScrollStep(300, 16, 1);
    assert.ok(stepEarly > 0 && stepRamped > stepEarly);
    assert.equal(computeSmoothScrollStep(100, 16, -1), -computeSmoothScrollStep(100, 16, 1));
    assert.equal(computeSmoothScrollStep(100, 500, 1), computeSmoothScrollStep(100, 50, 1));
    assert.equal(computeSmoothScrollStep(100, 16, 0), 0);
});

test('isOwnDiscussionNote and collectMyDiscussions filter reviewer notes by identity and session IDs', () => {
    const me = { id: 2, name: 'John Roe', username: 'jroe' };
    const sessionIds = new Set(['999']);

    assert.equal(isOwnDiscussionNote({ id: '101', author: { id: 2, username: 'jroe' } }, me, sessionIds), true);
    assert.equal(isOwnDiscussionNote({ id: '102', author: { id: 99, username: 'JROE' } }, me, sessionIds), true);
    assert.equal(isOwnDiscussionNote({ id: '103', author: { id: 1, username: 'jdoe' } }, me, sessionIds), false);
    assert.equal(isOwnDiscussionNote({ id: '999', author: { id: 0, username: '' } }, null, sessionIds), true);

    const discussions = [
        {
            id: 'd1',
            file_path: 'src/Foo.php',
            new_line: 42,
            resolved: false,
            notes: [
                { id: '101', body: 'My inline note', author: { id: 2, username: 'jroe' } },
                { id: '102', body: 'Author reply', author: { id: 1, username: 'jdoe' } },
            ],
        },
        {
            id: 'd2',
            file_path: null,
            new_line: null,
            resolved: true,
            notes: [
                { id: '999', body: 'General summary note', author: { id: 0, username: '' } },
            ],
        },
    ];

    const mine = collectMyDiscussions(discussions, me, sessionIds, 'https://gitlab.example.test/g/a/-/merge_requests/10');
    assert.equal(mine.length, 2);
    assert.equal(mine[0].locationLabel, 'src/Foo.php:42');
    assert.equal(mine[0].resolvable, true);
    assert.equal(mine[0].resolved, false);
    assert.equal(mine[0].webUrl, 'https://gitlab.example.test/g/a/-/merge_requests/10#note_101');
    assert.equal(mine[1].locationLabel, 'General comment');
    assert.equal(mine[1].resolvable, true);
    assert.equal(mine[1].resolved, true);
    assert.equal(mine[1].webUrl, 'https://gitlab.example.test/g/a/-/merge_requests/10#note_999');
});

test('stacked MR helpers detect non-default targets and format compact and header badges cleanly', () => {
    assert.equal(isNonDefaultTargetMr({ target_branch: 'master' }), false);
    assert.equal(isNonDefaultTargetMr({ target_branch: 'main' }), false);
    assert.equal(isNonDefaultTargetMr({ target_branch: 'feature/parent' }), true);
    assert.equal(isNonDefaultTargetMr({ target_branch: 'develop', project: { default_branch: 'develop' } }), false);
    assert.equal(isNonDefaultTargetMr({ target_branch: 'master', is_non_default_target: true }), true);

    assert.equal(formatTargetBadgeInfo({ target_branch: 'master' }), null);

    const stackedWithMr = {
        target_branch: 'feature/parent',
        is_non_default_target: true,
        target_mr: { id: 9901, iid: 991, title: 'REC-991 - Parent stack foundation', state: 'opened', web_url: 'https://gitlab.example.test/g/a/-/merge_requests/991' },
    };
    const compact = formatTargetBadgeInfo(stackedWithMr, { compact: true });
    assert.equal(compact.label, '↳ !991');
    assert.equal(compact.clickable, true);
    assert.match(compact.tooltip, /Targets !991 \(feature\/parent\)/);

    const header = formatTargetBadgeInfo(stackedWithMr, { compact: false });
    assert.match(header.label, /^↳ Targets !991 · REC-991/);
    assert.equal(header.clickable, true);

    const branchOnly = formatTargetBadgeInfo({ target_branch: 'release/2026', is_non_default_target: true, target_mr: null }, { compact: false });
    assert.equal(branchOnly.label, '↳ Base: release/2026');
    assert.equal(branchOnly.clickable, false);
});

test('formatReturnedPill, scroll anchor compensation, and keyed Kanban reconciliation preserve DOM and scroll state', () => {
    const two = formatReturnedPill({ new_commits_since_review: 2 });
    assert.equal(two.text, '+2');
    assert.equal(two.tooltip, 'Returned after changes · +2 new commits since your review');

    const fallback = formatReturnedPill({ new_commits_since_review: 0 });
    assert.equal(fallback.text, '+1');
    assert.equal(fallback.tooltip, 'Returned after changes · +1 new commit since your review');

    let item202Top = 12;
    const item201 = { dataset: { mrId: '201' }, getBoundingClientRect: () => ({ top: -110, bottom: -10 }) };
    const item202 = { dataset: { mrId: '202' }, getBoundingClientRect: () => ({ top: item202Top, bottom: item202Top + 90 }) };
    const scrollEl = {
        scrollTop: 150,
        scrollLeft: 24,
        getBoundingClientRect: () => ({ top: 0, height: 300 }),
        querySelectorAll: () => [item201, item202],
    };

    const snap = captureScrollAnchor(scrollEl, '.k-card[data-mr-id]');
    assert.equal(snap.scrollTop, 150);
    assert.equal(snap.scrollLeft, 24);
    assert.equal(snap.anchorId, '202');
    assert.equal(snap.anchorOffset, 12);

    // Card above viewport grew by +40px -> item202 shifts down to top=52 -> scrollTop compensates to 190
    item202Top = 52;
    scrollEl.scrollTop = 0;
    restoreScrollAnchor(scrollEl, snap, '.k-card[data-mr-id]');
    assert.equal(scrollEl.scrollTop, 190);
    assert.equal(scrollEl.scrollLeft, 24);

    // Keyed reconciliation keeps unchanged DOM nodes and preserves --refresh-progress on updated nodes
    const makeFakeNode = (id, fetching = false, progress = '') => {
        const props = new Map();
        if (progress) props.set('--refresh-progress', progress);
        return {
            id,
            dataset: {},
            parentNode: null,
            classList: { contains: (c) => fetching && c === 'refresh-fetching' },
            style: {
                getPropertyValue: (k) => props.get(k) || '',
                setProperty: (k, v) => props.set(k, v),
            },
            remove() {
                if (this.parentNode) {
                    const idx = this.parentNode.children.indexOf(this);
                    if (idx >= 0) this.parentNode.children.splice(idx, 1);
                    this.parentNode = null;
                }
            },
        };
    };
    const parent = {
        children: [],
        insertBefore(node, ref) {
            node.remove();
            node.parentNode = this;
            if (!ref) {
                this.children.push(node);
            } else {
                const idx = this.children.indexOf(ref);
                this.children.splice(idx < 0 ? this.children.length : idx, 0, node);
            }
        },
        replaceChild(next, prev) {
            const idx = this.children.indexOf(prev);
            prev.parentNode = null;
            next.parentNode = this;
            this.children[idx] = next;
        },
    };

    const cardA = makeFakeNode('A');
    const cardB = makeFakeNode('B', true, '0.75');
    reconcileKeyedChildren(parent, [
        { key: 'mr:1', sig: 'sig-a-1', create: () => cardA },
        { key: 'mr:2', sig: 'sig-b-1', create: () => cardB },
    ]);
    assert.deepEqual(parent.children, [cardA, cardB]);

    const cardBUpdated = makeFakeNode('B-v2', true, '');
    reconcileKeyedChildren(parent, [
        { key: 'mr:1', sig: 'sig-a-1', create: () => makeFakeNode('A-unused') },
        { key: 'mr:2', sig: 'sig-b-2', create: () => cardBUpdated },
    ]);
    assert.equal(parent.children[0], cardA);
    assert.equal(parent.children[1], cardBUpdated);
    assert.equal(cardBUpdated.style.getPropertyValue('--refresh-progress'), '0.75');
});

test('formatBranchFlowMeta and collectAutoSeenItems handle branch flow and bottom-of-diff trailing auto-seen', () => {
    const defMeta = formatBranchFlowMeta({
        source_branch: 'feat/login',
        target_branch: 'master',
        is_non_default_target: false,
    });
    assert.deepEqual(defMeta, {
        sourceBranch: 'feat/login',
        targetBranch: 'master',
        isNonDefaultTarget: false,
        targetMr: null,
        openTargetMr: null,
        targetLabel: 'master',
        targetClickable: false,
        targetTooltip: 'Target branch: master',
    });

    const stackedOpenMeta = formatBranchFlowMeta({
        source_branch: 'feat/child',
        target_branch: 'feat/parent',
        is_non_default_target: true,
        target_mr: { id: 10, iid: 100, title: 'Parent MR Title', state: 'opened' },
    });
    assert.equal(stackedOpenMeta.sourceBranch, 'feat/child');
    assert.equal(stackedOpenMeta.targetBranch, 'feat/parent');
    assert.equal(stackedOpenMeta.isNonDefaultTarget, true);
    assert.equal(stackedOpenMeta.targetMr.iid, 100);
    assert.equal(stackedOpenMeta.openTargetMr.iid, 100);
    assert.equal(stackedOpenMeta.targetLabel, 'Parent MR Title');
    assert.equal(stackedOpenMeta.targetClickable, true);
    assert.equal(stackedOpenMeta.targetTooltip, '!100 (feat/parent): Parent MR Title — click to open target MR diff');

    const stackedMergedMeta = formatBranchFlowMeta({
        source_branch: 'feat/child',
        target_branch: 'feat/parent',
        is_non_default_target: true,
        target_mr: { id: 10, iid: 100, title: 'Already Merged Parent', state: 'merged' },
    });
    assert.equal(stackedMergedMeta.openTargetMr, null);
    assert.equal(stackedMergedMeta.targetLabel, 'feat/parent');
    assert.equal(stackedMergedMeta.targetClickable, false);

    const stackedNoMrMeta = formatBranchFlowMeta({
        source_branch: 'fix/patch',
        target_branch: 'release/2026',
        is_non_default_target: true,
        target_mr: null,
    });
    assert.equal(stackedNoMrMeta.openTargetMr, null);
    assert.equal(stackedNoMrMeta.targetLabel, 'release/2026');
    assert.equal(stackedNoMrMeta.targetClickable, false);

    // Multi-file scrollable diff: reaching bottom marks trailing hydrated visible files,
    // skips manually unchecked files, and waits if any trailing file is unhydrated!
    const items = [
        { key: 'c1::a.php', path: 'a.php', blobSha: 'b1', top: 0, height: 400, stickyOffset: 50, isHydrated: true },
        { key: 'c1::b.php', path: 'b.php', blobSha: 'b2', top: 420, height: 400, stickyOffset: 50, isHydrated: true },
        { key: 'c1::c.php', path: 'c.php', blobSha: 'b3', top: 840, height: 300, stickyOffset: 50, isHydrated: true },
        { key: 'c1::d.php', path: 'd.php', blobSha: 'b4', top: 1160, height: 240, stickyOffset: 50, isHydrated: true },
    ];
    const allCached = new Set(items.map((it) => it.key));

    // Not at bottom yet -> only a.php (bottom=400 <= 500+58) marked
    const mid = collectAutoSeenItems({
        items,
        scrollTop: 500,
        prevScrollTop: 350,
        clientHeight: 600,
        scrollHeight: 1520,
        seenFiles: {},
        manuallyUnchecked: new Set(),
        cachedKeys: allCached,
    });
    assert.equal(mid.atBottom, false);
    assert.deepEqual(mid.toMark.map((m) => m.path), ['a.php']);

    // Scroll to bottom -> c.php & d.php visible at bottom are marked; manually unchecked d.php skipped!
    const bottom = collectAutoSeenItems({
        items,
        scrollTop: 910,
        prevScrollTop: 800,
        clientHeight: 600,
        scrollHeight: 1520,
        seenFiles: { 'a.php': 'b1', 'b.php': 'b2' },
        manuallyUnchecked: new Set(['d.php']),
        cachedKeys: allCached,
    });
    assert.equal(bottom.atBottom, true);
    assert.deepEqual(bottom.toMark.map((m) => m.path), ['c.php']);

    // Unhydrated trailing skeleton -> does NOT prematurely mark trailing files
    const unhydratedBottom = collectAutoSeenItems({
        items: items.map((it) => (it.path === 'd.php' ? { ...it, isHydrated: false } : it)),
        scrollTop: 910,
        prevScrollTop: 800,
        clientHeight: 600,
        scrollHeight: 1520,
        seenFiles: { 'a.php': 'b1', 'b.php': 'b2' },
        manuallyUnchecked: new Set(),
        cachedKeys: allCached,
    });
    assert.equal(unhydratedBottom.atBottom, true);
    assert.deepEqual(unhydratedBottom.toMark, []);

    // Non-scrollable 1-file MR -> never auto-marks on 0px scroll
    const shortMr = collectAutoSeenItems({
        items: [items[0]],
        scrollTop: 0,
        prevScrollTop: 0,
        clientHeight: 600,
        scrollHeight: 500,
        seenFiles: {},
        manuallyUnchecked: new Set(),
        cachedKeys: allCached,
    });
    assert.equal(shortMr.atBottom, false);
    assert.deepEqual(shortMr.toMark, []);
});

test('collectMyDiscussionThreads preserves full thread replies and classifyDiscussionPlacements never drops outdated or general discussions', () => {
    const reviewer = { id: 2, username: 'jroe' };
    const discussions = [
        {
            id: 'd-inline-old-sha',
            file_path: 'src/App.php',
            new_line: 20,
            old_line: null,
            head_sha: 'old_sha_111',
            resolvable: true,
            resolved: false,
            notes: [
                { id: '101', body: 'Reviewer root', author: { id: 2, username: 'jroe' }, created_at: '2026-11-24T10:00:00Z' },
                { id: '102', body: 'Author reply', author: { id: 1, username: 'jdoe' }, created_at: '2026-11-24T11:00:00Z' },
            ],
        },
        {
            id: 'd-outdated-line',
            file_path: 'src/App.php',
            new_line: 999,
            old_line: null,
            head_sha: 'old_sha_111',
            resolvable: true,
            resolved: false,
            notes: [
                { id: '201', body: 'Outdated line comment', author: { id: 2, username: 'jroe' } },
            ],
        },
        {
            id: 'd-general',
            file_path: null,
            new_line: null,
            old_line: null,
            resolvable: true,
            resolved: false,
            notes: [
                { id: '301', body: 'General MR note', author: { id: 1, username: 'jdoe' } },
                { id: '302', body: 'Reviewer reply on general thread', author: { id: 2, username: 'jroe' } },
            ],
        },
        {
            id: 'd-removed-file',
            file_path: 'src/Removed.php',
            new_line: 12,
            old_line: null,
            resolvable: true,
            resolved: true,
            notes: [
                { id: '401', body: 'Only authored by someone else', author: { id: 1, username: 'jdoe' } },
            ],
        },
    ];

    // collectMyDiscussionThreads includes any thread where reviewer authored root OR reply, preserving ALL notes
    const myThreads = collectMyDiscussionThreads(discussions, reviewer, new Set(), 'https://gitlab.example.test/g/p/-/merge_requests/1');
    assert.deepEqual(myThreads.map((t) => t.discussionId), ['d-inline-old-sha', 'd-outdated-line', 'd-general']);
    assert.equal(myThreads[0].notes.length, 2);
    assert.equal(myThreads[0].notes[0].isOwn, true);
    assert.equal(myThreads[0].notes[1].isOwn, false);
    assert.equal(myThreads[2].notes.length, 2);
    assert.equal(myThreads[2].notes[0].isOwn, false);
    assert.equal(myThreads[2].notes[1].isOwn, true);

    // 3-tier placement: 0 discussions dropped!
    const virtualItems = [
        { key: 'c2::src/App.php', commitSha: 'c2', path: 'src/App.php', oldPath: 'src/App.php' },
    ];
    const fileDiffCache = new Map([
        [
            'c2::src/App.php',
            {
                path: 'src/App.php',
                old_path: 'src/App.php',
                hunks: [
                    {
                        lines: [
                            { type: 'add', old_no: null, new_no: 20, text: 'return true;' },
                        ],
                    },
                ],
            },
        ],
    ]);
    const placed = classifyDiscussionPlacements(discussions, virtualItems, fileDiffCache, 'c2');
    assert.deepEqual((placed.inlineByFileKey.get('c2::src/App.php') || []).map((d) => d.id), ['d-inline-old-sha']);
    assert.deepEqual((placed.outdatedByFileKey.get('c2::src/App.php') || []).map((d) => d.id), ['d-outdated-line']);
    assert.deepEqual(placed.mrLevel.map((d) => d.id), ['d-general', 'd-removed-file']);
    assert.equal(
        (placed.inlineByFileKey.get('c2::src/App.php') || []).length
            + (placed.outdatedByFileKey.get('c2::src/App.php') || []).length
            + placed.mrLevel.length,
        discussions.length,
    );
});

test('normalizeJiraBrowseBaseUrl and buildJiraIssueUrl normalize /browse/<KEY> across all config variants', () => {
    assert.equal(normalizeJiraBrowseBaseUrl('https://example.atlassian.net'), 'https://example.atlassian.net/browse/');
    assert.equal(normalizeJiraBrowseBaseUrl('https://example.atlassian.net/'), 'https://example.atlassian.net/browse/');
    assert.equal(normalizeJiraBrowseBaseUrl('https://example.atlassian.net/browse'), 'https://example.atlassian.net/browse/');
    assert.equal(normalizeJiraBrowseBaseUrl('https://example.atlassian.net/browse/'), 'https://example.atlassian.net/browse/');
    assert.equal(normalizeJiraBrowseBaseUrl('https://example.atlassian.net/BROWSE///'), 'https://example.atlassian.net/BROWSE/');
    assert.equal(normalizeJiraBrowseBaseUrl('https://example.atlassian.net/jira'), 'https://example.atlassian.net/jira/browse/');
    assert.equal(normalizeJiraBrowseBaseUrl('javascript:alert(1)'), '');
    assert.equal(normalizeJiraBrowseBaseUrl(''), '');

    assert.equal(
        buildJiraIssueUrl('https://example.atlassian.net', 'PROJ-123'),
        'https://example.atlassian.net/browse/PROJ-123',
    );
    assert.equal(
        buildJiraIssueUrl('https://example.atlassian.net/browse', 'PROJ-123'),
        'https://example.atlassian.net/browse/PROJ-123',
    );
    assert.equal(
        buildJiraIssueUrl('https://example.atlassian.net/browse/', 'PROJ-123'),
        'https://example.atlassian.net/browse/PROJ-123',
    );
    assert.equal(buildJiraIssueUrl('https://example.atlassian.net', ''), null);
    assert.equal(buildJiraIssueUrl('', 'PROJ-123'), null);
    assert.equal(buildJiraIssueUrl('javascript:alert(1)', 'PROJ-123'), null);
});

test('countUnresolvedDiscussions, formatDiscussionsButton, formatRequestChangesButton, and collectAllDiscussionThreads handle counts and ordering cleanly', () => {
    const sample = [
        { id: 'd1', resolvable: true, resolved: true, file_path: 'src/Old.php', new_line: 10, notes: [{ id: '1', body: 'Already done', author: { id: 9, name: 'Other', username: 'other' } }] },
        { id: 'd2', resolvable: true, resolved: false, file_path: 'src/App.php', new_line: 42, notes: [{ id: '2', body: 'Open review issue', author: { id: 9, name: 'Other', username: 'other' } }, { id: '3', body: 'Author reply', author: { id: 2, name: 'John', username: 'jroe' } }] },
        { id: 'd3', resolvable: false, resolved: false, notes: [{ id: '4', body: 'General note', author: { id: 9, name: 'Other', username: 'other' } }] },
        { id: 'd4', resolvable: true, resolved: false, notes: [] },
        { id: 'd5', resolved: false, notes: [{ id: '5', body: 'Second unresolved', author: { id: 2, name: 'John', username: 'jroe' } }] },
    ];
    assert.equal(countUnresolvedDiscussions([]), 0);
    assert.equal(countUnresolvedDiscussions(null), 0);
    assert.equal(countUnresolvedDiscussions(sample), 2);

    assert.deepEqual(formatRequestChangesButton(), {
        label: 'Request changes',
        title: 'Request changes',
    });

    assert.deepEqual(formatDiscussionsButton(0, 0), {
        count: 0,
        total: 0,
        hasUnresolved: false,
        title: 'No discussions yet — click to view',
    });
    assert.deepEqual(formatDiscussionsButton(0, 3), {
        count: 0,
        total: 3,
        hasUnresolved: false,
        title: '0 unresolved discussions (3 total) — click to view all',
    });
    assert.deepEqual(formatDiscussionsButton(1, 4), {
        count: 1,
        total: 4,
        hasUnresolved: true,
        title: '1 unresolved discussion (4 total) — click to view all',
    });
    assert.deepEqual(formatDiscussionsButton(2, 5), {
        count: 2,
        total: 5,
        hasUnresolved: true,
        title: '2 unresolved discussions (5 total) — click to view all',
    });

    // collectAllDiscussionThreads includes everyone's threads and puts unresolved ahead of resolved
    const allThreads = collectAllDiscussionThreads(sample, { id: 2, username: 'jroe' }, null, 'https://gitlab.example/mr/1');
    assert.deepEqual(allThreads.map((t) => t.discussionId), ['d2', 'd3', 'd5', 'd1']);
    assert.equal(allThreads[0].notes.length, 2);
    assert.equal(allThreads[0].locationLabel, 'src/App.php:42');
    assert.equal(allThreads[3].resolved, true);
});
