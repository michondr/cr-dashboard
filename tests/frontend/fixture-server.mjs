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
        description: 'Adds HMAC timing-safe validation for incoming webhook payloads.',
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
        pipeline: { status: 'success', indicator: 'check', tint: null },
        approvers: [],
        needs_rebase: false,
        unresolved_discussions: 1,
        approved: false,
        ready: false,
        labels: ['security'],
        head_sha: 'sha211_v1',
    },
    {
        id: 212,
        iid: 212,
        project: { id: 1, path_with_namespace: 'group/app', name: 'App', avatar_url: null },
        title: 'REC-312 - Draft spike for async exports',
        jira_ticket: 'REC-312',
        description: 'Early work-in-progress draft MR for reviewer draft toggle testing.',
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
        pipeline: { status: 'success', indicator: 'check', tint: null },
        approvers: [],
        needs_rebase: false,
        unresolved_discussions: 0,
        approved: false,
        ready: false,
        labels: ['wip'],
        head_sha: 'sha212_v1',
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
        pipeline: { status: 'success', indicator: 'check', tint: null },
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
    },
];

let fixture = null;
// Per-user Phase 3 review state maps: `${mrId}:${userId}` -> { requested_changes, returned, new_commits }
let reviewSignals = new Map();
// Per-user standup clear state: userId -> { cleared_at, cleared_mr_ids: Set<number> }
let standupClears = new Map();

