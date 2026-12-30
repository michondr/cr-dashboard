import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, '../../public');
const fixturePath = path.join(here, 'fixture-data.json');
const baseFixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

const port = Number(process.env.PORT) || 8790;

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
};

function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
}

// Phase 3 extra MRs (Rejected, Draft for reviewer, and Already-Merged Standup MR)
const PHASE3_EXTRA_MRS = [
    {
        id: 211,
        iid: 211,
        project: { id: 1, path_with_namespace: 'group/app', name: 'App', avatar_url: null },
        title: 'REC-311 - Harden webhook signature verification',
        jira_ticket: 'REC-311',
        description: [
            '## Webhook Hardening',
            '',
            'Adds HMAC timing-safe validation using `hash_equals()` for incoming webhook payloads. See [security RFC](https://docs.example.test/rfc-hmac).',
            '',
            '- [x] Verify `X-Webhook-Signature` header',
            '- [ ] Rotate staging signing secret',
            '',
            '```php',
            'hash_equals($expected, $provided);',
            '```',
            '',
            '<details><summary>Screenshots</summary>',
            '',
            '![Dashboard preview](/uploads/882ca8f19fd7b9d5a396cdfe8c188db7/preview-1440.png)',
            '',
            '</details>',
        ].join('\n'),
        author: { id: 3, name: 'Ann Lee', username: 'alee', avatar_url: null },
        state: 'opened',
        draft: false,
        stale: false,
        created_at: '2026-11-23T10:00:00+00:00',
        merged_at: null,
        closed_at: null,
        web_url: 'https://gitlab.example.test/group/app/-/merge_requests/211',
        age_seconds: 185000,
        time_to_first_approval_seconds: null,
        commit_count: 2,
        commit_diff_urls: [],
        additions: 64,
        deletions: 12,
        pipeline: {
            id: 21101,
            status: 'success',
            indicator: 'check',
            tint: null,
            url: 'https://gitlab.example.test/group/app/-/pipelines/21101',
        },
        pipeline_url: 'https://gitlab.example.test/group/app/-/pipelines/21101',
        approvers: [],
        needs_rebase: false,
        unresolved_discussions: 1,
        approved: false,
        ready: false,
        labels: ['security'],
        head_sha: 'sha211_v1',
        target_branch: 'master',
        source_branch: 'feat/webhook-hmac',
        commits_behind_target: 4,
    },
    {
        id: 212,
        iid: 212,
        project: { id: 1, path_with_namespace: 'group/app', name: 'App', avatar_url: null },
        title: 'REC-312 - Draft spike for async exports',
        jira_ticket: 'REC-312',
        description: '',
        author: { id: 3, name: 'Ann Lee', username: 'alee', avatar_url: null },
        state: 'opened',
        draft: true,
        stale: false,
        created_at: '2026-11-24T11:00:00+00:00',
        merged_at: null,
        closed_at: null,
        web_url: 'https://gitlab.example.test/group/app/-/merge_requests/212',
        age_seconds: 95000,
        time_to_first_approval_seconds: null,
        commit_count: 1,
        commit_diff_urls: [],
        additions: 42,
        deletions: 4,
        pipeline: {
            id: 21201,
            status: 'success',
            indicator: 'check',
            tint: null,
            url: 'https://gitlab.example.test/group/app/-/pipelines/21201',
        },
        pipeline_url: 'https://gitlab.example.test/group/app/-/pipelines/21201',
        approvers: [],
        needs_rebase: false,
        unresolved_discussions: 0,
        approved: false,
        ready: false,
        labels: ['wip'],
        head_sha: 'sha212_v1',
        target_branch: 'master',
        source_branch: 'wip/async-exports',
        commits_behind_target: 0,
    },
    {
        id: 213,
        iid: 213,
        project: { id: 1, path_with_namespace: 'group/app', name: 'App', avatar_url: null },
        title: 'REC-313 - Enable PgBouncer statement pooling',
        jira_ticket: 'REC-313',
        description: 'Already merged MR retained in Approved (Standup) until Clear approved.',
        author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
        state: 'merged',
        draft: false,
        stale: false,
        created_at: '2026-11-22T09:00:00+00:00',
        merged_at: '2026-11-25T09:15:00+00:00',
        closed_at: null,
        web_url: 'https://gitlab.example.test/group/app/-/merge_requests/213',
        age_seconds: 260100,
        time_to_first_approval_seconds: 18000,
        commit_count: 2,
        commit_diff_urls: [],
        additions: 95,
        deletions: 18,
        pipeline: {
            id: 21301,
            status: 'success',
            indicator: 'check',
            tint: null,
            url: 'https://gitlab.example.test/group/app/-/pipelines/21301',
        },
        pipeline_url: 'https://gitlab.example.test/group/app/-/pipelines/21301',
        approvers: [
            { id: 2, name: 'John Roe', username: 'jroe', avatar_url: null, approved_at: '2026-11-25T08:00:00+00:00' },
            { id: 3, name: 'Ann Lee', username: 'alee', avatar_url: null, approved_at: '2026-11-25T08:30:00+00:00' },
        ],
        needs_rebase: false,
        unresolved_discussions: 0,
        approved: true,
        ready: true,
        labels: ['infra'],
        head_sha: 'sha213_final',
        target_branch: 'master',
        source_branch: 'infra/pgbouncer',
        commits_behind_target: 0,
    },
    {
        id: 214,
        iid: 214,
        project: { id: 1, path_with_namespace: 'group/app', name: 'App', avatar_url: null },
        title: 'REC-314 - Migrate cache serializer to igbinary',
        jira_ticket: 'REC-314',
        description: 'Already merged MR not approved by user 2, visible in Merged column without Approved by me pill.',
        author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
        state: 'merged',
        draft: false,
        stale: false,
        created_at: '2026-11-23T08:00:00+00:00',
        merged_at: '2026-11-25T10:30:00+00:00',
        closed_at: null,
        web_url: 'https://gitlab.example.test/group/app/-/merge_requests/214',
        age_seconds: 174600,
        time_to_first_approval_seconds: 9200,
        commit_count: 1,
        commit_diff_urls: [],
        additions: 48,
        deletions: 12,
        pipeline: {
            id: 21401,
            status: 'success',
            indicator: 'check',
            tint: null,
            url: 'https://gitlab.example.test/group/app/-/pipelines/21401',
        },
        pipeline_url: 'https://gitlab.example.test/group/app/-/pipelines/21401',
        approvers: [
            { id: 3, name: 'Ann Lee', username: 'alee', avatar_url: null, approved_at: '2026-11-25T10:00:00+00:00' },
        ],
        needs_rebase: false,
        unresolved_discussions: 0,
        approved: true,
        ready: true,
        labels: ['perf'],
        head_sha: 'sha214_final',
        target_branch: 'master',
        source_branch: 'perf/igbinary-cache',
        commits_behind_target: 0,
    },
];

let fixture = null;
// Per-user Phase 3 review state maps: `${mrId}:${userId}` -> { requested_changes, returned, new_commits }
let reviewSignals = new Map();
// Per-user standup clear state: userId -> { cleared_at, cleared_mr_ids: Set<number> }
let standupClears = new Map();
// Phase 4 interactive fixture state (discussions, checkpoints, coverage overrides, toggl entries)
let mrDiscussions = new Map();
let mrCheckpoints = new Map();
let coverageOverrides = new Map();
let pipelineStatusOverrides = new Map();
let loggedTogglEntries = [];
let reviewActionBehavior = null;
let togglBehavior = null;
let reviewActionCalls = [];

function buildLargeFixtureCommits(mr, fileCount = 45) {
    const id = mr.id;
    const sha1 = `c${id}big100`;
    const sha2 = `c${id}big200`;
    const makeFile = (idx, isTest) => {
        const num = String(idx + 1).padStart(2, '0');
        const path = isTest ? `tests/Unit/Module${num}Test.php` : `src/Module/Service${num}.php`;
        const lines = [];
        for (let ln = 1; ln <= 26; ln++) {
            lines.push({
                type: ln % 3 === 0 ? 'add' : (ln % 7 === 0 ? 'del' : 'ctx'),
                old_no: ln % 3 === 0 ? null : ln,
                new_no: ln % 7 === 0 ? null : ln,
                text: `    // File ${num} line ${ln}: deterministic fixture content for virtualization test`,
            });
        }
        return {
            path,
            old_path: path,
            status: 'modified',
            blob_sha: `blob_${id}_${num}`,
            is_test: isTest,
            additions: 14,
            deletions: 4,
            binary: false,
            hunks: [{
                header: `@@ -1,22 +1,26 @@ final class Module${num}`,
                old_start: 1,
                new_start: 1,
                lines,
            }],
        };
    };

    const c1Count = Math.ceil(fileCount * 0.6);
    const c1Files = [];
    for (let i = 0; i < c1Count; i++) {
        c1Files.push(makeFile(i, i >= c1Count - 4));
    }
    const c2Files = [];
    for (let i = c1Count; i < fileCount; i++) {
        c2Files.push(makeFile(i, i >= fileCount - 4));
    }
    return [
        {
            index: 0,
            sha: sha1,
            short_sha: sha1.slice(0, 7),
            title: 'feat: large refactor across core modules',
            description: 'Splits monolithic handlers into focused services.\n\n- Preserves API payload compatibility\n- Adds deterministic unit coverage per module',
            body: 'Splits monolithic handlers into focused services.\n\n- Preserves API payload compatibility\n- Adds deterministic unit coverage per module',
            author_name: mr.author?.name || 'Author',
            author_email: 'dev@example.test',
            committed_at: '2026-11-24T11:00:00+00:00',
            additions: c1Files.length * 14,
            deletions: c1Files.length * 4,
            files: c1Files,
        },
        {
            index: 1,
            sha: sha2,
            short_sha: sha2.slice(0, 7),
            title: 'feat: secondary batch of module updates & tests',
            description: 'Completes migration of remaining module boundaries and regression specs.',
            body: 'Completes migration of remaining module boundaries and regression specs.',
            author_name: mr.author?.name || 'Author',
            author_email: 'dev@example.test',
            committed_at: '2026-11-24T12:00:00+00:00',
            additions: c2Files.length * 14,
            deletions: c2Files.length * 4,
            files: c2Files,
        },
    ];
}

