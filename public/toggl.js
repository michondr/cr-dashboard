// Toggl Track time tracking:
// - Per-user browser-local config & reusable entry templates (never persisted in shared DB)
// - Auto-start timer on opening an MR, auto-pause on leaving/switching MRs, auto-resume on return
// - Billable duration rounding: max(15 min, ceil(total elapsed seconds / 60))

const STORAGE_KEY = 'cr-dashboard-toggl-v2';

export const DEFAULT_TOGGL_CONFIG = {
    token: '',
    workspace: '',
    workspaceId: null,
    defaultProject: 'cr',
    defaultProjectId: null,
    defaultTags: 'code-review',
    workspaces: [],
    projects: [],
    tags: [],
    templates: [
        {
            id: 'tpl-cr',
            name: 'CR — Issue ID only',
            project: 'cr',
            description: '{jira}',
            tags: 'code-review',
        },
        {
            id: 'tpl-feature',
            name: 'Feature — Detailed review',
            project: 'feature',
            description: '{jira} — {mr_title} ({extra})',
            tags: 'feature, review',
        },
    ],
};

function getLocalStorage() {
    return typeof window !== 'undefined' ? window.localStorage : null;
}

export function loadTogglConfig(storage = getLocalStorage()) {
    try {
        const raw = storage ? storage.getItem(STORAGE_KEY) : null;
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && Array.isArray(parsed.templates) && parsed.templates.length > 0) {
                return {
                    ...DEFAULT_TOGGL_CONFIG,
                    ...parsed,
                    workspaces: Array.isArray(parsed.workspaces) ? parsed.workspaces : [],
                    projects: Array.isArray(parsed.projects) ? parsed.projects : [],
                    tags: Array.isArray(parsed.tags) ? parsed.tags : [],
                };
            }
        }
    } catch {
        // Ignore storage errors
    }

    return {
        ...DEFAULT_TOGGL_CONFIG,
        workspaces: [],
        projects: [],
        tags: [],
        templates: DEFAULT_TOGGL_CONFIG.templates.map((t) => ({ ...t })),
    };
}

export function resolveTogglWorkspaceId(cfg) {
    if (!cfg || typeof cfg !== 'object') {
        return null;
    }
    const explicit = Number(cfg.workspaceId);
    if (Number.isInteger(explicit) && explicit > 0) {
        return explicit;
    }
    const rawWs = String(cfg.workspace ?? '').trim();
    if (/^\d+$/.test(rawWs)) {
        const num = Number(rawWs);
        if (num > 0) return num;
    }
    const workspaces = Array.isArray(cfg.workspaces) ? cfg.workspaces : [];
    if (rawWs !== '') {
        const lowered = rawWs.toLowerCase();
        const match = workspaces.find((w) => String(w && w.name || '').trim().toLowerCase() === lowered);
        if (match && Number(match.id) > 0) {
            return Number(match.id);
        }
    }
    if (workspaces.length === 1 && Number(workspaces[0].id) > 0) {
        return Number(workspaces[0].id);
    }
    return null;
}

export function projectsForWorkspace(projects, workspaceId = null) {
    const list = Array.isArray(projects) ? projects : [];
    const wsNum = Number(workspaceId);
    return list
        .filter((p) => {
            if (!p || !(Number(p.id) > 0)) return false;
            if (p.active === false) return false;
            if (Number.isInteger(wsNum) && wsNum > 0 && Number(p.workspace_id) > 0) {
                return Number(p.workspace_id) === wsNum;
            }
            return true;
        })
        .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
}

export function resolveTogglProjectId(projectValue, projects = [], workspaceId = null) {
    if (typeof projectValue === 'number') {
        return Number.isInteger(projectValue) && projectValue > 0 ? projectValue : null;
    }
    const raw = String(projectValue ?? '').trim();
    if (raw === '') {
        return null;
    }
    if (/^\d+$/.test(raw)) {
        const num = Number(raw);
        return num > 0 ? num : null;
    }
    const lowered = raw.toLowerCase();
    const list = Array.isArray(projects) ? projects : [];
    const wsNum = Number(workspaceId);
    if (Number.isInteger(wsNum) && wsNum > 0) {
        const scoped = list.find(
            (p) => p
                && Number(p.id) > 0
                && Number(p.workspace_id) === wsNum
                && String(p.name || '').trim().toLowerCase() === lowered,
        );
        if (scoped) {
            return Number(scoped.id);
        }
    }
    const fallback = list.find(
        (p) => p
            && Number(p.id) > 0
            && String(p.name || '').trim().toLowerCase() === lowered,
    );
    return fallback ? Number(fallback.id) : null;
}

