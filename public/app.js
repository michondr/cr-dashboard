import { getMode, setMode, MODE_MEAN, MODE_MEDIAN } from './toggle.js';
import { renderMarkdown, stripMarkdownToPlainPreview } from './markdown.js';
import { Phase2UiController, showToast, loadPersonalPat, loadVerifiedPatUser } from './settings-ui.js';
import {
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
    renderKanbanBoard,
    patchKanbanCardInPlace,
    snapshotKanbanPlacement,
    captureScrollAnchor,
    restoreScrollAnchor,
    formatReturnedPill,
} from './kanban.js';
import {
    SIDEBAR_TAB_LEADERBOARD,
    SIDEBAR_TAB_GRAPHS,
    clampSidebarWidth,
    loadSidebarState,
    saveSidebarState,
    renderLeaderboard,
} from './sidebar.js';
import {
    loadTogglConfig,
    saveTogglConfig,
    resolveTogglWorkspaceId,
    resolveTogglProjectId,
    projectsForWorkspace,
    roundBillableMinutes,
    formatTimerClock,
    renderTemplateDescription,
    buildJiraIssueUrl,
    TogglTimerManager,
} from './toggl.js';
import {
    CrViewerController,
    collectAllDiscussionThreads,
    collectMyDiscussionThreads,
    buildNoteAvatarElement,
    copyTextToClipboard,
} from './cr-viewer.js';
import { setPullActivity, bumpPullDone, triggerApiShot } from './activity.js';
import {
    loadHiddenUsers,
    isUserHidden,
    formatExcludeUsersParam,
    filterVisibleUsers,
} from './hidden-users.js';
import { renderCiStatusIcon } from './ci-status.js';
import { createTargetMrPill, isNonDefaultTargetMr } from './stacked.js';

const REFRESH_MS = 60_000;

const REFRESH_INTERVAL_STORAGE_KEY = 'cr-dashboard-refresh-interval';
const REFRESH_INTERVAL_OPTIONS = [0, 60, 300, 900];
const DEFAULT_REFRESH_INTERVAL_SECONDS = 300;
const COLUMNS_STORAGE_KEY = 'cr-dashboard-columns-v2';

const TABLE_COLUMNS = [
    { key: 'project', label: 'Project', defaultWidth: 48, minWidth: 38 },
    { key: 'jira', label: 'Jira', defaultWidth: 84, minWidth: 66 },
    { key: 'title', label: 'Title', defaultWidth: 220, minWidth: 130 },
    { key: 'desc', label: 'Description', defaultWidth: 112, minWidth: 72 },
    { key: 'author', label: 'Author', defaultWidth: 118, minWidth: 84 },
    { key: 'state', label: 'Status', defaultWidth: 175, minWidth: 105 },
    { key: 'behind', label: 'Behind', defaultWidth: 96, minWidth: 76 },
    { key: 'age', label: 'Age', defaultWidth: 102, minWidth: 78 },
    { key: 'first', label: '1st App', defaultWidth: 92, minWidth: 70 },
    { key: 'approvers', label: 'Approvers', defaultWidth: 86, minWidth: 60 },
    { key: 'pipe', label: 'Pipe', defaultWidth: 42, minWidth: 34 },
    { key: 'commits', label: 'Commits', defaultWidth: 86, minWidth: 68 },
    { key: 'changes', label: 'Changes', defaultWidth: 92, minWidth: 68 },
];

// Frontend-only preference cookies. Unlike localStorage these travel with the
// origin on every request, so a returning visitor gets their last filter
// and draft setting back even after closing the tab.
const USER_COOKIE = 'cr-user';
const HIDE_DRAFTS_COOKIE = 'cr-hide-drafts';
const SHOW_MY_MRS_COOKIE = 'cr-show-my-mrs';
const COOKIE_MAX_AGE = 'max-age=31536000; path=/; samesite=lax';

function cookieValue(name) {
    const match = new RegExp(`(?:^|;\\s*)${name}=([^;]*)`).exec(document.cookie);

    return match ? decodeURIComponent(match[1]) : null;
}

function setCookie(name, value) {
    document.cookie = `${name}=${encodeURIComponent(value)}; ${COOKIE_MAX_AGE}`;
}

function deleteCookie(name) {
    document.cookie = `${name}=; path=/; max-age=0; samesite=lax`;
}

const MERCURE_URL = '/.well-known/mercure';
const SSE_ERROR_THRESHOLD = 3;
const PRESENCE_POLL_MS = 15_000;
const WATCHER_HEARTBEAT_MS = 30_000;
const WATCHER_CLIENT_STORAGE_KEY = 'cr-dashboard-watcher-client-id';

const COLORS = [
    '#5b9bd5',
    '#3fb950',
    '#f0883e',
    '#d29922',
    '#bc8cff',
    '#f778ba',
    '#76e3ea',
    '#7ee787',
    '#ffa198',
    '#e3b341',
];

const METRICS = {
    coverage: {
        title: 'Coverage %',
        kind: 'values',
        unit: 'percent',
        lowerBetter: false,
        tooltip: [
            'The share of MRs opened in the rolling 30-day window that this person reviewed (approval or discussion).',
            'A high value means the person reviews a large share of the team\'s MRs.',
            'Higher is better.',
        ],
    },
    time_to_review: {
        title: 'Time to review',
        kind: 'meanmedian',
        unit: 'seconds',
        lowerBetter: true,
        tooltip: [
            'The time from MR creation until the reviewer\'s first activity (approval or discussion), averaged over a trailing 30-day window.',
            'A low value means the reviewer responds fast.',
            'Lower is better.',
        ],
    },
    stale_count: {
        title: 'Stale MRs',
        kind: 'values',
        unit: 'count',
        lowerBetter: true,
        tooltip: [
            'How many of the person\'s MRs are open and older than 60 days on each plotted day.',
            'A high count means the person leaves MRs open for a long time.',
            'Lower is better.',
        ],
    },
    approvals_given: {
        title: 'Approvals given',
        kind: 'values',
        unit: 'count',
        lowerBetter: false,
        tooltip: [
            'The number of approvals the person gave in the trailing 30-day window.',
            'Shows the review load each person carries.',
            'Neither higher nor lower is better by itself; it reflects the team\'s division of work.',
        ],
    },
    time_to_first_approve: {
        title: 'Time to first approve',
        kind: 'meanmedian',
        unit: 'seconds',
        lowerBetter: true,
        tooltip: [
            'The time from MR creation until the first approval, owned by the first approver, averaged over a trailing 30-day window.',
            'A low value means the MR gets its first approval quickly.',
            'Lower is better.',
        ],
    },
    time_to_merge: {
        title: 'Time to merge',
        kind: 'meanmedian',
        unit: 'seconds',
        lowerBetter: true,
        tooltip: [
            'The time from MR creation until it is merged, per author, averaged over a trailing 30-day window.',
            'A low value means the person ships quickly.',
            'Lower is better.',
        ],
    },
    first_response_time: {
        title: 'First response time',
        kind: 'meanmedian',
        unit: 'seconds',
        lowerBetter: true,
        tooltip: [
            'The time from MR creation until the person\'s first discussion thread on that MR, averaged over a trailing 30-day window.',
            'A low value means the person reacts quickly.',
            'Lower is better.',
        ],
    },
    mr_size: {
        title: 'MR size',
        kind: 'meanmedian',
        unit: 'lines',
        lowerBetter: false,
        tooltip: [
            'The sum of additions and deletions over the MR\'s latest commits, per author, averaged over a trailing 30-day window.',
            'Large MRs are harder to review; the value reflects review difficulty.',
            'Neither higher nor lower is strictly better; smaller MRs are usually easier to review.',
        ],
    },
    merged_count: {
        title: 'Merged MR count',
        kind: 'values',
        unit: 'count',
        lowerBetter: false,
        tooltip: [
            'How many of the person\'s MRs were merged in the rolling 30-day window.',
            'Shows how much the person ships.',
            'Higher is generally better for throughput.',
        ],
    },
    discussions_started: {
        title: 'Discussions started',
        kind: 'values',
        unit: 'count',
        lowerBetter: false,
        tooltip: [
            'The number of discussion threads the person started in the trailing 30-day window.',
            'Shows how much written review feedback the person gives, complementing their approvals.',
            'Neither higher nor lower is better by itself; it reflects the depth of the person\'s reviews.',
        ],
    },
};

let state = {
    bucket: 'day',
    userId: readUserId(),
    hideDrafts: readHideDrafts(),
    showStale: loadShowStale(),
    showMyMrs: readShowMyMrs(),
    view: loadWorkspaceView(),
    sidebar: loadSidebarState(),
    focusedMetricKey: null,
    refreshIntervalSeconds: readRefreshInterval(),
    refreshDeadline: null,
    refreshCycleActive: false,
    refreshCycleTotal: 0,
    refreshCycleDone: 0,
    sseConnected: false,
    columns: loadColumnConfig(),
    hiddenUsers: loadHiddenUsers(),
};
let usersById = new Map();
let allUsers = [];
let leaderboardData = null;
let busyMrIds = new Set();
const pendingOptimisticMoves = new Map();
let refreshQueuedIds = new Set();
let refreshFetchingIds = new Set();
let sseErrorStreak = 0;
let kanbanSyncTimer = null;
let phase2Ui = null;
let crViewer = null;
let togglTimer = null;
let pendingTogglAction = null;

function defaultColumnConfig() {
    const cfg = { _order: TABLE_COLUMNS.map((c) => c.key) };
    for (const col of TABLE_COLUMNS) {
        cfg[col.key] = { width: col.defaultWidth, visible: true };
    }

    return cfg;
}

function loadColumnConfig() {
    const defaults = defaultColumnConfig();
    try {
        const raw = window.localStorage.getItem(COLUMNS_STORAGE_KEY);
        if (!raw) {
            return defaults;
        }
        const saved = JSON.parse(raw);
        if (!saved || typeof saved !== 'object') {
            return defaults;
        }
        const merged = { ...defaults };
        for (const col of TABLE_COLUMNS) {
            const item = saved[col.key];
            if (item && typeof item === 'object') {
                merged[col.key] = {
                    width: Number.isFinite(Number(item.width)) && Number(item.width) > 0
                        ? Number(item.width)
                        : col.defaultWidth,
                    visible: item.visible !== false,
                };
            }
        }
        const validKeys = new Set(TABLE_COLUMNS.map((c) => c.key));
        const rawOrder = Array.isArray(saved._order) ? saved._order.filter((k) => validKeys.has(k)) : [];
        const seen = new Set(rawOrder);
        for (const col of TABLE_COLUMNS) {
            if (!seen.has(col.key)) {
                rawOrder.push(col.key);
            }
        }
        merged._order = rawOrder;

        return merged;
    } catch {
        return defaults;
    }
}

function saveColumnConfig() {
    try {
        window.localStorage.setItem(COLUMNS_STORAGE_KEY, JSON.stringify(state.columns));
    } catch {
        // Ignore storage errors
    }
}

function getOrderedColumns() {
    const byKey = new Map(TABLE_COLUMNS.map((c) => [c.key, c]));
    const order = Array.isArray(state.columns._order)
        ? state.columns._order
        : TABLE_COLUMNS.map((c) => c.key);
    const out = [];
    const seen = new Set();
    for (const key of order) {
        if (byKey.has(key) && !seen.has(key)) {
            out.push(byKey.get(key));
            seen.add(key);
        }
    }
    for (const col of TABLE_COLUMNS) {
        if (!seen.has(col.key)) {
            out.push(col);
        }
    }

    return out;
}

function getVisibleColumns() {
    return getOrderedColumns().filter((c) => state.columns[c.key]?.visible !== false);
}

function computeNormalizedColumnPercents(visibleCols) {
    const weights = visibleCols.map((c) => Math.max(10, Number(state.columns[c.key]?.width) || c.defaultWidth));
    const total = weights.reduce((a, b) => a + b, 0) || 1;

    return weights.map((w) => (w / total) * 100);
}

function isNarrowViewport() {
    return window.innerWidth <= 1024;
}

function buildColumnTemplate(visibleCols) {
    if (isNarrowViewport()) {
        return visibleCols.map((c) => `${Math.max(c.minWidth, Math.round(Number(state.columns[c.key]?.width) || c.defaultWidth))}px`).join(' ');
    }
    const pcts = computeNormalizedColumnPercents(visibleCols);

    return pcts.map((p) => `minmax(0, ${p.toFixed(4)}%)`).join(' ');
}

function moveColumnOrder(fromKey, toKey, placeAfter = false) {
    if (!fromKey || !toKey || fromKey === toKey) {
        return false;
    }
    const order = getOrderedColumns().map((c) => c.key);
    const fromIdx = order.indexOf(fromKey);
    if (fromIdx === -1) {
        return false;
    }
    order.splice(fromIdx, 1);
    let toIdx = order.indexOf(toKey);
    if (toIdx === -1) {
        return false;
    }
    if (placeAfter) {
        toIdx += 1;
    }
    order.splice(toIdx, 0, fromKey);
    state.columns._order = order;
    saveColumnConfig();

    return true;
}

function stepColumnOrder(key, delta) {
    const order = getOrderedColumns().map((c) => c.key);
    const idx = order.indexOf(key);
    const nextIdx = idx + delta;
    if (idx === -1 || nextIdx < 0 || nextIdx >= order.length) {
        return false;
    }
    [order[idx], order[nextIdx]] = [order[nextIdx], order[idx]];
    state.columns._order = order;
    saveColumnConfig();

    return true;
}

function applyCurrentColumnTemplate() {
    const visibleCols = getVisibleColumns();
    const template = buildColumnTemplate(visibleCols);
    const header = document.getElementById('mr-header');
    if (header) {
        header.style.gridTemplateColumns = template;
    }
    for (const row of document.querySelectorAll('#mr-list .mr-row')) {
        row.style.gridTemplateColumns = template;
    }
}

function closeAllPopovers() {
    for (const id of ['refresh-menu', 'col-req-popover', 'col-picker-popover']) {
        const node = document.getElementById(id);
        if (node) {
            node.hidden = true;
        }
    }
    const refreshCaret = document.getElementById('btn-refresh-menu');
    if (refreshCaret) {
        refreshCaret.setAttribute('aria-expanded', 'false');
    }
    const pickerBtn = document.getElementById('btn-columns-picker');
    if (pickerBtn) {
        pickerBtn.setAttribute('aria-expanded', 'false');
    }
}

// Native EventSource subscription to the Mercure hub (item 6): replaces the
// 60s /api/data poll with targeted refetches driven by `data`-topic events
// while connected, and per-row queued/fetching/done visuals driven by
// `refresh`-topic events, plus `health` (VPN popup) and `system` (column
// requests & cron VPN failure alerts).
function connectRefreshStream() {
    if (typeof window.EventSource !== 'function') {
        return;
    }

    const params = new URLSearchParams();
    params.append('topic', 'refresh');
    params.append('topic', 'data');
    params.append('topic', 'health');
    params.append('topic', 'system');
    const source = new EventSource(`${MERCURE_URL}?${params.toString()}`);
    let hasConnectedOnce = false;

    source.onopen = () => {
        state.sseConnected = true;
        sseErrorStreak = 0;
        if (hasConnectedOnce) {
            refreshChartsAndMeta();
            pollRefreshStatus();
        }
        hasConnectedOnce = true;
    };

    source.onerror = () => {
        sseErrorStreak += 1;
        if (sseErrorStreak >= SSE_ERROR_THRESHOLD) {
            state.sseConnected = false;
        }
    };

    source.onmessage = (event) => {
        let payload;
        try {
            payload = JSON.parse(event.data);
        } catch {
            return;
        }
        handleRefreshEvent(payload);
    };
}

function refreshProgressRow(mrId) {
    return document.querySelector(`.mr-row[data-mr-id="${CSS.escape(String(mrId))}"]`);
}

function refreshProgressRows(mrId) {
    return [...document.querySelectorAll(`.mr-row[data-mr-id="${CSS.escape(String(mrId))}"]`)];
}

function refreshProgressCards(mrId) {
    return [...document.querySelectorAll(`.k-card[data-mr-id="${CSS.escape(String(mrId))}"]`)];
}

function preserveRowRefreshProgress(fromRow, toRow) {
    if (!fromRow || !toRow || !fromRow.style || !toRow.style) {
        return;
    }
    if (toRow.classList.contains('refresh-fetching')) {
        const val = fromRow.style.getPropertyValue('--refresh-progress');
        if (val) {
            toRow.style.setProperty('--refresh-progress', val);
        }
    }
}

function handleRefreshEvent(payload) {
    if (payload.type === 'health') {
        if (phase2Ui) {
            phase2Ui.handleHealthEvent(payload);
        }

        return;
    }

    if (
        payload.type === 'column_requests_changed'
        || payload.type === 'cron_failed'
        || payload.type === 'cron_error_dismissed'
    ) {
        if (phase2Ui) {
            phase2Ui.handleSystemEvent(payload);
        }

        return;
    }

    if (payload.type === 'api_call') {
        triggerApiShot(payload.service);

        return;
    }

    if (payload.type === 'cycle_started') {
        // Follow-up F1: mark every row & Kanban card the worker just queued so
        // the queue order is visible before the first progress event arrives.
        const queuedIds = new Set((payload.mr_ids || []).map(String));
        refreshQueuedIds = queuedIds;
        refreshFetchingIds = new Set();
        for (const row of document.querySelectorAll('.mr-row')) {
            row.classList.toggle('refresh-queued', queuedIds.has(row.dataset.mrId));
            row.classList.remove('refresh-fetching');
        }
        for (const card of document.querySelectorAll('.k-card')) {
            card.classList.toggle('refresh-queued', queuedIds.has(card.dataset.mrId));
            card.classList.remove('refresh-fetching');
        }
        setPullActivity({
            active: true,
            total: typeof payload.total === 'number' ? payload.total : queuedIds.size,
            done: 0,
            mode: payload.mode || 'incremental',
        });
        triggerApiShot('gitlab');

        return;
    }

    if (payload.type === 'cycle_done') {
        refreshQueuedIds = new Set();
        refreshFetchingIds = new Set();
        for (const elNode of document.querySelectorAll('.refresh-queued, .refresh-fetching')) {
            elNode.classList.remove('refresh-queued', 'refresh-fetching');
            elNode.style.removeProperty('--refresh-progress');
        }
        setPullActivity({ active: false });
        // Rows were already patched in place per `done` event; the charts and
        // header are refreshed once per cycle here rather than once per row.
        refreshChartsAndMeta();

        return;
    }

    if (payload.type === 'progress') {
        const idStr = String(payload.mr_id);
        refreshQueuedIds.delete(idStr);
        refreshFetchingIds.add(idStr);
        const expected = payload.requests_expected || 0;
        const ratio = expected > 0 ? payload.requests_done / expected : 0;
        const clamped = String(Math.min(1, Math.max(0, ratio)));
        for (const row of refreshProgressRows(payload.mr_id)) {
            row.classList.remove('refresh-queued');
            row.classList.add('refresh-fetching');
            row.style.setProperty('--refresh-progress', clamped);
        }
        for (const card of refreshProgressCards(payload.mr_id)) {
            card.classList.remove('refresh-queued');
            card.classList.add('refresh-fetching');
            card.style.setProperty('--refresh-progress', clamped);
        }
        setPullActivity({ active: true });
        triggerApiShot('gitlab');

        return;
    }

    if (payload.type === 'done') {
        const idStr = String(payload.mr_id);
        refreshQueuedIds.delete(idStr);
        refreshFetchingIds.delete(idStr);
        for (const row of refreshProgressRows(payload.mr_id)) {
            row.classList.remove('refresh-fetching', 'refresh-queued');
            row.style.removeProperty('--refresh-progress');
        }
        for (const card of refreshProgressCards(payload.mr_id)) {
            card.classList.remove('refresh-fetching', 'refresh-queued');
            card.style.removeProperty('--refresh-progress');
        }
        bumpPullDone();

        return;
    }

    if (payload.type === 'sync_complete') {
        refreshChartsAndMeta();

        return;
    }

    if (payload.type === 'changed' || payload.type === 'mr_updated' || payload.type === 'pipeline_updated') {
        if (payload.mr && crViewer && crViewer.isOpen()) {
            crViewer.syncOpenMrMetadata(payload.mr);
        }
        if (payload.mr_id != null) {
            refetchAndPatchRow(payload.mr_id);
        }
    }
}

function appendExcludeUsersParam(params) {
    const excluded = formatExcludeUsersParam(state.hiddenUsers);
    if (excluded) {
        params.set('exclude_users', excluded);
    }
}

function appendIncludeStaleParam(params) {
    if (state.showStale) {
        params.set('include_stale', '1');
    }
}

function buildDataFingerprint(data, bucket) {
    const excludeKey = formatExcludeUsersParam(state.hiddenUsers);
    const staleKey = state.showStale ? '1' : '0';
    const mrSig = (data.mrs || [])
        .map((m) => `${m.id}:${m.updated_at || ''}:${m.approvals_count ?? 0}:${m.state || ''}`)
        .join(',');
    return `${data.meta.last_sync_at}|${bucket}|${state.userId || ''}|${excludeKey}|${staleKey}|${mrSig}`;
}