function stripFileToManifest(f) {
    const estLines = (f.hunks || []).reduce((acc, h) => acc + (h.lines || []).length + 2, 0)
        || Math.max(6, (f.additions || 0) + (f.deletions || 0) + 8);
    return {
        path: f.path,
        old_path: f.old_path ?? null,
        status: f.status || 'modified',
        blob_sha: f.blob_sha || '',
        is_test: Boolean(f.is_test),
        additions: f.additions || 0,
        deletions: f.deletions || 0,
        binary: Boolean(f.binary),
        estimated_lines: estLines,
    };
}

function buildFixtureCommitsForMr(mr) {
    if (mr.__largeFileCount && mr.__largeFileCount > 0) {
        return buildLargeFixtureCommits(mr, mr.__largeFileCount);
    }
    const id = mr.id;
    const sha1 = `c${id}a1100`;
    const sha2 = mr.head_sha || `c${id}b2200`;
    return [
        {
            index: 0,
            sha: sha1,
            short_sha: sha1.slice(0, 7),
            title: `feat(${mr.jira_ticket || `!${mr.iid}`}): implement core service handler`,
            description: 'Introduces bounded retry dispatch with explicit validation.\n\n- Clamps retry count between 1 and 10\n- Rejects out-of-range payloads early',
            body: 'Introduces bounded retry dispatch with explicit validation.\n\n- Clamps retry count between 1 and 10\n- Rejects out-of-range payloads early',
            author_name: mr.author?.name || 'Author',
            author_email: 'dev@example.test',
            committed_at: '2026-11-24T10:15:00+00:00',
            additions: 14,
            deletions: 3,
            files: [
                {
                    path: 'src/Service/ReviewHandler.php',
                    old_path: 'src/Service/ReviewHandler.php',
                    status: 'modified',
                    blob_sha: `blob_${id}_handler_v1`,
                    is_test: false,
                    additions: 9,
                    deletions: 3,
                    binary: false,
                    total_lines: 95,
                    hunks: [
                        {
                            header: '@@ -18,7 +18,13 @@ final class ReviewHandler',
                            old_start: 18,
                            new_start: 18,
                            lines: [
                                { type: 'ctx', old_no: 18, new_no: 18, text: '    public function handle(array $payload): array' },
                                { type: 'ctx', old_no: 19, new_no: 19, text: '    {' },
                                { type: 'del', old_no: 20, new_no: null, text: '        $retries = 1;' },
                                { type: 'del', old_no: 21, new_no: null, text: '        return $this->dispatch($payload, $retries);' },
                                { type: 'add', old_no: null, new_no: 20, text: '        $retries = max(1, (int) ($payload[\'retries\'] ?? 3));' },
                                { type: 'add', old_no: null, new_no: 21, text: '        if ($retries > 10) {' },
                                { type: 'add', old_no: null, new_no: 22, text: '            throw new \\InvalidArgumentException(\'Too many retries\');' },
                                { type: 'add', old_no: null, new_no: 23, text: '        }' },
                                { type: 'add', old_no: null, new_no: 24, text: '        return $this->dispatch($payload, $retries);' },
                                { type: 'ctx', old_no: 22, new_no: 25, text: '    }' },
                            ],
                        },
                        {
                            header: '@@ -38,4 +41,5 @@ final class ReviewHandler',
                            old_start: 38,
                            new_start: 41,
                            lines: [
                                { type: 'ctx', old_no: 38, new_no: 41, text: '    private function logRetry(int $attempt): void' },
                                { type: 'add', old_no: null, new_no: 42, text: '    {' },
                                { type: 'ctx', old_no: 39, new_no: 43, text: '        $this->logger->info("Retry #$attempt");' },
                                { type: 'ctx', old_no: 40, new_no: 44, text: '    }' },
                            ],
                        },
                        {
                            header: '@@ -74,4 +78,5 @@ final class ReviewHandler',
                            old_start: 74,
                            new_start: 78,
                            lines: [
                                { type: 'ctx', old_no: 74, new_no: 78, text: '    private function finalize(): bool' },
                                { type: 'add', old_no: null, new_no: 79, text: '    { // finalize state' },
                                { type: 'ctx', old_no: 75, new_no: 80, text: '        return true;' },
                                { type: 'ctx', old_no: 76, new_no: 81, text: '    }' },
                            ],
                        },
                    ],
                },
                {
                    path: 'tests/Unit/ReviewHandlerTest.php',
                    old_path: 'tests/Unit/ReviewHandlerTest.php',
                    status: 'modified',
                    blob_sha: `blob_${id}_test_v1`,
                    is_test: true,
                    additions: 5,
                    deletions: 0,
                    binary: false,
                    hunks: [
                        {
                            header: '@@ -10,4 +10,9 @@ final class ReviewHandlerTest extends TestCase',
                            old_start: 10,
                            new_start: 10,
                            lines: [
                                { type: 'ctx', old_no: 10, new_no: 10, text: '    public function testRetryBounds(): void' },
                                { type: 'add', old_no: null, new_no: 11, text: '    {' },
                                { type: 'add', old_no: null, new_no: 12, text: '        $res = $this->handler->handle([\'retries\' => 3]);' },
                                { type: 'add', old_no: null, new_no: 13, text: '        self::assertTrue($res[\'ok\']);' },
                                { type: 'add', old_no: null, new_no: 14, text: '    }' },
                            ],
                        },
                    ],
                },
            ],
        },
        {
            index: 1,
            sha: sha2,
            short_sha: sha2.slice(0, 7),
            title: 'fix: handle edge-case timeout & add regression test',
            description: 'Adds TimeoutGuard::clamp() so callers never pass sub-50ms or unbounded waits.\n\nVerified with unit boundary assertions.',
            body: 'Adds TimeoutGuard::clamp() so callers never pass sub-50ms or unbounded waits.\n\nVerified with unit boundary assertions.',
            author_name: mr.author?.name || 'Author',
            author_email: 'dev@example.test',
            committed_at: '2026-11-24T12:40:00+00:00',
            additions: 8,
            deletions: 1,
            files: [
                {
                    path: 'src/Service/TimeoutGuard.php',
                    old_path: null,
                    status: 'added',
                    blob_sha: `blob_${id}_guard_v2`,
                    is_test: false,
                    additions: 5,
                    deletions: 0,
                    binary: false,
                    hunks: [
                        {
                            header: '@@ -0,0 +1,5 @@',
                            old_start: 0,
                            new_start: 1,
                            lines: [
                                { type: 'add', old_no: null, new_no: 1, text: '<?php' },
                                { type: 'add', old_no: null, new_no: 2, text: 'final class TimeoutGuard {' },
                                { type: 'add', old_no: null, new_no: 3, text: '    public static function clamp(int $ms): int { return max(50, min(30000, $ms)); }' },
                                { type: 'add', old_no: null, new_no: 4, text: '}' },
                            ],
                        },
                    ],
                },
                {
                    path: 'tests/Unit/TimeoutGuardTest.php',
                    old_path: null,
                    status: 'added',
                    blob_sha: `blob_${id}_guardtest_v2`,
                    is_test: true,
                    additions: 3,
                    deletions: 0,
                    binary: false,
                    hunks: [
                        {
                            header: '@@ -0,0 +1,3 @@',
                            old_start: 0,
                            new_start: 1,
                            lines: [
                                { type: 'add', old_no: null, new_no: 1, text: '// Verify timeout bounds' },
                                { type: 'add', old_no: null, new_no: 2, text: 'self::assertSame(50, TimeoutGuard::clamp(1));' },
                                { type: 'add', old_no: null, new_no: 3, text: 'self::assertSame(30000, TimeoutGuard::clamp(999999));' },
                            ],
                        },
                    ],
                },
            ],
        },
    ];
}

