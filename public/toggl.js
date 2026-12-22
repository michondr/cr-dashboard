// Client-side Toggl settings & reusable entry templates (localStorage only,
// ready for Phase 4 CR Viewer timer & log dialog integration).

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

export function loadTogglConfig() {
    try {
        const raw = window.localStorage.getItem(STORAGE_KEY);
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

export function saveTogglConfig(cfg) {
    try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
    } catch {
        // Ignore storage errors
    }
}