function updateTableHeadingAndSummary() {
    const visibleRows = document.querySelectorAll('#mr-list .mr-row');
    const headingEl = document.getElementById('table-heading');
    if (headingEl) {
        headingEl.textContent = `Open Merge Requests (${visibleRows.length})`;
    }
    const returnedSummary = document.getElementById('table-returned-summary');
    if (returnedSummary) {
        const returnedCount = document.querySelectorAll('#mr-list .mr-row.is-returned-row').length;
        returnedSummary.hidden = returnedCount === 0;
        returnedSummary.textContent = `${returnedCount} returned after changes`;
    }
}

function scheduleKanbanSync() {
    if (kanbanSyncTimer !== null) {
        clearTimeout(kanbanSyncTimer);
    }
    kanbanSyncTimer = setTimeout(() => {
        kanbanSyncTimer = null;
        refreshChartsAndMeta();
    }, 350);
}

function syncMrIntoChartData(mrId, mr) {
    if (!chartData || !Array.isArray(chartData.mrs)) {
        return;
    }
    const numericId = Number(mrId);
    const prevLen = chartData.mrs.length;
    if (!mr || isDraftHidden(mr)) {
        chartData.mrs = chartData.mrs.filter((item) => Number(item.id) !== numericId);
    } else {
        const idx = chartData.mrs.findIndex((item) => Number(item.id) === numericId);
        if (idx >= 0) {
            chartData.mrs[idx] = mr;
        } else {
            chartData.mrs.push(mr);
        }
    }
    if (state.view === VIEW_KANBAN || chartData.mrs.length !== prevLen) {
        if (state.view === VIEW_KANBAN) {
            scheduleKanbanSync();
        }
    }
}

function syncOpenCrViewerFromList(mrs) {
    if (!crViewer || !crViewer.isOpen() || !Array.isArray(mrs)) {
        return;
    }
    const openId = crViewer.mr ? Number(crViewer.mr.id) : 0;
    if (!openId) {
        return;
    }
    const match = mrs.find((item) => Number(item.id) === openId);
    if (match) {
        crViewer.syncOpenMrMetadata(match);
    }
}

function getWatcherClientId() {
    try {
        const existing = window.sessionStorage.getItem(WATCHER_CLIENT_STORAGE_KEY);
        if (existing) {
            return existing;
        }
        const generated = (typeof window.crypto?.randomUUID === 'function')
            ? window.crypto.randomUUID()
            : `w-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        window.sessionStorage.setItem(WATCHER_CLIENT_STORAGE_KEY, generated);
        return generated;
    } catch {
        return `w-${Date.now()}`;
    }
}

const watcherClientId = getWatcherClientId();

async function sendWatcherHeartbeat() {
    try {
        const activeUser = state.userId
            ? (usersById.get(String(state.userId)) || allUsers.find((u) => String(u.id) === String(state.userId)) || null)
            : null;
        await fetch('/api/presence/watch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                client_id: watcherClientId,
                user_id: state.userId ? Number(state.userId) : null,
                username: activeUser ? (activeUser.username || null) : null,
                hidden_users: Array.isArray(state.hiddenUsers) ? state.hiddenUsers : [],
            }),
        });
    } catch {
        // Ignore transient offline heartbeat errors; next 30s tick retries.
    }
}

function sendWatcherLeaveBeacon() {
    try {
        const payload = JSON.stringify({ client_id: watcherClientId, action: 'leave' });
        if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
            navigator.sendBeacon(
                '/api/presence/watch',
                new Blob([payload], { type: 'application/json' }),
            );
        }
    } catch {
        // TTL auto-expires within 90s even if beacon is unavailable.
    }
}

async function pollPresence() {
    try {
        const response = await fetch('/api/presence');
        if (!response.ok) {
            return;
        }
        const body = await response.json();
        const node = document.getElementById('presence');
        const count = document.getElementById('presence-count');
        if (!node || !count || typeof body.online !== 'number') {
            return;
        }
        count.textContent = String(body.online);
        node.hidden = false;
    } catch {
        // Leave the last-known count (or stay hidden) until the next poll succeeds.
    }
}

// Removes a row that vanished (merged, closed, or dropped out of the "my
// view" filter) and refreshes whatever count renders it: the "(count)" suffix
// of its "My view" section heading, or the "N stale Merge Requests" link
// byline. The stale link+wrapper are removed outright when the last stale row
// goes.
function removeMrRow(row) {
    const section = row.closest('.mr-section');
    const wrapper = row.closest('.stale-wrapper');
    row.remove();

    if (section) {
        const heading = section.querySelector('.mr-section-heading');
        if (heading) {
            const text = heading.textContent || '';
            const paren = text.indexOf(' (');
            const label = paren === -1 ? text : text.slice(0, paren);
            heading.textContent = `${label} (${section.querySelectorAll('.mr-row').length})`;
        }
    }

    if (wrapper) {
        const link = wrapper.previousElementSibling;
        if (wrapper.querySelectorAll('.mr-row').length === 0) {
            wrapper.remove();
            if (link) {
                link.remove();
            }
        } else {
            updateStaleLinkText(link, wrapper);
        }
    }
}

// Refetches the dataset and swaps just the one changed row in place (no full
// list rebuild, no scroll-position loss). A row that disappeared (merged,
// closed) or dropped out of the "my view" filter (I approved it) is removed;
// a brand-new row not yet in the DOM is spliced into its sorted position live
// (follow-up F2).
async function refetchAndPatchRow(mrId) {
    try {
        // Pass the same "my view" & hidden-users filters as /api/data so a
        // `changed` event for an MR I just approved or from a hidden user is
        // answered with 404 and dropped instead of spliced back in.
        const params = new URLSearchParams();
        if (state.userId) {
            params.set('user', state.userId);
        }
        appendExcludeUsersParam(params);
        appendIncludeStaleParam(params);
        const query = params.toString();
        const response = await fetch(
            `/api/mr/${encodeURIComponent(String(mrId))}${query ? `?${query}` : ''}`,
        );
        if (!response.ok && response.status !== 404) {
            return;
        }
        const body = await response.json();
        const mr = body.mr;

        syncMrIntoChartData(mrId, mr);
        if (mr && crViewer && crViewer.isOpen()) {
            crViewer.syncOpenMrMetadata(mr);
        }

        if (state.view === VIEW_KANBAN && mr && !isDraftHidden(mr)) {
            const kanbanEl = document.getElementById('kanban-surface');
            if (kanbanEl) {
                patchKanbanCardInPlace(kanbanEl, mr, {
                    jiraUrl: state.jiraUrl || '',
                    busy: busyMrIds.has(mr.id),
                    refreshQueued: refreshQueuedIds.has(String(mr.id)),
                    refreshFetching: refreshFetchingIds.has(String(mr.id)),
                    onApproveMr: (item) => submitReviewAction(item, 'approve'),
                    onRequestChangesMr: (item) => submitReviewAction(item, 'request_changes'),
                    onOpenMr: (item) => {
                        void openMrInCrViewer(item);
                    },
                    onOpenTargetMr: (targetMr) => openTargetMrByRef(targetMr),
                    elapsedSec: togglTimer ? togglTimer.getElapsed(mr.id) : 0,
                    seenCount: crViewer ? crViewer.getSeenCountForMr(mr.id) : 0,
                    renderPipeline,
                    avatarImage,
                });
            }
        }

        const tableScrollWrap = document.getElementById('table-scroll-wrap');
        const tableSnap = captureScrollAnchor(tableScrollWrap, '.mr-row[data-mr-id]');
        const existingRow = refreshProgressRow(mrId);
        // 404 / null: no longer cached or no longer open. A draft that the
        // "Hide drafts" checkbox filters out is treated the same way, so a
        // row that just became a draft disappears live. Drop the row and
        // refresh the count that renders it.
        if (!mr || isDraftHidden(mr)) {
            if (existingRow) {
                removeMrRow(existingRow);
            }
            updateTableHeadingAndSummary();
            restoreScrollAnchor(tableScrollWrap, tableSnap, '.mr-row[data-mr-id]');

            return;
        }

        if (existingRow) {
            const nextRow = renderMrRow(mr, mr.stale === true);
            preserveRowRefreshProgress(existingRow, nextRow);
            existingRow.replaceWith(nextRow);
        } else {
            spliceNewMrRow(mr);
        }
        updateTableHeadingAndSummary();
        restoreScrollAnchor(tableScrollWrap, tableSnap, '.mr-row[data-mr-id]');
    } catch {
        // Offline or the API is unreachable; the row keeps its last-known state.
    }
}

function readHideDrafts() {
    const fromCookie = cookieValue(HIDE_DRAFTS_COOKIE);
    if (fromCookie !== null) {
        return fromCookie === '1';
    }
    const stored = loadHideDraftsPref();
    return stored === true;
}

function saveHideDrafts(hidden) {
    saveHideDraftsPref(hidden);
    setCookie(HIDE_DRAFTS_COOKIE, hidden ? '1' : '0');
}

function readShowMyMrs() {
    const fromCookie = cookieValue(SHOW_MY_MRS_COOKIE);
    if (fromCookie !== null) {
        return fromCookie !== '0';
    }
    return loadShowMyMrs();
}

function saveShowMyMrsPref(show) {
    const normalized = saveShowMyMrs(show);
    setCookie(SHOW_MY_MRS_COOKIE, normalized ? '1' : '0');
    return normalized;
}

function syncTopbarToggleButtons() {
    const hideBtn = document.getElementById('hide-drafts');
    if (hideBtn) {
        hideBtn.classList.toggle('is-active', Boolean(state.hideDrafts));
        hideBtn.setAttribute('aria-pressed', String(Boolean(state.hideDrafts)));
    }
    const myMrsBtn = document.getElementById('btn-show-my-mrs');
    if (myMrsBtn) {
        const hasUser = Boolean(state.userId);
        myMrsBtn.disabled = !hasUser;
        myMrsBtn.classList.toggle('is-active', hasUser && Boolean(state.showMyMrs));
        myMrsBtn.setAttribute('aria-pressed', String(hasUser && Boolean(state.showMyMrs)));
        myMrsBtn.title = hasUser
            ? 'Show or hide your authored MRs in Table and Kanban'
            : 'Select a reviewer to show or hide your authored MRs in Table and Kanban';
    }
}

function syncAggModeSwitch() {
    const mode = getMode();
    document.querySelectorAll('#agg-mode-switch .seg-option').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.agg === mode);
    });
}

function applyWorkspaceView() {
    document.querySelectorAll('#view-switch .seg-option').forEach((btn) => {
        const active = btn.dataset.view === state.view;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
    });

    const tableEl = document.getElementById('table-surface');
    const kanbanEl = document.getElementById('kanban-surface');
    if (tableEl) {
        tableEl.hidden = state.view !== VIEW_TABLE;
    }
    if (kanbanEl) {
        kanbanEl.hidden = state.view !== VIEW_KANBAN;
    }

    if (state.view === VIEW_KANBAN && chartData) {
        renderKanban();
    } else if (state.view === VIEW_TABLE) {
        applyCurrentColumnTemplate();
    }
}

function applySidebarLayout() {
    const ws = document.getElementById('workspace');
    const sidebar = document.getElementById('right-sidebar');
    const resizer = document.getElementById('sidebar-resizer');
    const toggle = document.getElementById('btn-sidebar-toggle');
    const collapsed = state.sidebar.collapsed;
    const width = clampSidebarWidth(state.sidebar.width, window.innerWidth);
    state.sidebar.width = width;

    if (ws) {
        ws.classList.toggle('sidebar-collapsed', collapsed);
    }
    if (sidebar) {
        sidebar.hidden = collapsed;
        sidebar.style.width = `${width}px`;
    }
    if (resizer) {
        resizer.hidden = collapsed;
    }
    if (toggle) {
        toggle.classList.toggle('is-active', !collapsed);
        toggle.setAttribute('aria-expanded', String(!collapsed));
    }

    applyCurrentColumnTemplate();
}

function initSidebarResizer() {
    const resizer = document.getElementById('sidebar-resizer');
    if (!resizer) {
        return;
    }
    let dragging = false;

    resizer.addEventListener('pointerdown', (e) => {
        if (state.sidebar.collapsed) {
            return;
        }
        dragging = true;
        resizer.classList.add('is-dragging');
        document.body.style.cursor = 'col-resize';
        try {
            resizer.setPointerCapture(e.pointerId);
        } catch {
            // Synthetic pointer events in tests may not have an active pointer id
        }
    });

    resizer.addEventListener('pointermove', (e) => {
        if (!dragging) {
            return;
        }
        state.sidebar.width = clampSidebarWidth(window.innerWidth - e.clientX, window.innerWidth);
        applySidebarLayout();
    });

    const stop = (e) => {
        if (!dragging) {
            return;
        }
        dragging = false;
        resizer.classList.remove('is-dragging');
        document.body.style.cursor = '';
        try {
            resizer.releasePointerCapture(e.pointerId);
        } catch {
            // Ignore
        }
        saveSidebarState(state.sidebar);
        applyCurrentColumnTemplate();
    };

    resizer.addEventListener('pointerup', stop);
    resizer.addEventListener('pointercancel', stop);
}

function renderSidebarTabs() {
    document.querySelectorAll('#sidebar-tab-switch .seg-option').forEach((btn) => {
        const active = btn.dataset.tab === state.sidebar.tab;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
    });
    syncAggModeSwitch();

    const lbPane = document.getElementById('sidebar-leaderboard');
    const graphsPane = document.getElementById('stats-panel');
    const isGraphs = state.sidebar.tab === SIDEBAR_TAB_GRAPHS;
    if (lbPane) {
        lbPane.hidden = isGraphs;
    }
    if (graphsPane) {
        graphsPane.hidden = !isGraphs;
    }

    if (isGraphs) {
        if (chartData) {
            if (charts.length === 0) {
                renderStats(chartData);
            } else {
                // Ensure visible uPlot instances adapt to the sidebar width
                for (const chart of charts) {
                    if (chart && chart.root && chart.root.parentElement) {
                        const w = chart.root.parentElement.clientWidth;
                        const h = chart.root.parentElement.clientHeight;
                        if (w > 0 && h > 0) {
                            chart.setSize({ width: w, height: h });
                        }
                    }
                }
            }
        }
    } else {
        renderSidebarLeaderboard();
    }
}

function renderSidebarLeaderboard() {
    const lbPane = document.getElementById('sidebar-leaderboard');
    if (!lbPane) {
        return;
    }
    const sidebarBody = document.getElementById('sidebar-body');
    const savedScrollTop = sidebarBody ? sidebarBody.scrollTop : 0;
    renderLeaderboard(lbPane, {
        leaderboard: leaderboardData,
        mode: getMode(),
        selectedUserId: state.userId,
        showNeutral: state.sidebar.showNeutral,
        onToggleNeutral: () => {
            state.sidebar.showNeutral = !state.sidebar.showNeutral;
            saveSidebarState(state.sidebar);
            renderSidebarLeaderboard();
        },
        colorForUser,
        avatarImage,
    });
    if (sidebarBody) {
        sidebarBody.scrollTop = savedScrollTop;
    }
}

async function loadLeaderboard() {
    try {
        const params = new URLSearchParams({ mode: getMode() });
        appendExcludeUsersParam(params);
        const response = await fetch(`/api/leaderboard?${params.toString()}`);
        if (!response.ok) {
            return;
        }
        leaderboardData = await response.json();
        if (state.sidebar.tab === SIDEBAR_TAB_LEADERBOARD) {
            renderSidebarLeaderboard();
        }
    } catch {
        // Keep last-known leaderboard until next refresh
    }
}

function renderKanban() {
    const container = document.getElementById('kanban-surface');
    if (!container || !chartData) {
        return;
    }
    renderKanbanBoard(container, {
        data: chartData,
        userId: state.userId,
        hideDrafts: state.hideDrafts,
        showStale: state.showStale,
        showAuthoredStrip: state.showMyMrs,
        jiraUrl: state.jiraUrl || '',
        busyMrIds,
        optimisticMoves: pendingOptimisticMoves,
        refreshQueuedIds,
        refreshFetchingIds,
        onSelectUser: (uid) => {
            state.userId = uid || null;
            const select = document.getElementById('user-filter-select');
            if (select) {
                select.value = state.userId || '';
            }
            setUrlUser(state.userId);
            saveUserId(state.userId);
            syncTopbarToggleButtons();
            sendWatcherHeartbeat();
            lastRenderedFingerprint = null;
            loadData(state.bucket);
        },
        onToggleShowStale: () => {
            state.showStale = saveShowStale(!state.showStale);
            lastRenderedFingerprint = null;
            loadData(state.bucket);
        },
        onClearApproved: () => clearStandupApproved(),
        onClearMerged: () => clearMergedKanban(),
        onApproveMr: (mr) => submitReviewAction(mr, 'approve'),
        onRequestChangesMr: (mr) => submitReviewAction(mr, 'request_changes'),
        onOpenMr: (mr) => {
            void openMrInCrViewer(mr);
        },
        onOpenTargetMr: (targetMr) => openTargetMrByRef(targetMr),
        getMrTimerElapsed: (mrId) => (togglTimer ? togglTimer.getElapsed(mrId) : 0),
        getMrSeenCount: (mrId) => (crViewer ? crViewer.getSeenCountForMr(mrId) : 0),
        renderPipeline,
        avatarImage,
    });
}

async function openTargetMrByRef(targetMr) {
    if (!targetMr || targetMr.id == null) return;
    const targetId = Number(targetMr.id);

    const found = await findOrFetchMrById(targetId);
    if (found && crViewer) {
        await openMrInCrViewer(found, { historyMode: 'push' });
        return;
    }

    if (targetMr.web_url) {
        window.open(targetMr.web_url, '_blank', 'noopener,noreferrer');
    } else {
        showToast(`Target MR !${targetMr.iid || targetId} is not open locally.`, 'info');
    }
}

async function clearStandupApproved() {
    if (!state.userId) {
        return;
    }
    try {
        const excluded = formatExcludeUsersParam(state.hiddenUsers);
        const query = excluded ? `?exclude_users=${encodeURIComponent(excluded)}` : '';
        const response = await fetch(`/api/standup/clear${query}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ user_id: Number(state.userId) }),
        });
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        const body = await response.json();
        if (chartData && body.kanban) {
            chartData.kanban = body.kanban;
        }
        renderKanban();
        showToast(
            `Cleared ${body.cleared_count ?? 0} approved MR${body.cleared_count === 1 ? '' : 's'}.`,
            'info',
        );
    } catch (error) {
        showToast(`Failed to clear approved list: ${error.message}`, 'fail');
    }
}