function resetPhase4State() {
    mrDiscussions = new Map();
    mrCheckpoints = new Map();
    coverageOverrides = new Map();
    pipelineStatusOverrides = new Map();
    loggedTogglEntries = [];
    reviewActionBehavior = null;
    togglBehavior = null;
    reviewActionCalls = [];

    const johnAvatar = 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" rx="12" fill="%233574f0"/><text x="12" y="16" text-anchor="middle" fill="%23fff" font-size="11" font-family="sans-serif">JR</text></svg>';

    // Pre-seed one realistic inline discussion on MR 201 and 204, plus a rich returned-MR discussion set on MR 207
    for (const mrId of [201, 204, 207]) {
        const mrObj = (fixture.mrs || []).find((m) => Number(m.id) === mrId);
        const mrBase = String((mrObj && mrObj.web_url) || `https://gitlab.example.test/group/app/-/merge_requests/${mrId}`).replace(/\/+$/, '');
        const noteId = mrId * 100 + 1;
        if (mrId === 207) {
            mrDiscussions.set(mrId, [
                {
                    id: 'disc_207_1',
                    file_path: 'src/Service/ReviewHandler.php',
                    old_path: 'src/Service/ReviewHandler.php',
                    old_line: null,
                    new_line: 21,
                    line_no: 21,
                    head_sha: 'deadbeef0000',
                    base_sha: 'base0000',
                    start_sha: 'base0000',
                    resolvable: true,
                    resolved: false,
                    notes: [
                        {
                            id: String(noteId),
                            web_url: `${mrBase}#note_${noteId}`,
                            body: 'Should max retries be configurable via `RuntimeConfig` instead of hardcoded `10`?',
                            created_at: '2026-11-24T13:10:00+00:00',
                            author: { id: 2, name: 'John Roe', username: 'jroe', avatar_url: johnAvatar },
                        },
                        {
                            id: String(noteId + 1),
                            web_url: `${mrBase}#note_${noteId + 1}`,
                            body: 'Good catch — extracted to `RuntimeConfig::maxRetries()` in the latest commit:\n```php\n$limit = RuntimeConfig::maxRetries();\n```',
                            created_at: '2026-11-24T14:05:00+00:00',
                            author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
                        },
                    ],
                },
                {
                    id: 'disc_207_outdated_file',
                    file_path: 'src/Service/ReviewHandler.php',
                    old_path: 'src/Service/ReviewHandler.php',
                    old_line: null,
                    new_line: 999,
                    line_no: 999,
                    head_sha: 'deadbeef0000',
                    base_sha: 'base0000',
                    start_sha: 'base0000',
                    resolvable: true,
                    resolved: false,
                    notes: [
                        {
                            id: String(noteId + 10),
                            web_url: `${mrBase}#note_${noteId + 10}`,
                            body: 'Old line 999 guard looked unreachable before the rebase.',
                            created_at: '2026-11-24T13:15:00+00:00',
                            author: { id: 2, name: 'John Roe', username: 'jroe', avatar_url: johnAvatar },
                        },
                        {
                            id: String(noteId + 11),
                            web_url: `${mrBase}#note_${noteId + 11}`,
                            body: 'Removed that dead branch during the rework.',
                            created_at: '2026-11-24T14:08:00+00:00',
                            author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
                        },
                    ],
                },
                {
                    id: 'disc_207_general',
                    file_path: null,
                    old_path: null,
                    old_line: null,
                    new_line: null,
                    line_no: null,
                    head_sha: null,
                    base_sha: null,
                    start_sha: null,
                    resolvable: true,
                    resolved: false,
                    notes: [
                        {
                            id: String(noteId + 20),
                            web_url: `${mrBase}#note_${noteId + 20}`,
                            body: 'General MR question: did we verify migration rollback on staging?',
                            created_at: '2026-11-24T13:20:00+00:00',
                            author: { id: 2, name: 'John Roe', username: 'jroe', avatar_url: johnAvatar },
                        },
                        {
                            id: String(noteId + 21),
                            web_url: `${mrBase}#note_${noteId + 21}`,
                            body: 'Yes, ran migrate down + up cleanly on staging.',
                            created_at: '2026-11-24T14:12:00+00:00',
                            author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
                        },
                    ],
                },
                {
                    id: 'disc_207_removed_file',
                    file_path: 'src/Service/DeletedAfterRework.php',
                    old_path: 'src/Service/DeletedAfterRework.php',
                    old_line: null,
                    new_line: 14,
                    line_no: 14,
                    head_sha: 'deadbeef0000',
                    base_sha: 'base0000',
                    start_sha: 'base0000',
                    resolvable: true,
                    resolved: true,
                    notes: [
                        {
                            id: String(noteId + 30),
                            web_url: `${mrBase}#note_${noteId + 30}`,
                            body: 'Please drop this temporary adapter file before merge.',
                            created_at: '2026-11-24T13:25:00+00:00',
                            author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
                        },
                        {
                            id: String(noteId + 31),
                            web_url: `${mrBase}#note_${noteId + 31}`,
                            body: 'Confirmed deleted in the latest push!',
                            created_at: '2026-11-24T14:18:00+00:00',
                            author: { id: 2, name: 'John Roe', username: 'jroe', avatar_url: johnAvatar },
                        },
                    ],
                },
            ]);
            continue;
        }
        mrDiscussions.set(mrId, [
            {
                id: `disc_${mrId}_1`,
                file_path: 'src/Service/ReviewHandler.php',
                old_path: 'src/Service/ReviewHandler.php',
                old_line: null,
                new_line: 21,
                line_no: 21,
                head_sha: `c${mrId}a1100`,
                base_sha: 'base0000',
                start_sha: 'base0000',
                resolvable: true,
                resolved: false,
                notes: [
                    {
                        id: String(noteId),
                        web_url: `${mrBase}#note_${noteId}`,
                        body: 'Should max retries be configurable via RuntimeConfig instead of hardcoded 10?',
                        created_at: '2026-11-24T13:10:00+00:00',
                        author: { id: 2, name: 'John Roe', username: 'jroe', avatar_url: johnAvatar },
                    },
                ],
            },
        ]);
    }
}

function resetPhase3State() {
    fixture = clone(baseFixture);
    // Keep open + merged MRs in allMrs, with head_sha & commits_behind_target filled
    const behindDefaults = {
        201: 0,
        202: 2,
        203: 0,
        204: 3,
        205: null,
        206: 1,
        207: 8,
        208: 0,
        209: 5,
    };
    for (const mr of fixture.mrs) {
        if (!mr.head_sha) {
            mr.head_sha = `sha${mr.id}_v1`;
        }
        if (!mr.target_branch) {
            mr.target_branch = 'master';
        }
        if (!mr.source_branch) {
            mr.source_branch = `feat/mr-${mr.id}`;
        }
        if (mr.commits_behind_target === undefined) {
            mr.commits_behind_target = Object.prototype.hasOwnProperty.call(behindDefaults, mr.id)
                ? behindDefaults[mr.id]
                : 0;
        }
    }
    for (const extra of PHASE3_EXTRA_MRS) {
        fixture.mrs.push(clone(extra));
    }

    reviewSignals = new Map();
    reviewSignals.set('207:2', { requestedChanges: true, returned: true, newCommits: 2 });
    reviewSignals.set('211:2', { requestedChanges: true, returned: false, newCommits: 0 });
    reviewSignals.set('207:1', { requestedChanges: true, returned: true, newCommits: 1 });
    reviewSignals.set('208:1', { requestedChanges: true, returned: false, newCommits: 0 });

    standupClears = new Map();
    resetPhase4State();
}

resetPhase3State();

let settingsState = {
    configured: true,
    setup_completed: true,
    gitlab_url: 'https://gitlab.example.test',
    gitlab_group: 'group',
    gitlab_projects: '',
    gitlab_rps: 8,
    required_approvals: 2,
    jira_url: 'https://jira.example.test/browse/',
    app_url: '',
    slack_channel: '',
    has_sync_token: true,
    sync_token_preview: '••••test',
    token_source: 'env',
    has_slack_token: false,
    slack_token_preview: '',
};

let schedulesState = [
    {
        job_key: 'nightly_sync',
        title: 'Nightly Open-MR Sync & Retention',
        command: 'app:sync --refresh-open --notify-slack',
        cron_expression: '0 3 * * *',
        enabled: true,
        description: 'At 03:00, every day (UTC)',
        last_run_at: null,
        last_status: null,
        last_error: null,
        error_dismissed_at: null,
        has_active_error: false,
        next_run_at: '2026-12-23T03:00:00+00:00',
        updated_at: null,
    },
    {
        job_key: 'rank_users',
        title: 'Daily User Ranking',
        command: 'app:rank-users',
        cron_expression: '33 4 * * *',
        enabled: true,
        description: 'At 04:33, every day (UTC)',
        last_run_at: null,
        last_status: null,
        last_error: null,
        error_dismissed_at: null,
        has_active_error: false,
        next_run_at: '2026-12-23T04:33:00+00:00',
        updated_at: null,
    },
];

let colRequests = [];
let nextColReqId = 1;

let healthState = {
    configured: true,
    reachable: true,
    vpn_down: false,
    auth_error: false,
    status_code: 200,
    category: 'ok',
    error: null,
    gitlab_url: 'https://gitlab.example.test',
    checked_at: new Date().toISOString(),
    checked_at_epoch: Math.floor(Date.now() / 1000),
    cached: false,
};

function classifyMrForUser(mr, userId, includeStale = false) {
    if (!userId) {
        return {
            bucket: null,
            returned_after_changes: false,
            new_commits_since_review: 0,
            reviewer_requested_changes: false,
            user_unresolved_discussions: 0,
        };
    }

    const uid = Number(userId);
    const approval = Number(mr.author.id) === uid
        ? null
        : (mr.approvers || []).find((a) => Number(a.id) === uid);
    const approvedByMe = Boolean(approval);
    const sig = reviewSignals.get(`${mr.id}:${uid}`);
    const reviewedByMe = approvedByMe || Boolean(sig && sig.requestedChanges);

    if (mr.state === 'merged') {
        const clear = standupClears.get(uid);
        const mergedMs = mr.merged_at ? Date.parse(mr.merged_at) : 0;
        const clearedMergedMs = clear && clear.merged_cleared_at ? Date.parse(clear.merged_cleared_at) : null;
        const isCleared = Boolean(
            clear
            && clearedMergedMs !== null
            && (mergedMs <= clearedMergedMs || (clear.merged_cleared_mr_ids && clear.merged_cleared_mr_ids.has(mr.id))),
        );
        return {
            bucket: isCleared ? 'merged_cleared' : 'merged',
            returned_after_changes: false,
            new_commits_since_review: 0,
            reviewer_requested_changes: Boolean(sig && sig.requestedChanges),
            user_unresolved_discussions: 0,
            approved_by_me: approvedByMe,
            reviewed_by_me: reviewedByMe,
        };
    }

    if (Number(mr.author.id) === uid) {
        return {
            bucket: mr.state === 'opened' ? 'authored' : null,
            returned_after_changes: false,
            new_commits_since_review: 0,
            reviewer_requested_changes: false,
            user_unresolved_discussions: 0,
            approved_by_me: false,
            reviewed_by_me: false,
        };
    }

    if (mr.state !== 'opened') {
        return {
            bucket: null,
            returned_after_changes: false,
            new_commits_since_review: 0,
            reviewer_requested_changes: false,
            user_unresolved_discussions: 0,
            approved_by_me: approvedByMe,
            reviewed_by_me: reviewedByMe,
        };
    }

    // Rule 1: Approval takes strict precedence for open MRs
    if (approval) {
        const clear = standupClears.get(uid);
        const approvedMs = approval.approved_at ? Date.parse(approval.approved_at) : 0;
        const clearedMs = clear && clear.cleared_at ? Date.parse(clear.cleared_at) : null;
        const isCleared = Boolean(
            clear
            && clearedMs !== null
            && approvedMs <= clearedMs
            && clear.cleared_mr_ids.has(mr.id),
        );
        return {
            bucket: isCleared ? 'approved_cleared' : 'approved',
            returned_after_changes: false,
            new_commits_since_review: 0,
            reviewer_requested_changes: false,
            user_unresolved_discussions: 0,
            approved_by_me: true,
            reviewed_by_me: true,
        };
    }

    if (sig && sig.requestedChanges) {
        if (sig.returned) {
            if (mr.stale && !includeStale) {
                return {
                    bucket: null,
                    returned_after_changes: false,
                    new_commits_since_review: 0,
                    reviewer_requested_changes: true,
                    user_unresolved_discussions: mr.unresolved_discussions || 0,
                };
            }
            return {
                bucket: 'needs_review',
                returned_after_changes: true,
                new_commits_since_review: sig.newCommits || 1,
                reviewer_requested_changes: true,
                user_unresolved_discussions: mr.unresolved_discussions || 0,
            };
        }
        return {
            bucket: 'rejected',
            returned_after_changes: false,
            new_commits_since_review: 0,
            reviewer_requested_changes: true,
            user_unresolved_discussions: mr.unresolved_discussions || 0,
        };
    }

    if (mr.stale && !includeStale) {
        return {
            bucket: null,
            returned_after_changes: false,
            new_commits_since_review: 0,
            reviewer_requested_changes: false,
            user_unresolved_discussions: 0,
        };
    }

    return {
        bucket: 'needs_review',
        returned_after_changes: false,
        new_commits_since_review: 0,
        reviewer_requested_changes: false,
        user_unresolved_discussions: 0,
    };
}

