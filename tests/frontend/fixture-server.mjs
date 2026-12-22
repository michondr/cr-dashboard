import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, '../../public');
const fixturePath = path.join(here, 'fixture-data.json');
const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

const port = Number(process.env.PORT) || 8790;

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
};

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
        const payload = user ? { ...fixture, mrs: myViewMrs(fixture.mrs, user) } : fixture;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
        return;
    }

    const mrMatch = url.pathname.match(/^\/api\/mr\/(\d+)$/);
    if (mrMatch && req.method === 'GET') {
        let mr = fixture.mrs.find((candidate) => String(candidate.id) === mrMatch[1]) || null;
        const user = url.searchParams.get('user');
        if (mr && user && myViewMrs([mr], user).length === 0) {
            mr = null;
        }
        res.writeHead(mr === null ? 404 : 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ mr }));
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
                configured: Boolean((safe.gitlab_url ?? settingsState.gitlab_url) && (safe.gitlab_group ?? settingsState.gitlab_group) && (Boolean(gitlab_token) || settingsState.has_sync_token)),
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