async function clearMergedKanban() {
    if (!state.userId) {
        return;
    }
    try {
        const excluded = formatExcludeUsersParam(state.hiddenUsers);
        const query = excluded ? `?exclude_users=${encodeURIComponent(excluded)}` : '';
        const response = await fetch(`/api/standup/clear-merged${query}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ user_id: Number(state.userId) }),
        });
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        const body = await response.json();
        if (chartData && body.kanban) {
            chartData.kanban = body.kanban;
        }
        renderKanban();
        showToast(
            `Cleared ${body.cleared_count ?? 0} merged MR${body.cleared_count === 1 ? '' : 's'}.`,
            'info',
        );
    } catch (error) {
        showToast(`Failed to clear merged list: ${error.message}`, 'fail');
    }
}

function beginOptimisticKanbanMove(mr, action) {
    const targetCol = action === 'approve'
        ? 'approved'
        : (action === 'request_changes' ? 'rejected' : null);
    if (!mr || mr.id == null || !targetCol || !state.userId) {
        return null;
    }
    const mrId = Number(mr.id);
    const placement = snapshotKanbanPlacement(chartData && chartData.kanban, mrId);
    const entry = {
        mr,
        action,
        targetCol,
        userId: String(state.userId),
        originalCol: placement.originalCol,
        originalIndex: placement.originalIndex,
    };
    pendingOptimisticMoves.set(mrId, entry);
    renderKanban();
    return entry;
}

function clearOptimisticKanbanMove(mrId, { rerender = true } = {}) {
    const numericId = Number(mrId);
    const had = pendingOptimisticMoves.delete(numericId);
    if (rerender && had) {
        renderKanban();
    }
    return had;
}

async function submitReviewAction(mr, action, { silent = false, openSettingsOnAuthError = true } = {}) {
    const pat = loadPersonalPat().trim();
    if (!pat) {
        clearOptimisticKanbanMove(mr.id, { rerender: true });
        const msg = 'Personal GitLab PAT required — add it in Settings → Connections & Auth.';
        if (!silent) {
            showToast(msg, 'warn');
        }
        if (openSettingsOnAuthError && phase2Ui) {
            phase2Ui.openSettingsModal('gitlab', false);
        }
        return { ok: false, authError: true, error: msg };
    }

    busyMrIds.add(mr.id);
    renderKanban();

    const endpoint = action === 'approve'
        ? `/api/mrs/${encodeURIComponent(String(mr.id))}/approve`
        : `/api/mrs/${encodeURIComponent(String(mr.id))}/request-changes`;

    try {
        triggerApiShot('gitlab');
        const response = await fetch(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-GitLab-Token': pat,
            },
            body: JSON.stringify({}),
        });
        const body = await response.json().catch(() => ({}));

        if (body.vpn_down) {
            clearOptimisticKanbanMove(mr.id, { rerender: false });
            const errMsg = body.error || 'GitLab unreachable — VPN may be down.';
            if (phase2Ui) {
                phase2Ui.handleHealthEvent({
                    reachable: false,
                    vpn_down: true,
                    auth_error: false,
                    status_code: body.status_code || response.status,
                    error: errMsg,
                    checked_at: new Date().toISOString(),
                });
            }
            return { ok: false, vpnDown: true, error: errMsg };
        }

        if (!response.ok || !body.ok) {
            clearOptimisticKanbanMove(mr.id, { rerender: false });
            const errMsg = body.error || `Action failed (HTTP ${response.status})`;
            const mrState = typeof body.mr_state === 'string' ? body.mr_state : null;
            if (mrState === 'merged' || mrState === 'closed') {
                mr.state = mrState;
                if (crViewer && crViewer.isOpen() && Number(crViewer.mr?.id) === Number(mr.id)) {
                    crViewer.syncOpenMrMetadata(mr);
                }
                lastRenderedFingerprint = null;
                void loadData(state.bucket);
            }
            if (!silent) {
                showToast(errMsg, 'fail');
            }
            if (body.auth_error && openSettingsOnAuthError && phase2Ui) {
                phase2Ui.openSettingsModal('gitlab', false);
            }
            return {
                ok: false,
                authError: Boolean(body.auth_error),
                errorCode: body.error_code || null,
                mrState,
                error: errMsg,
            };
        }

        if (chartData && body.kanban) {
            chartData.kanban = body.kanban;
        }
        clearOptimisticKanbanMove(mr.id, { rerender: false });
        renderKanban();
        if (!silent) {
            showToast(
                action === 'approve'
                    ? `Approved !${mr.iid} — moved to Approved.`
                    : `Requested changes on !${mr.iid} — moved to Rejected.`,
                action === 'approve' ? 'ok' : 'warn',
            );
        }
        lastRenderedFingerprint = null;
        await loadData(state.bucket);
        return { ok: true };
    } catch (error) {
        clearOptimisticKanbanMove(mr.id, { rerender: false });
        const errMsg = `Review action failed: ${error.message}`;
        if (!silent) {
            showToast(errMsg, 'fail');
        }
        return { ok: false, error: errMsg };
    } finally {
        busyMrIds.delete(mr.id);
        renderKanban();
    }
}

// The "Hide drafts" checkbox removes every draft MR from the list, including
// drafts in the stale group. Applies to the full view and to "My view".
function isDraftHidden(mr) {
    return state.hideDrafts && mr.draft === true;
}

function readRefreshInterval() {
    let raw = null;
    try {
        raw = window.localStorage.getItem(REFRESH_INTERVAL_STORAGE_KEY);
    } catch {
        raw = null;
    }
    if (raw === null) {
        return DEFAULT_REFRESH_INTERVAL_SECONDS;
    }

    const stored = Number(raw);

    return REFRESH_INTERVAL_OPTIONS.includes(stored) ? stored : DEFAULT_REFRESH_INTERVAL_SECONDS;
}

function saveRefreshInterval(seconds) {
    try {
        window.localStorage.setItem(REFRESH_INTERVAL_STORAGE_KEY, String(seconds));
    } catch {
        // localStorage unavailable (private mode, etc.) — the in-memory value still works.
    }
}

function resetRefreshDeadline() {
    state.refreshDeadline = state.refreshIntervalSeconds > 0
        ? Date.now() + state.refreshIntervalSeconds * 1000
        : null;
}

function renderRefreshIntervalControl() {
    const group = document.getElementById('refresh-interval');
    if (!group) {
        return;
    }
    for (const button of group.querySelectorAll('.seg-option')) {
        button.classList.toggle('active', Number(button.dataset.value) === state.refreshIntervalSeconds);
    }
}

function formatCountdown(seconds) {
    const clamped = Math.max(0, Math.round(seconds));
    const mm = String(Math.floor(clamped / 60)).padStart(2, '0');
    const ss = String(clamped % 60).padStart(2, '0');

    return `${mm}:${ss}`;
}

async function triggerRefresh(mode = 'incremental') {
    const normalizedMode = mode === 'full' ? 'full' : 'incremental';
    setPullActivity({ active: true, total: 0, done: 0, mode: normalizedMode });
    triggerApiShot('gitlab');
    try {
        const params = new URLSearchParams({ mode: normalizedMode });
        if (state.userId) {
            params.set('user', state.userId);
        }
        appendExcludeUsersParam(params);
        await fetch(`/api/refresh?${params.toString()}`, { method: 'POST' });
        showToast(
            normalizedMode === 'full'
                ? 'Started full refresh'
                : 'Started incremental refresh',
            'info',
        );
    } catch {
        // Offline or the API is unreachable; the next tick retries.
    }
    resetRefreshDeadline();
    pollRefreshStatus();
}

async function pollRefreshStatus() {
    try {
        const response = await fetch('/api/refresh');
        if (!response.ok) {
            return;
        }
        const status = await response.json();
        state.refreshCycleActive = Boolean(status.active);
        state.refreshCycleTotal = status.total || 0;
        state.refreshCycleDone = status.done || 0;
        setPullActivity({
            active: state.refreshCycleActive,
            total: state.refreshCycleTotal,
            done: state.refreshCycleDone,
            mode: status.mode || 'incremental',
        });
        if (state.refreshCycleActive) {
            setTimeout(pollRefreshStatus, 1000);
        } else if (state.refreshCycleTotal > 0 && !state.sseConnected) {
            // Without SSE the per-row patches never arrived; do a full reload.
            // With SSE the rows are already current and cycle_done refreshes
            // the charts, so nothing to do here.
            loadData(state.bucket);
        }
    } catch {
        state.refreshCycleActive = false;
        setPullActivity({ active: false });
    }
}

// Reconciles the Table DOM against the authoritative `/api/data` payload
// without losing scroll position: adds any MRs whose per-MR `changed` SSE
// event was missed, removes vanished/hidden rows, and refreshes counts.
function reconcileMrList(data) {
    const container = document.getElementById('mr-list');
    if (!container) {
        return;
    }
    const tableScrollWrap = document.getElementById('table-scroll-wrap');
    const tableSnap = captureScrollAnchor(tableScrollWrap, '.mr-row[data-mr-id]');

    const expectedMrs = (data.mrs || []).filter((mr) => {
        if (isDraftHidden(mr)) return false;
        if (state.userId) {
            if (String(mr.author.id) === state.userId) {
                return Boolean(state.showMyMrs);
            }
            if (mr.stale && !state.showStale) {
                return false;
            }
        }
        return true;
    });
    const expectedById = new Map(expectedMrs.map((mr) => [String(mr.id), mr]));

    const sections = [...container.querySelectorAll('.mr-section')];
    const hasSections = sections.length > 0;
    const hasAuthoredSection = sections.some((s) => (s.querySelector('.mr-section-heading')?.textContent || '').startsWith('Authored by me ('));
    const structureMatches = state.userId
        ? (hasSections && hasAuthoredSection === Boolean(state.showMyMrs))
        : !hasSections;
    if (!structureMatches) {
        renderMrList(data);
        restoreScrollAnchor(tableScrollWrap, tableSnap, '.mr-row[data-mr-id]');
        return;
    }

    for (const row of [...container.querySelectorAll('.mr-row')]) {
        const id = row.dataset.mrId || '';
        if (!expectedById.has(id)) {
            removeMrRow(row);
        }
    }

    for (const mr of expectedMrs) {
        const existingRow = refreshProgressRow(mr.id);
        if (existingRow) {
            const nextRow = renderMrRow(mr, mr.stale === true);
            preserveRowRefreshProgress(existingRow, nextRow);
            existingRow.replaceWith(nextRow);
        } else {
            spliceNewMrRow(mr);
        }
    }

    updateTableHeadingAndSummary();
    restoreScrollAnchor(tableScrollWrap, tableSnap, '.mr-row[data-mr-id]');
}

// Refetches the dataset to update the charts, header, user list, Kanban,
// Leaderboard, and reconcile any missed MR rows in place without losing
// scroll position.
async function refreshChartsAndMeta() {
    try {
        const params = new URLSearchParams({ bucket: state.bucket });
        if (state.userId) {
            params.set('user', state.userId);
        }
        appendExcludeUsersParam(params);
        appendIncludeStaleParam(params);
        const response = await fetch(`/api/data?${params.toString()}`);
        if (!response.ok) {
            return;
        }
        const data = await response.json();
        state.jiraUrl = data.meta.jira_url || '';
        allUsers = data.all_users || data.users || [];
        usersById = new Map((data.users || []).map((user) => [String(user.id), user]));
        buildColorMap(data.users || []);
        chartData = data;
        lastRenderedFingerprint = buildDataFingerprint(data, state.bucket);
        renderHeader(data);
        renderUserFilter(data);
        reconcileMrList(data);
        syncOpenCrViewerFromList(data.mrs);
        if (state.sidebar.tab === SIDEBAR_TAB_GRAPHS) {
            renderStats(data);
        }
        if (state.view === VIEW_KANBAN) {
            renderKanban();
        }
        loadLeaderboard();
    } catch {
        // Offline; the next cycle or poll retries.
    }
}

function tickRefreshCountdown() {
    const button = document.getElementById('refresh-countdown');
    if (!button) {
        return;
    }

    button.classList.toggle('is-refreshing', state.refreshCycleActive);

    const syncNow = document.getElementById('refresh-now');
    if (syncNow) {
        syncNow.disabled = state.refreshCycleActive;
    }
    const refreshCaret = document.getElementById('btn-refresh-menu');
    if (refreshCaret) {
        refreshCaret.disabled = state.refreshCycleActive;
    }

    if (state.refreshCycleActive) {
        button.textContent = `refreshing ${state.refreshCycleDone}/${state.refreshCycleTotal}`;

        return;
    }

    if (state.refreshDeadline === null) {
        button.textContent = 'Off';

        return;
    }

    const remaining = (state.refreshDeadline - Date.now()) / 1000;
    if (remaining <= 0) {
        triggerRefresh();
        button.textContent = formatCountdown(state.refreshIntervalSeconds);

        return;
    }

    button.textContent = formatCountdown(remaining);
}
let charts = [];
let chartData = null;
let colorByUserId = new Map();
let lastRenderedFingerprint = null;

// A single global color mapping, assigned once per data load from the same
// ordering as the user dropdown (mr_count DESC, name ASC). Keeping the
// mapping keyed by user id (not by per-chart series index) means the same
// person gets the same color in every chart and in the hover tooltip, even
// when they are absent from some charts.
function buildColorMap(users) {
    colorByUserId = new Map();
    (users || []).forEach((user, index) => {
        colorByUserId.set(String(user.id), COLORS[index % COLORS.length]);
    });
}

function colorForUser(id) {
    return colorByUserId.get(String(id)) || COLORS[0];
}

function readUserIdFromUrl() {
    const raw = new URLSearchParams(window.location.search).get('user');
    return raw && /^\d+$/.test(raw) ? raw : null;
}

// The "My view" filter is resolved in priority order: an explicit `?user=<id>`
// in the URL wins (so bookmarked/shared links always reapply the filter), then
// the last choice persisted in the cookie (so returning to the bare domain
// restores the previous view). Whatever is resolved is persisted back to the
// cookie so the bare-domain visit keeps working.
function readUserId() {
    const fromUrl = readUserIdFromUrl();
    if (fromUrl) {
        return fromUrl;
    }
    const fromCookie = cookieValue(USER_COOKIE);

    return fromCookie && /^\d+$/.test(fromCookie) ? fromCookie : null;
}

function saveUserId(userId) {
    if (userId) {
        setCookie(USER_COOKIE, userId);
    } else {
        deleteCookie(USER_COOKIE);
    }
}

function setUrlUser(userId) {
    const url = new URL(window.location.href);
    if (userId) {
        url.searchParams.set('user', userId);
    } else {
        url.searchParams.delete('user');
    }
    history.replaceState(history.state, '', url.toString());
}

const recentlyOpenedMrs = new Map();
let pendingInitialMrRef = null;
let popstateToken = 0;

function readMrRefFromUrl(search = window.location.search) {
    const params = new URLSearchParams(search);
    const rawMr = params.get('mr');
    if (!rawMr || !/^\d+$/.test(rawMr)) return null;
    const iid = Number(rawMr);
    if (iid <= 0) return null;
    const rawProject = params.get('project');
    const projectId = rawProject && /^\d+$/.test(rawProject) && Number(rawProject) > 0
        ? Number(rawProject)
        : null;
    return { iid, projectId };
}

function getAllLocalMrs() {
    const byId = new Map();
    if (chartData) {
        for (const m of chartData.mrs || []) {
            if (m && m.id != null) byId.set(Number(m.id), m);
        }
        const kb = chartData.kanban;
        if (kb) {
            for (const list of [kb.rejected, kb.needs_review, kb.approved_standup, kb.merged, kb.authored]) {
                for (const m of list || []) {
                    if (m && m.id != null) byId.set(Number(m.id), m);
                }
            }
        }
    }
    for (const m of recentlyOpenedMrs.values()) {
        if (m && m.id != null && !byId.has(Number(m.id))) {
            byId.set(Number(m.id), m);
        }
    }
    return Array.from(byId.values());
}

function isMrIidAmbiguousLocally(iid, projectId) {
    if (!iid || !projectId) return false;
    for (const m of getAllLocalMrs()) {
        const mIid = Number(m.iid);
        const mProj = Number(m.project?.id ?? m.project_id ?? 0);
        if (mIid === Number(iid) && mProj > 0 && mProj !== Number(projectId)) {
            return true;
        }
    }
    return false;
}

function syncUrlMr(mrOrNull, { mode = 'push' } = {}) {
    if (mode === 'none') return;
    let targetIid = null;
    let targetProjectId = null;
    if (mrOrNull && typeof mrOrNull === 'object') {
        const candidateIid = Number(mrOrNull.iid ?? mrOrNull.id);
        if (candidateIid > 0) {
            targetIid = candidateIid;
            const proj = Number(mrOrNull.project?.id ?? mrOrNull.project_id ?? 0);
            if (proj > 0 && isMrIidAmbiguousLocally(targetIid, proj)) {
                targetProjectId = proj;
            }
        }
    } else if (mrOrNull != null && Number(mrOrNull) > 0) {
        targetIid = Number(mrOrNull);
    }

    const currentRef = readMrRefFromUrl();
    const currentIid = currentRef ? currentRef.iid : null;
    const currentProjectId = currentRef ? currentRef.projectId : null;
    if (targetIid === currentIid && targetProjectId === currentProjectId) {
        if (mode === 'replace') {
            history.replaceState(
                { ...(history.state || {}), mrIid: targetIid, mrProjectId: targetProjectId },
                '',
                window.location.href,
            );
        }
        return;
    }
    const url = new URL(window.location.href);
    if (targetIid !== null) {
        url.searchParams.set('mr', String(targetIid));
        if (targetProjectId !== null) {
            url.searchParams.set('project', String(targetProjectId));
        } else {
            url.searchParams.delete('project');
        }
    } else {
        url.searchParams.delete('mr');
        url.searchParams.delete('project');
    }
    const nextState = { ...(history.state || {}), mrIid: targetIid, mrProjectId: targetProjectId };
    if (mode === 'replace') {
        history.replaceState(nextState, '', url.toString());
    } else {
        history.pushState(nextState, '', url.toString());
    }
}

function findLocalMrById(mrId) {
    const targetId = Number(mrId);
    if (!targetId) return null;
    if (chartData) {
        for (const m of chartData.mrs || []) {
            if (Number(m.id) === targetId) return m;
        }
        const kb = chartData.kanban;
        if (kb) {
            for (const list of [kb.rejected, kb.needs_review, kb.approved_standup, kb.merged, kb.authored]) {
                for (const m of list || []) {
                    if (Number(m.id) === targetId) return m;
                }
            }
        }
    }
    return recentlyOpenedMrs.get(targetId) || null;
}

function findLocalMrByIid(iid, projectId = null) {
    const targetIid = Number(iid);
    if (!targetIid) return null;
    const matches = getAllLocalMrs().filter((m) => {
        if (Number(m.iid) !== targetIid) return false;
        if (projectId != null) {
            const mProj = Number(m.project?.id ?? m.project_id ?? 0);
            return mProj === Number(projectId);
        }
        return true;
    });
    if (matches.length === 0) return null;
    matches.sort((a, b) => {
        const aOpen = a.state === 'opened' ? 1 : 0;
        const bOpen = b.state === 'opened' ? 1 : 0;
        if (aOpen !== bOpen) return bOpen - aOpen;
        return Number(b.id) - Number(a.id);
    });
    return matches[0];
}

async function findOrFetchMrById(mrId) {
    const local = findLocalMrById(mrId);
    if (local) return local;
    try {
        const resp = await fetch(`/api/mr/${encodeURIComponent(String(mrId))}?include_stale=1`);
        if (resp.ok) {
            const body = await resp.json().catch(() => null);
            if (body && body.mr) {
                recentlyOpenedMrs.set(Number(body.mr.id), body.mr);
                return body.mr;
            }
        }
    } catch {
        // Ignore network errors here; caller handles null
    }
    return null;
}

async function findOrFetchMrByIid(iid, projectId = null) {
    const local = findLocalMrByIid(iid, projectId);
    if (local) return local;
    try {
        const params = new URLSearchParams();
        if (projectId != null) params.set('project', String(projectId));
        if (state.userId) params.set('user', String(state.userId));
        const qs = params.toString();
        const resp = await fetch(`/api/mr/by-iid/${encodeURIComponent(String(iid))}${qs ? `?${qs}` : ''}`);
        if (resp.ok) {
            const body = await resp.json().catch(() => null);
            if (body && body.mr) {
                recentlyOpenedMrs.set(Number(body.mr.id), body.mr);
                return body.mr;
            }
        }
    } catch {
        // Ignore network errors here; caller handles null
    }
    return null;
}

async function openMrInCrViewer(mr, { historyMode = 'push' } = {}) {
    if (!crViewer || !mr || mr.id == null) return;
    recentlyOpenedMrs.set(Number(mr.id), mr);
    syncUrlMr(mr, { mode: historyMode });
    await crViewer.open(mr);
}

async function openMrByRefFromUrl(ref, { historyMode = 'replace', popToken = null } = {}) {
    if (!crViewer || !ref || !ref.iid) return;
    const mr = await findOrFetchMrByIid(ref.iid, ref.projectId);
    if (popToken !== null && popToken !== popstateToken) {
        return;
    }
    if (mr) {
        await openMrInCrViewer(mr, { historyMode });
        return;
    }
    syncUrlMr(null, { mode: 'replace' });
    showToast(`Merge request !${ref.iid} was not found.`, 'warn');
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) {
        node.className = className;
    }
    if (text !== undefined && text !== null) {
        node.textContent = String(text);
    }

    return node;
}

function bucketToEpoch(key) {
    const [datePart, timePart] = key.split(' ');
    const [y, m, d] = datePart.split('-').map(Number);
    const hour = timePart ? Number(timePart.split(':')[0]) : 0;

    return Date.UTC(y, m - 1, d, hour);
}

function formatAge(seconds) {
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);

    return `${d}d ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatShortDuration(seconds) {
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);

    return `${d}d ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function formatDurationAxis(seconds) {
    if (seconds < 60) {
        return `${Math.round(seconds)}s`;
    }
    if (seconds < 3600) {
        return `${Math.round(seconds / 60)}m`;
    }
    if (seconds < 86400) {
        return `${Math.round(seconds / 3600)}h`;
    }

    return `${Math.round(seconds / 86400)}d`;
}

function formatRelative(secondsAgo) {
    if (secondsAgo < 60) {
        return `${secondsAgo}s ago`;
    }
    if (secondsAgo < 3600) {
        return `${Math.floor(secondsAgo / 60)}m ago`;
    }
    if (secondsAgo < 86400) {
        return `${Math.floor(secondsAgo / 3600)}h ago`;
    }

    return `${Math.floor(secondsAgo / 86400)}d ago`;
}

// Exact wall-clock time for the sync-status hover tooltip. The API timestamps
// are UTC ISO strings; formatted in UTC to match the chart axis and the cron
// schedule (03:00 / 04:33 UTC), so "1d ago" can be checked against the crontab.
function formatExactTime(iso) {
    const d = new Date(iso);
    const p = (n) => String(n).padStart(2, '0');

    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC`;
}


function yAxisValues(unit) {
    return (_u, splits) => splits.map((value) => {
        if (unit === 'seconds') {
            return formatDurationAxis(value);
        }
        if (unit === 'percent') {
            return `${Math.round(value)}%`;
        }

        return String(Math.round(value));
    });
}

// uPlot's built-in time formatter assumes epoch seconds; our x data is epoch
// milliseconds, so the built-in renders dates ~58,000 years in the future
// (e.g. "58486" as a year-only tick). The tick positions themselves land on
// day/hour boundaries in ms, so the labels are formatted here from those ms
// values instead. Day/week ticks show the date; hour ticks add the hour.
function formatXAxisValues(_u, splits, _axisIdx, _foundSpace, foundIncr) {
    const step = foundIncr || (splits.length > 1 ? splits[1] - splits[0] : 0);
    const showTime = step > 0 && step < 86_400_000;
    return splits.map((value) => {
        const d = new Date(value);
        const y = d.getUTCFullYear();
        const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
        const day = String(d.getUTCDate()).padStart(2, '0');
        let label = `${y}-${mo}-${day}`;
        if (showTime) {
            label += ` ${String(d.getUTCHours()).padStart(2, '0')}:00`;
        }

        return label;
    });
}

function renderAvatar(node, name, avatarUrl) {
    if (avatarUrl) {
        const img = el('img', 'avatar');
        img.alt = name;
        img.src = avatarUrl;
        node.appendChild(img);
    } else {
        const fallback = el('span', 'avatar-fallback');
        fallback.textContent = (name || '?').charAt(0).toUpperCase();
        node.appendChild(fallback);
    }
}

// An avatar element that can live anywhere (on a line point, in a tooltip row).
// Falls back to an initial when the user has no avatar_url, so an avatarless
// person still gets a visible marker instead of a broken <img src="">.
function avatarImage(user, className) {
    if (user && user.avatar_url) {
        const img = el('img', className);
        img.alt = user.name || '';
        img.src = user.avatar_url;

        return img;
    }
    const fallback = el('span', `${className} ${className}-fallback`);
    fallback.textContent = ((user && user.name) || '?').charAt(0).toUpperCase();

    return fallback;
}

function formatMetricValue(unit, value) {
    if (value == null) {
        return '—';
    }
    if (unit === 'seconds') {
        return formatShortDuration(value);
    }
    if (unit === 'percent') {
        return `${Number(value.toFixed(1))}%`;
    }

    return String(Math.round(value));
}

// Bucket keys are already human-readable ("2026-08-19" or "2026-08-19 14:00").
function formatBucketLabel(key) {
    return key.replace(' ', ' · ');
}

// A single shared tooltip for the description column. It lives on the body and
// is positioned fixed (clamped to the viewport) so it escapes the list's
// overflow-hidden cells and clipped scroll area. Content is the MR description
// rendered as markdown; the renderer HTML-escapes everything, so innerHTML is
// safe here.
let descTip = null;

function getDescTip() {
    if (!descTip) {
        descTip = el('div', 'desc-tip');
        descTip.hidden = true;
        document.body.appendChild(descTip);
    }

    return descTip;
}

function showDescTip(anchor, description) {
    const tip = getDescTip();
    tip.textContent = '';
    tip.innerHTML = renderMarkdown(description);
    tip.hidden = false;

    const rect = anchor.getBoundingClientRect();
    const pad = 8;
    let left = rect.left;
    if (left + tip.offsetWidth > window.innerWidth - pad) {
        left = Math.max(pad, window.innerWidth - tip.offsetWidth - pad);
    }
    let top = rect.bottom + 6;
    if (top + tip.offsetHeight > window.innerHeight - pad) {
        top = Math.max(pad, rect.top - tip.offsetHeight - 6);
    }
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
}

function hideDescTip() {
    if (descTip) {
        descTip.hidden = true;
    }
}

function renderPipeline(p, fallbackUrl = null) {
    const cell = el('span', 'pipe-cell');
    const icon = renderCiStatusIcon(p, { size: 18, includePipeClasses: true, link: true, fallbackUrl });
    if (icon) {
        cell.appendChild(icon);
    }

    return cell;
}

function titleWithoutTicket(mr) {
    const title = mr.title || '';
    const ticket = mr.jira_ticket;
    if (!ticket || !title.startsWith(ticket)) {
        return title;
    }
    const rest = title.slice(ticket.length).replace(/^\s*[-–:]\s*/, '');

    return rest || title;
}

function renderMrCell(colKey, mr) {
    switch (colKey) {
        case 'project': {
            const project = el('span', 'col-project');
            if (mr.project) {
                const projectName = mr.project.name || mr.project.path_with_namespace || '';
                if (projectName) {
                    project.dataset.tip = projectName;
                }
                project.appendChild(avatarImage(mr.project, 'project-avatar'));
            }
            return project;
        }
        case 'jira': {
            const jira = el('span', 'col-jira');
            const jiraHref = buildJiraIssueUrl(state.jiraUrl, mr.jira_ticket);
            if (mr.jira_ticket && jiraHref) {
                const link = el('a');
                link.href = jiraHref;
                link.target = '_blank';
                link.rel = 'noopener noreferrer';
                link.title = `Open ${mr.jira_ticket} in Jira`;
                link.textContent = mr.jira_ticket;
                jira.appendChild(link);
            } else if (mr.jira_ticket) {
                jira.textContent = mr.jira_ticket;
            }
            return jira;
        }
        case 'title': {
            const title = el('span', 'col-title');
            if (mr.returned_after_changes === true) {
                const ret = formatReturnedPill(mr);
                const tag = el('span', 'returned-inline-tag');
                tag.textContent = ret.text;
                tag.title = ret.tooltip;
                tag.setAttribute('aria-label', ret.tooltip);
                title.appendChild(tag);
            }
            const targetPill = createTargetMrPill(mr, {
                compact: true,
                onOpenTargetMr: (targetMr) => openTargetMrByRef(targetMr),
            });
            if (targetPill) {
                title.appendChild(targetPill);
            }
            const titleLink = el('a');
            titleLink.href = mr.web_url;
            titleLink.target = '_blank';
            titleLink.rel = 'noopener noreferrer';
            titleLink.textContent = titleWithoutTicket(mr);
            titleLink.addEventListener('click', (e) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) {
                    return;
                }
                if (crViewer) {
                    e.preventDefault();
                    e.stopPropagation();
                    void openMrInCrViewer(mr);
                }
            });
            title.appendChild(titleLink);
            return title;
        }
        case 'desc': {
            const desc = el('div', 'col-desc desc');
            desc.textContent = mr.description || '';
            desc.addEventListener('mouseenter', () => {
                if (desc.scrollWidth > desc.clientWidth + 1) {
                    showDescTip(desc, mr.description);
                }
            });
            desc.addEventListener('mouseleave', hideDescTip);
            desc.addEventListener('click', (e) => {
                if (desc.scrollWidth <= desc.clientWidth + 1) {
                    return;
                }
                e.stopPropagation();
                const isOpen = descTip && !descTip.hidden && descTip.ownerDesc === desc;
                if (isOpen) {
                    hideDescTip();
                } else {
                    showDescTip(desc, mr.description);
                    getDescTip().ownerDesc = desc;
                }
            });
            return desc;
        }
        case 'author': {
            const author = el('span', 'col-author');
            renderAvatar(author, mr.author.name, mr.author.avatar_url);
            const authorName = el('span');
            authorName.textContent = mr.author.name;
            author.appendChild(authorName);
            return author;
        }
        case 'state': {
            const stateCell = el('span', 'col-state');
            const ret = mr.returned_after_changes ? formatReturnedPill(mr) : null;
            const badges = [
                ret && [ret.text, 'status-returned', ret.tooltip],
                mr.draft && ['draft', 'status-draft'],
                mr.needs_rebase && ['needs rebase', 'status-needs-rebase'],
                mr.unresolved_discussions > 0 && ['unresolved discussion 📝', 'status-unresolved'],
                mr.stale && ['stale 💩', 'status-stale'],
                mr.approved && !mr.ready && ['approved', 'status-approved'],
                mr.ready && ['ready ✅', 'status-ready'],
            ].filter(Boolean);
            for (const [label, cls, tooltip] of badges) {
                const badge = el('span', `badge ${cls}`);
                badge.textContent = label;
                if (tooltip) {
                    badge.title = tooltip;
                    badge.setAttribute('aria-label', tooltip);
                }
                stateCell.appendChild(badge);
            }
            for (const label of mr.labels || []) {
                const badge = el('span', 'badge label-badge');
                badge.textContent = label;
                stateCell.appendChild(badge);
            }
            return stateCell;
        }
        case 'behind': {
            const behind = el('span', 'col-behind');
            const count = mr.commits_behind_target;
            if (typeof count === 'number' && Number.isFinite(count)) {
                if (count <= 0) {
                    const pill = el('span', 'status-pill pill-ok behind-pill');
                    const targetName = mr.target_branch || 'master';
                    pill.textContent = isNonDefaultTargetMr(mr) ? 'Up to date' : `On ${targetName}`;
                    pill.title = `Up to date with ${targetName}`;
                    behind.appendChild(pill);
                } else {
                    const cls = count > 5 ? 'pill-fail' : 'pill-warn';
                    const pill = el('span', `status-pill ${cls} behind-pill`);
                    pill.textContent = `-${count} behind`;
                    pill.title = `${count} commit${count === 1 ? '' : 's'} behind ${mr.target_branch || 'master'}`;
                    behind.appendChild(pill);
                }
            } else {
                const dash = el('span', 'muted-xs');
                dash.textContent = '—';
                behind.appendChild(dash);
            }
            return behind;
        }
        case 'age': {
            const age = el('span', 'col-age');
            age.textContent = formatAge(mr.age_seconds);
            return age;
        }
        case 'first': {
            const first = el('span', 'col-first');
            if (mr.approvers && mr.approvers.length > 0) {
                const firstApprover = mr.approvers[0];
                renderAvatar(first, firstApprover.name, firstApprover.avatar_url);
            }
            first.appendChild(document.createTextNode(
                mr.time_to_first_approval_seconds == null
                    ? ''
                    : formatShortDuration(mr.time_to_first_approval_seconds),
            ));
            return first;
        }
        case 'approvers': {
            const approvers = el('span', 'col-approvers');
            if (mr.approvers) {
                for (const approver of mr.approvers) {
                    renderAvatar(approvers, approver.name, approver.avatar_url);
                }
            }
            return approvers;
        }
        case 'pipe': {
            const pipe = el('span', 'col-pipe');
            pipe.appendChild(renderPipeline(mr.pipeline, mr.pipeline_url || null));
            return pipe;
        }
        case 'commits': {
            const commits = el('span', 'col-commits');
            const commitButton = el('button', 'commits-btn');
            commitButton.type = 'button';
            commitButton.textContent = `${mr.commit_count} commit${mr.commit_count === 1 ? '' : 's'}`;
            commitButton.addEventListener('click', (e) => {
                e.stopPropagation();
                if (crViewer && !e.metaKey && !e.ctrlKey) {
                    void openMrInCrViewer(mr);
                    return;
                }
                for (const url of mr.commit_diff_urls) {
                    window.open(url, '_blank');
                }
            });
            commits.appendChild(commitButton);
            return commits;
        }
        case 'changes': {
            const changes = el('span', 'col-changes');
            if (mr.additions == null && mr.deletions == null) {
                const dash = el('span', 'changes-none');
                dash.textContent = '—';
                changes.appendChild(dash);
            } else {
                const add = el('span', 'changes-add');
                add.textContent = `+${mr.additions ?? 0}`;
                const del = el('span', 'changes-del');
                del.textContent = `-${mr.deletions ?? 0}`;
                changes.appendChild(add);
                changes.appendChild(del);
            }
            return changes;
        }
        default:
            return el('span', `col-${colKey}`);
    }
}