function resolveFixtureTargetMeta(mr) {
    const targetBranch = typeof mr.target_branch === 'string' && mr.target_branch.trim() !== ''
        ? mr.target_branch.trim()
        : 'master';
    const sourceBranch = typeof mr.source_branch === 'string' && mr.source_branch.trim() !== ''
        ? mr.source_branch.trim()
        : null;
    const defaultBranch = mr.project && typeof mr.project.default_branch === 'string' && mr.project.default_branch.trim() !== ''
        ? mr.project.default_branch.trim()
        : null;
    const isNonDefaultTarget = defaultBranch
        ? targetBranch !== defaultBranch
        : (targetBranch !== 'master' && targetBranch !== 'main');

    let targetMr = null;
    if (isNonDefaultTarget) {
        const projId = Number(mr.project?.id || 0);
        const candidates = (fixture.mrs || []).filter(
            (c) => Number(c.id) !== Number(mr.id)
                && Number(c.project?.id || 0) === projId
                && typeof c.source_branch === 'string'
                && c.source_branch.trim() === targetBranch,
        );
        const chosen = candidates.find((c) => c.state === 'opened')
            || candidates.find((c) => c.state === 'merged')
            || null;
        if (chosen) {
            targetMr = {
                id: chosen.id,
                iid: chosen.iid,
                title: chosen.title,
                state: chosen.state,
                web_url: chosen.web_url,
            };
        }
    }

    return {
        target_branch: targetBranch,
        source_branch: sourceBranch,
        is_non_default_target: isNonDefaultTarget,
        target_mr: targetMr,
    };
}

function enrichMr(mr, userId, includeStale = false) {
    const cls = classifyMrForUser(mr, userId, includeStale);
    const targetMeta = resolveFixtureTargetMeta(mr);
    return {
        ...mr,
        ...targetMeta,
        head_sha: mr.head_sha || `sha${mr.id}_v1`,
        kanban_bucket: cls.bucket,
        returned_after_changes: cls.returned_after_changes,
        new_commits_since_review: cls.new_commits_since_review,
        reviewer_requested_changes: cls.reviewer_requested_changes,
        user_unresolved_discussions: cls.user_unresolved_discussions,
        approved_by_me: Boolean(cls.approved_by_me),
        reviewed_by_me: Boolean(cls.reviewed_by_me),
    };
}

function parseExcludedUserIds(rawParam) {
    const excluded = new Set();
    if (!rawParam) return excluded;
    const tokens = String(rawParam).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (tokens.length === 0) return excluded;
    const tokenSet = new Set(tokens);
    for (const t of tokens) {
        if (/^\d+$/.test(t)) excluded.add(Number(t));
    }
    for (const u of fixture.users) {
        if (tokenSet.has(String(u.id)) || tokenSet.has(String(u.username || '').toLowerCase())) {
            excluded.add(Number(u.id));
        }
    }
    return excluded;
}

function buildKanbanForUser(userId, excludedIds = new Set(), includeStale = false) {
    const uid = Number(userId);
    const rejected = [];
    const needsReturned = [];
    const needsUntouched = [];
    const approvedStandup = [];
    const merged = [];
    const authored = [];
    let staleNeedsReviewCount = 0;

    for (const rawMr of fixture.mrs) {
        if (excludedIds.has(Number(rawMr.author.id))) continue;
        const mr = enrichMr(rawMr, uid, includeStale);
        if (mr.kanban_bucket === 'rejected') {
            rejected.push(mr);
        } else if (mr.kanban_bucket === 'needs_review') {
            if (mr.stale) staleNeedsReviewCount++;
            if (mr.returned_after_changes) {
                needsReturned.push(mr);
            } else {
                needsUntouched.push(mr);
            }
        } else if (mr.kanban_bucket === 'approved') {
            approvedStandup.push(mr);
        } else if (mr.kanban_bucket === 'merged') {
            merged.push(mr);
        } else if (mr.kanban_bucket === 'authored') {
            authored.push(mr);
        } else if (mr.stale && !includeStale) {
            const withStale = classifyMrForUser(rawMr, uid, true);
            if (withStale.bucket === 'needs_review') {
                staleNeedsReviewCount++;
            }
        }
    }

    merged.sort((a, b) => String(b.merged_at || b.created_at || '').localeCompare(String(a.merged_at || a.created_at || '')));

    const clear = standupClears.get(uid);
    return {
        user_id: uid,
        rejected,
        needs_review: [...needsReturned, ...needsUntouched],
        approved_standup: approvedStandup,
        merged,
        authored,
        standup_cleared_at: clear ? (clear.cleared_at || null) : null,
        merged_cleared_at: clear ? (clear.merged_cleared_at || null) : null,
        stale_needs_review_count: staleNeedsReviewCount,
    };
}

function buildLeaderboard(mode, excludedIds = new Set()) {
    const m = mode === 'median' ? 'median' : 'mean';
    const users = fixture.users.filter((u) => !excludedIds.has(Number(u.id)));
    const byId = new Map(users.map((u) => [u.id, { id: u.id, name: u.name, username: u.username, avatar_url: u.avatar_url }]));

    const makeCard = (meta, pairs) => {
        const visiblePairs = pairs.filter(([uid]) => !excludedIds.has(Number(uid)));
        const sorted = [...visiblePairs].sort((a, b) => (meta.direction === 'lower' ? a[1] - b[1] : b[1] - a[1]));
        const entries = sorted.map(([uid, value], idx) => ({
            rank: idx + 1,
            user: byId.get(uid),
            value,
        }));
        return { ...meta, entries };
    };

    const directional = [
        makeCard(
            { key: 'coverage', title: 'Coverage %', unit: 'percent', category: 'directional', direction: 'higher', direction_label: 'Higher ↑', supports_mean_median: false },
            [[2, 83.3], [1, 66.7], [3, 50.0]],
        ),
        makeCard(
            { key: 'time_to_review', title: 'Time to review', unit: 'seconds', category: 'directional', direction: 'lower', direction_label: 'Lower ↓', supports_mean_median: true },
            m === 'median' ? [[1, 3600], [2, 5400], [3, 9600]] : [[2, 7200], [1, 14400], [3, 18000]],
        ),
        makeCard(
            { key: 'stale_count', title: 'Stale MRs', unit: 'count', category: 'directional', direction: 'lower', direction_label: 'Lower ↓', supports_mean_median: false },
            [[1, 0], [3, 0], [2, 1]],
        ),
        makeCard(
            { key: 'time_to_first_approve', title: 'Time to first approve', unit: 'seconds', category: 'directional', direction: 'lower', direction_label: 'Lower ↓', supports_mean_median: true },
            m === 'median' ? [[2, 7200], [1, 10800], [3, 14400]] : [[2, 12600], [1, 21600], [3, 25200]],
        ),
        makeCard(
            { key: 'time_to_merge', title: 'Time to merge', unit: 'seconds', category: 'directional', direction: 'lower', direction_label: 'Lower ↓', supports_mean_median: true },
            m === 'median' ? [[3, 43200], [1, 64800], [2, 86400]] : [[1, 72000], [3, 86400], [2, 115200]],
        ),
        makeCard(
            { key: 'first_response_time', title: 'First response time', unit: 'seconds', category: 'directional', direction: 'lower', direction_label: 'Lower ↓', supports_mean_median: true },
            m === 'median' ? [[1, 2400], [2, 4200], [3, 6000]] : [[2, 5400], [1, 9000], [3, 10800]],
        ),
        makeCard(
            { key: 'merged_count', title: 'Merged MR count', unit: 'count', category: 'directional', direction: 'higher', direction_label: 'Higher ↑', supports_mean_median: false },
            [[2, 7], [1, 5], [3, 3]],
        ),
    ];

    const neutral = [
        makeCard(
            { key: 'approvals_given', title: 'Approvals given', unit: 'count', category: 'neutral', direction: 'neutral', direction_label: 'Neutral', supports_mean_median: false },
            [[2, 14], [1, 11], [3, 8]],
        ),
        makeCard(
            { key: 'discussions_started', title: 'Discussions started', unit: 'count', category: 'neutral', direction: 'neutral', direction_label: 'Neutral', supports_mean_median: false },
            [[1, 19], [2, 15], [3, 9]],
        ),
        makeCard(
            { key: 'mr_size', title: 'MR size', unit: 'lines', category: 'neutral', direction: 'neutral', direction_label: 'Neutral', supports_mean_median: true },
            m === 'median' ? [[2, 180], [1, 140], [3, 95]] : [[2, 340], [1, 210], [3, 125]],
        ),
    ];

    return {
        window_days: 30,
        mode: m,
        generated_at: new Date().toISOString(),
        directional,
        neutral,
    };
}

function readBody(req, callback) {
    let body = '';
    req.on('data', (chunk) => {
        body += chunk;
    });
    req.on('end', () => callback(body));
}

