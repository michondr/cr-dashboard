// Phase 3: Collapsible, pointer-resizable Right Sidebar state persistence
// and 30-day Leaderboard renderer (7 directional + 3 separated neutral metrics).

export const SIDEBAR_STORAGE_KEY = 'cr-dashboard-sidebar-v3';
export const SIDEBAR_MIN_WIDTH = 280;
export const SIDEBAR_DEFAULT_WIDTH = 390;
export const SIDEBAR_TAB_LEADERBOARD = 'leaderboard';
export const SIDEBAR_TAB_GRAPHS = 'graphs';

export function defaultSidebarState() {
    return {
        collapsed: false,
        width: SIDEBAR_DEFAULT_WIDTH,
        tab: SIDEBAR_TAB_LEADERBOARD,
        showNeutral: true,
    };
}

export function clampSidebarWidth(width, viewportWidth = 1440) {
    const maxW = Math.max(SIDEBAR_MIN_WIDTH, Math.round(viewportWidth * 0.55));
    const numeric = Number(width);
    if (!Number.isFinite(numeric)) {
        return SIDEBAR_DEFAULT_WIDTH;
    }
    return Math.max(SIDEBAR_MIN_WIDTH, Math.min(maxW, Math.round(numeric)));
}

export function loadSidebarState(storage = getLocalStorage()) {
    const defaults = defaultSidebarState();
    try {
        const raw = storage ? storage.getItem(SIDEBAR_STORAGE_KEY) : null;
        if (!raw) {
            return defaults;
        }
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') {
            return defaults;
        }
        return {
            collapsed: Boolean(parsed.collapsed),
            width: Number.isFinite(Number(parsed.width)) && Number(parsed.width) >= SIDEBAR_MIN_WIDTH
                ? Math.round(Number(parsed.width))
                : defaults.width,
            tab: parsed.tab === SIDEBAR_TAB_GRAPHS ? SIDEBAR_TAB_GRAPHS : SIDEBAR_TAB_LEADERBOARD,
            showNeutral: parsed.showNeutral !== false,
        };
    } catch {
        return defaults;
    }
}

export function saveSidebarState(sidebarState, storage = getLocalStorage()) {
    try {
        if (storage) {
            storage.setItem(SIDEBAR_STORAGE_KEY, JSON.stringify({
                collapsed: Boolean(sidebarState.collapsed),
                width: Math.round(Number(sidebarState.width) || SIDEBAR_DEFAULT_WIDTH),
                tab: sidebarState.tab === SIDEBAR_TAB_GRAPHS ? SIDEBAR_TAB_GRAPHS : SIDEBAR_TAB_LEADERBOARD,
                showNeutral: sidebarState.showNeutral !== false,
            }));
        }
    } catch {
        // Ignore storage errors
    }
}

function getLocalStorage() {
    return typeof window !== 'undefined' ? window.localStorage : null;
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) {
        node.className = className;
    }
    if (text !== undefined) {
        node.textContent = text;
    }
    return node;
}

function formatLeaderboardValue(unit, value) {
    if (value == null || !Number.isFinite(Number(value))) {
        return '—';
    }
    const v = Number(value);
    if (unit === 'percent') {
        return `${Number(v.toFixed(1))}%`;
    }
    if (unit === 'seconds') {
        if (v < 60) {
            return `${Math.round(v)}s`;
        }
        if (v < 3600) {
            return `${Math.round(v / 60)}m`;
        }
        if (v < 86400) {
            return `${(v / 3600).toFixed(1)}h`;
        }
        return `${(v / 86400).toFixed(1)}d`;
    }
    if (unit === 'lines') {
        return `${Math.round(v)} ln`;
    }
    return String(Math.round(v));
}

/**
 * Renders the 30-day Leaderboard inside the right sidebar:
 *  - 7 directional metrics with explicit better-direction indicators
 *  - 3 neutral metrics in a clearly separated section
 */