function renderMrRow(mr, dimmed) {
    const visibleCols = getVisibleColumns();
    const row = el('div', 'mr-row');
    row.style.gridTemplateColumns = buildColumnTemplate(visibleCols);
    row.dataset.mrId = String(mr.id);
    row.dataset.createdAt = mr.created_at || '';
    row.dataset.authorName = mr.author.name || '';
    if (mr.returned_after_changes === true) {
        row.classList.add('is-returned-row');
    }
    if (refreshFetchingIds.has(String(mr.id))) {
        row.classList.add('refresh-fetching');
    } else if (refreshQueuedIds.has(String(mr.id))) {
        row.classList.add('refresh-queued');
    }
    if (dimmed) {
        row.classList.add('dim');
    }

    for (const col of visibleCols) {
        row.appendChild(renderMrCell(col.key, mr));
    }

    row.addEventListener('click', (e) => {
        if (e.target.closest('a, button, .desc')) {
            return;
        }
        if (crViewer) {
            void openMrInCrViewer(mr);
        }
    });

    return row;
}

function rerenderMrTable() {
    renderMrHeader();
    if (chartData) {
        renderMrList(chartData);
    }
    const pickerBtn = document.getElementById('btn-columns-picker');
    if (pickerBtn) {
        pickerBtn.textContent = `Columns (${getVisibleColumns().length}/${TABLE_COLUMNS.length})`;
    }
}

function renderMrHeader() {
    const headerRow = document.getElementById('mr-header');
    if (!headerRow) {
        return;
    }
    headerRow.textContent = '';
    const visibleCols = getVisibleColumns();
    headerRow.style.gridTemplateColumns = buildColumnTemplate(visibleCols);

    visibleCols.forEach((col, colIdx) => {
        const cell = el('div', `mr-th col-${col.key}`);
        cell.dataset.colKey = col.key;
        cell.title = `Drag header to reorder ${col.label}`;
        const label = el('span', 'mr-th-label');
        label.textContent = col.label;
        cell.appendChild(label);

        attachHeaderReorder(cell, col, headerRow);

        if (colIdx < visibleCols.length - 1) {
            const handle = el('span', 'col-resize-handle');
            handle.title = `Drag to resize ${col.label} / ${visibleCols[colIdx + 1].label}`;
            attachColumnResizer(handle, colIdx, visibleCols, headerRow);
            cell.appendChild(handle);
        }

        headerRow.appendChild(cell);
    });

    const pickerBtn = document.getElementById('btn-columns-picker');
    if (pickerBtn) {
        pickerBtn.textContent = `Columns (${visibleCols.length}/${TABLE_COLUMNS.length})`;
    }
}

function attachHeaderReorder(cell, col, headerRow) {
    let startX = 0;
    let pointerActive = false;
    let dragging = false;
    let targetKey = null;
    let placeAfter = false;

    const clearIndicators = () => {
        headerRow.querySelectorAll('.mr-th').forEach((th) => {
            th.classList.remove('is-header-dragging', 'drop-before', 'drop-after');
        });
    };

    cell.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 && e.pointerType === 'mouse') {
            return;
        }
        // Never collide with the width resize handle.
        if (e.target.closest('.col-resize-handle')) {
            return;
        }
        pointerActive = true;
        dragging = false;
        targetKey = null;
        startX = e.clientX;
        try {
            cell.setPointerCapture(e.pointerId);
        } catch {
            // Synthetic pointer events in tests may not have an active pointer id
        }
    });

    cell.addEventListener('pointermove', (e) => {
        if (!pointerActive) {
            return;
        }
        if (!dragging && Math.abs(e.clientX - startX) < 6) {
            return;
        }
        if (!dragging) {
            dragging = true;
            cell.classList.add('is-header-dragging');
            document.body.style.cursor = 'grabbing';
        }

        const headers = [...headerRow.querySelectorAll('.mr-th')];
        headers.forEach((th) => th.classList.remove('drop-before', 'drop-after'));
        targetKey = null;

        for (const th of headers) {
            if (th === cell) {
                continue;
            }
            const rect = th.getBoundingClientRect();
            if (e.clientX >= rect.left && e.clientX <= rect.right) {
                targetKey = th.dataset.colKey;
                placeAfter = e.clientX > rect.left + rect.width * 0.5;
                th.classList.add(placeAfter ? 'drop-after' : 'drop-before');
                break;
            }
        }
    });

    const finish = (e) => {
        if (!pointerActive) {
            return;
        }
        pointerActive = false;
        try {
            cell.releasePointerCapture(e.pointerId);
        } catch {
            // Ignore
        }
        document.body.style.cursor = '';
        const didDrag = dragging;
        dragging = false;
        clearIndicators();

        if (didDrag && targetKey && targetKey !== col.key) {
            if (moveColumnOrder(col.key, targetKey, placeAfter)) {
                rerenderMrTable();
                const pop = document.getElementById('col-picker-popover');
                if (pop && !pop.hidden) {
                    renderColumnPicker();
                }
            }
        }
    };

    cell.addEventListener('pointerup', finish);
    cell.addEventListener('pointercancel', finish);
}

function attachColumnResizer(handle, colIdx, visibleCols, headerRow) {
    const leftCol = visibleCols[colIdx];
    const rightCol = visibleCols[colIdx + 1];
    if (!leftCol || !rightCol) {
        return;
    }

    let startX = 0;
    let innerW = 1000;
    let startPcts = [];
    let startTotalWeight = 1000;
    let dragging = false;

    handle.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
        dragging = true;
        startX = e.clientX;
        const style = getComputedStyle(headerRow);
        const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
        innerW = Math.max(200, headerRow.clientWidth - padX);
        startPcts = computeNormalizedColumnPercents(visibleCols);
        startTotalWeight = visibleCols.reduce(
            (sum, c) => sum + Math.max(10, Number(state.columns[c.key]?.width) || c.defaultWidth),
            0,
        );
        try {
            handle.setPointerCapture(e.pointerId);
        } catch {
            // Ignore synthetic pointer events
        }
        handle.classList.add('is-dragging');
        document.body.style.cursor = 'col-resize';
    });

    handle.addEventListener('pointermove', (e) => {
        if (!dragging) {
            return;
        }
        const rawDeltaPct = ((e.clientX - startX) / innerW) * 100;
        const pairSum = startPcts[colIdx] + startPcts[colIdx + 1];
        const minLeftPct = Math.min(pairSum * 0.45, Math.max(3, (leftCol.minWidth / innerW) * 100));
        const minRightPct = Math.min(pairSum * 0.45, Math.max(3, (rightCol.minWidth / innerW) * 100));

        const nextLeftPct = Math.max(minLeftPct, Math.min(pairSum - minRightPct, startPcts[colIdx] + rawDeltaPct));
        const nextRightPct = pairSum - nextLeftPct;

        state.columns[leftCol.key].width = (nextLeftPct / 100) * startTotalWeight;
        state.columns[rightCol.key].width = (nextRightPct / 100) * startTotalWeight;

        applyCurrentColumnTemplate();
    });

    const end = (e) => {
        if (!dragging) {
            return;
        }
        dragging = false;
        handle.classList.remove('is-dragging');
        document.body.style.cursor = '';
        try {
            handle.releasePointerCapture(e.pointerId);
        } catch {
            // Ignore
        }
        saveColumnConfig();
        const pop = document.getElementById('col-picker-popover');
        if (pop && !pop.hidden) {
            renderColumnPicker();
        }
    };

    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
}

function renderColumnPicker() {
    const pop = document.getElementById('col-picker-popover');
    if (!pop) {
        return;
    }
    pop.textContent = '';

    const orderedCols = getOrderedColumns();
    const visibleCols = getVisibleColumns();
    const visiblePcts = computeNormalizedColumnPercents(visibleCols);
    const pctByKey = new Map(visibleCols.map((c, i) => [c.key, visiblePcts[i]]));

    const refreshKeepingOpen = () => {
        rerenderMrTable();
        renderColumnPicker();
    };

    const head = el('div', 'pop-head');
    const title = el('strong');
    title.textContent = 'Table Columns';
    const resetBtn = el('button', 'btn btn-ghost btn-xs');
    resetBtn.type = 'button';
    resetBtn.id = 'btn-columns-reset';
    resetBtn.textContent = 'Reset';
    resetBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        state.columns = defaultColumnConfig();
        saveColumnConfig();
        refreshKeepingOpen();
        showToast('Reset column order, widths, and visibility to defaults', 'info');
    });
    head.append(title, resetBtn);
    pop.appendChild(head);

    const list = el('div', 'col-picker-list');
    orderedCols.forEach((col, idx) => {
        const row = el('div', 'col-picker-row');
        row.dataset.colKey = col.key;

        const grip = el('span', 'col-drag-grip');
        grip.title = 'Drag to reorder column';
        grip.innerHTML = '<svg width="12" height="14" viewBox="0 0 12 14" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="3" r="1.2"/><circle cx="8.5" cy="3" r="1.2"/><circle cx="3.5" cy="7" r="1.2"/><circle cx="8.5" cy="7" r="1.2"/><circle cx="3.5" cy="11" r="1.2"/><circle cx="8.5" cy="11" r="1.2"/></svg>';
        attachPickerRowDrag(grip, row, col.key, list, refreshKeepingOpen);

        const toggleLabel = el('label', 'col-picker-toggle');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.dataset.colToggle = col.key;
        const isVis = state.columns[col.key]?.visible !== false;
        cb.checked = isVis;
        cb.addEventListener('change', (e) => {
            e.stopPropagation();
            if (!cb.checked && visibleCols.length <= 1) {
                cb.checked = true;
                return;
            }
            state.columns[col.key].visible = cb.checked;
            saveColumnConfig();
            refreshKeepingOpen();
        });
        const nameSpan = el('span', 'col-picker-name');
        nameSpan.textContent = col.label;
        toggleLabel.append(cb, nameSpan);

        const pctSpan = el('span', 'muted-xs mono-sm col-picker-pct');
        pctSpan.textContent = isVis ? `${Math.round(pctByKey.get(col.key) || 0)}%` : 'hidden';

        const moveWrap = el('div', 'col-move-controls');
        const upBtn = el('button', 'col-move-btn');
        upBtn.type = 'button';
        upBtn.title = `Move ${col.label} up`;
        upBtn.setAttribute('aria-label', `Move ${col.label} up`);
        upBtn.disabled = idx === 0;
        upBtn.innerHTML = '<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M2.5 7.5L6 4l3.5 3.5"/></svg>';
        upBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (stepColumnOrder(col.key, -1)) {
                refreshKeepingOpen();
            }
        });

        const downBtn = el('button', 'col-move-btn');
        downBtn.type = 'button';
        downBtn.title = `Move ${col.label} down`;
        downBtn.setAttribute('aria-label', `Move ${col.label} down`);
        downBtn.disabled = idx === orderedCols.length - 1;
        downBtn.innerHTML = '<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M2.5 4.5L6 8l3.5-3.5"/></svg>';
        downBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (stepColumnOrder(col.key, 1)) {
                refreshKeepingOpen();
            }
        });
        moveWrap.append(upBtn, downBtn);

        row.append(grip, toggleLabel, pctSpan, moveWrap);
        list.appendChild(row);
    });
    pop.appendChild(list);

    // "Request a column" lives INSIDE the Columns picker ONLY.
    const foot = el('div', 'col-picker-foot');
    const reqBtn = el('button', 'btn btn-secondary btn-xs col-request-trigger');
    reqBtn.id = 'btn-request-column-in-picker';
    reqBtn.type = 'button';
    reqBtn.textContent = '+ Request a column';
    reqBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeAllPopovers();
        if (phase2Ui) {
            phase2Ui.openColumnRequestModal();
        }
    });
    foot.appendChild(reqBtn);
    pop.appendChild(foot);
}