export function saveTogglConfig(cfg, storage = getLocalStorage()) {
    try {
        if (storage) {
            storage.setItem(STORAGE_KEY, JSON.stringify(cfg));
        }
    } catch {
        // Ignore storage errors
    }
}

/**
 * Steps a Toggl entry template up (delta = -1) or down (delta = +1) without
 * mutating the input array. Returns `{ templates, moved }`.
 */
export function stepTogglTemplateOrder(templates, templateId, delta) {
    const list = Array.isArray(templates) ? [...templates] : [];
    const idx = list.findIndex((t) => t && t.id === templateId);
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= list.length || nextIdx === idx) {
        return { templates: list, moved: false };
    }
    const [item] = list.splice(idx, 1);
    list.splice(nextIdx, 0, item);
    return { templates: list, moved: true };
}

/**
 * Moves `sourceId` before (or after, when `placeAfter` is true) `targetId`
 * without mutating the input array. Returns `{ templates, moved }`.
 */
export function moveTogglTemplateOrder(templates, sourceId, targetId, placeAfter = false) {
    const list = Array.isArray(templates) ? [...templates] : [];
    if (!sourceId || !targetId || sourceId === targetId) {
        return { templates: list, moved: false };
    }
    const fromIdx = list.findIndex((t) => t && t.id === sourceId);
    const targetIdx = list.findIndex((t) => t && t.id === targetId);
    if (fromIdx < 0 || targetIdx < 0) {
        return { templates: list, moved: false };
    }
    const [item] = list.splice(fromIdx, 1);
    const newTargetIdx = list.findIndex((t) => t && t.id === targetId);
    const insertIdx = placeAfter ? newTargetIdx + 1 : newTargetIdx;
    list.splice(insertIdx, 0, item);
    const moved = list.some((t, i) => t !== templates[i]);
    return { templates: list, moved };
}

export function roundBillableMinutes(elapsedSeconds) {
    return Math.max(15, Math.ceil(Math.max(1, Number(elapsedSeconds) || 0) / 60));
}

