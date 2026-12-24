// Toggl time-tracking round timer (auto-start, auto-pause on switch/leave, auto-resume on return),
// editable user templates, and max(15 min, ceil(elapsed)) log modal.

import { stripJiraPrefix, getProjectById } from './data.js';

const STORAGE_KEY = 'cr-v2-toggl-config-v1';

export const DEFAULT_TOGGL_CONFIG = {
    token: 'tgl_demo_9a4c...8e21',
    workspace: 'Engineering Workspace',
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

export function loadTogglConfig() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && Array.isArray(parsed.templates) && parsed.templates.length) {
                return { ...DEFAULT_TOGGL_CONFIG, ...parsed };
            }
        }
    } catch {
        // ignore
    }
    return structuredClone(DEFAULT_TOGGL_CONFIG);
}

export function saveTogglConfig(cfg) {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
    } catch {
        // ignore
    }
}

export function roundBillableMinutes(elapsedSeconds) {
    return Math.max(15, Math.ceil(Math.max(1, elapsedSeconds) / 60));
}

export function formatTimerClock(seconds) {
    const s = Math.max(0, Math.floor(seconds));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (h > 0) {
        return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
    }
    return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

export function renderTemplateDescription(pattern, mr, extra = '') {
    const project = getProjectById(mr.projectId);
    const cleanTitle = stripJiraPrefix(mr.title, mr.jira_ticket);
    return (pattern || '{jira}')
        .replaceAll('{jira}', mr.jira_ticket || `!${mr.iid}`)
        .replaceAll('{mr_iid}', `!${mr.iid}`)
        .replaceAll('{mr_title}', cleanTitle)
        .replaceAll('{project}', project.name)
        .replaceAll('{extra}', extra || 'CR feedback')
        .replace(/\(\s*\)/g, '')
        .trim();
}

/**
 * Manages per-MR elapsed seconds with auto-pause when leaving/switching MRs
 * and auto-resume when returning to a previously opened MR.
 */
export class TogglTimerManager {
    constructor(onTick) {
        this.onTick = onTick;
        this.sessions = new Map(); // mrId -> { elapsedSec, running, startedAtMs, manuallyPaused }
        this.activeMrId = null;
        this.interval = setInterval(() => this.tick(), 1000);
    }

    getElapsed(mrId) {
        const s = this.sessions.get(mrId);
        if (!s) return 0;
        if (!s.running) return s.elapsedSec;
        return s.elapsedSec + Math.floor((Date.now() - s.startedAtMs) / 1000);
    }

    isRunning(mrId) {
        const s = this.sessions.get(mrId);
        return Boolean(s && s.running);
    }

    /**
     * Auto-pauses any previously active MR, then starts or resumes `mrId`
     * (unless the user explicitly clicked Pause on that MR).
     */
    enterMr(mrId) {
        if (this.activeMrId !== null && this.activeMrId !== mrId) {
            this.pauseInternal(this.activeMrId, false);
        }
        this.activeMrId = mrId;
        let s = this.sessions.get(mrId);
        const wasResumed = Boolean(s && s.elapsedSec > 0);
        if (!s) {
            s = { elapsedSec: 0, running: true, startedAtMs: Date.now(), manuallyPaused: false };
            this.sessions.set(mrId, s);
        } else if (!s.manuallyPaused && !s.running) {
            s.running = true;
            s.startedAtMs = Date.now();
        }
        this.onTick();
        return { resumed: wasResumed, elapsedSec: this.getElapsed(mrId) };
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
        const s = this.sessions.get(mrId);
        if (!s) return;
        if (s.running) {
            this.pauseInternal(mrId, true);
        } else {
            s.running = true;
            s.manuallyPaused = false;
            s.startedAtMs = Date.now();
        }
        this.onTick();
    }

    discard(mrId) {
        this.sessions.set(mrId, { elapsedSec: 0, running: false, startedAtMs: 0, manuallyPaused: true });
        this.onTick();
    }

    resetAfterLog(mrId) {
        this.sessions.delete(mrId);
        if (this.activeMrId === mrId) {
            this.activeMrId = null;
        }
        this.onTick();
    }

    /** Helper for UX testing: add simulated minutes to current round. */
    addSimulatedSeconds(mrId, deltaSec) {
        const s = this.sessions.get(mrId);
        if (s) {
            s.elapsedSec += deltaSec;
            this.onTick();
        }
    }

    pauseInternal(mrId, manual) {
        const s = this.sessions.get(mrId);
        if (!s) return;
        if (s.running) {
            s.elapsedSec += Math.floor((Date.now() - s.startedAtMs) / 1000);
            s.running = false;
        }
        if (manual) s.manuallyPaused = true;
    }

    tick() {
        if (this.activeMrId !== null && this.isRunning(this.activeMrId)) {
            this.onTick();
        }
    }
}