function attachPickerRowDrag(grip, row, colKey, listEl, onReordered) {
    let dragging = false;
    let targetKey = null;
    let placeAfter = false;

    const clearMarkers = () => {
        listEl.querySelectorAll('.col-picker-row').forEach((r) => {
            r.classList.remove('is-row-dragging', 'drop-above', 'drop-below');
        });
    };

    grip.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        dragging = true;
        targetKey = null;
        try {
            grip.setPointerCapture(e.pointerId);
        } catch {
            // Ignore synthetic pointer events
        }
        row.classList.add('is-row-dragging');
        document.body.style.cursor = 'grabbing';
    });

    grip.addEventListener('pointermove', (e) => {
        if (!dragging) {
            return;
        }
        const rows = [...listEl.querySelectorAll('.col-picker-row')];
        rows.forEach((r) => r.classList.remove('drop-above', 'drop-below'));
        targetKey = null;
        for (const r of rows) {
            if (r === row) {
                continue;
            }
            const rect = r.getBoundingClientRect();
            if (e.clientY >= rect.top && e.clientY <= rect.bottom) {
                targetKey = r.dataset.colKey;
                placeAfter = e.clientY > rect.top + rect.height * 0.5;
                r.classList.add(placeAfter ? 'drop-below' : 'drop-above');
                break;
            }
        }
    });

    const end = (e) => {
        if (!dragging) {
            return;
        }
        dragging = false;
        document.body.style.cursor = '';
        try {
            grip.releasePointerCapture(e.pointerId);
        } catch {
            // Ignore
        }
        clearMarkers();
        if (targetKey && targetKey !== colKey) {
            if (moveColumnOrder(colKey, targetKey, placeAfter)) {
                onReordered();
            }
        }
    };

    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);
}

function renderStaleLink(staleMrs) {
    const byAuthor = new Map();
    for (const mr of staleMrs) {
        const name = mr.author.name;
        byAuthor.set(name, (byAuthor.get(name) || 0) + 1);
    }
    const parts = [];
    for (const [name, count] of byAuthor) {
        parts.push(`${name} (${count})`);
    }

    const link = el('button', 'stale-link');
    link.textContent = `${staleMrs.length} stale Merge Requests belonging to ${parts.join(', ')}`;

    return link;
}

function renderMrList(data) {
    const container = document.getElementById('mr-list');
    const tableScrollWrap = document.getElementById('table-scroll-wrap');
    const nextUserKey = state.userId || '';
    const sameUser = container.dataset.renderedUserId === nextUserKey;
    container.dataset.renderedUserId = nextUserKey;
    const tableSnap = sameUser
        ? captureScrollAnchor(tableScrollWrap, '.mr-row[data-mr-id]')
        : { scrollTop: 0, scrollLeft: 0, anchorId: null, anchorOffset: 0 };
    container.textContent = '';
    const mrs = data.mrs.filter((mr) => !isDraftHidden(mr));

    const headingEl = document.getElementById('table-heading');
    const returnedSummary = document.getElementById('table-returned-summary');

    if (state.userId) {
        const mine = [];
        const toReview = [];
        for (const mr of mrs) {
            if (String(mr.author.id) === state.userId) {
                mine.push(mr);
            } else if (!mr.stale || state.showStale) {
                // Stale MRs do not require review/approval unless Show stale is enabled.
                toReview.push(mr);
            }
        }
        mine.sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
        toReview.sort((a, b) => {
            const retDiff = Number(b.returned_after_changes === true) - Number(a.returned_after_changes === true);
            if (retDiff !== 0) {
                return retDiff;
            }
            return a.created_at < b.created_at ? -1 : 1;
        });
        if (headingEl) {
            const visibleCount = (state.showMyMrs ? mine.length : 0) + toReview.length;
            headingEl.textContent = `Open Merge Requests (${visibleCount})`;
        }
        if (returnedSummary) {
            const returnedCount = toReview.filter((mr) => mr.returned_after_changes === true).length;
            returnedSummary.hidden = returnedCount === 0;
            returnedSummary.textContent = `${returnedCount} returned after changes`;
        }
        if (state.showMyMrs) {
            container.appendChild(renderMrSection('Authored by me', mine));
        }
        container.appendChild(renderMrSection('Awaiting my review', toReview));
        restoreScrollAnchor(tableScrollWrap, tableSnap, '.mr-row[data-mr-id]');
        return;
    }

    if (headingEl) {
        headingEl.textContent = `Open Merge Requests (${mrs.length})`;
    }
    if (returnedSummary) {
        const returnedCount = mrs.filter((mr) => mr.returned_after_changes === true).length;
        returnedSummary.hidden = returnedCount === 0;
        returnedSummary.textContent = `${returnedCount} returned after changes`;
    }

    const stale = [];
    const body = [];
    for (const mr of mrs) {
        if (mr.stale) {
            stale.push(mr);
        } else {
            body.push(mr);
        }
    }
    body.sort((a, b) => (a.created_at < b.created_at ? -1 : 1));

    if (stale.length > 0) {
        const link = renderStaleLink(stale);
        container.appendChild(link);
        const wrapper = el('div', 'stale-wrapper');
        wrapper.hidden = true;
        for (const mr of stale) {
            wrapper.appendChild(renderMrRow(mr, true));
        }
        link.addEventListener('click', () => {
            wrapper.hidden = !wrapper.hidden;
        });
        container.appendChild(wrapper);
    }

    for (const mr of body) {
        container.appendChild(renderMrRow(mr, false));
    }
    restoreScrollAnchor(tableScrollWrap, tableSnap, '.mr-row[data-mr-id]');
}

function renderMrSection(label, mrs) {
    const section = el('div', 'mr-section');
    const heading = el('div', 'mr-section-heading');
    heading.textContent = `${label} (${mrs.length})`;
    section.appendChild(heading);
    for (const mr of mrs) {
        section.appendChild(renderMrRow(mr, mr.stale === true));
    }
    return section;
}

// Follow-up F2: inserts a brand-new MR's row at the position the next full
// reload would put it in, instead of waiting for that reload. Rows sort by
// created_at ascending within their parent (matching renderMrList/
// renderMrSection), so a freshly-built row is placed just before the first
// sibling row whose created_at is greater.
function insertRowSorted(parent, row, createdAt) {
    const rows = parent.querySelectorAll(':scope > .mr-row');
    let before = null;
    for (const candidate of rows) {
        if ((candidate.dataset.createdAt || '') > createdAt) {
            before = candidate;
            break;
        }
    }
    if (before) {
        parent.insertBefore(row, before);
    } else {
        parent.appendChild(row);
    }
}

// "My view" sections ("Authored by me" / "Awaiting my review"): find the
// matching section by its heading text and insert the row into it, updating
// the "(count)" suffix. Returns false if the section is not in the DOM.
function insertIntoSection(container, label, mr, row) {
    for (const section of container.querySelectorAll('.mr-section')) {
        const heading = section.querySelector('.mr-section-heading');
        if (!heading || !heading.textContent.startsWith(`${label} (`)) {
            continue;
        }
        insertRowSorted(section, row, mr.created_at || '');
        heading.textContent = `${label} (${section.querySelectorAll('.mr-row').length})`;

        return true;
    }

    return false;
}

// The stale-MR wrapper (hidden until the "N stale Merge Requests..." link is
// clicked): creates the link+wrapper pair if this is the first stale row
// spliced in, otherwise inserts sorted and refreshes the link's byline.
function insertIntoStaleWrapper(container, mr, row) {
    let wrapper = container.querySelector('.stale-wrapper');
    let link;
    if (wrapper) {
        link = wrapper.previousElementSibling;
    } else {
        link = renderStaleLink([mr]);
        wrapper = el('div', 'stale-wrapper');
        wrapper.hidden = true;
        link.addEventListener('click', () => {
            wrapper.hidden = !wrapper.hidden;
        });
        container.insertBefore(wrapper, container.firstChild);
        container.insertBefore(link, wrapper);
    }

    insertRowSorted(wrapper, row, mr.created_at || '');
    if (link) {
        updateStaleLinkText(link, wrapper);
    }
}

function updateStaleLinkText(link, wrapper) {
    const rows = wrapper.querySelectorAll('.mr-row');
    const byAuthor = new Map();
    for (const row of rows) {
        const name = row.dataset.authorName || '';
        byAuthor.set(name, (byAuthor.get(name) || 0) + 1);
    }
    const parts = [];
    for (const [name, count] of byAuthor) {
        parts.push(`${name} (${count})`);
    }
    link.textContent = `${rows.length} stale Merge Requests belonging to ${parts.join(', ')}`;
}

// Builds a row for `mr` (which has no existing row in the DOM) and inserts it
// at the position a full reload would render it in, respecting the current
// view: the two "My view" sections, or the stale-group/body split.
function spliceNewMrRow(mr) {
    const container = document.getElementById('mr-list');
    if (!container || isDraftHidden(mr)) {
        return;
    }
    const row = renderMrRow(mr, mr.stale === true);

    if (state.userId) {
        if (String(mr.author.id) === state.userId) {
            if (state.showMyMrs) {
                insertIntoSection(container, 'Authored by me', mr, row);
            }
        } else if (!mr.stale || state.showStale) {
            insertIntoSection(container, 'Awaiting my review', mr, row);
        }

        return;
    }

    if (mr.stale) {
        insertIntoStaleWrapper(container, mr, row);

        return;
    }

    insertRowSorted(container, row, mr.created_at || '');
}

function renderHeader(data) {
    state.meta = data.meta;
    tickSyncStatus();
}

// Ticks the "Last sync: Xs ago" line every second from the last-loaded meta,
// independently of the 60s data reload (item 5: countdown control).
function tickSyncStatus() {
    const node = document.getElementById('sync-status');
    const meta = state.meta;
    if (!node || !meta) {
        return;
    }
    if (!meta.last_sync_at) {
        node.textContent = 'Last sync: never';
        node.dataset.tip = 'Last sync: never';

        return;
    }

    const now = Date.now();
    const lastSync = Date.parse(meta.last_sync_at);
    const lastAgo = Math.max(0, Math.floor((now - lastSync) / 1000));

    let text = `Last sync: ${formatRelative(lastAgo)}`;
    const tipLines = [`Last sync: ${formatExactTime(meta.last_sync_at)}`];

    if (meta.last_rank_at) {
        const lastRank = Date.parse(meta.last_rank_at);
        const rankAgo = Math.max(0, Math.floor((now - lastRank) / 1000));
        text += ` · ranks: ${formatRelative(rankAgo)}`;
        tipLines.push(`Ranks: ${formatExactTime(meta.last_rank_at)}`);
    }

    node.textContent = text;
    node.dataset.tip = tipLines.join('\n');
}

function median(nums) {
    const sorted = [...nums].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);

    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// The latest team-level value for a metric: for the newest bucket that has
// any data, the mean (mean-mode) or median (median-mode) across persons'
// values at that bucket.
function latestTeamValue(metric, mode) {
    const persons = Object.entries((metric && metric.persons) || {});
    if (persons.length === 0) {
        return null;
    }
    const buckets = persons[0][1].buckets;
    for (let i = buckets.length - 1; i >= 0; i--) {
        const values = persons
            .map(([, series]) => pickSeries(series, mode)[i])
            .filter((v) => v != null);
        if (values.length > 0) {
            return mode === 'median' ? median(values) : values.reduce((a, b) => a + b, 0) / values.length;
        }
    }

    return null;
}

function buildCellHeader(meta, metric, key, cell) {
    const header = el('div', 'cell-header');
    const title = el('span', 'cell-title');
    title.textContent = meta.title;
    title.title = 'Click to expand';
    title.addEventListener('click', () => toggleFocusedCell(key, cell));
    header.appendChild(title);

    const teamValue = latestTeamValue(metric, getMode());
    if (teamValue != null) {
        const value = el('span', 'cell-value');
        value.textContent = `· ${formatMetricValue(meta.unit, teamValue)}`;
        header.appendChild(value);
    }

    const tip = el('span', 'tip-icon');
    tip.textContent = '(?)';
    tip.dataset.tip = meta.tooltip.join('\n');
    // Desktop shows the tooltip on hover (CSS only); touch devices have no
    // hover, so a tap toggles an .open class that CSS renders the same way.
    tip.addEventListener('click', (e) => {
        e.stopPropagation();
        const wasOpen = tip.classList.contains('open');
        document.querySelectorAll('.tip-icon.open').forEach((t) => t.classList.remove('open'));
        tip.classList.toggle('open', !wasOpen);
    });
    header.appendChild(tip);

    if (meta.kind === 'meanmedian') {
        header.appendChild(buildModeSegControl());
    }

    return header;
}

function buildModeSegControl() {
    const control = el('div', 'seg-control');
    const mode = getMode();

    for (const [value, label] of [[MODE_MEAN, 'mean'], [MODE_MEDIAN, 'median']]) {
        const option = el('button', 'seg-option');
        option.type = 'button';
        option.textContent = label;
        if (value === mode) {
            option.classList.add('active');
        }
        option.addEventListener('click', () => {
            if (getMode() !== value) {
                setMode(value);
                syncAggModeSwitch();
                rerenderCharts();
                loadLeaderboard();
            }
        });
        control.appendChild(option);
    }

    return control;
}

function pickSeries(series, mode) {
    if (mode === 'median' && Array.isArray(series.median)) {
        return series.median;
    }
    if (Array.isArray(series.mean)) {
        return series.mean;
    }

    return series.values;
}

function updateAvatars(u, wrap, persons, unit) {
    let overlay = wrap.querySelector('.avatar-overlay');
    if (!overlay) {
        overlay = el('div', 'avatar-overlay');
        wrap.appendChild(overlay);
    }
    overlay.textContent = '';

    persons.forEach(([id, series]) => {
        const values = pickSeries(series, getMode());
        let lastIndex = -1;
        for (let i = values.length - 1; i >= 0; i--) {
            if (values[i] != null) {
                lastIndex = i;
                break;
            }
        }
        if (lastIndex < 0) {
            return;
        }

        const user = usersById.get(id) || { name: id };
        const x = bucketToEpoch(series.buckets[lastIndex]);
        const y = values[lastIndex];
        // valToPos returns plot-area-relative coords (0 at the grid's left/top
        // edge, excluding the axes); the overlay spans the whole wrap, so add
        // the plot area's offset to land on the actual line point.
        const px = u.bbox.left + u.valToPos(x, 'x');
        const py = u.bbox.top + u.valToPos(y, 'y');

        const avatar = avatarImage(user, 'avatar-point');
        avatar.style.left = `${px}px`;
        avatar.style.top = `${py}px`;
        overlay.appendChild(avatar);
    });
}

// Hover toolbar: for the bucket under the cursor, list every person's avatar,
// name, and value at that point in time. Positioned near the cursor and
// clamped inside the chart so it never spills out of the cell.
function updateChartTooltip(u, wrap, tip, persons, unit) {
    const idx = u.cursor && u.cursor.idx;

    if (idx == null || u.cursor.left < 0) {
        tip.hidden = true;

        return;
    }
    tip.hidden = false;
    tip.textContent = '';

    const header = el('div', 'tip-head');
    header.textContent = formatBucketLabel(persons[0][1].buckets[idx]);
    tip.appendChild(header);

    // Order rows by all-time MR count (matching the user dropdown: mr_count DESC,
    // then name ASC), while keeping each row's border colour tied to its line via
    // the original series index.
    const ordered = persons
        .map(([id, series]) => {
            const user = usersById.get(id) || { name: id, mr_count: 0 };
            return { id, series, user };
        })
        .sort(
            (a, b) =>
                (b.user.mr_count ?? 0) - (a.user.mr_count ?? 0) ||
                String(a.user.name).localeCompare(String(b.user.name)),
        );

    ordered.forEach(({ id, series, user }) => {
        const values = pickSeries(series, getMode());

        const row = el('div', 'tip-row');
        row.style.borderLeftColor = colorForUser(id);
        row.appendChild(avatarImage(user, 'tip-avatar'));
        const name = el('span', 'tip-name');
        name.textContent = user.name || id;
        row.appendChild(name);
        const val = el('span', 'tip-val');
        val.textContent = formatMetricValue(unit, values[idx]);
        row.appendChild(val);
        tip.appendChild(row);
    });

    const pad = 12;
    const ww = wrap.clientWidth;
    const wh = wrap.clientHeight;
    let left = u.cursor.left + pad;
    let top = u.cursor.top + pad;
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    if (left + tw > ww) {
        left = u.cursor.left - pad - tw;
    }
    if (top + th > wh) {
        top = wh - th - 2;
    }
    tip.style.left = `${Math.max(2, left)}px`;
    tip.style.top = `${Math.max(2, top)}px`;
}

function createChart(wrap, key, meta, data) {
    const metric = data.metrics[key];
    if (!metric) {
        return null;
    }
    const persons = Object.entries(metric.persons || {});
    if (persons.length === 0) {
        const empty = el('div', 'no-data');
        empty.textContent = 'No data yet';
        wrap.appendChild(empty);

        return null;
    }

    const bucketKeys = persons[0][1].buckets;
    const xData = bucketKeys.map(bucketToEpoch);
    const mode = getMode();
    const yData = persons.map(([, series]) => pickSeries(series, mode));

    const tip = el('div', 'chart-tip');
    tip.hidden = true;

    const rootStyle = getComputedStyle(document.documentElement);
    const axisStroke = rootStyle.getPropertyValue('--text-dim').trim() || '#8c99a6';
    const gridStroke = rootStyle.getPropertyValue('--border').trim() || '#55585a';

    const opts = {
        width: wrap.clientWidth || 320,
        height: 170,
        legend: { show: false },
        cursor: { drag: 'x', points: { show: false } },
        select: { show: true },
        // x is a time scale over UTC epoch milliseconds; the axis labels are
        // formatted by formatXAxisValues (the built-in formatter assumes seconds).
        scales: { x: { time: true } },
        axes: [
            { stroke: axisStroke, grid: { stroke: gridStroke }, size: 48, values: formatXAxisValues },
            { stroke: axisStroke, grid: { stroke: gridStroke }, size: 42, values: yAxisValues(meta.unit) },
        ],
        series: [
            { label: 'date', stroke: axisStroke },
            ...persons.map(([id]) => ({
                label: (usersById.get(id) || {}).name || id,
                scale: 'y',
                stroke: colorForUser(id),
                width: 2,
                spanGaps: false,
                points: { show: false },
            })),
        ],
        hooks: {
            draw: [(u) => updateAvatars(u, wrap, persons, meta.unit)],
            setSelect: [(u) => handleZoom(u, wrap)],
            setCursor: [(u) => updateChartTooltip(u, wrap, tip, persons, meta.unit)],
        },
    };

    const u = new uPlot(opts, [xData, ...yData], wrap);
    wrap.appendChild(tip);

    const resizeObserver = new ResizeObserver(() => {
        const width = wrap.clientWidth;
        const height = wrap.clientHeight;
        if (width > 0 && height > 0) {
            u.setSize({ width, height });
        }
    });
    resizeObserver.observe(wrap);

    wrap.addEventListener('dblclick', () => {
        resetZoom();
    });

    // uPlot only tracks the mouse; bridge touch tap/drag into the same
    // cursor so updateChartTooltip shows the toolbar on touch devices too.
    const moveTouchCursor = (e) => {
        const touch = e.touches && e.touches[0];
        if (!touch) {
            return;
        }
        const rect = wrap.getBoundingClientRect();
        u.setCursor({ left: touch.clientX - rect.left, top: touch.clientY - rect.top });
    };
    wrap.addEventListener('touchstart', moveTouchCursor, { passive: true });
    wrap.addEventListener('touchmove', moveTouchCursor, { passive: true });

    return u;
}