export function formatTimerClock(seconds) {
    const s = Math.max(0, Math.floor(Number(seconds) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (h > 0) {
        return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
    }
    return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

export function stripJiraPrefix(title, ticket) {
    const raw = title || '';
    if (!ticket || !raw.startsWith(ticket)) {
        return raw;
    }
    const rest = raw.slice(ticket.length).replace(/^\s*[-–:]\s*/, '');
    return rest || raw;
}

/**
 * Normalizes any Jira base URL (`https://example.atlassian.net`,
 * `https://example.atlassian.net/browse`, `https://example.atlassian.net/browse/`)
 * into a canonical `.../browse/` prefix, or returns `''` if empty/unsafe.
 */
export function normalizeJiraBrowseBaseUrl(baseUrl) {
    const raw = typeof baseUrl === 'string' ? baseUrl.trim() : '';
    if (!raw) return '';
    const trimmed = raw.replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(trimmed)) return '';
    const withBrowse = /\/browse$/i.test(trimmed) ? trimmed : `${trimmed}/browse`;
    return `${withBrowse}/`;
}

/**
 * Builds a full clickable Jira issue URL (`https://host/browse/KEY-123`)
 * regardless of whether the configured Jira base URL includes `/browse`.
 */
export function buildJiraIssueUrl(baseUrl, issueKey) {
    const base = normalizeJiraBrowseBaseUrl(baseUrl);
    const key = typeof issueKey === 'string' ? issueKey.trim() : '';
    if (!base || !key) return null;
    return `${base}${encodeURIComponent(key)}`;
}

export function renderTemplateDescription(pattern, mr, extra = '') {
    const projectName = (mr && mr.project && (mr.project.name || mr.project.path_with_namespace)) || '';
    const cleanTitle = stripJiraPrefix(mr && mr.title, mr && mr.jira_ticket);
    return (pattern || '{jira}')
        .replaceAll('{jira}', (mr && mr.jira_ticket) || `!${(mr && mr.iid) || ''}`)
        .replaceAll('{mr_iid}', `!${(mr && mr.iid) || ''}`)
        .replaceAll('{mr_title}', cleanTitle)
        .replaceAll('{project}', projectName)
        .replaceAll('{extra}', extra || 'CR feedback')
        .replace(/\(\s*\)/g, '')
        .trim();
}

/**
 * Manages per-MR elapsed review seconds with auto-start on enter,
 * auto-pause when switching/leaving MRs, and auto-resume on return.
 */
export class TogglTimerManager {
    constructor(onTick, nowFn = () => Date.now()) {
        this.onTick = onTick || (() => {});
        this.nowFn = nowFn;
        this.sessions = new Map(); // mrId -> { elapsedSec, running, startedAtMs, manuallyPaused }
        this.activeMrId = null;
        this.interval = typeof setInterval === 'function' ? setInterval(() => this.tick(), 1000) : null;
    }

    destroy() {
        if (this.interval !== null) {
            clearInterval(this.interval);
            this.interval = null;
        }
    }

    getElapsed(mrId) {
        const s = this.sessions.get(Number(mrId));
        if (!s) return 0;
        if (!s.running) return s.elapsedSec;
        return s.elapsedSec + Math.max(0, Math.floor((this.nowFn() - s.startedAtMs) / 1000));
    }

    isRunning(mrId) {
        const s = this.sessions.get(Number(mrId));
        return Boolean(s && s.running);
    }

    /**
     * Auto-pauses any previously active MR, then starts or resumes `mrId`
     * (unless the user explicitly clicked Pause on that MR).
     */
    enterMr(mrId) {
        const id = Number(mrId);
        if (this.activeMrId !== null && this.activeMrId !== id) {
            this.pauseInternal(this.activeMrId, false);
        }
        this.activeMrId = id;
        let s = this.sessions.get(id);
        const wasResumed = Boolean(s && s.elapsedSec > 0);
        if (!s) {
            s = { elapsedSec: 0, running: true, startedAtMs: this.nowFn(), manuallyPaused: false };
            this.sessions.set(id, s);
        } else if (!s.manuallyPaused && !s.running) {
            s.running = true;
            s.startedAtMs = this.nowFn();
        }
        this.onTick();
        return { resumed: wasResumed, elapsedSec: this.getElapsed(id) };
    }

    /** Auto-pauses active MR when leaving the CR viewer back to dashboard. */
    leaveViewer() {
        if (this.activeMrId !== null) {
            this.pauseInternal(this.activeMrId, false);
            this.activeMrId = null;
            this.onTick();
        }
    }

    togglePause(mrId) {
        const id = Number(mrId);
        const s = this.sessions.get(id);
        if (!s) return;
        if (s.running) {
            this.pauseInternal(id, true);
        } else {
            s.running = true;
            s.manuallyPaused = false;
            s.startedAtMs = this.nowFn();
        }
        this.onTick();
    }

    discard(mrId) {
        const id = Number(mrId);
        this.sessions.set(id, { elapsedSec: 0, running: false, startedAtMs: 0, manuallyPaused: true });
        this.onTick();
    }

    resetAfterLog(mrId) {
        const id = Number(mrId);
        this.sessions.delete(id);
        if (this.activeMrId === id) {
            this.activeMrId = null;
        }
        this.onTick();
    }

    snapshotSession(mrId) {
        const id = Number(mrId);
        const s = this.sessions.get(id);
        if (!s) return null;
        return {
            elapsedSec: this.getElapsed(id),
            manuallyPaused: Boolean(s.manuallyPaused),
        };
    }

    restoreSession(mrId, snapshot) {
        const id = Number(mrId);
        if (!snapshot) return;
        this.sessions.set(id, {
            elapsedSec: Math.max(0, Number(snapshot.elapsedSec) || 0),
            running: false,
            startedAtMs: 0,
            manuallyPaused: Boolean(snapshot.manuallyPaused),
        });
        this.onTick();
    }

    addSeconds(mrId, deltaSec) {
        const id = Number(mrId);
        const s = this.sessions.get(id);
        if (s) {
            s.elapsedSec += deltaSec;
            this.onTick();
        }
    }

    pauseInternal(mrId, manual) {
        const s = this.sessions.get(Number(mrId));
        if (!s) return;
        if (s.running) {
            s.elapsedSec += Math.max(0, Math.floor((this.nowFn() - s.startedAtMs) / 1000));
            s.running = false;
        }
        if (manual) {
            s.manuallyPaused = true;
        }
    }

    tick() {
        if (this.activeMrId !== null && this.isRunning(this.activeMrId)) {
            this.onTick();
        }
    }
}
