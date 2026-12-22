// Phase 4 Toggl Track time tracking:
// - Per-user browser-local config & reusable entry templates (never persisted in shared DB)
// - Auto-start timer on opening an MR, auto-pause on leaving/switching MRs, auto-resume on return
// - Billable duration rounding: max(15 min, ceil(total elapsed seconds / 60))

const STORAGE_KEY = 'cr-dashboard-toggl-v2';

export const DEFAULT_TOGGL_CONFIG = {
    token: '',
    workspace: '',
    defaultProject: 'cr',
    defaultTags: 'code-review',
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
                return { ...DEFAULT_TOGGL_CONFIG, ...parsed };
            }
        }
    } catch {
        // Ignore storage errors
    }

    return {
        ...DEFAULT_TOGGL_CONFIG,
        templates: DEFAULT_TOGGL_CONFIG.templates.map((t) => ({ ...t })),
    };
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