// All charts share the same x time axis: a drag-zoom on one chart applies
// the same x-range to every other chart, and the bucket-granularity switch
// (if any) happens once for the whole panel, not per chart.
function handleZoom(u) {
    if (!u.select || u.select.width === 0) {
        return;
    }
    const left = u.select.left;
    const right = left + u.select.width;
    const t1 = u.posToVal(left, 'x');
    const t2 = u.posToVal(right, 'x');
    const spanDays = (t2 - t1) / 86_400_000;

    for (const chart of charts) {
        if (chart) {
            chart.setScale('x', { min: t1, max: t2 });
        }
    }

    let bucket;
    if (spanDays >= 45) {
        bucket = 'week';
    } else if (spanDays >= 4) {
        bucket = 'day';
    } else {
        bucket = 'hour';
    }

    if (bucket !== state.bucket) {
        loadData(bucket);
    }
}

// Double-click on any chart resets the zoom on every chart; if the zoom drag
// had switched the bucket, this also switches back to the default day bucket.
function resetZoom() {
    for (const chart of charts) {
        if (!chart || !chart.data || !chart.data[0] || !chart.data[0].length) {
            continue;
        }
        const xd = chart.data[0];
        chart.setScale('x', { min: xd[0], max: xd[xd.length - 1] });
    }

    if (state.bucket !== 'day') {
        loadData('day');
    }
}

// Only one cell can be focused (expanded) at a time; clicking its title again,
// clicking another cell's title, or pressing Escape collapses it. The
// existing per-cell ResizeObserver (see createChart) resizes the chart when
// the CSS grid change resizes the cell.
function toggleFocusedCell(key, cell) {
    const wasFocused = state.focusedMetricKey === key;
    document.querySelectorAll('.cell.focused').forEach((c) => c.classList.remove('focused'));
    state.focusedMetricKey = wasFocused ? null : key;
    if (!wasFocused && cell) {
        cell.classList.add('focused');
    }
}

function renderStats(data) {
    const sidebarBody = document.getElementById('sidebar-body');
    const savedScrollTop = sidebarBody ? sidebarBody.scrollTop : 0;

    for (const chart of charts) {
        if (chart) {
            chart.destroy();
        }
    }
    charts = [];

    const panel = document.getElementById('stats-panel');
    panel.textContent = '';

    for (const [key, meta] of Object.entries(METRICS)) {
        const cell = el('section', 'cell');
        if (key === state.focusedMetricKey) {
            cell.classList.add('focused');
        }
        cell.appendChild(buildCellHeader(meta, data.metrics[key], key, cell));
        const wrap = el('div', 'chart-wrap');
        cell.appendChild(wrap);
        panel.appendChild(cell);

        charts.push(createChart(wrap, key, meta, data));
    }

    if (sidebarBody) {
        sidebarBody.scrollTop = savedScrollTop;
    }
}

function renderAll(data) {
    renderHeader(data);
    renderUserFilter(data);
    renderMrHeader();
    renderMrList(data);
    if (state.view === VIEW_KANBAN) {
        renderKanban();
    }
    if (state.sidebar.tab === SIDEBAR_TAB_GRAPHS) {
        renderStats(data);
    } else {
        // Clear stale chart instances so switching to Graphs renders fresh data
        for (const chart of charts) {
            if (chart) {
                chart.destroy();
            }
        }
        charts = [];
        renderSidebarLeaderboard();
    }
}

function rerenderCharts() {
    if (chartData && state.sidebar.tab === SIDEBAR_TAB_GRAPHS) {
        renderStats(chartData);
    }
}

function showError(message) {
    const banner = el('div', 'error-banner');
    banner.textContent = message;
    document.querySelector('.layout').prepend(banner);
}

async function loadData(bucket) {
    state.bucket = bucket;
    try {
        const params = new URLSearchParams({ bucket });
        if (state.userId) {
            params.set('user', state.userId);
        }
        appendExcludeUsersParam(params);
        appendIncludeStaleParam(params);
        const response = await fetch(`/api/data?${params.toString()}`);
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        const data = await response.json();
        state.jiraUrl = data.meta.jira_url || '';
        allUsers = data.all_users || data.users || [];

        // If the selected user is currently hidden, gracefully fall back to Everyone.
        if (state.userId) {
            const selectedUserObj = allUsers.find((u) => String(u.id) === String(state.userId))
                || { id: state.userId, username: '' };
            if (isUserHidden(selectedUserObj, state.hiddenUsers)) {
                state.userId = null;
                setUrlUser(null);
                saveUserId(null);
                lastRenderedFingerprint = null;
                await loadData(bucket);
                return;
            }
        }

        // The 60s poll re-fetches on the same bucket/user filter; when nothing
        // changed server-side, skip the rebuild so open tooltips/zoom aren't
        // yanked out from under the cursor. Any MR addition/removal/update or
        // changed bucket/user/hidden-users filter always produces a new fingerprint.
        const fingerprint = buildDataFingerprint(data, bucket);
        if (fingerprint === lastRenderedFingerprint) {
            chartData = data;
            syncOpenCrViewerFromList(data.mrs);
            return;
        }
        lastRenderedFingerprint = fingerprint;

        usersById = new Map((data.users || []).map((user) => [String(user.id), user]));
        buildColorMap(data.users);
        chartData = data;
        syncOpenCrViewerFromList(data.mrs);
        renderAll(data);

        if (pendingInitialMrRef !== null) {
            const targetRef = pendingInitialMrRef;
            pendingInitialMrRef = null;
            const currentRef = readMrRefFromUrl();
            if (
                currentRef
                && currentRef.iid === targetRef.iid
                && currentRef.projectId === targetRef.projectId
            ) {
                void openMrByRefFromUrl(targetRef, { historyMode: 'replace' });
            }
        }
    } catch (error) {
        showError(`Failed to load data: ${error.message}`);
    }
}

function renderUserFilter(data) {
    const select = document.getElementById('user-filter-select');
    const clear = document.getElementById('user-clear');
    if (!select) {
        return;
    }
    const visibleUsers = filterVisibleUsers(data.users || [], state.hiddenUsers);
    const current = state.userId && visibleUsers.some((u) => String(u.id) === String(state.userId))
        ? state.userId
        : '';
    select.textContent = '';
    const everyone = el('option');
    everyone.value = '';
    everyone.textContent = 'Everyone';
    select.appendChild(everyone);
    for (const user of visibleUsers) {
        const opt = el('option');
        opt.value = String(user.id);
        opt.textContent = `${user.name} (${user.mr_count ?? 0}) @${user.username}`;
        select.appendChild(opt);
    }
    select.value = current;
    if (clear) {
        clear.hidden = !state.userId;
    }
    syncTopbarToggleButtons();
}

async function fetchAndStoreTogglMetadata(token) {
    const trimmed = String(token || '').trim();
    if (!trimmed) {
        return { ok: false, cfg: loadTogglConfig(), error: 'Configure your Personal Toggl API Token in Settings → Toggl & Templates first.' };
    }
    triggerApiShot('toggl');
    try {
        const resp = await fetch('/api/toggl/metadata', {
            headers: { 'X-Toggl-Token': trimmed },
        });
        const body = await resp.json().catch(() => ({}));
        if (!resp.ok || !body.ok) {
            return {
                ok: false,
                cfg: loadTogglConfig(),
                error: body.error || `Failed to load Toggl metadata (HTTP ${resp.status})`,
            };
        }
        const cfg = loadTogglConfig();
        const workspaces = Array.isArray(body.workspaces) ? body.workspaces : [];
        const projects = Array.isArray(body.projects) ? body.projects : [];
        const tags = Array.isArray(body.tags) ? body.tags : [];
        cfg.workspaces = workspaces;
        cfg.projects = projects;
        cfg.tags = tags;

        const currentWsId = resolveTogglWorkspaceId(cfg);
        const validCurrent = workspaces.find((w) => Number(w.id) === Number(currentWsId));
        const chosenWs = validCurrent
            || workspaces.find((w) => Number(w.id) === Number(body.default_workspace_id))
            || workspaces[0]
            || null;
        if (chosenWs) {
            cfg.workspaceId = Number(chosenWs.id);
            cfg.workspace = chosenWs.name || String(chosenWs.id);
        }
        saveTogglConfig(cfg);
        return { ok: true, cfg, error: null };
    } catch (err) {
        return { ok: false, cfg: loadTogglConfig(), error: `Failed to reach Toggl: ${err.message}` };
    }
}

function setTogglModalError(message) {
    const errEl = document.getElementById('toggl-modal-error');
    if (!errEl) return;
    if (!message) {
        errEl.hidden = true;
        errEl.textContent = '';
    } else {
        errEl.hidden = false;
        errEl.textContent = message;
    }
}

function populateTogglModalSelectors(cfg, preserveProjectValue = true) {
    const wsSel = document.getElementById('toggl-ws-select');
    const wsManual = document.getElementById('toggl-ws-manual');
    const projSel = document.getElementById('toggl-project-select');
    const projInput = document.getElementById('toggl-project-input');
    const metaHint = document.getElementById('toggl-meta-hint');
    if (!wsSel || !wsManual || !projSel || !projInput) return;

    const workspaces = Array.isArray(cfg.workspaces) ? cfg.workspaces : [];
    const selectedWsId = resolveTogglWorkspaceId(cfg);

    if (workspaces.length > 0) {
        wsSel.hidden = false;
        wsManual.hidden = true;
        wsSel.textContent = '';
        for (const ws of workspaces) {
            const opt = document.createElement('option');
            opt.value = String(ws.id);
            opt.textContent = `${ws.name} (#${ws.id})`;
            wsSel.appendChild(opt);
        }
        if (selectedWsId && workspaces.some((w) => Number(w.id) === selectedWsId)) {
            wsSel.value = String(selectedWsId);
        }
        if (metaHint) {
            const wsCount = workspaces.length;
            const projCount = (cfg.projects || []).filter((p) => p.active !== false).length;
            metaHint.textContent = `${wsCount} ws · ${projCount} proj`;
        }
    } else {
        wsSel.hidden = true;
        wsManual.hidden = false;
        wsManual.value = selectedWsId ? String(selectedWsId) : (cfg.workspace || '');
        if (metaHint) {
            metaHint.textContent = cfg.token ? 'Not loaded yet' : 'No token set';
        }
    }

    const activeWsId = !wsSel.hidden && /^\d+$/.test(wsSel.value)
        ? Number(wsSel.value)
        : selectedWsId;
    const wsProjects = projectsForWorkspace(cfg.projects, activeWsId);
    const currentProjectVal = preserveProjectValue ? projInput.value : (cfg.defaultProject || '');

    if (wsProjects.length > 0) {
        projSel.hidden = false;
        projInput.hidden = true;
        projSel.textContent = '';
        const noneOpt = document.createElement('option');
        noneOpt.value = '';
        noneOpt.textContent = 'No project (optional)';
        projSel.appendChild(noneOpt);
        for (const p of wsProjects) {
            const opt = document.createElement('option');
            opt.value = String(p.id);
            opt.textContent = p.name;
            projSel.appendChild(opt);
        }
        const matchedId = resolveTogglProjectId(currentProjectVal, wsProjects, activeWsId);
        projSel.value = matchedId ? String(matchedId) : '';
        const matchedObj = matchedId ? wsProjects.find((p) => Number(p.id) === Number(matchedId)) : null;
        if (matchedObj) {
            projInput.value = matchedObj.name;
        }
    } else {
        projSel.hidden = true;
        projSel.textContent = '';
        projInput.hidden = false;
    }
}

let activeDiscussionsModalMr = null;
let activeDiscussionsModalRenderer = null;

function renderThreadedDiscussionsPanel(container, {
    mr,
    mode = 'mine',
    idPrefix = 'review',
    onJumpToLocation = null,
}) {
    let confirmDeleteNoteKey = null;
    let confirmDeleteAll = false;
    let busyKey = null;
    let inlineError = '';
    const modalCollapsedOverrides = new Map();
    const isThreadCollapsed = (thread) => {
        const key = String(thread.discussionId || '');
        if (key && modalCollapsedOverrides.has(key)) {
            return Boolean(modalCollapsedOverrides.get(key));
        }
        return Boolean(thread.resolved);
    };

    const renderPanel = () => {
        const discussions = crViewer ? crViewer.getDiscussions() : [];
        const reviewer = crViewer
            ? crViewer.getCurrentReviewerIdentity()
            : (loadVerifiedPatUser() || (state.userId ? usersById.get(String(state.userId)) : null));
        const sessionNotes = crViewer ? crViewer.sessionNoteIds : null;
        const threads = mode === 'all'
            ? collectAllDiscussionThreads(discussions, reviewer, sessionNotes, mr?.web_url || '')
            : collectMyDiscussionThreads(discussions, reviewer, sessionNotes, mr?.web_url || '');
        const allOwnNotes = [];
        for (const thread of threads) {
            for (const ownNote of thread.ownNotes) {
                if (thread.discussionId && ownNote.id) {
                    allOwnNotes.push({ discussionId: thread.discussionId, noteId: ownNote.id });
                }
            }
        }
        const unresolvedDiscIds = [
            ...new Set(
                threads
                    .filter((t) => t.resolvable && !t.resolved && t.discussionId)
                    .map((t) => t.discussionId),
            ),
        ];
        const isBusy = busyKey !== null;

        container.textContent = '';
        container.hidden = false;

        const headerBar = el('div', 'review-my-disc-header');
        const head = el('div', 'review-my-disc-head');
        const headStrong = el('strong');
        if (mode === 'all') {
            headStrong.textContent = threads.length > 0
                ? `Discussions (${unresolvedDiscIds.length} unresolved / ${threads.length} total)`
                : 'Discussions (0)';
        } else {
            headStrong.textContent = `Your discussions on this MR (${threads.length})`;
        }
        head.appendChild(headStrong);
        headerBar.appendChild(head);

        if (threads.length > 0 && crViewer) {
            const headActions = el('div', 'review-my-disc-head-actions');

            if (unresolvedDiscIds.length > 0 && !confirmDeleteAll) {
                const resolveAllBtn = el('button', 'btn btn-secondary btn-xs review-disc-resolve-all-btn');
                resolveAllBtn.type = 'button';
                resolveAllBtn.id = `btn-${idPrefix}-resolve-all`;
                resolveAllBtn.textContent = busyKey === 'resolve-all' ? 'Resolving…' : 'Resolve all';
                resolveAllBtn.disabled = isBusy;
                resolveAllBtn.title = `Resolve all ${unresolvedDiscIds.length} unresolved discussion${unresolvedDiscIds.length === 1 ? '' : 's'}`;
                resolveAllBtn.addEventListener('click', async () => {
                    const targets = [...unresolvedDiscIds];
                    if (targets.length === 0) return;
                    confirmDeleteNoteKey = null;
                    confirmDeleteAll = false;
                    inlineError = '';
                    busyKey = 'resolve-all';
                    renderPanel();
                    let resolvedCount = 0;
                    const failures = [];
                    for (const discId of targets) {
                        const res = await crViewer.setDiscussionResolvedById(discId, true, { silentToast: true });
                        if (res.ok) {
                            resolvedCount += 1;
                            modalCollapsedOverrides.set(String(discId), true);
                        } else {
                            failures.push(res.error || 'Failed to resolve discussion.');
                        }
                        renderPanel();
                    }
                    busyKey = null;
                    if (failures.length > 0) {
                        inlineError = failures[0];
                    }
                    if (resolvedCount > 0) {
                        showToast(
                            `Resolved ${resolvedCount} discussion${resolvedCount === 1 ? '' : 's'}`,
                            'info',
                        );
                    }
                    renderPanel();
                });
                headActions.appendChild(resolveAllBtn);
            }

            if (allOwnNotes.length > 0) {
                if (confirmDeleteAll) {
                    const confirmAllBar = el('div', 'review-disc-delete-all-confirm');
                    const label = el('span', 'inline-note-delete-label');
                    label.textContent = `Delete all ${allOwnNotes.length} ${allOwnNotes.length === 1 ? 'note' : 'notes'}?`;
                    const confirmAllBtn = el('button', 'btn btn-danger-outline btn-xs review-disc-delete-all-confirm-btn');
                    confirmAllBtn.type = 'button';
                    confirmAllBtn.id = `btn-${idPrefix}-delete-all-confirm`;
                    confirmAllBtn.textContent = busyKey === 'delete-all' ? 'Deleting…' : 'Confirm';
                    confirmAllBtn.disabled = isBusy;
                    const cancelAllBtn = el('button', 'btn btn-ghost btn-xs review-disc-delete-all-cancel-btn');
                    cancelAllBtn.type = 'button';
                    cancelAllBtn.id = `btn-${idPrefix}-delete-all-cancel`;
                    cancelAllBtn.textContent = 'Cancel';
                    cancelAllBtn.disabled = isBusy;

                    cancelAllBtn.addEventListener('click', () => {
                        confirmDeleteAll = false;
                        inlineError = '';
                        renderPanel();
                    });
                    confirmAllBtn.addEventListener('click', async () => {
                        const targets = [...allOwnNotes];
                        if (targets.length === 0) return;
                        confirmDeleteNoteKey = null;
                        inlineError = '';
                        busyKey = 'delete-all';
                        renderPanel();
                        let deletedCount = 0;
                        const failures = [];
                        for (const target of targets) {
                            const res = await crViewer.deleteDiscussionNoteById(
                                target.discussionId,
                                target.noteId,
                                { silentToast: true },
                            );
                            if (res.ok) {
                                deletedCount += 1;
                            } else {
                                failures.push(res.error || 'Failed to delete note.');
                            }
                            renderPanel();
                        }
                        busyKey = null;
                        confirmDeleteAll = false;
                        if (failures.length > 0) {
                            inlineError = failures[0];
                        }
                        if (deletedCount > 0) {
                            showToast(
                                `Deleted ${deletedCount} discussion note${deletedCount === 1 ? '' : 's'}`,
                                'info',
                            );
                        }
                        renderPanel();
                    });
                    confirmAllBar.append(label, confirmAllBtn, cancelAllBtn);
                    headActions.appendChild(confirmAllBar);
                } else {
                    const deleteAllBtn = el('button', 'btn btn-danger-outline btn-xs review-disc-delete-all-btn');
                    deleteAllBtn.type = 'button';
                    deleteAllBtn.id = `btn-${idPrefix}-delete-all`;
                    deleteAllBtn.textContent = 'Delete all';
                    deleteAllBtn.disabled = isBusy;
                    deleteAllBtn.title = `Delete all ${allOwnNotes.length} of your notes on this MR`;
                    deleteAllBtn.addEventListener('click', () => {
                        confirmDeleteNoteKey = null;
                        confirmDeleteAll = true;
                        inlineError = '';
                        renderPanel();
                    });
                    headActions.appendChild(deleteAllBtn);
                }
            }

            headerBar.appendChild(headActions);
        }
        container.appendChild(headerBar);

        if (inlineError) {
            const errEl = el('div', 'inline-note-error review-my-disc-error');
            errEl.setAttribute('role', 'alert');
            errEl.textContent = inlineError;
            container.appendChild(errEl);
        }

        if (threads.length === 0) {
            const emptyNote = el('div', 'muted-xs review-my-disc-empty');
            emptyNote.textContent = mode === 'all'
                ? 'No discussions on this MR yet.'
                : 'You haven\'t left any discussions on this MR yet.';
            container.appendChild(emptyNote);
        } else {
            const listEl = el('div', 'review-my-disc-list');
            for (const thread of threads) {
                const discKey = String(thread.discussionId || '');
                const collapsed = isThreadCollapsed(thread);
                const row = el('div', `review-my-disc-item${thread.resolved ? ' is-resolved' : ''}${collapsed ? ' is-collapsed' : ''}`);
                row.dataset.discussionId = discKey;
                if (thread.notes[0]?.id) {
                    row.dataset.noteId = thread.notes[0].id;
                }

                const toggleThread = () => {
                    if (!discKey) return;
                    modalCollapsedOverrides.set(discKey, !collapsed);
                    renderPanel();
                };

                const metaRow = el('div', 'review-my-disc-meta');
                metaRow.addEventListener('click', (e) => {
                    if (e.target.closest('button, a, input, textarea')) return;
                    toggleThread();
                });

                const toggleBtn = el('button', 'btn btn-ghost btn-xs review-my-disc-toggle', collapsed ? '▸' : '▾');
                toggleBtn.type = 'button';
                toggleBtn.setAttribute('aria-expanded', String(!collapsed));
                toggleBtn.setAttribute('aria-label', collapsed ? 'Expand thread' : 'Collapse thread');
                toggleBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    toggleThread();
                });

                let locEl;
                if (onJumpToLocation && thread.filePath) {
                    locEl = el('button', 'review-my-disc-loc review-my-disc-loc-btn mono-xs', thread.locationLabel);
                    locEl.type = 'button';
                    locEl.title = `Jump to ${thread.locationLabel} in diff`;
                    locEl.addEventListener('click', (e) => {
                        e.stopPropagation();
                        onJumpToLocation(thread.filePath, thread.lineNo);
                    });
                } else {
                    locEl = el('span', 'review-my-disc-loc mono-xs', thread.locationLabel);
                }

                const statusSpan = el('span', `disc-status-pill ${thread.resolved ? 'is-resolved' : 'is-open'}`);
                statusSpan.textContent = thread.resolved ? 'Resolved' : 'Unresolved';
                metaRow.append(toggleBtn, locEl, statusSpan);

                if (thread.notes.length > 1) {
                    const replyCount = thread.notes.length - 1;
                    const replyBadge = el('span', 'review-my-disc-reply-count mono-xs');
                    replyBadge.textContent = `${replyCount} ${replyCount === 1 ? 'reply' : 'replies'}`;
                    metaRow.appendChild(replyBadge);
                }

                if (collapsed && thread.notes.length > 0) {
                    const rootNote = thread.notes[0];
                    const previewSpan = el('span', 'review-my-disc-collapsed-preview');
                    const previewText = stripMarkdownToPlainPreview(rootNote.body || '');
                    previewSpan.title = `${rootNote.authorName}: ${previewText}`;
                    previewSpan.append(
                        buildNoteAvatarElement(rootNote, allUsers, { xs: true }),
                        el('strong', 'review-my-disc-preview-author', rootNote.authorName),
                        el('span', 'review-my-disc-preview-text', previewText),
                    );
                    metaRow.appendChild(previewSpan);
                }

                const actionsWrap = el('div', 'review-my-disc-actions');
                if (crViewer && thread.resolvable && thread.discussionId) {
                    const resolveBtn = el('button', 'btn btn-ghost btn-xs review-disc-resolve-btn');
                    resolveBtn.type = 'button';
                    resolveBtn.textContent = busyKey === `resolve:${thread.discussionId}`
                        ? (thread.resolved ? 'Reopening…' : 'Resolving…')
                        : (thread.resolved ? 'Unresolve' : 'Resolve');
                    resolveBtn.disabled = isBusy;
                    resolveBtn.addEventListener('click', async (e) => {
                        e.stopPropagation();
                        confirmDeleteAll = false;
                        confirmDeleteNoteKey = null;
                        inlineError = '';
                        const nextResolved = !thread.resolved;
                        busyKey = `resolve:${thread.discussionId}`;
                        renderPanel();
                        const res = await crViewer.setDiscussionResolvedById(thread.discussionId, nextResolved);
                        busyKey = null;
                        if (res.ok) {
                            modalCollapsedOverrides.set(discKey, nextResolved);
                        } else {
                            inlineError = res.error || 'Failed to update discussion.';
                        }
                        renderPanel();
                    });
                    actionsWrap.appendChild(resolveBtn);
                }
                metaRow.appendChild(actionsWrap);
                row.appendChild(metaRow);

                if (!collapsed) {
                    const notesList = el('div', 'review-my-disc-notes');
                    thread.notes.forEach((note, idx) => {
                        const noteKey = `${thread.discussionId}::${note.id}`;
                        const isConfirmingDel = confirmDeleteNoteKey === noteKey;
                        const noteEl = el('div', `review-my-disc-note${idx > 0 ? ' is-reply' : ''}`);
                        noteEl.dataset.noteId = note.id;

                        const noteHead = el('div', 'review-my-disc-note-head');
                        const avatarEl = buildNoteAvatarElement(note, allUsers, { xs: true });
                        const authorEl = el('strong', 'review-my-disc-note-author');
                        authorEl.textContent = note.authorName;
                        noteHead.append(avatarEl, authorEl);
                        if (note.createdAt) {
                            const tsEl = el('span', 'muted-xs mono-xs');
                            tsEl.textContent = note.createdAt.slice(0, 16).replace('T', ' ');
                            noteHead.appendChild(tsEl);
                        }

                        const noteActions = el('div', 'review-my-disc-note-actions');
                        if (note.webUrl) {
                            const link = el('a', 'review-my-disc-link mono-xs');
                            link.textContent = `#note_${note.id} ↗`;
                            link.href = note.webUrl;
                            link.target = '_blank';
                            link.rel = 'noopener noreferrer';
                            noteActions.appendChild(link);

                            const copyBtn = el('button', 'btn btn-ghost btn-xs review-disc-copy-link-btn', 'Copy link');
                            copyBtn.type = 'button';
                            copyBtn.title = `Copy link to #note_${note.id}`;
                            copyBtn.addEventListener('click', async () => {
                                const copied = await copyTextToClipboard(note.webUrl);
                                if (copied) {
                                    copyBtn.textContent = 'Copied';
                                    setTimeout(() => { copyBtn.textContent = 'Copy link'; }, 1400);
                                    showToast(`Copied #note_${note.id} link`, 'info');
                                }
                            });
                            noteActions.appendChild(copyBtn);
                        }
                        if (crViewer && note.isOwn && thread.discussionId && note.id) {
                            const delBtn = el('button', 'btn btn-ghost btn-xs note-action-danger review-disc-delete-btn');
                            delBtn.type = 'button';
                            delBtn.textContent = 'Delete';
                            delBtn.disabled = isBusy;
                            delBtn.addEventListener('click', () => {
                                confirmDeleteAll = false;
                                confirmDeleteNoteKey = isConfirmingDel ? null : noteKey;
                                inlineError = '';
                                renderPanel();
                            });
                            noteActions.appendChild(delBtn);
                        }
                        noteHead.appendChild(noteActions);

                        const bodyPreview = el('div', 'review-my-disc-body cr-md-content');
                        const projectId = Number(mr?.project?.id || mr?.project_id || 0) || null;
                        bodyPreview.innerHTML = renderMarkdown(note.body || '', {
                            externalLinks: true,
                            highlightCode: true,
                            renderImages: true,
                            projectId,
                        });
                        noteEl.append(noteHead, bodyPreview);

                        if (isConfirmingDel && crViewer) {
                            const confirmBar = el('div', 'inline-note-delete-confirm review-disc-delete-confirm');
                            const lbl = el('span', 'inline-note-delete-label');
                            lbl.textContent = 'Delete?';
                            const confirmBtn = el('button', 'btn btn-danger-outline btn-xs review-disc-delete-confirm-btn');
                            confirmBtn.type = 'button';
                            confirmBtn.textContent = busyKey === `delete:${noteKey}` ? 'Deleting…' : 'Confirm';
                            confirmBtn.disabled = isBusy;
                            const cancelBtn = el('button', 'btn btn-ghost btn-xs review-disc-delete-cancel-btn');
                            cancelBtn.type = 'button';
                            cancelBtn.textContent = 'Cancel';
                            cancelBtn.disabled = isBusy;

                            cancelBtn.addEventListener('click', () => {
                                confirmDeleteNoteKey = null;
                                inlineError = '';
                                renderPanel();
                            });
                            confirmBtn.addEventListener('click', async () => {
                                inlineError = '';
                                busyKey = `delete:${noteKey}`;
                                renderPanel();
                                const res = await crViewer.deleteDiscussionNoteById(thread.discussionId, note.id);
                                busyKey = null;
                                if (res.ok) {
                                    confirmDeleteNoteKey = null;
                                } else {
                                    inlineError = res.error || 'Failed to delete note.';
                                }
                                renderPanel();
                            });
                            confirmBar.append(lbl, confirmBtn, cancelBtn);
                            noteEl.appendChild(confirmBar);
                        }

                        notesList.appendChild(noteEl);
                    });

                    row.appendChild(notesList);
                }
                listEl.appendChild(row);
            }
            container.appendChild(listEl);
        }
    };

    renderPanel();
    return renderPanel;
}