const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');

    const parseIncludeStale = (val) => ['1', 'true', 'yes'].includes(String(val || '').trim().toLowerCase());

    const myViewMrs = (mrs, user, includeStale = false) => mrs.filter(
        (mr) => mr.state === 'opened'
            && (String(mr.author.id) === user
                || (!(mr.approvers || []).some((a) => String(a.id) === user)
                    && (includeStale || mr.stale !== true))),
    );

    if (url.pathname === '/api/data') {
        const user = url.searchParams.get('user');
        const includeStale = parseIncludeStale(url.searchParams.get('include_stale'));
        const excludedIds = parseExcludedUserIds(url.searchParams.get('exclude_users'));
        const visibleUsers = fixture.users.filter((u) => !excludedIds.has(Number(u.id)));
        const visibleMrs = fixture.mrs.filter((m) => !excludedIds.has(Number(m.author.id)));
        const openMrs = user ? myViewMrs(visibleMrs, user, includeStale) : visibleMrs.filter((m) => m.state === 'opened');
        const filteredMetrics = {};
        for (const [k, metric] of Object.entries(fixture.metrics || {})) {
            const persons = {};
            for (const [uidKey, series] of Object.entries(metric.persons || {})) {
                if (!excludedIds.has(Number(uidKey))) {
                    persons[uidKey] = series;
                }
            }
            filteredMetrics[k] = { ...metric, persons };
        }
        const payload = {
            ...fixture,
            meta: {
                ...(fixture.meta || {}),
                jira_url: settingsState.jira_url,
            },
            users: visibleUsers,
            all_users: fixture.users,
            mrs: openMrs.map((m) => enrichMr(m, user, includeStale)),
            kanban: user ? buildKanbanForUser(user, excludedIds, includeStale) : null,
            metrics: filteredMetrics,
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
        return;
    }

    if (url.pathname === '/api/users' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ users: fixture.users }));
        return;
    }

    if (url.pathname === '/api/kanban' && req.method === 'GET') {
        const user = url.searchParams.get('user');
        const includeStale = parseIncludeStale(url.searchParams.get('include_stale'));
        const excludedIds = parseExcludedUserIds(url.searchParams.get('exclude_users'));
        if (!user || !/^\d+$/.test(user)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Numeric user parameter required.' }));
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(buildKanbanForUser(user, excludedIds, includeStale)));
        return;
    }

    if (url.pathname === '/api/leaderboard' && req.method === 'GET') {
        const mode = url.searchParams.get('mode') === 'median' ? 'median' : 'mean';
        const excludedIds = parseExcludedUserIds(url.searchParams.get('exclude_users'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(buildLeaderboard(mode, excludedIds)));
        return;
    }

    if (url.pathname === '/api/standup/clear' && req.method === 'POST') {
        readBody(req, (raw) => {
            const input = JSON.parse(raw || '{}');
            const uid = Number(input.user_id || url.searchParams.get('user') || 0);
            const excludedIds = parseExcludedUserIds(url.searchParams.get('exclude_users'));
            if (!uid) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'user_id required.' }));
                return;
            }
            const before = buildKanbanForUser(uid, excludedIds);
            const prev = standupClears.get(uid) || {
                cleared_at: null,
                cleared_mr_ids: new Set(),
                merged_cleared_at: null,
                merged_cleared_mr_ids: new Set(),
            };
            const nowIso = new Date().toISOString();
            if (input.column === 'merged') {
                const mergedClearedIds = new Set(prev.merged_cleared_mr_ids || []);
                for (const mr of before.merged) {
                    mergedClearedIds.add(mr.id);
                }
                standupClears.set(uid, {
                    ...prev,
                    merged_cleared_at: nowIso,
                    merged_cleared_mr_ids: mergedClearedIds,
                });
                const after = buildKanbanForUser(uid, excludedIds);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    ok: true,
                    user_id: uid,
                    cleared_count: before.merged.length,
                    merged_cleared_at: nowIso,
                    kanban: after,
                }));
                return;
            }
            const clearedIds = new Set(prev.cleared_mr_ids || []);
            for (const mr of before.approved_standup) {
                clearedIds.add(mr.id);
            }
            standupClears.set(uid, {
                ...prev,
                cleared_at: nowIso,
                cleared_mr_ids: clearedIds,
            });
            const after = buildKanbanForUser(uid, excludedIds);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                ok: true,
                user_id: uid,
                cleared_count: before.approved_standup.length,
                cleared_at: nowIso,
                kanban: after,
            }));
        });
        return;
    }

    if ((url.pathname === '/api/standup/clear-merged' || url.pathname === '/api/kanban/clear-merged') && req.method === 'POST') {
        readBody(req, (raw) => {
            const input = JSON.parse(raw || '{}');
            const uid = Number(input.user_id || url.searchParams.get('user') || 0);
            const excludedIds = parseExcludedUserIds(url.searchParams.get('exclude_users'));
            if (!uid) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'user_id required.' }));
                return;
            }
            const before = buildKanbanForUser(uid, excludedIds);
            const prev = standupClears.get(uid) || {
                cleared_at: null,
                cleared_mr_ids: new Set(),
                merged_cleared_at: null,
                merged_cleared_mr_ids: new Set(),
            };
            const mergedClearedIds = new Set(prev.merged_cleared_mr_ids || []);
            for (const mr of before.merged) {
                mergedClearedIds.add(mr.id);
            }
            const mergedClearedAt = new Date().toISOString();
            standupClears.set(uid, {
                ...prev,
                merged_cleared_at: mergedClearedAt,
                merged_cleared_mr_ids: mergedClearedIds,
            });
            const after = buildKanbanForUser(uid, excludedIds);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                ok: true,
                user_id: uid,
                cleared_count: before.merged.length,
                merged_cleared_at: mergedClearedAt,
                kanban: after,
            }));
        });
        return;
    }

    const reviewActionMatch = url.pathname.match(/^\/api\/mrs\/(\d+)\/(approve|request-changes)$/);
    if (reviewActionMatch && req.method === 'POST') {
        const mrId = Number(reviewActionMatch[1]);
        const action = reviewActionMatch[2];
        const pat = String(req.headers['x-gitlab-token'] || '').trim();
        if (!pat) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                ok: false,
                auth_error: true,
                vpn_down: false,
                error: 'Personal GitLab PAT required. Add your personal PAT in Settings → GitLab & Auth.',
            }));
            return;
        }
        const mr = fixture.mrs.find((m) => m.id === mrId);
        if (!mr) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'MR not found' }));
            return;
        }
        readBody(req, () => {
            reviewActionCalls.push({ mrId, action });
            const behavior = reviewActionBehavior;
            const delayMs = behavior && Number(behavior.delayMs) > 0 ? Number(behavior.delayMs) : 0;
            const respond = () => {
                if (behavior && Number(behavior.status) >= 400) {
                    if (behavior.mr_state === 'merged' || behavior.mr_state === 'closed') {
                        mr.state = behavior.mr_state;
                    }
                    res.writeHead(Number(behavior.status), { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        ok: false,
                        auth_error: Boolean(behavior.auth_error),
                        vpn_down: Boolean(behavior.vpn_down),
                        error_code: behavior.error_code || null,
                        mr_state: behavior.mr_state || null,
                        error: behavior.error || `GitLab returned HTTP ${behavior.status}`,
                    }));
                    return;
                }
                // Map PAT to user 2 (John Roe) by default, or user 1 if PAT mentions "jane"
                const uid = pat.toLowerCase().includes('jane') ? 1 : 2;
                const userObj = fixture.users.find((u) => u.id === uid) || fixture.users[0];
                if (action === 'approve') {
                    mr.approvers = (mr.approvers || []).filter((a) => a.id !== uid);
                    mr.approvers.push({
                        id: userObj.id,
                        name: userObj.name,
                        username: userObj.username,
                        avatar_url: userObj.avatar_url,
                        approved_at: new Date().toISOString(),
                    });
                    reviewSignals.delete(`${mr.id}:${uid}`);
                    const clear = standupClears.get(uid);
                    if (clear) {
                        clear.cleared_mr_ids.delete(mr.id);
                    }
                } else {
                    mr.approvers = (mr.approvers || []).filter((a) => a.id !== uid);
                    reviewSignals.set(`${mr.id}:${uid}`, { requestedChanges: true, returned: false, newCommits: 0 });
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    ok: true,
                    action: action === 'approve' ? 'approve' : 'request_changes',
                    mr_id: mrId,
                    user_id: uid,
                    kanban: buildKanbanForUser(uid),
                }));
            };
            if (delayMs > 0) {
                setTimeout(respond, delayMs);
            } else {
                respond();
            }
        });
        return;
    }

    const fileLinesMatch = url.pathname.match(/^\/api\/mrs\/(\d+)\/file-lines$/);
    if (fileLinesMatch && req.method === 'GET') {
        const mrId = Number(fileLinesMatch[1]);
        const mr = fixture.mrs.find((m) => m.id === mrId);
        if (!mr) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'MR not found' }));
            return;
        }
        const sha = (url.searchParams.get('sha') || '').trim();
        const filePath = (url.searchParams.get('path') || '').trim();
        const from = Math.max(1, Number(url.searchParams.get('from') || '1'));
        const to = Math.max(from, Number(url.searchParams.get('to') || String(from + 19)));
        if (!/^[0-9a-f]{7,40}$/i.test(sha) || !filePath || filePath.includes('..')) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid sha or path' }));
            return;
        }
        const totalLines = 95;
        const clampedTo = Math.min(totalLines, from + 499, to);
        const lines = [];
        for (let ln = from; ln <= clampedTo; ln++) {
            lines.push({
                line: ln,
                text: ln === 1
                    ? '<?php'
                    : ln === 2
                        ? 'declare(strict_types=1);'
                        : `    private function contextLine${ln}(int $value): int { return $value + ${ln}; }`,
            });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            mr_id: mrId,
            project_id: mr.project?.id || 1,
            sha,
            path: filePath,
            lines,
            total_lines: totalLines,
            from,
            to: clampedTo,
        }));
        return;
    }

    const diffMatch = url.pathname.match(/^\/api\/mrs\/(\d+)\/diff$/);
    if (diffMatch && req.method === 'GET') {
        const mrId = Number(diffMatch[1]);
        const mr = fixture.mrs.find((m) => m.id === mrId);
        if (!mr) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'MR not found' }));
            return;
        }
        const mode = url.searchParams.get('mode') === 'squashed' ? 'squashed' : 'commits';
        const manifestOnly = url.searchParams.get('manifest') === '1';
        const initialLimit = Math.max(0, Math.min(12, Number(url.searchParams.get('initial_limit') || '4')));
        const commitShaParam = (url.searchParams.get('commit_sha') || '').trim();
        const filesMulti = [
            ...url.searchParams.getAll('files[]'),
            ...url.searchParams.getAll('files').flatMap((v) => v.split(',')),
        ].map((s) => s.trim()).filter(Boolean);
        const offset = Math.max(0, Number(url.searchParams.get('offset') || '0'));
        const limit = Math.max(0, Number(url.searchParams.get('limit') || '0'));
        const commits = Array.isArray(mr.__customCommits) ? mr.__customCommits : buildFixtureCommitsForMr(mr);
        const targetMeta = resolveFixtureTargetMeta(mr);

        if (manifestOnly) {
            if (mode === 'squashed') {
                const allFiles = [];
                for (const c of commits) {
                    for (const f of c.files) allFiles.push(f);
                }
                const ordered = [...allFiles.filter((f) => !f.is_test), ...allFiles.filter((f) => f.is_test)];
                const initialFiles = {};
                for (const f of ordered.slice(0, initialLimit)) {
                    initialFiles[`squashed::${f.path}`] = f;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    mr_id: mrId,
                    project_id: mr.project?.id || 1,
                    commits_behind_target: mr.commits_behind_target ?? 0,
                    description: mr.description ?? '',
                    ...targetMeta,
                    manifest: true,
                    mode: 'squashed',
                    head_sha: mr.head_sha,
                    base_sha: 'base0000',
                    total_blocks: ordered.length,
                    total_files: ordered.length,
                    commits: [],
                    files: ordered.map(stripFileToManifest),
                    initial_files: initialFiles,
                }));
                return;
            }

            let totalFiles = 0;
            let remainingInitial = initialLimit;
            const initialFiles = {};
            const manifestCommits = commits.map((c) => {
                totalFiles += c.files.length;
                if (remainingInitial > 0) {
                    const take = c.files.slice(0, remainingInitial);
                    for (const f of take) {
                        initialFiles[`${c.sha}::${f.path}`] = f;
                    }
                    remainingInitial = Math.max(0, remainingInitial - take.length);
                }
                return {
                    ...c,
                    files: c.files.map(stripFileToManifest),
                };
            });

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                mr_id: mrId,
                project_id: mr.project?.id || 1,
                commits_behind_target: mr.commits_behind_target ?? 0,
                description: mr.description ?? '',
                ...targetMeta,
                manifest: true,
                mode: 'commits',
                head_sha: mr.head_sha,
                base_sha: 'base0000',
                total_blocks: totalFiles,
                total_files: totalFiles,
                commits: manifestCommits,
                files: [],
                initial_files: initialFiles,
            }));
            return;
        }

        if (filesMulti.length > 0) {
            const wanted = new Set(filesMulti);
            let matched = [];
            if (mode === 'squashed') {
                for (const c of commits) {
                    for (const f of c.files) {
                        if (wanted.has(f.path) || (f.old_path && wanted.has(f.old_path))) {
                            matched.push(f);
                        }
                    }
                }
            } else {
                const commit = commits.find((c) => c.sha === commitShaParam) || commits[0];
                if (commit) {
                    matched = commit.files.filter((f) => wanted.has(f.path) || (f.old_path && wanted.has(f.old_path)));
                }
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                mr_id: mrId,
                project_id: mr.project?.id || 1,
                commits_behind_target: mr.commits_behind_target ?? 0,
                mode,
                head_sha: mr.head_sha,
                base_sha: 'base0000',
                target_branch: mr.target_branch || 'master',
                commit_sha: mode === 'commits' ? (commitShaParam || commits[0]?.sha || null) : null,
                files: matched,
            }));
            return;
        }

        if (mode === 'squashed') {
            const allFiles = [];
            for (const c of commits) {
                for (const f of c.files) allFiles.push(f);
            }
            const prod = allFiles.filter((f) => !f.is_test);
            const tests = allFiles.filter((f) => f.is_test);
            const ordered = [...prod, ...tests];
            const effLimit = limit > 0 ? limit : ordered.length;
            const sliced = limit > 0 ? ordered.slice(offset, offset + effLimit) : ordered;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                mr_id: mrId,
                project_id: mr.project?.id || 1,
                commits_behind_target: mr.commits_behind_target ?? 0,
                mode: 'squashed',
                head_sha: mr.head_sha,
                base_sha: 'base0000',
                target_branch: mr.target_branch || 'master',
                total_blocks: ordered.length,
                offset,
                limit: effLimit,
                has_more: offset + sliced.length < ordered.length,
                commits: [],
                files: sliced,
            }));
            return;
        }

        const effLimit = limit > 0 ? limit : commits.length;
        const sliced = limit > 0 ? commits.slice(offset, offset + effLimit) : commits;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            mr_id: mrId,
            project_id: mr.project?.id || 1,
            commits_behind_target: mr.commits_behind_target ?? 0,
            mode: 'commits',
            head_sha: mr.head_sha,
            base_sha: 'base0000',
            target_branch: mr.target_branch || 'master',
            total_blocks: commits.length,
            offset,
            limit: effLimit,
            has_more: offset + sliced.length < commits.length,
            commits: sliced,
            files: [],
        }));
        return;
    }

    const pipelineStatusMatch = url.pathname.match(/^\/api\/mrs\/(\d+)\/pipeline-status$/);
    if (pipelineStatusMatch && req.method === 'GET') {
        const mrId = Number(pipelineStatusMatch[1]);
        const mr = fixture.mrs.find((m) => m.id === mrId);
        if (!mr) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'MR not found' }));
            return;
        }
        const override = pipelineStatusOverrides.get(mrId) || null;
        if (override && override.vpn_down) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                ok: false,
                vpn_down: true,
                auth_error: false,
                error: override.error || 'GitLab unreachable while checking pipeline status.',
            }));
            return;
        }
        const nextPipeline = override && override.pipeline !== undefined ? override.pipeline : (mr.pipeline ?? null);
        const nextPipelineUrl = override && override.pipeline_url !== undefined ? override.pipeline_url : (mr.pipeline_url ?? null);
        const changed = (mr.pipeline ?? null) !== nextPipeline || (mr.pipeline_url ?? null) !== nextPipelineUrl;
        if (changed) {
            mr.pipeline = nextPipeline;
            mr.pipeline_url = nextPipelineUrl;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            ok: true,
            mr_id: mrId,
            changed,
            pipeline_id: override?.pipeline_id ?? 98415,
            pipeline: nextPipeline,
            pipeline_url: nextPipelineUrl,
        }));
        return;
    }

    const coverageMatch = url.pathname.match(/^\/api\/mrs\/(\d+)\/coverage$/);
    if (coverageMatch && req.method === 'GET') {
        const mrId = Number(coverageMatch[1]);
        const mr = fixture.mrs.find((m) => m.id === mrId);
        if (!mr) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'MR not found' }));
            return;
        }
        if (coverageOverrides.has(mrId)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(coverageOverrides.get(mrId)));
            return;
        }
        // MR 204 intentionally lacks Cobertura artifact to showcase the mandatory warning banner
        if (mrId === 204) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                available: false,
                commit_sha: mr.head_sha,
                pipeline_id: 98412,
                pipeline_url: 'https://gitlab.example.test/group/app/-/pipelines/98412',
                reason: 'No Cobertura XML artifact was found in the latest pipeline (#98412).',
                files: {},
                cached: false,
                vpn_down: false,
            }));
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            available: true,
            commit_sha: mr.head_sha,
            pipeline_id: 98410,
            pipeline_url: 'https://gitlab.example.test/group/app/-/pipelines/98410',
            reason: null,
            files: {
                'src/Service/ReviewHandler.php': {
                    lines: { 20: 4, 21: 4, 22: 0, 24: 4 },
                    covered: 3,
                    uncovered: 1,
                },
                'src/Service/TimeoutGuard.php': {
                    lines: { 3: 6 },
                    covered: 1,
                    uncovered: 0,
                },
            },
            cached: false,
            vpn_down: false,
        }));
        return;
    }

    const discListMatch = url.pathname.match(/^\/api\/mrs\/(\d+)\/discussions$/);
    if (discListMatch && req.method === 'GET') {
        const mrId = Number(discListMatch[1]);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            mr_id: mrId,
            discussions: mrDiscussions.get(mrId) || [],
        }));
        return;
    }

    if (discListMatch && req.method === 'POST') {
        const mrId = Number(discListMatch[1]);
        const pat = String(req.headers['x-gitlab-token'] || '').trim();
        if (!pat) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, auth_error: true, error: 'Personal GitLab PAT required.' }));
            return;
        }
        readBody(req, (raw) => {
            const input = JSON.parse(raw || '{}');
            const mrObj = (fixture.mrs || []).find((m) => Number(m.id) === mrId) || allMrs.find((m) => Number(m.id) === mrId);
            const mrBase = String((mrObj && mrObj.web_url) || `https://gitlab.example.test/group/app/-/merge_requests/${mrId}`).replace(/\/+$/, '');
            const noteId = String(Date.now());
            const created = {
                id: `disc_${mrId}_${noteId}`,
                file_path: input.file_path || null,
                old_path: input.old_path || input.file_path || null,
                old_line: input.old_line ?? null,
                new_line: input.new_line ?? input.line_no ?? null,
                line_no: input.new_line ?? input.old_line ?? input.line_no ?? null,
                head_sha: input.head_sha || null,
                base_sha: input.base_sha || null,
                start_sha: input.start_sha || null,
                resolvable: true,
                resolved: false,
                notes: [
                    {
                        id: noteId,
                        web_url: `${mrBase}#note_${noteId}`,
                        body: input.body || '',
                        created_at: new Date().toISOString(),
                        author: { id: 2, name: 'John Roe', username: 'jroe', avatar_url: null },
                    },
                ],
            };
            const list = mrDiscussions.get(mrId) || [];
            list.push(created);
            mrDiscussions.set(mrId, list);
            res.writeHead(201, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, discussion: created }));
        });
        return;
    }

    const discReplyMatch = url.pathname.match(/^\/api\/mrs\/(\d+)\/discussions\/([A-Za-z0-9_-]+)\/notes$/);
    if (discReplyMatch && req.method === 'POST') {
        const mrId = Number(discReplyMatch[1]);
        const discId = discReplyMatch[2];
        const pat = String(req.headers['x-gitlab-token'] || '').trim();
        if (!pat) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, auth_error: true, error: 'Personal GitLab PAT required.' }));
            return;
        }
        readBody(req, (raw) => {
            const input = JSON.parse(raw || '{}');
            const list = mrDiscussions.get(mrId) || [];
            const disc = list.find((d) => d.id === discId);
            if (!disc) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'Discussion not found' }));
                return;
            }
            const mrObj = (fixture.mrs || []).find((m) => Number(m.id) === mrId) || allMrs.find((m) => Number(m.id) === mrId);
            const mrBase = String((mrObj && mrObj.web_url) || `https://gitlab.example.test/group/app/-/merge_requests/${mrId}`).replace(/\/+$/, '');
            const noteId = String(Date.now());
            const note = {
                id: noteId,
                web_url: `${mrBase}#note_${noteId}`,
                body: input.body || '',
                created_at: new Date().toISOString(),
                author: { id: 2, name: 'John Roe', username: 'jroe', avatar_url: null },
            };
            disc.notes.push(note);
            res.writeHead(201, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, discussion_id: discId, note }));
        });
        return;
    }

    const discNoteMatch = url.pathname.match(/^\/api\/mrs\/(\d+)\/discussions\/([A-Za-z0-9_-]+)\/notes\/(\d+)$/);
    if (discNoteMatch && (req.method === 'PUT' || req.method === 'DELETE')) {
        const mrId = Number(discNoteMatch[1]);
        const discId = discNoteMatch[2];
        const noteId = discNoteMatch[3];
        const pat = String(req.headers['x-gitlab-token'] || '').trim();
        if (!pat) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, auth_error: true, error: 'Personal GitLab PAT required.' }));
            return;
        }
        const list = mrDiscussions.get(mrId) || [];
        const discIdx = list.findIndex((d) => d.id === discId);
        if (discIdx === -1) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Discussion not found' }));
            return;
        }
        const disc = list[discIdx];
        const noteIdx = (disc.notes || []).findIndex((n) => String(n.id) === noteId);
        if (noteIdx === -1) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Note not found' }));
            return;
        }
        if (req.method === 'DELETE') {
            disc.notes.splice(noteIdx, 1);
            if (disc.notes.length === 0) {
                list.splice(discIdx, 1);
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, discussion_id: discId, note_id: noteId }));
            return;
        }
        readBody(req, (raw) => {
            const input = JSON.parse(raw || '{}');
            const nextBody = typeof input.body === 'string' ? input.body.trim() : '';
            if (!nextBody) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'Note body is required.' }));
                return;
            }
            const note = disc.notes[noteIdx];
            note.body = nextBody;
            note.updated_at = new Date().toISOString();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, discussion_id: discId, note }));
        });
        return;
    }

    const discResolveMatch = url.pathname.match(/^\/api\/mrs\/(\d+)\/discussions\/([A-Za-z0-9_-]+)$/);
    if (discResolveMatch && req.method === 'PATCH') {
        const mrId = Number(discResolveMatch[1]);
        const discId = discResolveMatch[2];
        const pat = String(req.headers['x-gitlab-token'] || '').trim();
        if (!pat) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, auth_error: true, error: 'Personal GitLab PAT required.' }));
            return;
        }
        readBody(req, (raw) => {
            const input = JSON.parse(raw || '{}');
            const list = mrDiscussions.get(mrId) || [];
            const disc = list.find((d) => d.id === discId);
            if (!disc) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'Discussion not found' }));
                return;
            }
            disc.resolved = Boolean(input.resolved);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, id: discId, resolved: disc.resolved }));
        });
        return;
    }

    const cpMatch = url.pathname.match(/^\/api\/mrs\/(\d+)\/checkpoint$/);
    if (cpMatch && (req.method === 'GET' || req.method === 'PUT')) {
        const mrId = Number(cpMatch[1]);
        const pat = String(req.headers['x-gitlab-token'] || '').trim();
        if (!pat) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                ok: false,
                fallback: 'localStorage',
                auth_error: true,
                error: 'Personal GitLab PAT not configured — review checkpoints will fall back to localStorage.',
            }));
            return;
        }
        const uid = pat.toLowerCase().includes('jane') ? 1 : 2;
        const cpKey = `${uid}:${mrId}`;
        if (req.method === 'GET') {
            const saved = mrCheckpoints.get(cpKey) || null;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                ok: true,
                exists: Boolean(saved),
                checkpoint: saved || {
                    mr_id: mrId,
                    gitlab_user_id: uid,
                    head_sha: null,
                    last_commit_sha: null,
                    last_file_path: null,
                    scroll_offset: 0,
                    seen_files: {},
                    invalidated_files: [],
                    updated_at: null,
                },
            }));
            return;
        }
        readBody(req, (raw) => {
            const input = JSON.parse(raw || '{}');
            const prev = mrCheckpoints.get(cpKey) || {};
            const next = {
                mr_id: mrId,
                gitlab_user_id: uid,
                head_sha: input.head_sha ?? prev.head_sha ?? null,
                last_commit_sha: input.last_commit_sha ?? prev.last_commit_sha ?? null,
                last_file_path: input.last_file_path ?? prev.last_file_path ?? null,
                scroll_offset: Number(input.scroll_offset ?? prev.scroll_offset ?? 0),
                seen_files: input.seen_files ?? prev.seen_files ?? {},
                invalidated_files: [],
                updated_at: new Date().toISOString(),
            };
            mrCheckpoints.set(cpKey, next);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, checkpoint: next }));
        });
        return;
    }

    if ((url.pathname === '/api/toggl/metadata' || url.pathname === '/api/toggl/me') && req.method === 'GET') {
        const token = String(req.headers['x-toggl-token'] || '').trim();
        if (!token) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Toggl API token required via X-Toggl-Token header.' }));
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            ok: true,
            default_workspace_id: 4242,
            workspaces: [{ id: 4242, name: 'Engineering Workspace' }],
            projects: [
                { id: 7001, workspace_id: 4242, name: 'cr', active: true },
                { id: 7002, workspace_id: 4242, name: 'feature', active: true },
            ],
            tags: [
                { id: 1, workspace_id: 4242, name: 'code-review' },
                { id: 2, workspace_id: 4242, name: 'feature' },
            ],
        }));
        return;
    }

    if (url.pathname === '/api/toggl/workspaces' && req.method === 'GET') {
        const token = String(req.headers['x-toggl-token'] || '').trim();
        if (!token) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Toggl API token required.' }));
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, workspaces: [{ id: 4242, name: 'Engineering Workspace' }] }));
        return;
    }

    if (url.pathname === '/api/toggl/time-entries' && req.method === 'POST') {
        const token = String(req.headers['x-toggl-token'] || '').trim();
        if (!token) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Toggl API token required via X-Toggl-Token header.' }));
            return;
        }
        readBody(req, (raw) => {
            const behavior = togglBehavior;
            const delayMs = behavior && Number(behavior.delayMs) > 0 ? Number(behavior.delayMs) : 0;
            const respond = () => {
                if (behavior && Number(behavior.status) >= 400) {
                    res.writeHead(Number(behavior.status), { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        ok: false,
                        error: behavior.error || `Toggl API returned HTTP ${behavior.status}`,
                    }));
                    return;
                }
                const input = JSON.parse(raw || '{}');
                const wsId = Number(input.workspace_id || 0);
                if (!(wsId > 0)) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: false, error: 'A valid numeric Toggl workspace_id is required.' }));
                    return;
                }
                const mins = input.duration_minutes > 0
                    ? Number(input.duration_minutes)
                    : Math.max(15, Math.ceil(Math.max(1, Number(input.elapsed_seconds) || 0) / 60));
                const entry = {
                    id: 9000 + loggedTogglEntries.length + 1,
                    workspace_id: wsId,
                    project_id: input.project_id ? Number(input.project_id) : null,
                    description: input.description || '',
                    duration: mins * 60,
                    tags: input.tags || [],
                };
                loggedTogglEntries.push(entry);
                res.writeHead(201, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    ok: true,
                    duration_minutes: mins,
                    duration_seconds: mins * 60,
                    entry,
                }));
            };
            if (delayMs > 0) {
                setTimeout(respond, delayMs);
            } else {
                respond();
            }
        });
        return;
    }

    if (url.pathname === '/__test/toggl' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ entries: loggedTogglEntries, reviewActionCalls }));
        return;
    }

    const uploadMatch = url.pathname.match(/^\/api\/projects\/(\d+)\/uploads\/([a-fA-F0-9]{16,64})\/([^/]+)$/);
    if (uploadMatch && req.method === 'GET') {
        // Valid 1x1 PNG binary so Playwright verifies naturalWidth > 0
        const pngBytes = Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
            'base64',
        );
        res.writeHead(200, {
            'Content-Type': 'image/png',
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'private, max-age=3600',
        });
        res.end(pngBytes);
        return;
    }

    const mrByIidMatch = url.pathname.match(/^\/api\/mr\/by-iid\/(\d+)$/);
    if (mrByIidMatch && req.method === 'GET') {
        const targetIid = Number(mrByIidMatch[1]);
        const projectParam = url.searchParams.get('project');
        const targetProjectId = projectParam && /^\d+$/.test(projectParam) ? Number(projectParam) : null;
        const user = url.searchParams.get('user');
        const matches = fixture.mrs.filter(
            (candidate) => Number(candidate.iid) === targetIid
                && (targetProjectId === null || Number(candidate.project?.id ?? candidate.project_id) === targetProjectId),
        );
        matches.sort((a, b) => {
            const aOpen = a.state === 'opened' ? 1 : 0;
            const bOpen = b.state === 'opened' ? 1 : 0;
            if (aOpen !== bOpen) return bOpen - aOpen;
            const aUpd = a.updated_at ? Date.parse(a.updated_at) : 0;
            const bUpd = b.updated_at ? Date.parse(b.updated_at) : 0;
            if (aUpd !== bUpd) return bUpd - aUpd;
            return Number(b.id) - Number(a.id);
        });
        const mr = matches[0] || null;
        res.writeHead(mr === null ? 404 : 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ mr: mr ? enrichMr(mr, user, true) : null }));
        return;
    }

    const mrMatch = url.pathname.match(/^\/api\/mr\/(\d+)$/);
    if (mrMatch && req.method === 'GET') {
        const excludedIds = parseExcludedUserIds(url.searchParams.get('exclude_users'));
        const includeStale = parseIncludeStale(url.searchParams.get('include_stale'));
        let mr = fixture.mrs.find(
            (candidate) => String(candidate.id) === mrMatch[1]
                && candidate.state === 'opened'
                && !excludedIds.has(Number(candidate.author.id)),
        ) || null;
        const user = url.searchParams.get('user');
        if (mr && user && myViewMrs([mr], user, includeStale).length === 0) {
            mr = null;
        }
        res.writeHead(mr === null ? 404 : 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ mr: mr ? enrichMr(mr, user, includeStale) : null }));
        return;
    }

    if (url.pathname === '/api/refresh' && req.method === 'POST') {
        const mode = url.searchParams.get('mode') === 'full' ? 'full' : 'incremental';
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ accepted: true, reason: 'queued', mode }));
        return;
    }

    if (url.pathname === '/api/refresh' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ active: false, total: 0, done: 0, mode: 'incremental' }));
        return;
    }

    if (url.pathname === '/api/presence/watch') {
        readBody(req, () => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, status: req.method === 'DELETE' ? 'removed' : 'active' }));
        });
        return;
    }

    if (url.pathname === '/api/presence') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ online: global.__presenceOnline ?? 3, watchers: 1 }));
        return;
    }

    if (url.pathname === '/api/settings' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(settingsState));
        return;
    }

    if (url.pathname === '/api/settings' && req.method === 'PUT') {
        readBody(req, (raw) => {
            const input = JSON.parse(raw || '{}');
            const { gitlab_token, slack_token, ...safe } = input;
            settingsState = {
                ...settingsState,
                ...safe,
                has_sync_token: Boolean(gitlab_token) || settingsState.has_sync_token,
                sync_token_preview: gitlab_token ? `••••${String(gitlab_token).slice(-4)}` : settingsState.sync_token_preview,
                configured: Boolean(
                    (safe.gitlab_url ?? settingsState.gitlab_url)
                    && (safe.gitlab_group ?? settingsState.gitlab_group)
                    && (Boolean(gitlab_token) || settingsState.has_sync_token),
                ),
            };
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(settingsState));
        });
        return;
    }

    if (url.pathname === '/api/settings/test-gitlab' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, vpn_down: false, auth_error: false, message: 'Connected to GitLab 17.6 · group accessible.' }));
        return;
    }

    if (url.pathname === '/api/settings/verify-pat' && req.method === 'POST') {
        const pat = String(req.headers['x-gitlab-token'] || '').trim();
        const isReadOnly = pat.includes('readonly');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            ok: true,
            user: { id: 2, name: 'John Roe', username: 'jroe' },
            scopes: isReadOnly ? ['read_api'] : ['api'],
            has_write_scope: !isReadOnly,
            scope_warning: isReadOnly,
            message: isReadOnly
                ? 'Verified as John Roe (@jroe) — scopes: read_api (warning: "api" scope required to post discussions, approve, or request changes).'
                : 'Verified as John Roe (@jroe) — scopes: api (write access OK).',
        }));
        return;
    }

    if (url.pathname === '/api/schedules' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ schedules: schedulesState }));
        return;
    }

    if (url.pathname === '/api/schedules/dismiss-errors' && req.method === 'POST') {
        const nowIso = new Date().toISOString();
        let dismissed = 0;
        for (const job of schedulesState) {
            if (job.has_active_error || job.last_error) {
                job.last_error = null;
                job.error_dismissed_at = nowIso;
                job.has_active_error = false;
                job.updated_at = nowIso;
                dismissed++;
            }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, dismissed_count: dismissed, schedules: schedulesState }));
        return;
    }

    const schedDismissMatch = url.pathname.match(/^\/api\/schedules\/([a-z_]+)\/dismiss-error$/);
    if (schedDismissMatch && req.method === 'POST') {
        const job = schedulesState.find((j) => j.job_key === schedDismissMatch[1]);
        if (!job) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Unknown job' }));
            return;
        }
        const nowIso = new Date().toISOString();
        job.last_error = null;
        job.error_dismissed_at = nowIso;
        job.has_active_error = false;
        job.updated_at = nowIso;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, schedule: job }));
        return;
    }

    const schedMatch = url.pathname.match(/^\/api\/schedules\/([a-z_]+)$/);
    if (schedMatch && req.method === 'PUT') {
        readBody(req, (raw) => {
            const input = JSON.parse(raw || '{}');
            const job = schedulesState.find((j) => j.job_key === schedMatch[1]);
            if (!job) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Unknown job' }));
                return;
            }
            if (typeof input.cron_expression === 'string') job.cron_expression = input.cron_expression;
            if (typeof input.enabled === 'boolean') job.enabled = input.enabled;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ schedule: job }));
        });
        return;
    }

    if (url.pathname === '/api/column-requests' && req.method === 'GET') {
        const openCount = colRequests.filter((r) => r.status === 'open').length;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ requests: colRequests, open_count: openCount }));
        return;
    }

    if (url.pathname === '/api/column-requests' && req.method === 'POST') {
        readBody(req, (raw) => {
            const input = JSON.parse(raw || '{}');
            const created = {
                id: nextColReqId++,
                column_name: input.column_name || input.name || '',
                description: input.description || '',
                requested_by: input.requested_by || '',
                status: 'open',
                created_at: new Date().toISOString(),
                resolved_at: null,
            };
            colRequests.unshift(created);
            const openCount = colRequests.filter((r) => r.status === 'open').length;
            res.writeHead(201, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ request: created, open_count: openCount }));
        });
        return;
    }

    const colReqMatch = url.pathname.match(/^\/api\/column-requests\/(\d+)$/);
    if (colReqMatch && req.method === 'PATCH') {
        readBody(req, (raw) => {
            const input = JSON.parse(raw || '{}');
            const item = colRequests.find((r) => r.id === Number(colReqMatch[1]));
            if (!item) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Not found' }));
                return;
            }
            item.status = input.status || 'resolved';
            item.resolved_at = new Date().toISOString();
            const openCount = colRequests.filter((r) => r.status === 'open').length;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ request: item, open_count: openCount }));
        });
        return;
    }

    if (colReqMatch && req.method === 'DELETE') {
        const id = Number(colReqMatch[1]);
        colRequests = colRequests.filter((r) => r.id !== id);
        const openCount = colRequests.filter((r) => r.status === 'open').length;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ deleted: true, open_count: openCount }));
        return;
    }

    if (url.pathname === '/api/health/gitlab' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(healthState));
        return;
    }

    if (url.pathname === '/api/health/gitlab/retry' && req.method === 'POST') {
        healthState = {
            ...healthState,
            reachable: true,
            vpn_down: false,
            auth_error: false,
            status_code: 200,
            category: 'ok',
            error: null,
            checked_at: new Date().toISOString(),
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(healthState));
        return;
    }

    if (url.pathname === '/.well-known/mercure') {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
        });
        res.write(':ok\n\n');
        for (const payload of global.__ssePending || []) {
            res.write(`data: ${JSON.stringify(payload)}\n\n`);
        }
        global.__ssePending = [];
        global.__sseRes = res;
        req.on('close', () => res.end());
        return;
    }

    if (url.pathname === '/__test/mr' && req.method === 'POST') {
        readBody(req, (body) => {
            const mr = JSON.parse(body);
            fixture.mrs = [...fixture.mrs.filter((existing) => existing.id !== mr.id), mr];
            res.writeHead(204);
            res.end();
        });
        return;
    }

    if (url.pathname === '/__test/sse' && req.method === 'POST') {
        readBody(req, (body) => {
            const payload = JSON.parse(body);
            if (global.__sseRes) {
                global.__sseRes.write(`data: ${JSON.stringify(payload)}\n\n`);
            } else {
                global.__ssePending = [...(global.__ssePending || []), payload];
            }
            res.writeHead(204);
            res.end();
        });
        return;
    }

    if (url.pathname === '/__test/state' && req.method === 'POST') {
        readBody(req, (body) => {
            const patch = JSON.parse(body || '{}');
            if (patch.settings) settingsState = { ...settingsState, ...patch.settings };
            if (patch.health) healthState = { ...healthState, ...patch.health };
            if (patch.resetColRequests) colRequests = [];
            if (patch.resetSchedules) {
                for (const job of schedulesState) {
                    job.last_run_at = null;
                    job.last_status = null;
                    job.last_error = null;
                    job.error_dismissed_at = null;
                    job.has_active_error = false;
                }
            }
            if (patch.cronFailedJob) {
                const job = schedulesState.find((j) => j.job_key === (patch.cronFailedJob.job_key || 'nightly_sync'));
                if (job) {
                    job.last_run_at = patch.cronFailedJob.last_run_at || new Date().toISOString();
                    job.last_status = patch.cronFailedJob.last_status || 'vpn_failed';
                    job.last_error = patch.cronFailedJob.last_error || 'Scheduled cron failed because GitLab/VPN was unreachable.';
                    job.error_dismissed_at = null;
                    job.has_active_error = true;
                }
            }
            if (patch.resetPhase3) resetPhase3State();
            if (patch.resetPhase4) {
                resetPhase4State();
                if (!patch.settings || !('jira_url' in patch.settings)) {
                    settingsState.jira_url = 'https://jira.example.test/browse/';
                }
            }
            if (patch.coverageOverride) {
                if (patch.coverageOverride.payload === null) {
                    coverageOverrides.delete(Number(patch.coverageOverride.mrId));
                } else {
                    coverageOverrides.set(Number(patch.coverageOverride.mrId), patch.coverageOverride.payload);
                }
            }
            if (patch.pipelineStatusOverride) {
                const targetId = Number(patch.pipelineStatusOverride.mrId);
                if (patch.pipelineStatusOverride.payload === null) {
                    pipelineStatusOverrides.delete(targetId);
                } else {
                    pipelineStatusOverrides.set(targetId, patch.pipelineStatusOverride.payload);
                }
            }
            if (patch.reviewActionBehavior !== undefined) {
                reviewActionBehavior = patch.reviewActionBehavior;
            }
            if (patch.togglBehavior !== undefined) {
                togglBehavior = patch.togglBehavior;
            }
            if (patch.mrPipelinePatch) {
                const targetMr = fixture.mrs.find((m) => m.id === Number(patch.mrPipelinePatch.mrId));
                if (targetMr) {
                    if (patch.mrPipelinePatch.pipeline !== undefined) {
                        targetMr.pipeline = patch.mrPipelinePatch.pipeline;
                    }
                    if (patch.mrPipelinePatch.pipeline_url !== undefined) {
                        targetMr.pipeline_url = patch.mrPipelinePatch.pipeline_url;
                    }
                }
            }
            res.writeHead(204);
            res.end();
        });
        return;
    }

    const relative = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
    const filePath = path.resolve(publicDir, relative);
    if (!filePath.startsWith(publicDir)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
    }

    fs.readFile(filePath, (err, data) => {
        if (err) {
            res.writeHead(404);
            res.end('Not found');
            return;
        }
        const ext = path.extname(filePath);
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
        res.end(data);
    });
});

server.listen(port, () => {
    console.log(`Fixture server listening on http://127.0.0.1:${port}`);
});