export function renderLeaderboard(container, {
    leaderboard,
    mode,
    selectedUserId,
    showNeutral,
    onToggleNeutral,
    colorForUser,
    avatarImage,
}) {
    container.textContent = '';

    if (!leaderboard || (!Array.isArray(leaderboard.directional) && !Array.isArray(leaderboard.neutral))) {
        container.appendChild(el('div', 'no-data', 'Loading 30-day leaderboard…'));
        return;
    }

    const directional = Array.isArray(leaderboard.directional) ? leaderboard.directional : [];
    const neutral = Array.isArray(leaderboard.neutral) ? leaderboard.neutral : [];

    // 7 Directional Metrics section
    const dirSection = el('section', 'lb-section lb-section-directional');
    dirSection.dataset.section = 'directional';
    const dirHead = el('div', 'lb-section-header');
    dirHead.append(
        el('span', 'lb-section-title', `${leaderboard.window_days || 30}-Day Rankings · 7 Directional Metrics`),
        el('span', 'lb-section-meta', mode === 'median' ? 'Median' : 'Mean'),
    );
    dirSection.appendChild(dirHead);

    for (const metric of directional) {
        dirSection.appendChild(buildLeaderboardCard(metric, mode, selectedUserId, colorForUser, avatarImage));
    }
    container.appendChild(dirSection);

    // Clearly separated 3 Neutral Metrics section
    const neutralSection = el('section', 'lb-section lb-section-neutral');
    neutralSection.dataset.section = 'neutral';
    const neuHead = el('div', 'lb-section-header lb-neutral-header');
    const neuTitleWrap = el('div', 'lb-neutral-title-wrap');
    neuTitleWrap.append(
        el('span', 'lb-section-title', 'Neutral Workload Metrics (3)'),
        el('span', 'lb-section-meta', 'Context only · no better/worse'),
    );
    const toggleBtn = el('button', 'btn btn-ghost btn-xs', showNeutral ? 'Hide' : 'Show');
    toggleBtn.type = 'button';
    toggleBtn.id = 'btn-lb-toggle-neutral';
    toggleBtn.addEventListener('click', onToggleNeutral);
    neuHead.append(neuTitleWrap, toggleBtn);
    neutralSection.appendChild(neuHead);

    if (showNeutral) {
        for (const metric of neutral) {
            neutralSection.appendChild(buildLeaderboardCard(metric, mode, selectedUserId, colorForUser, avatarImage));
        }
    }
    container.appendChild(neutralSection);
}

function buildLeaderboardCard(metric, mode, selectedUserId, colorForUser, avatarImage) {
    const card = el('div', 'lb-card');
    card.dataset.metricKey = metric.key;
    card.dataset.category = metric.category;

    const head = el('div', 'lb-card-head');
    const titleWrap = el('div', 'lb-card-title-wrap');
    titleWrap.appendChild(el('span', 'lb-card-title', metric.title));
    if (metric.supports_mean_median) {
        titleWrap.appendChild(el('span', 'pill-micro', mode));
    }

    const dirClass = metric.direction === 'higher'
        ? 'is-higher'
        : metric.direction === 'lower'
            ? 'is-lower'
            : 'is-neutral';
    const dirTag = el('span', `lb-dir ${dirClass}`, metric.direction_label || metric.direction);
    head.append(titleWrap, dirTag);
    card.appendChild(head);

    const entries = Array.isArray(metric.entries) ? metric.entries : [];
    if (entries.length === 0) {
        card.appendChild(el('div', 'no-data', 'No 30d data yet'));
        return card;
    }

    const values = entries.map((e) => Number(e.value) || 0);
    const maxVal = Math.max(...values, 1);

    const list = el('div', 'lb-rows');
    for (const entry of entries) {
        const row = el('div', 'lb-row');
        if (selectedUserId && String(entry.user.id) === String(selectedUserId)) {
            row.classList.add('is-selected-user');
        }

        const rank = el('span', `lb-rank rank-${entry.rank}`, `#${entry.rank}`);
        const av = avatarImage(entry.user, 'avatar');
        const name = el('span', 'lb-name', entry.user.name);

        const barTrack = el('div', 'lb-bar-track');
        const barFill = el('div', 'lb-bar-fill');
        const val = Number(entry.value) || 0;
        const pct = metric.direction === 'lower'
            ? (maxVal <= 0 ? 100 : Math.max(12, Math.round((1 - (val / (maxVal * 1.15))) * 100)))
            : (maxVal <= 0 ? 10 : Math.max(8, Math.round((val / maxVal) * 100)));
        barFill.style.width = `${pct}%`;
        barFill.style.background = colorForUser(entry.user.id);
        barTrack.appendChild(barFill);

        const valNode = el('span', 'lb-val', formatLeaderboardValue(metric.unit, entry.value));
        row.append(rank, av, name, barTrack, valNode);
        list.appendChild(row);
    }

    card.appendChild(list);
    return card;
}