function openDiscussionsModal(mr) {
    const modal = document.getElementById('cr-discussions-modal');
    const sub = document.getElementById('cr-discussions-modal-subtitle');
    const content = document.getElementById('cr-discussions-modal-content');
    if (!modal || !content || !mr) return;

    activeDiscussionsModalMr = mr;
    if (sub) {
        const prefix = mr.jira_ticket ? `${mr.jira_ticket} · ` : '';
        sub.textContent = `!${mr.iid} · ${prefix}${mr.title || ''}`;
    }

    activeDiscussionsModalRenderer = renderThreadedDiscussionsPanel(content, {
        mr,
        mode: 'all',
        idPrefix: 'disc-modal',
        onJumpToLocation: (filePath, lineNo) => {
            closeDiscussionsModal();
            if (crViewer) {
                crViewer.jumpToDiscussionLocation(filePath, lineNo);
            }
        },
    });
    modal.hidden = false;
}

function closeDiscussionsModal() {
    const modal = document.getElementById('cr-discussions-modal');
    if (modal) modal.hidden = true;
    activeDiscussionsModalMr = null;
    activeDiscussionsModalRenderer = null;
}

function openTogglLogModal(mr, action, options = {}) {
    const gitlabDone = Boolean(options.gitlabDone);
    const restoreFormState = options.restoreFormState || null;
    const errorMessage = typeof options.errorMessage === 'string' ? options.errorMessage : '';
    pendingTogglAction = { mr, action, gitlabDone };
    const cfg = loadTogglConfig();
    const elapsedSec = Number.isFinite(options.elapsedSecOverride)
        ? Math.max(0, Number(options.elapsedSecOverride))
        : (togglTimer ? togglTimer.getElapsed(mr.id) : 0);
    const roundedMin = roundBillableMinutes(elapsedSec);
    const modal = document.getElementById('toggl-modal');
    const sub = document.getElementById('toggl-modal-subtitle');
    const callout = document.getElementById('toggl-rounding-callout');
    const tplSel = document.getElementById('toggl-tpl-select');
    const wsSel = document.getElementById('toggl-ws-select');
    const wsManual = document.getElementById('toggl-ws-manual');
    const projSel = document.getElementById('toggl-project-select');
    const projInput = document.getElementById('toggl-project-input');
    const minInput = document.getElementById('toggl-minutes-input');
    const descInput = document.getElementById('toggl-desc-input');
    const tagsInput = document.getElementById('toggl-tags-input');
    const submitBtn = document.getElementById('btn-toggl-submit');
    const skipBtn = document.getElementById('btn-toggl-skip');
    if (!modal || !tplSel || !projInput || !minInput || !descInput || !tagsInput) return;

    setTogglModalError(errorMessage);

    const myDiscWrap = document.getElementById('toggl-my-discussions');
    if (myDiscWrap) {
        if (action === 'approve' || action === 'request_changes') {
            renderThreadedDiscussionsPanel(myDiscWrap, {
                mr,
                mode: 'mine',
                idPrefix: 'review',
            });
        } else {
            myDiscWrap.hidden = true;
            myDiscWrap.textContent = '';
        }
    }

    const actionLabel = gitlabDone
        ? (action === 'approve' ? 'Approved on GitLab — retry Toggl log' : 'Changes requested on GitLab — retry Toggl log')
        : (action === 'approve'
            ? 'Approve MR & log time'
            : action === 'request_changes'
                ? 'Request changes & log time'
                : 'Finish & log review round');
    if (sub) sub.textContent = `${actionLabel} · !${mr.iid} ${mr.jira_ticket || ''}`;
    if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = gitlabDone
            ? 'Retry Toggl log'
            : (action === 'approve'
                ? 'Approve & Log to Toggl'
                : action === 'request_changes'
                    ? 'Request Changes & Log'
                    : 'Log to Toggl');
    }
    if (skipBtn) {
        skipBtn.textContent = gitlabDone
            ? 'Skip Toggl'
            : (action === 'log_only'
                ? 'Cancel'
                : `Skip Toggl & ${action === 'approve' ? 'Approve' : 'Request changes'}`);
    }

    if (callout) {
        callout.textContent = '';
        const line1 = el('div');
        line1.innerHTML = `<strong>Elapsed round:</strong> <span class="mono-sm">${formatTimerClock(elapsedSec)}</span>`;
        const line2 = el('div');
        line2.innerHTML = `<strong>Toggl rounding rule:</strong> <code class="mono-inline">max(15 min, ceil(${(elapsedSec / 60).toFixed(1)}m))</code> → <strong>${roundedMin} min</strong>`;
        callout.append(line1, line2);
    }

    tplSel.textContent = '';
    for (const tpl of cfg.templates || []) {
        const opt = document.createElement('option');
        opt.value = tpl.id;
        opt.textContent = `${tpl.name} (${tpl.project})`;
        tplSel.appendChild(opt);
    }

    const syncProjectSelectFromInput = () => {
        if (!projSel || projSel.hidden) return;
        const latest = loadTogglConfig();
        const activeWsId = wsSel && !wsSel.hidden && /^\d+$/.test(wsSel.value)
            ? Number(wsSel.value)
            : resolveTogglWorkspaceId(latest);
        const wsProjects = projectsForWorkspace(latest.projects, activeWsId);
        const matchedId = resolveTogglProjectId(projInput.value, wsProjects, activeWsId);
        projSel.value = matchedId ? String(matchedId) : '';
    };

    const applyTemplate = () => {
        const latest = loadTogglConfig();
        const tpl = (latest.templates || []).find((t) => t.id === tplSel.value) || (latest.templates || [])[0];
        if (!tpl) return;
        projInput.value = tpl.project;
        descInput.value = renderTemplateDescription(tpl.description, mr, action === 'approve' ? 'approved' : 'feedback');
        tagsInput.value = tpl.tags;
        syncProjectSelectFromInput();
    };

    tplSel.onchange = applyTemplate;
    projInput.oninput = syncProjectSelectFromInput;
    if (projSel) {
        projSel.onchange = () => {
            const latest = loadTogglConfig();
            const chosen = (latest.projects || []).find((p) => String(p.id) === projSel.value);
            projInput.value = chosen ? chosen.name : '';
        };
    }
    if (wsSel) {
        wsSel.onchange = () => {
            const latest = loadTogglConfig();
            const wsObj = (latest.workspaces || []).find((w) => String(w.id) === wsSel.value);
            latest.workspaceId = wsObj ? Number(wsObj.id) : null;
            latest.workspace = wsObj ? wsObj.name : wsSel.value;
            saveTogglConfig(latest);
            populateTogglModalSelectors(latest, true);
        };
    }

    const dialogEl = modal.querySelector('.modal-dialog');
    const isReviewModal = action === 'approve' || action === 'request_changes';
    if (dialogEl) {
        dialogEl.classList.toggle('is-review-modal', isReviewModal);
    }

    // Always start secondary options (Workspace, Load from Toggl, Tags) collapsed on open
    const morePanel = document.getElementById('toggl-more-panel');
    const moreToggle = document.getElementById('btn-toggl-more-toggle');
    if (morePanel) morePanel.hidden = true;
    if (moreToggle) {
        moreToggle.setAttribute('aria-expanded', 'false');
        moreToggle.title = 'Show workspace, sync & tags';
        moreToggle.setAttribute('aria-label', 'Show workspace, sync & tags');
    }

    minInput.value = String(roundedMin);
    applyTemplate();
    populateTogglModalSelectors(cfg, true);

    if (restoreFormState) {
        if (restoreFormState.templateId && [...tplSel.options].some((o) => o.value === restoreFormState.templateId)) {
            tplSel.value = restoreFormState.templateId;
        }
        if (restoreFormState.minutes > 0) {
            minInput.value = String(restoreFormState.minutes);
        }
        if (typeof restoreFormState.project === 'string') {
            projInput.value = restoreFormState.project;
        }
        if (typeof restoreFormState.description === 'string') {
            descInput.value = restoreFormState.description;
        }
        if (typeof restoreFormState.tags === 'string') {
            tagsInput.value = restoreFormState.tags;
        }
        if (wsSel && !wsSel.hidden && restoreFormState.wsSelectValue && [...wsSel.options].some((o) => o.value === restoreFormState.wsSelectValue)) {
            wsSel.value = restoreFormState.wsSelectValue;
        }
        if (wsManual && !wsManual.hidden && typeof restoreFormState.wsManualValue === 'string') {
            wsManual.value = restoreFormState.wsManualValue;
        }
        populateTogglModalSelectors(cfg, true);
        if (projSel && !projSel.hidden && restoreFormState.projectSelectValue && [...projSel.options].some((o) => o.value === restoreFormState.projectSelectValue)) {
            projSel.value = restoreFormState.projectSelectValue;
        }
    }

    modal.hidden = false;

    if ((cfg.token || '').trim() && (cfg.workspaces || []).length === 0) {
        fetchAndStoreTogglMetadata(cfg.token).then((result) => {
            if (!pendingTogglAction || modal.hidden) return;
            if (result.ok) {
                populateTogglModalSelectors(result.cfg, true);
            } else if (result.error) {
                setTogglModalError(result.error);
            }
        });
    }
}

function closeTogglModal() {
    const modal = document.getElementById('toggl-modal');
    if (modal) modal.hidden = true;
    pendingTogglAction = null;
}

function snapshotReviewModalForm(pending, logToToggl) {
    const mr = pending.mr;
    return {
        mr,
        action: pending.action,
        gitlabDone: Boolean(pending.gitlabDone),
        logToToggl: Boolean(logToToggl),
        elapsedSeconds: togglTimer ? togglTimer.getElapsed(mr.id) : 0,
        timerSnapshot: togglTimer ? togglTimer.snapshotSession(mr.id) : null,
        formState: {
            templateId: document.getElementById('toggl-tpl-select')?.value || '',
            minutes: Math.max(1, Number(document.getElementById('toggl-minutes-input')?.value) || 15),
            project: (document.getElementById('toggl-project-input')?.value || '').trim(),
            projectSelectValue: document.getElementById('toggl-project-select')?.value || '',
            description: (document.getElementById('toggl-desc-input')?.value || '').trim(),
            tags: (document.getElementById('toggl-tags-input')?.value || '').trim(),
            wsSelectValue: document.getElementById('toggl-ws-select')?.value || '',
            wsManualValue: (document.getElementById('toggl-ws-manual')?.value || '').trim(),
        },
    };
}

function recoverFailedReviewSubmission(snapshot, { gitlabDone, errorMessage, mrState = null }) {
    const mr = snapshot.mr;
    if (mrState === 'merged' || mrState === 'closed') {
        mr.state = mrState;
    }
    if (togglTimer && snapshot.timerSnapshot) {
        togglTimer.restoreSession(mr.id, snapshot.timerSnapshot);
    }

    const doneVerb = snapshot.action === 'approve' ? 'Approved' : 'Requested changes';
    const failPrefix = gitlabDone
        ? `${doneVerb} on GitLab, but Toggl failed: `
        : '';
    const fullError = `${failPrefix}${errorMessage}`;
    showToast(fullError, 'fail');

    const isFinalizedState = mrState === 'merged' || mrState === 'closed';
    const reopenAction = isFinalizedState ? 'log_only' : snapshot.action;
    const reopenModal = () => {
        openTogglLogModal(mr, reopenAction, {
            gitlabDone: isFinalizedState ? false : gitlabDone,
            restoreFormState: snapshot.formState,
            elapsedSecOverride: snapshot.elapsedSeconds,
            errorMessage: fullError,
        });
    };

    if (snapshot.action !== 'log_only' && crViewer) {
        const alreadyOnSameMr = crViewer.isOpen() && Number(crViewer.mr?.id) === Number(mr.id);
        if (!alreadyOnSameMr) {
            void openMrInCrViewer(mr, { historyMode: 'replace' });
        } else if (isFinalizedState) {
            crViewer.syncOpenMrMetadata(mr);
        }
    }
    reopenModal();
}