function resetPhase3State() {
    fixture = clone(baseFixture);
    // Keep open + merged MRs in allMrs, with head_sha filled
    for (const mr of fixture.mrs) {
        if (!mr.head_sha) {
            mr.head_sha = `sha${mr.id}_v1`;
        }
    }
    for (const extra of PHASE3_EXTRA_MRS) {
        fixture.mrs.push(clone(extra));
    }

    reviewSignals = new Map();
    // User 2 (John Roe):
    // - MR 207: Returned after changes (+2 commits after request changes)
    // - MR 211: Rejected (waiting for author fixes)
    // - MR 204: Approved by John Roe with 1 open discussion -> Approved (Standup) wins!
    // - MR 213: Merged MR approved by John Roe -> retained in Approved (Standup) until Clear!
    // - MR 205: Untouched open MR
    // - MR 212: Untouched Draft MR (tests Show/Hide Drafts toggle)
    reviewSignals.set('207:2', { requestedChanges: true, returned: true, newCommits: 2 });
    reviewSignals.set('211:2', { requestedChanges: true, returned: false, newCommits: 0 });
    // User 1 (Jane Doe):
    // - MR 207: Returned after changes (+1 commit)
    // - MR 208: Rejected (waiting for fixes)
    // - MR 204: Approved with open discussion -> Approved (Standup)
    reviewSignals.set('207:1', { requestedChanges: true, returned: true, newCommits: 1 });
    reviewSignals.set('208:1', { requestedChanges: true, returned: false, newCommits: 0 });

    standupClears = new Map();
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

function classifyMrForUser(mr, userId) {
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
    if (Number(mr.author.id) === uid) {
        return {
            bucket: mr.state === 'opened' ? 'authored' : null,
            returned_after_changes: false,
            new_commits_since_review: 0,
            reviewer_requested_changes: false,
            user_unresolved_discussions: 0,
        };
    }

    // Rule 1: Approval takes strict precedence over open discussions & rejections
    const approval = (mr.approvers || []).find((a) => Number(a.id) === uid);
    if (approval) {
        const clear = standupClears.get(uid);
        const approvedMs = approval.approved_at ? Date.parse(approval.approved_at) : 0;
        const clearedMs = clear ? Date.parse(clear.cleared_at) : 0;
        const isCleared = Boolean(
            clear
            && approvedMs <= clearedMs
            && (mr.state === 'merged' || clear.cleared_mr_ids.has(mr.id)),
        );
        return {
            bucket: isCleared ? 'approved_cleared' : 'approved',
            returned_after_changes: false,
            new_commits_since_review: 0,
            reviewer_requested_changes: false,
            user_unresolved_discussions: 0,
        };
    }

    if (mr.state !== 'opened') {
        return {
            bucket: null,
            returned_after_changes: false,
            new_commits_since_review: 0,
            reviewer_requested_changes: false,
            user_unresolved_discussions: 0,
        };
    }

    const sig = reviewSignals.get(`${mr.id}:${uid}`);
    if (sig && sig.requestedChanges) {
        if (sig.returned) {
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

    return {
        bucket: 'needs_review',
        returned_after_changes: false,
        new_commits_since_review: 0,
        reviewer_requested_changes: false,
        user_unresolved_discussions: 0,
    };
}

function enrichMr(mr, userId) {
    const cls = classifyMrForUser(mr, userId);
    return {
        ...mr,
        head_sha: mr.head_sha || `sha${mr.id}_v1`,
        kanban_bucket: cls.bucket,
        returned_after_changes: cls.returned_after_changes,
        new_commits_since_review: cls.new_commits_since_review,
        reviewer_requested_changes: cls.reviewer_requested_changes,
        user_unresolved_discussions: cls.user_unresolved_discussions,
    };
}

function buildKanbanForUser(userId) {
    const uid = Number(userId);
    const rejected = [];
    const needsReturned = [];
    const needsUntouched = [];
    const approvedStandup = [];
    const authored = [];

    for (const rawMr of fixture.mrs) {
        const mr = enrichMr(rawMr, uid);
        if (mr.kanban_bucket === 'rejected') {
            rejected.push(mr);
        } else if (mr.kanban_bucket === 'needs_review') {
            if (mr.returned_after_changes) {
                needsReturned.push(mr);
            } else {
                needsUntouched.push(mr);
            }
        } else if (mr.kanban_bucket === 'approved') {
            approvedStandup.push(mr);
        } else if (mr.kanban_bucket === 'authored') {
            authored.push(mr);
        }
    }

    const clear = standupClears.get(uid);
    return {
        user_id: uid,
        rejected,
        needs_review: [...needsReturned, ...needsUntouched],
        approved_standup: approvedStandup,
        authored,
        standup_cleared_at: clear ? clear.cleared_at : null,
    };
}

function buildLeaderboard(mode) {
    const m = mode === 'median' ? 'median' : 'mean';
    const users = fixture.users;
    const byId = new Map(users.map((u) => [u.id, { id: u.id, name: u.name, username: u.username, avatar_url: u.avatar_url }]));

    const makeCard = (meta, pairs) => {
        const sorted = [...pairs].sort((a, b) => (meta.direction === 'lower' ? a[1] - b[1] : b[1] - a[1]));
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

    const myViewMrs = (mrs, user) => mrs.filter(
        (mr) => mr.state === 'opened'
            && (String(mr.author.id) === user
                || !(mr.approvers || []).some((a) => String(a.id) === user)),
    );

    if (url.pathname === '/api/data') {
        const user = url.searchParams.get('user');
        const openMrs = user ? myViewMrs(fixture.mrs, user) : fixture.mrs.filter((m) => m.state === 'opened');
        const payload = {
            ...fixture,
            mrs: openMrs.map((m) => enrichMr(m, user)),
            kanban: user ? buildKanbanForUser(user) : null,
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
        return;
    }

    if (url.pathname === '/api/kanban' && req.method === 'GET') {
        const user = url.searchParams.get('user');
        if (!user || !/^\d+$/.test(user)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Numeric user parameter required.' }));
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(buildKanbanForUser(user)));
        return;
    }

    if (url.pathname === '/api/leaderboard' && req.method === 'GET') {
        const mode = url.searchParams.get('mode') === 'median' ? 'median' : 'mean';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(buildLeaderboard(mode)));
        return;
    }

    if (url.pathname === '/api/standup/clear' && req.method === 'POST') {
        readBody(req, (raw) => {
            const input = JSON.parse(raw || '{}');
            const uid = Number(input.user_id || url.searchParams.get('user') || 0);
            if (!uid) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'user_id required.' }));
                return;
            }
            const before = buildKanbanForUser(uid);
            const prev = standupClears.get(uid);
            const clearedIds = new Set(prev ? prev.cleared_mr_ids : []);
            for (const mr of before.approved_standup) {
                clearedIds.add(mr.id);
            }
            const clearedAt = new Date().toISOString();
            standupClears.set(uid, { cleared_at: clearedAt, cleared_mr_ids: clearedIds });
            const after = buildKanbanForUser(uid);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                ok: true,
                user_id: uid,
                cleared_count: before.approved_standup.length,
                cleared_at: clearedAt,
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
        });
        return;
    }

    const mrMatch = url.pathname.match(/^\/api\/mr\/(\d+)$/);
    if (mrMatch && req.method === 'GET') {
        let mr = fixture.mrs.find((candidate) => String(candidate.id) === mrMatch[1] && candidate.state === 'opened') || null;
        const user = url.searchParams.get('user');
        if (mr && user && myViewMrs([mr], user).length === 0) {
            mr = null;
        }
        res.writeHead(mr === null ? 404 : 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ mr: mr ? enrichMr(mr, user) : null }));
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

    if (url.pathname === '/api/presence') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ online: global.__presenceOnline ?? 3 }));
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

    if (url.pathname === '/api/schedules' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ schedules: schedulesState }));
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
            if (patch.resetPhase3) resetPhase3State();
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