async function executeOptimisticReviewSubmission(snapshot) {
    const { mr, action, logToToggl, formState, elapsedSeconds } = snapshot;
    const isReviewAction = action === 'approve' || action === 'request_changes';
    let gitlabDone = Boolean(snapshot.gitlabDone);
    let cfg = loadTogglConfig();
    const token = (cfg.token || '').trim();
    const willPostToggl = logToToggl && Boolean(token);

    // 1. Immediately close BOTH modal and CR Viewer (zero spinner wait!) and
    //    optimistically move the Kanban card into Approved / Rejected BEFORE the GitLab call finishes.
    closeTogglModal();
    if (isReviewAction && !gitlabDone && loadPersonalPat().trim()) {
        beginOptimisticKanbanMove(mr, action);
    }
    if (isReviewAction && crViewer && crViewer.isOpen()) {
        await crViewer.close({ immediate: true });
    }

    // 2. Show subtle non-blocking in-flight status toast
    if (gitlabDone && willPostToggl) {
        showToast(`Retrying Toggl log (${formState.minutes}m) for !${mr.iid}…`, 'info');
    } else if (isReviewAction) {
        const verb = action === 'approve' ? 'Approving' : 'Requesting changes on';
        const suffix = willPostToggl ? ` & logging ${formState.minutes}m to Toggl…` : '…';
        showToast(`${verb} !${mr.iid}${suffix}`, 'info');
    } else if (willPostToggl) {
        showToast(`Logging ${formState.minutes}m to Toggl for !${mr.iid}…`, 'info');
    }

    // 3. Execute GitLab review action first (skip if already completed on a previous attempt)
    if (isReviewAction && !gitlabDone) {
        const glResult = await submitReviewAction(mr, action, {
            silent: true,
            openSettingsOnAuthError: false,
        });
        if (!glResult.ok) {
            clearOptimisticKanbanMove(mr.id, { rerender: true });
            recoverFailedReviewSubmission(snapshot, {
                gitlabDone: false,
                mrState: glResult.mrState || null,
                errorMessage: glResult.error || 'GitLab review action failed.',
            });
            return;
        }
        gitlabDone = true;
    }

    // 4. Execute Toggl time-entry logging if requested
    let loggedToggl = false;
    let skippedNoTogglToken = false;
    if (logToToggl) {
        if (!token) {
            skippedNoTogglToken = true;
        } else {
            let wsNumeric = null;
            if (/^\d+$/.test(formState.wsSelectValue)) {
                wsNumeric = Number(formState.wsSelectValue);
            } else if (/^\d+$/.test(formState.wsManualValue)) {
                wsNumeric = Number(formState.wsManualValue);
            } else {
                wsNumeric = resolveTogglWorkspaceId(cfg);
            }

            if (!wsNumeric) {
                const fetched = await fetchAndStoreTogglMetadata(token);
                if (fetched.ok) {
                    cfg = fetched.cfg;
                    wsNumeric = resolveTogglWorkspaceId(cfg);
                } else {
                    recoverFailedReviewSubmission(snapshot, {
                        gitlabDone,
                        errorMessage: fetched.error || 'Failed to load Toggl workspace metadata.',
                    });
                    return;
                }
            }

            if (!wsNumeric) {
                recoverFailedReviewSubmission(snapshot, {
                    gitlabDone,
                    errorMessage: 'No valid numeric Toggl workspace ID selected. Click "Load from Toggl" or set your workspace in Settings → Toggl & Templates.',
                });
                return;
            }

            const explicitProjId = /^\d+$/.test(formState.projectSelectValue)
                ? Number(formState.projectSelectValue)
                : null;
            const resolvedProjId = explicitProjId || resolveTogglProjectId(formState.project, cfg.projects, wsNumeric);

            const payload = {
                workspace_id: wsNumeric,
                description: formState.description,
                tags: formState.tags,
                duration_minutes: formState.minutes,
                elapsed_seconds: elapsedSeconds > 0 ? elapsedSeconds : formState.minutes * 60,
            };
            if (resolvedProjId && resolvedProjId > 0) {
                payload.project_id = resolvedProjId;
            }

            try {
                triggerApiShot('toggl');
                const resp = await fetch('/api/toggl/time-entries', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'X-Toggl-Token': token,
                    },
                    body: JSON.stringify(payload),
                });
                const body = await resp.json().catch(() => ({}));
                if (!resp.ok || !body.ok) {
                    recoverFailedReviewSubmission(snapshot, {
                        gitlabDone,
                        errorMessage: body.error || `Toggl logging failed (HTTP ${resp.status})`,
                    });
                    return;
                }
                loggedToggl = true;
            } catch (err) {
                recoverFailedReviewSubmission(snapshot, {
                    gitlabDone,
                    errorMessage: `Toggl logging failed: ${err.message}`,
                });
                return;
            }
        }
    }

    // 5. Full success: clear paused timer and show crisp completion toast
    if (togglTimer) {
        togglTimer.resetAfterLog(mr.id);
    }
    if (!isReviewAction && crViewer && crViewer.isOpen()) {
        crViewer.updateTimerDisplay();
    }

    const projLabel = formState.project ? ` [${formState.project}]` : '';
    if (isReviewAction) {
        const doneLabel = action === 'approve' ? `Approved !${mr.iid}` : `Requested changes on !${mr.iid}`;
        if (loggedToggl) {
            showToast(`${doneLabel} · logged ${formState.minutes}m to Toggl${projLabel}`, action === 'approve' ? 'ok' : 'warn');
        } else if (skippedNoTogglToken) {
            showToast(`${doneLabel} (no Toggl token configured — skipped Toggl log).`, 'warn');
        } else {
            showToast(
                action === 'approve'
                    ? `${doneLabel} — moved to Approved.`
                    : `${doneLabel} — moved to Rejected.`,
                action === 'approve' ? 'ok' : 'warn',
            );
        }
    } else if (loggedToggl) {
        showToast(`Logged ${formState.minutes}m to Toggl${projLabel}: "${formState.description}"`, 'ok');
    } else if (skippedNoTogglToken) {
        showToast('No Toggl API token configured in Settings — skipped Toggl POST.', 'warn');
    }
}

document.addEventListener('DOMContentLoaded', () => {
    phase2Ui = new Phase2UiController({
        onThemeChanged: () => {
            if (chartData) {
                rerenderCharts();
            }
        },
        onTriggerRefresh: (mode) => triggerRefresh(mode),
        onSettingsSaved: () => {
            lastRenderedFingerprint = null;
            loadData(state.bucket);
        },
        onViewerPrefsChanged: () => {
            if (crViewer) {
                crViewer.refreshPrefs();
            }
        },
        onShortcutsChanged: () => {
            if (crViewer) {
                crViewer.refreshShortcuts();
            }
        },
        getActiveUserName: () => {
            if (!state.userId) return '';
            const user = usersById.get(String(state.userId));
            return user ? user.name : '';
        },
        getAllUsers: () => allUsers,
        onHiddenUsersChanged: (nextHidden) => {
            state.hiddenUsers = Array.isArray(nextHidden) ? nextHidden : [];
            if (state.userId) {
                const selectedObj = allUsers.find((u) => String(u.id) === String(state.userId))
                    || { id: state.userId, username: '' };
                if (isUserHidden(selectedObj, state.hiddenUsers)) {
                    state.userId = null;
                    const select = document.getElementById('user-filter-select');
                    if (select) select.value = '';
                    setUrlUser(null);
                    saveUserId(null);
                }
            }
            lastRenderedFingerprint = null;
            sendWatcherHeartbeat();
            loadData(state.bucket);
            loadLeaderboard();
        },
    });
    phase2Ui.init();

    togglTimer = new TogglTimerManager(() => {
        if (crViewer && crViewer.isOpen()) {
            crViewer.updateTimerDisplay();
        }
    });

    const crOverlay = document.getElementById('cr-viewer-overlay');
    if (crOverlay) {
        crViewer = new CrViewerController({
            root: crOverlay,
            getPersonalPat: () => loadPersonalPat().trim(),
            getVerifiedPatUser: () => loadVerifiedPatUser(),
            getActiveUser: () => (state.userId ? usersById.get(String(state.userId)) : null),
            getAllUsers: () => allUsers,
            getJiraUrl: () => state.jiraUrl || '',
            togglTimer,
            onClose: ({ historyMode = 'push' } = {}) => {
                closeDiscussionsModal();
                syncUrlMr(null, { mode: historyMode });
                if (state.view === VIEW_KANBAN && chartData) {
                    renderKanban();
                }
            },
            onOpenDiscussions: (mr) => {
                openDiscussionsModal(mr);
            },
            onDiscussionsUpdated: () => {
                const modal = document.getElementById('cr-discussions-modal');
                if (modal && !modal.hidden && activeDiscussionsModalRenderer && activeDiscussionsModalMr) {
                    activeDiscussionsModalRenderer();
                }
            },
            onReviewAction: (mr, action) => {
                closeDiscussionsModal();
                openTogglLogModal(mr, action);
            },
            onOpenTargetMr: (targetMr) => openTargetMrByRef(targetMr),
            onToast: showToast,
            onVpnDown: (errMsg) => {
                if (phase2Ui) {
                    phase2Ui.handleHealthEvent({
                        reachable: false,
                        vpn_down: true,
                        auth_error: false,
                        status_code: 503,
                        error: errMsg,
                        checked_at: new Date().toISOString(),
                    });
                }
            },
            onOpenSettings: (tab) => {
                if (phase2Ui) {
                    phase2Ui.openSettingsModal(tab || phase2Ui.settingsTab || 'gitlab', false);
                }
            },
            onPipelineUpdated: (mrId) => {
                refetchAndPatchRow(mrId);
            },
            onMrMetadataUpdated: (updatedMr) => {
                if (!updatedMr || !updatedMr.id) return;
                syncMrIntoChartData(updatedMr.id, updatedMr);
                const existingRow = document.querySelector(`.mr-row[data-mr-id="${updatedMr.id}"]`);
                if (existingRow) {
                    const replacement = renderMrRow(updatedMr);
                    existingRow.replaceWith(replacement);
                }
            },
        });
    }

    const togglModalEl = document.getElementById('toggl-modal');
    if (togglModalEl) {
        let togglDownOnBackdrop = false;
        const onTogglBackdropDown = (e) => {
            togglDownOnBackdrop = e.target === togglModalEl;
        };
        togglModalEl.addEventListener('pointerdown', onTogglBackdropDown);
        togglModalEl.addEventListener('mousedown', onTogglBackdropDown);
        togglModalEl.addEventListener('click', (e) => {
            const shouldClose = togglDownOnBackdrop && e.target === togglModalEl;
            togglDownOnBackdrop = false;
            if (shouldClose) {
                closeTogglModal();
            }
        });
    }

    const discModalEl = document.getElementById('cr-discussions-modal');
    if (discModalEl) {
        let discDownOnBackdrop = false;
        const onDiscBackdropDown = (e) => {
            discDownOnBackdrop = e.target === discModalEl;
        };
        discModalEl.addEventListener('pointerdown', onDiscBackdropDown);
        discModalEl.addEventListener('mousedown', onDiscBackdropDown);
        discModalEl.addEventListener('click', (e) => {
            const shouldClose = discDownOnBackdrop && e.target === discModalEl;
            discDownOnBackdrop = false;
            if (shouldClose) {
                closeDiscussionsModal();
            }
        });
    }
    const discModalCloseBtn = document.getElementById('btn-cr-discussions-close');
    if (discModalCloseBtn) {
        discModalCloseBtn.addEventListener('click', closeDiscussionsModal);
    }

    const togglClose = document.getElementById('btn-toggl-close');
    const togglSkip = document.getElementById('btn-toggl-skip');
    const togglForm = document.getElementById('toggl-log-form');
    const togglRefreshMeta = document.getElementById('btn-toggl-refresh-meta');
    const togglMoreToggle = document.getElementById('btn-toggl-more-toggle');
    const togglMorePanel = document.getElementById('toggl-more-panel');
    if (togglClose) togglClose.addEventListener('click', closeTogglModal);
    if (togglMoreToggle && togglMorePanel) {
        togglMoreToggle.addEventListener('click', () => {
            const willExpand = togglMorePanel.hidden;
            togglMorePanel.hidden = !willExpand;
            togglMoreToggle.setAttribute('aria-expanded', String(willExpand));
            const label = willExpand ? 'Hide workspace, sync & tags' : 'Show workspace, sync & tags';
            togglMoreToggle.title = label;
            togglMoreToggle.setAttribute('aria-label', label);
        });
    }
    if (togglRefreshMeta) {
        togglRefreshMeta.addEventListener('click', async () => {
            const cfg = loadTogglConfig();
            togglRefreshMeta.disabled = true;
            setTogglModalError('');
            try {
                const res = await fetchAndStoreTogglMetadata(cfg.token);
                if (res.ok) {
                    populateTogglModalSelectors(res.cfg, true);
                    showToast('Loaded Toggl workspaces & projects', 'ok');
                } else {
                    setTogglModalError(res.error);
                    showToast(res.error, 'fail');
                }
            } finally {
                togglRefreshMeta.disabled = false;
            }
        });
    }
    if (togglSkip) {
        togglSkip.addEventListener('click', () => {
            const pending = pendingTogglAction;
            if (!pending) {
                closeTogglModal();
                return;
            }
            if (pending.action === 'log_only') {
                closeTogglModal();
                return;
            }
            if (pending.gitlabDone) {
                closeTogglModal();
                if (togglTimer) togglTimer.resetAfterLog(pending.mr.id);
                if (crViewer && crViewer.isOpen()) {
                    void crViewer.close({ immediate: true });
                }
                showToast(
                    pending.action === 'approve'
                        ? `Approved !${pending.mr.iid} (skipped Toggl log).`
                        : `Requested changes on !${pending.mr.iid} (skipped Toggl log).`,
                    pending.action === 'approve' ? 'ok' : 'warn',
                );
                return;
            }
            const snapshot = snapshotReviewModalForm(pending, false);
            void executeOptimisticReviewSubmission(snapshot);
        });
    }
    if (togglForm) {
        togglForm.addEventListener('submit', (e) => {
            e.preventDefault();
            const pending = pendingTogglAction;
            if (!pending) return;
            setTogglModalError('');
            const snapshot = snapshotReviewModalForm(pending, true);
            void executeOptimisticReviewSubmission(snapshot);
        });
    }

    renderMrHeader();
    applyWorkspaceView();
    applySidebarLayout();
    initSidebarResizer();
    renderSidebarTabs();

    window.addEventListener('resize', () => {
        applySidebarLayout();
        applyCurrentColumnTemplate();
    });

    const mrPanelEl = document.getElementById('table-surface');
    if (mrPanelEl && typeof window.ResizeObserver === 'function') {
        const panelObserver = new ResizeObserver(() => {
            applyCurrentColumnTemplate();
        });
        panelObserver.observe(mrPanelEl);
    }

    // Main View switcher (Table | Kanban)
    document.querySelectorAll('#view-switch .seg-option').forEach((btn) => {
        btn.addEventListener('click', () => {
            state.view = saveWorkspaceView(btn.dataset.view);
            applyWorkspaceView();
        });
    });

    // Right Sidebar tabs (Leaderboard | Graphs)
    document.querySelectorAll('#sidebar-tab-switch .seg-option').forEach((btn) => {
        btn.addEventListener('click', () => {
            state.sidebar.tab = btn.dataset.tab === SIDEBAR_TAB_GRAPHS
                ? SIDEBAR_TAB_GRAPHS
                : SIDEBAR_TAB_LEADERBOARD;
            saveSidebarState(state.sidebar);
            renderSidebarTabs();
            if (state.sidebar.tab === SIDEBAR_TAB_LEADERBOARD && !leaderboardData) {
                loadLeaderboard();
            }
        });
    });

    // Shared Mean | Median toggle in Right Sidebar header
    document.querySelectorAll('#agg-mode-switch .seg-option').forEach((btn) => {
        btn.addEventListener('click', () => {
            const nextMode = btn.dataset.agg === MODE_MEDIAN ? MODE_MEDIAN : MODE_MEAN;
            if (getMode() !== nextMode) {
                setMode(nextMode);
                syncAggModeSwitch();
                loadLeaderboard();
                rerenderCharts();
            }
        });
    });

    const sidebarToggle = document.getElementById('btn-sidebar-toggle');
    if (sidebarToggle) {
        sidebarToggle.addEventListener('click', () => {
            state.sidebar.collapsed = !state.sidebar.collapsed;
            saveSidebarState(state.sidebar);
            applySidebarLayout();
            if (!state.sidebar.collapsed && state.sidebar.tab === SIDEBAR_TAB_GRAPHS) {
                renderSidebarTabs();
            }
        });
    }

    const pickerBtn = document.getElementById('btn-columns-picker');
    const pickerPop = document.getElementById('col-picker-popover');
    if (pickerBtn && pickerPop) {
        pickerBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const willOpen = pickerPop.hidden;
            closeAllPopovers();
            if (willOpen) {
                renderColumnPicker();
                pickerPop.hidden = false;
                pickerBtn.setAttribute('aria-expanded', 'true');
            }
        });
    }

    const select = document.getElementById('user-filter-select');
    const clear = document.getElementById('user-clear');
    if (select) {
        select.addEventListener('change', () => {
            state.userId = select.value || null;
            setUrlUser(state.userId);
            saveUserId(state.userId);
            syncTopbarToggleButtons();
            sendWatcherHeartbeat();
            loadData(state.bucket);
        });
    }
    if (clear) {
        clear.addEventListener('click', () => {
            state.userId = null;
            if (select) {
                select.value = '';
            }
            clear.hidden = true;
            setUrlUser(null);
            saveUserId(null);
            syncTopbarToggleButtons();
            sendWatcherHeartbeat();
            loadData(state.bucket);
        });
    }

    // Persist the filter resolved on load (e.g. from a `?user=` link) so the
    // bare-domain visit restores it; a resolved "Everyone" clears any stale
    // cookie from a previous session.
    saveUserId(state.userId);

    const showMyMrsBtn = document.getElementById('btn-show-my-mrs');
    if (showMyMrsBtn) {
        showMyMrsBtn.addEventListener('click', () => {
            if (!state.userId) {
                return;
            }
            state.showMyMrs = saveShowMyMrsPref(!state.showMyMrs);
            syncTopbarToggleButtons();
            if (chartData) {
                renderMrList(chartData);
                if (state.view === VIEW_KANBAN) {
                    renderKanban();
                }
            }
        });
    }

    const hideDraftsBtn = document.getElementById('hide-drafts');
    if (hideDraftsBtn) {
        hideDraftsBtn.addEventListener('click', () => {
            state.hideDrafts = !state.hideDrafts;
            saveHideDrafts(state.hideDrafts);
            syncTopbarToggleButtons();
            if (chartData) {
                renderMrList(chartData);
                if (state.view === VIEW_KANBAN) {
                    renderKanban();
                }
            }
        });
    }
    syncTopbarToggleButtons();

    document.addEventListener('click', (e) => {
        if (!e.target.closest('.split-dropdown, .col-req-wrap, .col-picker-wrap')) {
            closeAllPopovers();
        }
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            closeAllPopovers();
            const discModal = document.getElementById('cr-discussions-modal');
            if (discModal && !discModal.hidden) {
                closeDiscussionsModal();
            }
            const togglModal = document.getElementById('toggl-modal');
            if (togglModal && !togglModal.hidden) {
                closeTogglModal();
            }
            if (state.focusedMetricKey) {
                toggleFocusedCell(state.focusedMetricKey, null);
            }
        }
    });

    const intervalGroup = document.getElementById('refresh-interval');
    if (intervalGroup) {
        renderRefreshIntervalControl();
        intervalGroup.addEventListener('click', (event) => {
            const button = event.target.closest('.seg-option');
            if (!button) {
                return;
            }
            state.refreshIntervalSeconds = Number(button.dataset.value);
            saveRefreshInterval(state.refreshIntervalSeconds);
            renderRefreshIntervalControl();
            resetRefreshDeadline();
            tickRefreshCountdown();
        });
    }

    const countdown = document.getElementById('refresh-countdown');
    if (countdown) {
        countdown.addEventListener('click', () => {
            triggerRefresh('incremental');
        });
    }

    const syncNow = document.getElementById('refresh-now');
    if (syncNow) {
        syncNow.addEventListener('click', () => {
            triggerRefresh('incremental');
        });
    }

    const refreshCaret = document.getElementById('btn-refresh-menu');
    const refreshMenu = document.getElementById('refresh-menu');
    if (refreshCaret && refreshMenu) {
        refreshCaret.addEventListener('click', (e) => {
            e.stopPropagation();
            const willOpen = refreshMenu.hidden;
            closeAllPopovers();
            refreshMenu.hidden = !willOpen;
            refreshCaret.setAttribute('aria-expanded', String(willOpen));
        });
        refreshMenu.querySelectorAll('[data-refresh-mode]').forEach((item) => {
            item.addEventListener('click', (e) => {
                e.stopPropagation();
                const mode = item.dataset.refreshMode || 'incremental';
                closeAllPopovers();
                triggerRefresh(mode);
            });
        });
    }

    resetRefreshDeadline();
    tickRefreshCountdown();
    setInterval(() => {
        tickSyncStatus();
        tickRefreshCountdown();
    }, 1000);

    pendingInitialMrRef = readMrRefFromUrl();
    window.addEventListener('popstate', async () => {
        const token = ++popstateToken;
        pendingInitialMrRef = null;
        closeDiscussionsModal();
        closeTogglModal();
        const targetRef = readMrRefFromUrl();
        if (targetRef === null) {
            if (crViewer && crViewer.isOpen()) {
                await crViewer.close({ historyMode: 'none' });
            }
            return;
        }
        const openProjectId = Number(crViewer?.mr?.project?.id ?? crViewer?.mr?.project_id ?? 0);
        if (
            crViewer
            && crViewer.isOpen()
            && Number(crViewer.mr?.iid) === targetRef.iid
            && (targetRef.projectId === null || openProjectId === targetRef.projectId)
        ) {
            return;
        }
        await openMrByRefFromUrl(targetRef, { historyMode: 'none', popToken: token });
    });

    loadData('day');
    loadLeaderboard();
    connectRefreshStream();
    pollPresence();
    sendWatcherHeartbeat();
    pollRefreshStatus();
    setInterval(pollPresence, PRESENCE_POLL_MS);
    setInterval(sendWatcherHeartbeat, WATCHER_HEARTBEAT_MS);
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) {
            sendWatcherHeartbeat();
        }
    });
    window.addEventListener('beforeunload', sendWatcherLeaveBeacon);
    // While SSE is connected, `data`-topic events drive targeted refetches
    // instead of this poll; it only resumes as a fallback once the stream
    // has errored persistently (see connectRefreshStream()).
    setInterval(() => {
        if (!state.sseConnected) {
            loadData(state.bucket);
        }
    }, REFRESH_MS);

    // Tapping outside an open touch-driven tooltip (chart cursor, tip-icon,
    // or description) dismisses it.
    document.addEventListener(
        'touchstart',
        (e) => {
            if (!e.target.closest('.chart-wrap')) {
                for (const chart of charts) {
                    if (chart) {
                        chart.setCursor({ left: -10, top: -10 });
                    }
                }
            }
            if (!e.target.closest('.tip-icon')) {
                document.querySelectorAll('.tip-icon.open').forEach((t) => t.classList.remove('open'));
            }
            if (!e.target.closest('.desc')) {
                hideDescTip();
            }
        },
        { passive: true },
    );

    // Exposed for the Playwright test that verifies unchanged polls skip the
    // rebuild; not used by any runtime code path.
    window.__crDashboardReload = () => loadData(state.bucket);

    // Exposed for the Playwright test that verifies zoom stays in sync across
    // charts; not used by any runtime code path.
    window.__crChartXScales = () => charts.map((c) => (c ? { min: c.scales.x.min, max: c.scales.x.max } : null));
});
