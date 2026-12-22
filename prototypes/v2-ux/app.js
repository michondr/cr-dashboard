// CR Dashboard v2 — Interactive Pure HTML+JS UX Prototype Controller

import {
    TEAM_USERS,
    TABLE_COLUMNS,
    createInitialMrs,
    getUserById,
    getProjectById,
    formatAgeClock,
    formatDuration,
    stripJiraPrefix,
} from './data.js';
import {
    TOKEN_META,
    THEME_PRESETS,
    loadThemeState,
    saveThemeState,
    applyThemeTokens,
    buildBaseHsl,
    hexToHsl,
    hslToHex,
    sliderToLightness,
    lightnessToSlider,
    drawGaussianCurve,
} from './theme.js';
import { describeCron } from './cron.js';
import { renderLeaderboard, renderStackedGraphs } from './charts.js';
import {
    loadTogglConfig,
    saveTogglConfig,
    roundBillableMinutes,
    formatTimerClock,
    renderTemplateDescription,
    TogglTimerManager,
} from './toggl.js';
import { CrViewerController } from './cr-viewer.js';

const PREFS_KEY = 'cr-v2-prefs-v1';
const COLUMNS_KEY = 'cr-v2-columns-v1';
const COL_REQUESTS_KEY = 'cr-v2-col-requests-v1';

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function loadJson(key, fallback) {
    try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
    } catch {
        return fallback;
    }
}

function saveJson(key, value) {
    try {
        localStorage.setItem(key, JSON.stringify(value));
    } catch {
        // ignore
    }
}

function defaultColumnConfig() {
    const cfg = { _order: TABLE_COLUMNS.map((c) => c.key) };
    for (const col of TABLE_COLUMNS) {
        cfg[col.key] = { width: col.defaultWidth, visible: col.visible };
    }
    return cfg;
}

function loadColumnConfig() {
    const defaults = defaultColumnConfig();
    const saved = loadJson(COLUMNS_KEY, null);
    if (!saved || typeof saved !== 'object') return defaults;

    const merged = { ...defaults, ...saved };
    const validKeys = new Set(TABLE_COLUMNS.map((c) => c.key));
    const rawOrder = Array.isArray(saved._order) ? saved._order.filter((k) => validKeys.has(k)) : [];
    const seen = new Set(rawOrder);
    for (const col of TABLE_COLUMNS) {
        if (!seen.has(col.key)) rawOrder.push(col.key);
    }
    merged._order = rawOrder;
    return merged;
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
        if (!seen.has(col.key)) out.push(col);
    }
    return out;
}

function moveColumnOrder(fromKey, toKey, placeAfter = false) {
    if (!fromKey || !toKey || fromKey === toKey) return false;
    const order = getOrderedColumns().map((c) => c.key);
    const fromIdx = order.indexOf(fromKey);
    if (fromIdx === -1) return false;
    order.splice(fromIdx, 1);
    let toIdx = order.indexOf(toKey);
    if (toIdx === -1) return false;
    if (placeAfter) toIdx += 1;
    order.splice(toIdx, 0, fromKey);
    state.columns._order = order;
    saveJson(COLUMNS_KEY, state.columns);
    return true;
}

function stepColumnOrder(key, delta) {
    const order = getOrderedColumns().map((c) => c.key);
    const idx = order.indexOf(key);
    const nextIdx = idx + delta;
    if (idx === -1 || nextIdx < 0 || nextIdx >= order.length) return false;
    [order[idx], order[nextIdx]] = [order[nextIdx], order[idx]];
    state.columns._order = order;
    saveJson(COLUMNS_KEY, state.columns);
    return true;
}

function defaultPrefs() {
    return {
        view: 'kanban', // 'kanban' | 'table'
        selectedUserId: 1, // Elena Novak by default so Kanban shines immediately
        showDrafts: true,
        showAuthoredStrip: false,
        sidebarCollapsed: false,
        sidebarWidth: 380,
        sidebarTab: 'leaderboard', // 'leaderboard' | 'graphs'
        aggMode: 'mean', // 'mean' | 'median'
        showNeutralMetrics: false,
        minimapPosition: 'right', // 'left' | 'right' | 'hidden'
        defaultDiffMode: 'commits',
        diffLayout: 'unified', // 'unified' | 'split'
        testPatterns: ['tests/', '*Test.*', '*.spec.*', '*.test.*'],
        gitlabUrl: 'https://gitlab.company.internal',
        gitlabGroup: 'platform',
        gitlabProjects: '',
        gitlabRps: 8,
        requiredApprovals: 2,
        jiraUrl: 'https://jira.company.internal/browse/',
        sharedSyncToken: 'glpat-sync-••••••••••••',
        personalPat: 'glpat-elena-••••••••••••',
        crons: {
            nightly_sync: { expression: '0 3 * * *', enabled: true, command: 'app:sync --refresh-open --notify-slack' },
            rank_users:   { expression: '33 4 * * *', enabled: true, command: 'app:rank-users' },
        },
    };
}

// --- Application State ---

const state = {
    prefs: { ...defaultPrefs(), ...loadJson(PREFS_KEY, {}) },
    theme: loadThemeState(),
    columns: loadColumnConfig(),
    togglConfig: loadTogglConfig(),
    mrs: createInitialMrs(),
    clearedApprovedIds: new Set(),
    colRequests: loadJson(COL_REQUESTS_KEY, [
        {
            id: 'cr-req-1',
            name: 'Coverage %',
            description: 'Show Cobertura coverage % badge directly in the MR table next to Pipeline.',
            requestedBy: 'Martin Kral',
            createdAt: '2026-12-22 09:14',
            status: 'open',
        },
    ]),
    settingsTab: 'gitlab',
    wizardMode: false,
    refreshActive: false,
    staleExpanded: false,
    pendingTogglAction: null, // { mr, action }
    cronFailAlert: null,
};

// Apply theme immediately before first paint
applyThemeTokens(state.theme.tokens);

// --- Toast Notifications ---

function showToast(message, tone = 'info') {
    const stack = document.getElementById('toast-stack');
    if (!stack) return;
    const toast = el('div', `toast toast-${tone}`);
    toast.textContent = message;
    stack.appendChild(toast);
    setTimeout(() => {
        toast.classList.add('is-leaving');
        setTimeout(() => toast.remove(), 220);
    }, 3600);
}

// --- Safe Minimal Markdown Renderer for MR Description Hover Tooltip ---

function escapeHtml(str) {
    return str
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;');
}

function renderSafeMarkdown(raw) {
    const lines = escapeHtml(raw || '').split('\n');
    const out = [];
    let inList = false;
    for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('- ')) {
            if (!inList) { out.push('<ul>'); inList = true; }
            out.push(`<li>${inlineMd(trimmed.slice(2))}</li>`);
            continue;
        }
        if (inList) { out.push('</ul>'); inList = false; }
        if (trimmed.startsWith('## ')) {
            out.push(`<h4>${inlineMd(trimmed.slice(3))}</h4>`);
        } else if (trimmed.startsWith('&gt; ')) {
            out.push(`<blockquote>${inlineMd(trimmed.slice(5))}</blockquote>`);
        } else if (trimmed === '') {
            // paragraph break
        } else {
            out.push(`<p>${inlineMd(trimmed)}</p>`);
        }
    }
    if (inList) out.push('</ul>');
    return out.join('');
}

function inlineMd(s) {
    return s
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/\*([^*]+)\*/g, '<em>$1</em>');
}

// --- Kanban & Reviewer Classification Logic ---

function getReviewerSignal(mr, userId) {
    if (!userId) return null;
    return (mr.reviewerSignals && mr.reviewerSignals[userId]) || null;
}

function isReturnedAfterChanges(mr, userId) {
    if (!userId || mr.state !== 'opened') return false;
    // Approval always takes precedence
    if (mr.approvers.some((a) => a.id === userId)) return false;
    const sig = getReviewerSignal(mr, userId);
    if (!sig) return false;
    const hadNegative = Boolean(sig.requestedChangesAt || sig.unresolvedDiscussionAt);
    return hadNegative && (sig.newCommitsSince > 0 || (sig.shaAtReview && sig.shaAtReview !== mr.headSha));
}

function classifyKanbanForUser(mrs, userId, showDrafts) {
    const needsReturned = [];
    const needsNew = [];
    const rejected = [];
    const approved = [];
    const authored = [];

    for (const mr of mrs) {
        if (mr.authorId === userId) {
            if (mr.state === 'opened' && (showDrafts || !mr.draft)) {
                authored.push(mr);
            }
            continue;
        }

        const userApproved = mr.approvers.some((a) => a.id === userId);

        // Rule 1 (Highest precedence): Approved (Standup) — overrides open discussions, retains merged until Clear approved
        if (userApproved && !state.clearedApprovedIds.has(mr.id)) {
            approved.push(mr);
            continue;
        }

        // Only open MRs belong in Needs my review / Rejected
        if (mr.state !== 'opened') continue;

        const sig = getReviewerSignal(mr, userId);
        const hadNegative = Boolean(sig && (sig.requestedChangesAt || sig.unresolvedDiscussionAt));

        if (hadNegative) {
            if (isReturnedAfterChanges(mr, userId)) {
                if (showDrafts || !mr.draft) needsReturned.push(mr);
            } else {
                rejected.push(mr);
            }
            continue;
        }

        // New / untouched open MRs (respect Show/Hide Drafts toggle)
        if (!showDrafts && mr.draft) continue;
        needsNew.push(mr);
    }

    return { needsReturned, needsNew, rejected, approved, authored };
}

// --- Toggl & CR Viewer Initialization ---

let crViewer = null;

const togglTimer = new TogglTimerManager(() => {
    if (crViewer && crViewer.isOpen()) {
        crViewer.updateTimerDisplay();
    }
});

crViewer = new CrViewerController({
    root: document.getElementById('cr-viewer-overlay'),
    getSettings: () => state.prefs,
    getCurrentUser: () => getUserById(state.prefs.selectedUserId || 1),
    togglTimer,
    onClose: () => {
        renderWorkspace();
    },
    onReviewAction: (mr, action) => {
        openTogglLogModal(mr, action);
    },
    onToast: showToast,
    onSettingsChange: (patch) => {
        Object.assign(state.prefs, patch);
        saveJson(PREFS_KEY, state.prefs);
    },
});

function applyReviewOutcome(mr, action) {
    const uid = state.prefs.selectedUserId || 1;
    if (action === 'approve') {
        if (!mr.approvers.some((a) => a.id === uid)) {
            mr.approvers.push({ id: uid, approved_at: new Date().toISOString() });
        }
        state.clearedApprovedIds.delete(mr.id);
        mr.approved = mr.approvers.length >= state.prefs.requiredApprovals;
        mr.ready = mr.approved && mr.pipeline.indicator === 'check' && mr.unresolved_discussions === 0;
        const note = mr.unresolved_discussions > 0
            ? `Approved !${mr.iid} — moved to Approved (Standup) even with ${mr.unresolved_discussions} open discussion (approval takes precedence).`
            : `Approved !${mr.iid} — moved to Approved (Standup).`;
        showToast(note, 'ok');
    } else if (action === 'request_changes') {
        // Remove approval if previously approved, record rejection at current headSha
        mr.approvers = mr.approvers.filter((a) => a.id !== uid);
        mr.approved = mr.approvers.length >= state.prefs.requiredApprovals;
        mr.ready = false;
        mr.reviewerSignals = mr.reviewerSignals || {};
        mr.reviewerSignals[uid] = {
            requestedChangesAt: new Date().toISOString(),
            unresolvedDiscussionAt: mr.reviewerSignals[uid]?.unresolvedDiscussionAt || null,
            shaAtReview: mr.headSha,
            newCommitsSince: 0,
            latestCommitAt: new Date().toISOString(),
        };
        showToast(`Requested changes on !${mr.iid} — moved to Rejected (waiting for fixes).`, 'warn');
    }
}

// --- Editable Pre-Filled Toggl Log Modal ---

function openTogglLogModal(mr, action) {
    state.pendingTogglAction = { mr, action };
    const elapsedSec = togglTimer.getElapsed(mr.id);
    const roundedMin = roundBillableMinutes(elapsedSec);
    const modal = document.getElementById('toggl-modal');
    const sub = document.getElementById('toggl-modal-subtitle');
    const callout = document.getElementById('toggl-rounding-callout');
    const tplSel = document.getElementById('toggl-tpl-select');
    const projInput = document.getElementById('toggl-project-input');
    const minInput = document.getElementById('toggl-minutes-input');
    const descInput = document.getElementById('toggl-desc-input');
    const tagsInput = document.getElementById('toggl-tags-input');
    const submitBtn = document.getElementById('toggl-log-form').querySelector('#btn-toggl-submit');
    const skipBtn = document.getElementById('btn-toggl-skip');

    const actionLabel = action === 'approve'
        ? 'Approve MR & log time'
        : action === 'request_changes'
            ? 'Request changes & log time'
            : 'Finish & log review round';
    sub.textContent = `${actionLabel} · !${mr.iid} ${mr.jira_ticket || ''}`;
    submitBtn.textContent = action === 'approve'
        ? 'Approve & Log to Toggl'
        : action === 'request_changes'
            ? 'Request Changes & Log'
            : 'Log to Toggl';
    skipBtn.textContent = action === 'log_only' ? 'Cancel' : `Skip Toggl & ${action === 'approve' ? 'Approve' : 'Request changes'}`;

    callout.innerHTML = `
        <div><strong>Elapsed round:</strong> <span class="mono-sm">${formatTimerClock(elapsedSec)}</span></div>
        <div><strong>Toggl rounding rule:</strong> <code class="mono-inline">max(15 min, ceil(${(elapsedSec / 60).toFixed(1)}m))</code> → <strong>${roundedMin} min</strong></div>
    `;

    tplSel.textContent = '';
    for (const tpl of state.togglConfig.templates) {
        const opt = document.createElement('option');
        opt.value = tpl.id;
        opt.textContent = `${tpl.name} (${tpl.project})`;
        tplSel.appendChild(opt);
    }

    const applyTemplate = () => {
        const tpl = state.togglConfig.templates.find((t) => t.id === tplSel.value) || state.togglConfig.templates[0];
        if (!tpl) return;
        projInput.value = tpl.project;
        descInput.value = renderTemplateDescription(tpl.description, mr, action === 'approve' ? 'approved' : 'feedback');
        tagsInput.value = tpl.tags;
    };

    tplSel.onchange = applyTemplate;
    minInput.value = String(roundedMin);
    applyTemplate();

    modal.hidden = false;
}

function closeTogglModal() {
    document.getElementById('toggl-modal').hidden = true;
    state.pendingTogglAction = null;
}

document.getElementById('btn-toggl-close').addEventListener('click', closeTogglModal);
document.getElementById('btn-toggl-skip').addEventListener('click', () => {
    const pending = state.pendingTogglAction;
    closeTogglModal();
    if (pending && pending.action !== 'log_only') {
        applyReviewOutcome(pending.mr, pending.action);
        togglTimer.resetAfterLog(pending.mr.id);
        crViewer.close();
    }
});

document.getElementById('toggl-log-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const pending = state.pendingTogglAction;
    if (!pending) return;
    const mins = Number(document.getElementById('toggl-minutes-input').value) || 15;
    const proj = document.getElementById('toggl-project-input').value.trim();
    const desc = document.getElementById('toggl-desc-input').value.trim();
    closeTogglModal();

    if (pending.action !== 'log_only') {
        applyReviewOutcome(pending.mr, pending.action);
    }
    togglTimer.resetAfterLog(pending.mr.id);
    showToast(`Logged ${mins}m to Toggl [${proj}]: "${desc}"`, 'ok');
    if (pending.action !== 'log_only') {
        crViewer.close();
    } else {
        crViewer.updateTimerDisplay();
    }
});

// --- Topbar & View Wiring ---

function initTopbar() {
    // Populate user select
    const userSel = document.getElementById('user-select');
    userSel.textContent = '';
    const optAll = document.createElement('option');
    optAll.value = '';
    optAll.textContent = 'Everyone';
    userSel.appendChild(optAll);
    for (const u of TEAM_USERS) {
        const opt = document.createElement('option');
        opt.value = String(u.id);
        opt.textContent = `${u.name} (@${u.username})`;
        userSel.appendChild(opt);
    }
    userSel.value = state.prefs.selectedUserId ? String(state.prefs.selectedUserId) : '';
    userSel.addEventListener('change', () => {
        state.prefs.selectedUserId = userSel.value ? Number(userSel.value) : null;
        saveJson(PREFS_KEY, state.prefs);
        renderAll();
    });

    // Drafts toggle
    const draftCb = document.getElementById('toggle-show-drafts');
    draftCb.checked = state.prefs.showDrafts;
    draftCb.addEventListener('change', () => {
        state.prefs.showDrafts = draftCb.checked;
        saveJson(PREFS_KEY, state.prefs);
        renderWorkspace();
    });

    // View switch (Kanban | Table)
    document.querySelectorAll('#view-switch .seg-option').forEach((btn) => {
        btn.addEventListener('click', () => {
            state.prefs.view = btn.dataset.view;
            saveJson(PREFS_KEY, state.prefs);
            renderAll();
        });
    });

    // Refresh split dropdown (Incremental vs Full)
    const refreshMenu = document.getElementById('refresh-menu');
    const refreshCaret = document.getElementById('btn-refresh-menu');
    document.getElementById('btn-refresh-incremental').addEventListener('click', () => runSimulatedRefresh('incremental'));
    refreshCaret.addEventListener('click', (e) => {
        e.stopPropagation();
        const open = refreshMenu.hidden;
        closeAllPopovers();
        refreshMenu.hidden = !open;
        refreshCaret.setAttribute('aria-expanded', String(open));
    });
    refreshMenu.querySelectorAll('[data-refresh-mode]').forEach((item) => {
        item.addEventListener('click', () => {
            refreshMenu.hidden = true;
            runSimulatedRefresh(item.dataset.refreshMode);
        });
    });

    // Column requests persistent badge popover
    const colReqBtn = document.getElementById('btn-col-req-badge');
    const colReqPop = document.getElementById('col-req-popover');
    colReqBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const open = colReqPop.hidden;
        closeAllPopovers();
        if (open) {
            renderColRequestsPopover();
            colReqPop.hidden = false;
        }
    });

    // UX Options / Simulate popover
    const uxBtn = document.getElementById('btn-ux-sim');
    const uxPop = document.getElementById('ux-sim-popover');
    uxBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const open = uxPop.hidden;
        closeAllPopovers();
        uxPop.hidden = !open;
        uxBtn.setAttribute('aria-expanded', String(open));
    });
    document.getElementById('btn-ux-sim-close').addEventListener('click', () => { uxPop.hidden = true; });

    document.getElementById('sim-vpn-down').addEventListener('click', () => {
        uxPop.hidden = true;
        openVpnModal();
    });
    document.getElementById('sim-cron-fail').addEventListener('click', () => {
        uxPop.hidden = true;
        state.cronFailAlert = {
            job: 'nightly_sync (0 3 * * *)',
            time: '03:00 UTC',
            reason: 'GitLab host unreachable — VPN tunnel was down during scheduled cron execution.',
        };
        renderSystemBanner();
    });
    document.getElementById('sim-setup-wizard').addEventListener('click', () => {
        uxPop.hidden = true;
        openSettingsModal('gitlab', true);
    });
    document.getElementById('sim-theme-sliders').addEventListener('click', () => {
        uxPop.hidden = true;
        openSettingsModal('theme', false);
    });
    document.getElementById('sim-open-returned-mr').addEventListener('click', () => {
        uxPop.hidden = true;
        const mr = state.mrs.find((m) => m.id === 401) || state.mrs[0];
        if (mr) crViewer.open(mr);
    });
    document.getElementById('sim-reset-demo').addEventListener('click', () => {
        uxPop.hidden = true;
        state.mrs = createInitialMrs();
        state.clearedApprovedIds.clear();
        localStorage.removeItem('cr-v2-checkpoints-v1');
        crViewer.checkpoints = {};
        state.cronFailAlert = null;
        renderAll();
        showToast('Demo fixture state reset to defaults', 'info');
    });

    // Settings & Sidebar toggles
    document.getElementById('btn-settings').addEventListener('click', () => openSettingsModal(state.settingsTab, false));
    document.getElementById('btn-sidebar-toggle').addEventListener('click', () => {
        state.prefs.sidebarCollapsed = !state.prefs.sidebarCollapsed;
        saveJson(PREFS_KEY, state.prefs);
        applySidebarLayout();
    });

    // Sidebar tabs & Mean/Median toggle
    document.querySelectorAll('#sidebar-tab-switch .seg-option').forEach((btn) => {
        btn.addEventListener('click', () => {
            state.prefs.sidebarTab = btn.dataset.tab;
            saveJson(PREFS_KEY, state.prefs);
            renderSidebar();
        });
    });
    document.querySelectorAll('#agg-mode-switch .seg-option').forEach((btn) => {
        btn.addEventListener('click', () => {
            state.prefs.aggMode = btn.dataset.agg;
            saveJson(PREFS_KEY, state.prefs);
            renderSidebar();
        });
    });

    // Pointer-draggable right sidebar resizer (mouse + laptop touchscreen)
    initSidebarResizer();

    // Global click & Escape to close popovers
    document.addEventListener('click', (e) => {
        if (!e.target.closest('.split-dropdown, .col-req-wrap, .ux-sim-wrap, .col-picker-wrap')) {
            closeAllPopovers();
        }
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            closeAllPopovers();
        }
    });

    // Modal close buttons
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const target = document.getElementById(btn.dataset.closeModal);
            if (target) target.hidden = true;
        });
    });
    document.getElementById('btn-settings-close').addEventListener('click', () => closeSettingsModal());
    document.getElementById('btn-settings-done').addEventListener('click', () => closeSettingsModal());

    // Column request form submission
    document.getElementById('col-request-form').addEventListener('submit', (e) => {
        e.preventDefault();
        const nameEl = document.getElementById('col-req-name');
        const descEl = document.getElementById('col-req-desc');
        const me = getUserById(state.prefs.selectedUserId || 1);
        state.colRequests.unshift({
            id: `cr-req-${Date.now()}`,
            name: nameEl.value.trim(),
            description: descEl.value.trim(),
            requestedBy: me.name,
            createdAt: 'Just now',
            status: 'open',
        });
        saveJson(COL_REQUESTS_KEY, state.colRequests);
        nameEl.value = '';
        descEl.value = '';
        document.getElementById('col-request-modal').hidden = true;
        renderColRequestBadge();
        showToast('Column request submitted to PostgreSQL & broadcast to online users', 'ok');
    });

    // VPN modal controls
    document.getElementById('btn-vpn-dismiss').addEventListener('click', () => {
        document.getElementById('vpn-modal').hidden = true;
    });
    document.getElementById('btn-vpn-retry').addEventListener('click', () => {
        const btn = document.getElementById('btn-vpn-retry');
        const status = document.getElementById('vpn-probe-status');
        btn.disabled = true;
        btn.textContent = 'Probing GitLab…';
        status.textContent = 'Running GET /api/v4/version healthcheck…';
        setTimeout(() => {
            btn.disabled = false;
            btn.textContent = 'Retry now';
            document.getElementById('vpn-modal').hidden = true;
            showToast('GitLab connectivity restored — VPN popup auto-closed.', 'ok');
        }, 900);
    });
}

function closeAllPopovers() {
    ['refresh-menu', 'col-req-popover', 'ux-sim-popover', 'col-picker-popover'].forEach((id) => {
        const node = document.getElementById(id);
        if (node) node.hidden = true;
    });
}

function openVpnModal() {
    document.getElementById('vpn-probe-status').textContent = 'Auto-probing every 30s while users are online. This dialog closes automatically when connectivity recovers.';
    document.getElementById('vpn-modal').hidden = false;
}

function renderSystemBanner() {
    const slot = document.getElementById('system-banner-slot');
    slot.textContent = '';
    if (!state.cronFailAlert) {
        slot.hidden = true;
        return;
    }
    slot.hidden = false;
    const alert = state.cronFailAlert;
    const bar = el('div', 'sys-alert-bar');
    bar.innerHTML = `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M8 2L1.5 13.5h13L8 2z"/><path d="M8 6v3.5M8 11.7h.01"/></svg>`;
    const msg = el('div', 'sys-alert-text');
    msg.append(
        el('strong', '', `Scheduled cron failed (${alert.job} at ${alert.time}): `),
        document.createTextNode(alert.reason),
    );
    const retryBtn = el('button', 'btn btn-secondary btn-xs', 'Run sync now');
    retryBtn.type = 'button';
    retryBtn.addEventListener('click', () => {
        state.cronFailAlert = null;
        renderSystemBanner();
        runSimulatedRefresh('incremental');
    });
    const dismissBtn = el('button', 'btn btn-ghost btn-xs', 'Dismiss');
    dismissBtn.type = 'button';
    dismissBtn.addEventListener('click', () => {
        state.cronFailAlert = null;
        renderSystemBanner();
    });
    bar.append(msg, retryBtn, dismissBtn);
    slot.appendChild(bar);
}

// --- Simulated Incremental / Full Refresh (through app:refresh-worker) ---

function runSimulatedRefresh(mode) {
    if (state.refreshActive) return;
    state.refreshActive = true;
    const total = mode === 'full' ? state.mrs.length : Math.min(6, state.mrs.length);
    let done = 0;

    const bar = document.getElementById('refresh-progress-bar');
    const fill = document.getElementById('refresh-progress-fill');
    const text = document.getElementById('refresh-progress-text');
    const label = document.getElementById('refresh-btn-label');
    const syncStatus = document.getElementById('sync-status');

    bar.hidden = false;
    label.textContent = mode === 'full' ? 'Full sync…' : 'Syncing…';
    showToast(`Queued ${mode} refresh via app:refresh-worker (respecting ${state.prefs.gitlabRps} RPS)`, 'info');

    const rows = [...document.querySelectorAll('.mr-table-row')];
    rows.slice(0, total).forEach((r) => r.classList.add('is-queued'));

    const step = setInterval(() => {
        done += 1;
        const pct = Math.round((done / total) * 100);
        fill.style.width = `${pct}%`;
        text.textContent = `${mode === 'full' ? 'Full' : 'Inc'} ${done}/${total}`;

        if (rows[done - 1]) {
            rows[done - 1].classList.remove('is-queued');
            rows[done - 1].classList.add('is-fetching');
            setTimeout(() => rows[done - 1]?.classList.remove('is-fetching'), 220);
        }

        if (done >= total) {
            clearInterval(step);
            state.refreshActive = false;
            label.textContent = 'Refresh';
            syncStatus.textContent = 'Synced just now';
            setTimeout(() => { bar.hidden = true; fill.style.width = '0%'; }, 600);
            showToast(`${mode === 'full' ? 'Full' : 'Incremental'} refresh complete (${total} MRs updated via Mercure SSE).`, 'ok');
        }
    }, mode === 'full' ? 220 : 280);
}

// --- Persistent Column Requests Badge & Popover ---

function renderColRequestBadge() {
    const openReqs = state.colRequests.filter((r) => r.status === 'open');
    const wrap = document.getElementById('col-req-badge-wrap');
    const countEl = document.getElementById('col-req-count');
    wrap.hidden = openReqs.length === 0;
    countEl.textContent = String(openReqs.length);
}

function renderColRequestsPopover() {
    const pop = document.getElementById('col-req-popover');
    pop.textContent = '';
    const openReqs = state.colRequests.filter((r) => r.status === 'open');

    const head = el('div', 'pop-head');
    head.append(
        el('strong', '', `Shared Column Requests (${openReqs.length})`),
        el('button', 'btn btn-primary btn-xs', '+ Request'),
    );
    head.lastElementChild.type = 'button';
    head.lastElementChild.addEventListener('click', () => {
        pop.hidden = true;
        document.getElementById('col-request-modal').hidden = false;
    });
    pop.appendChild(head);

    if (!openReqs.length) {
        pop.appendChild(el('div', 'muted-sm pop-empty', 'No pending column requests.'));
        return;
    }

    for (const req of openReqs) {
        const card = el('div', 'col-req-item');
        card.append(
            el('div', 'col-req-title', req.name),
            el('div', 'col-req-desc', req.description),
            el('div', 'col-req-meta', `Requested by ${req.requestedBy} · ${req.createdAt}`),
        );
        const actions = el('div', 'col-req-actions');
        const resolveBtn = el('button', 'btn btn-success btn-xs', 'Mark resolved');
        resolveBtn.type = 'button';
        resolveBtn.addEventListener('click', () => {
            req.status = 'resolved';
            saveJson(COL_REQUESTS_KEY, state.colRequests);
            renderColRequestBadge();
            renderColRequestsPopover();
            showToast(`Resolved column request "${req.name}" for all users`, 'ok');
        });
        const dismissBtn = el('button', 'btn btn-ghost btn-xs', 'Dismiss');
        dismissBtn.type = 'button';
        dismissBtn.addEventListener('click', () => {
            req.status = 'dismissed';
            saveJson(COL_REQUESTS_KEY, state.colRequests);
            renderColRequestBadge();
            renderColRequestsPopover();
            showToast(`Dismissed column request "${req.name}"`, 'info');
        });
        actions.append(resolveBtn, dismissBtn);
        card.appendChild(actions);
        pop.appendChild(card);
    }
}

// --- Right Sidebar Resizing & Rendering ---

function initSidebarResizer() {
    const resizer = document.getElementById('sidebar-resizer');
    let dragging = false;

    resizer.addEventListener('pointerdown', (e) => {
        if (state.prefs.sidebarCollapsed) return;
        dragging = true;
        resizer.setPointerCapture(e.pointerId);
        resizer.classList.add('is-dragging');
        document.body.style.cursor = 'col-resize';
    });

    resizer.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        const maxW = Math.round(window.innerWidth * 0.55);
        const newW = Math.max(300, Math.min(maxW, window.innerWidth - e.clientX));
        state.prefs.sidebarWidth = newW;
        applySidebarLayout();
    });

    const stopDrag = (e) => {
        if (!dragging) return;
        dragging = false;
        resizer.classList.remove('is-dragging');
        document.body.style.cursor = '';
        try { resizer.releasePointerCapture(e.pointerId); } catch {}
        saveJson(PREFS_KEY, state.prefs);
    };
    resizer.addEventListener('pointerup', stopDrag);
    resizer.addEventListener('pointercancel', stopDrag);
}

function applySidebarLayout() {
    const ws = document.getElementById('workspace');
    const sidebar = document.getElementById('right-sidebar');
    const resizer = document.getElementById('sidebar-resizer');
    const toggleBtn = document.getElementById('btn-sidebar-toggle');
    const collapsed = state.prefs.sidebarCollapsed;
    ws.classList.toggle('sidebar-collapsed', collapsed);
    sidebar.hidden = collapsed;
    resizer.hidden = collapsed;
    sidebar.style.width = `${state.prefs.sidebarWidth}px`;
    toggleBtn.classList.toggle('is-active', !collapsed);
}

function renderSidebar() {
    document.querySelectorAll('#sidebar-tab-switch .seg-option').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.tab === state.prefs.sidebarTab);
    });
    document.querySelectorAll('#agg-mode-switch .seg-option').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.agg === state.prefs.aggMode);
    });

    const body = document.getElementById('sidebar-body');
    if (state.prefs.sidebarTab === 'leaderboard') {
        renderLeaderboard(body, {
            aggMode: state.prefs.aggMode,
            showNeutral: state.prefs.showNeutralMetrics,
            selectedUserId: state.prefs.selectedUserId,
            onToggleNeutral: () => {
                state.prefs.showNeutralMetrics = !state.prefs.showNeutralMetrics;
                saveJson(PREFS_KEY, state.prefs);
                renderSidebar();
            },
        });
    } else {
        renderStackedGraphs(body, {
            aggMode: state.prefs.aggMode,
            selectedUserId: state.prefs.selectedUserId,
        });
    }
}

// --- Main Workspace Rendering (3-Column Kanban & Resizable Table) ---

function renderWorkspace() {
    document.querySelectorAll('#view-switch .seg-option').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.view === state.prefs.view);
    });

    const kanbanEl = document.getElementById('kanban-surface');
    const tableEl = document.getElementById('table-surface');
    const toolbar = document.getElementById('surface-toolbar');
    toolbar.textContent = '';

    if (state.prefs.view === 'kanban') {
        kanbanEl.hidden = false;
        tableEl.hidden = true;
        renderKanban(toolbar, kanbanEl);
    } else {
        kanbanEl.hidden = true;
        tableEl.hidden = false;
        renderTable(toolbar, tableEl);
    }
}

function renderKanban(toolbar, container) {
    container.textContent = '';

    // If "Everyone" is selected, offer a clean one-click reviewer picker
    if (!state.prefs.selectedUserId) {
        const prompt = el('div', 'kanban-empty-user');
        prompt.append(
            el('h2', '', 'Select a reviewer for the 3-Column Kanban'),
            el('p', 'muted-sm', 'Kanban classifies MRs relative to your personal review queue (Returned after changes, Rejected, Approved Standup). Pick your profile below or switch to Table view for the full team queue.'),
        );
        const pills = el('div', 'user-quick-picks');
        for (const u of TEAM_USERS) {
            const btn = el('button', 'btn btn-secondary');
            btn.type = 'button';
            const av = el('span', 'avatar-mini', u.initials);
            av.style.background = u.color;
            btn.append(av, document.createTextNode(u.name));
            btn.addEventListener('click', () => {
                state.prefs.selectedUserId = u.id;
                document.getElementById('user-select').value = String(u.id);
                saveJson(PREFS_KEY, state.prefs);
                renderAll();
            });
            pills.appendChild(btn);
        }
        prompt.appendChild(pills);
        container.appendChild(prompt);
        return;
    }

    const user = getUserById(state.prefs.selectedUserId);
    const { needsReturned, needsNew, rejected, approved, authored } = classifyKanbanForUser(
        state.mrs,
        user.id,
        state.prefs.showDrafts,
    );

    // Sub-toolbar
    const leftInfo = el('div', 'toolbar-left');
    leftInfo.append(
        el('span', 'toolbar-heading', `${user.name}'s Review Board`),
        el('span', 'toolbar-hint', 'Click any MR card to open the smooth CR Viewer'),
    );

    const rightControls = el('div', 'toolbar-right');
    if (authored.length > 0) {
        const authBtn = el('button', `btn btn-ghost btn-sm ${state.prefs.showAuthoredStrip ? 'is-active' : ''}`);
        authBtn.type = 'button';
        authBtn.textContent = `My authored MRs (${authored.length})`;
        authBtn.addEventListener('click', () => {
            state.prefs.showAuthoredStrip = !state.prefs.showAuthoredStrip;
            renderWorkspace();
        });
        rightControls.appendChild(authBtn);
    }
    toolbar.append(leftInfo, rightControls);

    // Optional collapsible Authored-by-me strip
    if (state.prefs.showAuthoredStrip && authored.length > 0) {
        const strip = el('div', 'authored-strip');
        strip.appendChild(el('div', 'authored-strip-label', `Authored by ${user.name} (${authored.length})`));
        const list = el('div', 'authored-strip-cards');
        for (const mr of authored) {
            list.appendChild(buildKanbanCard(mr, 'authored'));
        }
        strip.appendChild(list);
        container.appendChild(strip);
    }

    // 3-Column Kanban Grid
    const board = el('div', 'kanban-grid');

    // Column 1: Needs my review (Returned pinned at top + New/untouched)
    const colNeeds = el('div', 'kanban-col');
    const needsHead = el('div', 'kanban-col-head');
    needsHead.append(
        el('div', 'kanban-col-title-wrap'),
    );
    needsHead.firstElementChild.append(
        el('span', 'col-dot dot-accent'),
        el('h2', 'kanban-col-title', 'Needs my review'),
        el('span', 'col-count', String(needsReturned.length + needsNew.length)),
    );
    const draftHint = el('span', 'muted-xs', state.prefs.showDrafts ? 'Drafts shown' : 'Drafts hidden');
    needsHead.appendChild(draftHint);
    colNeeds.appendChild(needsHead);

    const needsBody = el('div', 'kanban-col-body');
    if (needsReturned.length > 0) {
        needsBody.appendChild(el('div', 'kanban-subhead is-returned', `Returned after changes (${needsReturned.length}) · pinned`));
        for (const mr of needsReturned) {
            needsBody.appendChild(buildKanbanCard(mr, 'returned'));
        }
    }
    if (needsNew.length > 0) {
        if (needsReturned.length > 0) {
            needsBody.appendChild(el('div', 'kanban-subhead', `New / untouched (${needsNew.length})`));
        }
        for (const mr of needsNew) {
            needsBody.appendChild(buildKanbanCard(mr, 'new'));
        }
    }
    if (needsReturned.length === 0 && needsNew.length === 0) {
        needsBody.appendChild(el('div', 'kanban-col-empty', 'Inbox zero — no MRs waiting for your review.'));
    }
    colNeeds.appendChild(needsBody);

    // Column 2: Rejected (waiting for fixes)
    const colRejected = el('div', 'kanban-col');
    const rejHead = el('div', 'kanban-col-head');
    const rejTitle = el('div', 'kanban-col-title-wrap');
    rejTitle.append(
        el('span', 'col-dot dot-fail'),
        el('h2', 'kanban-col-title', 'Rejected (waiting for fixes)'),
        el('span', 'col-count', String(rejected.length)),
    );
    rejHead.appendChild(rejTitle);
    colRejected.appendChild(rejHead);

    const rejBody = el('div', 'kanban-col-body');
    if (rejected.length === 0) {
        rejBody.appendChild(el('div', 'kanban-col-empty', 'No MRs currently waiting on author fixes.'));
    } else {
        for (const mr of rejected) {
            rejBody.appendChild(buildKanbanCard(mr, 'rejected'));
        }
    }
    colRejected.appendChild(rejBody);

    // Column 3: Approved (Standup)
    const colApproved = el('div', 'kanban-col');
    const appHead = el('div', 'kanban-col-head');
    const appTitle = el('div', 'kanban-col-title-wrap');
    appTitle.append(
        el('span', 'col-dot dot-ok'),
        el('h2', 'kanban-col-title', 'Approved (Standup)'),
        el('span', 'col-count', String(approved.length)),
    );
    const clearBtn = el('button', 'btn btn-ghost btn-xs', 'Clear approved');
    clearBtn.type = 'button';
    clearBtn.disabled = approved.length === 0;
    clearBtn.title = 'Clear standup list (removes current & merged approved MRs from this column)';
    clearBtn.addEventListener('click', () => {
        for (const mr of approved) {
            state.clearedApprovedIds.add(mr.id);
        }
        renderWorkspace();
        showToast(`Cleared ${approved.length} approved MR${approved.length === 1 ? '' : 's'} from Standup column.`, 'info');
    });
    appHead.append(appTitle, clearBtn);
    colApproved.appendChild(appHead);

    const appBody = el('div', 'kanban-col-body');
    if (approved.length === 0) {
        appBody.appendChild(el('div', 'kanban-col-empty', 'Standup shelf cleared. MRs you approve appear here (even after merge) until cleared.'));
    } else {
        for (const mr of approved) {
            appBody.appendChild(buildKanbanCard(mr, 'approved'));
        }
    }
    colApproved.appendChild(appBody);

    board.append(colRejected, colNeeds, colApproved);
    container.appendChild(board);
}

function buildKanbanCard(mr, variant) {
    const project = getProjectById(mr.projectId);
    const author = getUserById(mr.authorId);
    const cleanTitle = stripJiraPrefix(mr.title, mr.jira_ticket);
    const sig = getReviewerSignal(mr, state.prefs.selectedUserId);

    const card = el('article', `k-card k-variant-${variant} ${mr.state === 'merged' ? 'is-merged' : ''}`);
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.addEventListener('click', () => crViewer.open(mr));
    card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            crViewer.open(mr);
        }
    });

    // Top metadata line: project + Jira + pipeline + returned/merged pill
    const top = el('div', 'k-card-top');
    const topLeft = el('div', 'k-card-ids');
    const proj = el('span', 'proj-chip', project.short);
    proj.style.background = project.color;
    proj.title = project.path_with_namespace;
    topLeft.appendChild(proj);
    if (mr.jira_ticket) topLeft.appendChild(el('span', 'mono-key', mr.jira_ticket));
    topLeft.appendChild(el('span', 'muted-xs mono-sm', `!${mr.iid}`));

    const topRight = el('div', 'k-card-right');
    topRight.appendChild(renderPipelineIcon(mr.pipeline));
    top.append(topLeft, topRight);

    // Special callout badge for Returned / Merged / Approval-with-open-discussions
    const badges = el('div', 'k-card-badges');
    if (variant === 'returned') {
        const delta = sig?.newCommitsSince || 1;
        badges.appendChild(el('span', 'status-pill pill-returned', `Returned after changes · +${delta} ${delta === 1 ? 'commit' : 'commits'}`));
    }
    if (mr.state === 'merged') {
        badges.appendChild(el('span', 'status-pill pill-merged', 'Merged · kept for standup'));
    }
    if (mr.draft) badges.appendChild(el('span', 'status-pill pill-dim', 'Draft'));
    if (mr.needs_rebase) badges.appendChild(el('span', 'status-pill pill-fail', 'Needs rebase'));
    if (mr.stale) badges.appendChild(el('span', 'status-pill pill-warn', 'Stale'));
    if (mr.unresolved_discussions > 0) {
        const txt = variant === 'approved'
            ? `${mr.unresolved_discussions} open disc · Approved wins`
            : `${mr.unresolved_discussions} unresolved`;
        badges.appendChild(el('span', 'status-pill pill-purple', txt));
    }
    if (mr.ready && mr.state === 'opened') {
        badges.appendChild(el('span', 'status-pill pill-ok', 'Ready'));
    }

    const title = el('h3', 'k-card-title', cleanTitle);

    // Footer: author + changes + approvers + elapsed Toggl round if paused
    const foot = el('div', 'k-card-foot');
    const authorWrap = el('div', 'k-card-author');
    const av = el('span', 'avatar-mini', author.initials);
    av.style.background = author.color;
    authorWrap.append(av, el('span', 'muted-sm', author.name.split(' ')[0]));

    const statsWrap = el('div', 'k-card-stats');
    const cpSeenCount = Object.keys(crViewer.getCheckpoint(mr.id)?.seenFiles || {}).length;
    if (cpSeenCount > 0) {
        const totalFiles = new Set(mr.diff.commits.flatMap((c) => c.files.map((f) => f.path))).size;
        statsWrap.appendChild(el('span', 'pill-seen-progress mono-sm', `${cpSeenCount}/${totalFiles} seen`));
    }
    const pausedSec = togglTimer.getElapsed(mr.id);
    if (pausedSec > 0) {
        statsWrap.appendChild(el('span', 'pill-timer mono-sm', `⏸ ${formatTimerClock(pausedSec)}`));
    }
    statsWrap.append(
        el('span', 'changes-add mono-sm', `+${mr.additions}`),
        el('span', 'changes-del mono-sm', `-${mr.deletions}`),
        el('span', 'muted-xs mono-sm', formatDuration(mr.age_seconds)),
    );
    foot.append(authorWrap, statsWrap);

    card.append(top, title);
    if (badges.children.length) card.appendChild(badges);
    card.appendChild(foot);
    return card;
}

// --- Table View (100%-Width Snapping, Reorderable & Resizable Columns, Persistent Picker, Returned Highlight) ---

function computeNormalizedColumnPercents(visibleCols) {
    const weights = visibleCols.map((c) => Math.max(10, Number(state.columns[c.key]?.width) || c.defaultWidth));
    const total = weights.reduce((a, b) => a + b, 0) || 1;
    return weights.map((w) => (w / total) * 100);
}

function buildColumnTemplate(visibleCols) {
    const pcts = computeNormalizedColumnPercents(visibleCols);
    return pcts.map((p) => `minmax(0, ${p.toFixed(4)}%)`).join(' ');
}

function renderTable(toolbar, container) {
    const uid = state.prefs.selectedUserId;
    const orderedCols = getOrderedColumns();
    const visibleCols = orderedCols.filter((c) => state.columns[c.key]?.visible !== false);

    // Table Sub-Toolbar
    const left = el('div', 'toolbar-left');
    const openMrs = state.mrs.filter((m) => m.state === 'opened' && (state.prefs.showDrafts || !m.draft));
    const returnedCount = openMrs.filter((m) => isReturnedAfterChanges(m, uid)).length;
    left.append(
        el('span', 'toolbar-heading', `Open Merge Requests (${openMrs.length})`),
        returnedCount > 0
            ? el('span', 'status-pill pill-returned', `${returnedCount} returned after changes`)
            : el('span', 'toolbar-hint', 'Drag headers to reorder · Drag borders to resize (snaps to 100%) · Click any row for CR Viewer'),
    );

    const right = el('div', 'toolbar-right');

    // Column Picker Popover Trigger ("Request a column" lives inside the picker only)
    const pickerWrap = el('div', 'col-picker-wrap');
    const pickerBtn = el('button', 'btn btn-secondary btn-sm', `Columns (${visibleCols.length}/${TABLE_COLUMNS.length})`);
    pickerBtn.id = 'btn-columns-picker';
    pickerBtn.type = 'button';
    const pickerPop = el('div', 'popover-panel col-picker-popover');
    pickerPop.id = 'col-picker-popover';
    pickerPop.hidden = true;

    pickerBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const open = pickerPop.hidden;
        closeAllPopovers();
        if (open) {
            renderColumnPicker(pickerPop, container, pickerBtn);
            pickerPop.hidden = false;
        }
    });
    pickerWrap.append(pickerBtn, pickerPop);

    right.append(pickerWrap);
    toolbar.append(left, right);

    renderTableGrid(container);
}

function renderTableGrid(container) {
    container.textContent = '';
    const uid = state.prefs.selectedUserId;
    const orderedCols = getOrderedColumns();
    const visibleCols = orderedCols.filter((c) => state.columns[c.key]?.visible !== false);
    const openMrs = state.mrs.filter((m) => m.state === 'opened' && (state.prefs.showDrafts || !m.draft));

    // Table Grid Container (always snaps to 100% of available main-pane width)
    const scrollWrap = el('div', 'table-scroll-wrap');
    const templateCols = buildColumnTemplate(visibleCols);

    const headerRow = el('div', 'mr-table-header');
    headerRow.style.gridTemplateColumns = templateCols;

    visibleCols.forEach((col, colIdx) => {
        const cell = el('div', 'mr-th is-reorderable');
        cell.dataset.colKey = col.key;
        cell.title = `Drag header to reorder ${col.label}`;
        cell.appendChild(el('span', 'mr-th-label', col.label));
        attachHeaderReorder(cell, col, headerRow, container);
        // Only columns before the last visible column get a drag divider so right edge stays snapped to 100%
        if (colIdx < visibleCols.length - 1) {
            const handle = el('span', 'col-resize-handle');
            handle.title = `Drag to resize ${col.label} / ${visibleCols[colIdx + 1].label}`;
            attachColumnResizer(handle, colIdx, visibleCols, scrollWrap, headerRow);
            cell.appendChild(handle);
        }
        headerRow.appendChild(cell);
    });

    const bodyWrap = el('div', 'mr-table-body');
    const nonStale = openMrs.filter((m) => !m.stale);
    const stale = openMrs.filter((m) => m.stale);

    // Sort returned MRs to top for immediate visibility
    nonStale.sort((a, b) => Number(isReturnedAfterChanges(b, uid)) - Number(isReturnedAfterChanges(a, uid)));

    if (stale.length > 0) {
        const staleBtn = el('button', 'stale-expander');
        staleBtn.type = 'button';
        const byAuthor = new Map();
        for (const s of stale) {
            const name = getUserById(s.authorId).name;
            byAuthor.set(name, (byAuthor.get(name) || 0) + 1);
        }
        const summary = [...byAuthor.entries()].map(([n, c]) => `${n} (${c})`).join(', ');
        staleBtn.textContent = `${state.staleExpanded ? '▾' : '▸'} ${stale.length} stale Merge ${stale.length === 1 ? 'Request' : 'Requests'} belonging to ${summary}`;
        staleBtn.addEventListener('click', () => {
            state.staleExpanded = !state.staleExpanded;
            renderTableGrid(container);
        });
        bodyWrap.appendChild(staleBtn);

        if (state.staleExpanded) {
            for (const mr of stale) {
                bodyWrap.appendChild(buildTableRow(mr, visibleCols, templateCols, uid));
            }
        }
    }

    for (const mr of nonStale) {
        bodyWrap.appendChild(buildTableRow(mr, visibleCols, templateCols, uid));
    }

    scrollWrap.append(headerRow, bodyWrap);
    container.appendChild(scrollWrap);
}

function attachHeaderReorder(cell, col, headerRow, tableContainer) {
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
        if (e.button !== 0 && e.pointerType === 'mouse') return;
        if (e.target.closest('.col-resize-handle')) return;
        pointerActive = true;
        dragging = false;
        targetKey = null;
        startX = e.clientX;
        cell.setPointerCapture(e.pointerId);
    });

    cell.addEventListener('pointermove', (e) => {
        if (!pointerActive) return;
        if (!dragging && Math.abs(e.clientX - startX) < 6) return;
        if (!dragging) {
            dragging = true;
            cell.classList.add('is-header-dragging');
            document.body.style.cursor = 'grabbing';
        }

        const headers = [...headerRow.querySelectorAll('.mr-th')];
        headers.forEach((th) => th.classList.remove('drop-before', 'drop-after'));
        targetKey = null;

        for (const th of headers) {
            if (th === cell) continue;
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
        if (!pointerActive) return;
        pointerActive = false;
        try { cell.releasePointerCapture(e.pointerId); } catch {}
        document.body.style.cursor = '';
        const didDrag = dragging;
        dragging = false;
        clearIndicators();

        if (didDrag && targetKey && targetKey !== col.key) {
            if (moveColumnOrder(col.key, targetKey, placeAfter)) {
                renderTableGrid(tableContainer);
                const pop = document.getElementById('col-picker-popover');
                const btn = document.getElementById('btn-columns-picker');
                if (pop && !pop.hidden && btn) {
                    renderColumnPicker(pop, tableContainer, btn);
                }
            }
        }
    };

    cell.addEventListener('pointerup', finish);
    cell.addEventListener('pointercancel', finish);
}

function attachColumnResizer(handle, colIdx, visibleCols, scrollWrap, headerRow) {
    const leftCol = visibleCols[colIdx];
    const rightCol = visibleCols[colIdx + 1];
    if (!leftCol || !rightCol) return;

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
        startTotalWeight = visibleCols.reduce((sum, c) => sum + Math.max(10, Number(state.columns[c.key]?.width) || c.defaultWidth), 0);
        handle.setPointerCapture(e.pointerId);
        handle.classList.add('is-dragging');
        document.body.style.cursor = 'col-resize';
    });

    handle.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        const rawDeltaPct = ((e.clientX - startX) / innerW) * 100;
        const pairSum = startPcts[colIdx] + startPcts[colIdx + 1];
        const minLeftPct = Math.min(pairSum * 0.45, Math.max(3, (leftCol.minWidth / innerW) * 100));
        const minRightPct = Math.min(pairSum * 0.45, Math.max(3, (rightCol.minWidth / innerW) * 100));

        const nextLeftPct = Math.max(minLeftPct, Math.min(pairSum - minRightPct, startPcts[colIdx] + rawDeltaPct));
        const nextRightPct = pairSum - nextLeftPct;

        state.columns[leftCol.key].width = (nextLeftPct / 100) * startTotalWeight;
        state.columns[rightCol.key].width = (nextRightPct / 100) * startTotalWeight;

        const template = buildColumnTemplate(visibleCols);
        scrollWrap.querySelectorAll('.mr-table-header, .mr-table-row').forEach((row) => {
            row.style.gridTemplateColumns = template;
        });
    });

    const end = (e) => {
        if (!dragging) return;
        dragging = false;
        handle.classList.remove('is-dragging');
        document.body.style.cursor = '';
        try { handle.releasePointerCapture(e.pointerId); } catch {}
        saveJson(COLUMNS_KEY, state.columns);
        const pop = document.getElementById('col-picker-popover');
        const btn = document.getElementById('btn-columns-picker');
        const container = document.getElementById('table-surface');
        if (pop && !pop.hidden && btn && container) {
            renderColumnPicker(pop, container, btn);
        }
    };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
}

function renderColumnPicker(pop, tableContainer, pickerBtn) {
    pop.textContent = '';
    const orderedCols = getOrderedColumns();
    const visibleCols = orderedCols.filter((c) => state.columns[c.key]?.visible !== false);
    const visiblePcts = computeNormalizedColumnPercents(visibleCols);
    const pctByKey = new Map(visibleCols.map((c, i) => [c.key, visiblePcts[i]]));

    if (pickerBtn) {
        pickerBtn.textContent = `Columns (${visibleCols.length}/${TABLE_COLUMNS.length})`;
    }

    const refreshTableKeepingPickerOpen = () => {
        renderTableGrid(tableContainer);
        renderColumnPicker(pop, tableContainer, pickerBtn);
    };

    const head = el('div', 'pop-head');
    head.appendChild(el('strong', '', 'Table Columns'));
    const resetBtn = el('button', 'btn btn-ghost btn-xs', 'Reset');
    resetBtn.type = 'button';
    resetBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        state.columns = defaultColumnConfig();
        saveJson(COLUMNS_KEY, state.columns);
        refreshTableKeepingPickerOpen();
        showToast('Reset column order, widths, and visibility to defaults', 'info');
    });
    head.appendChild(resetBtn);
    pop.appendChild(head);

    const list = el('div', 'col-picker-list');
    orderedCols.forEach((col, idx) => {
        const row = el('div', 'col-picker-row');
        row.dataset.colKey = col.key;

        // Visible pointer drag grip (mouse + laptop touchscreen)
        const grip = el('span', 'col-drag-grip');
        grip.title = 'Drag to reorder column';
        grip.innerHTML = `<svg width="12" height="14" viewBox="0 0 12 14" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="3" r="1.2"/><circle cx="8.5" cy="3" r="1.2"/><circle cx="3.5" cy="7" r="1.2"/><circle cx="8.5" cy="7" r="1.2"/><circle cx="3.5" cy="11" r="1.2"/><circle cx="8.5" cy="11" r="1.2"/></svg>`;
        attachPickerRowDrag(grip, row, col.key, list, refreshTableKeepingPickerOpen);

        const toggleLabel = el('label', 'col-picker-toggle');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        const isVis = state.columns[col.key]?.visible !== false;
        cb.checked = isVis;
        cb.addEventListener('change', () => {
            // Keep at least one column visible
            if (!cb.checked && visibleCols.length <= 1) {
                cb.checked = true;
                return;
            }
            state.columns[col.key].visible = cb.checked;
            saveJson(COLUMNS_KEY, state.columns);
            refreshTableKeepingPickerOpen();
        });
        toggleLabel.append(cb, el('span', 'col-picker-name', col.label));

        const pctLabel = el('span', 'muted-xs mono-sm col-picker-pct', isVis ? `${Math.round(pctByKey.get(col.key) || 0)}%` : 'hidden');

        // Compact move-up / move-down buttons for effortless touchscreen & keyboard reordering
        const moveWrap = el('div', 'col-move-controls');
        const upBtn = el('button', 'col-move-btn');
        upBtn.type = 'button';
        upBtn.title = `Move ${col.label} up`;
        upBtn.setAttribute('aria-label', `Move ${col.label} up`);
        upBtn.disabled = idx === 0;
        upBtn.innerHTML = `<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M2.5 7.5L6 4l3.5 3.5"/></svg>`;
        upBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (stepColumnOrder(col.key, -1)) {
                refreshTableKeepingPickerOpen();
            }
        });

        const downBtn = el('button', 'col-move-btn');
        downBtn.type = 'button';
        downBtn.title = `Move ${col.label} down`;
        downBtn.setAttribute('aria-label', `Move ${col.label} down`);
        downBtn.disabled = idx === orderedCols.length - 1;
        downBtn.innerHTML = `<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M2.5 4.5L6 8l3.5-3.5"/></svg>`;
        downBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (stepColumnOrder(col.key, 1)) {
                refreshTableKeepingPickerOpen();
            }
        });
        moveWrap.append(upBtn, downBtn);

        row.append(grip, toggleLabel, pctLabel, moveWrap);
        list.appendChild(row);
    });
    pop.appendChild(list);

    const foot = el('div', 'col-picker-foot');
    const reqBtn = el('button', 'btn btn-secondary btn-xs col-request-trigger', '+ Request a column');
    reqBtn.id = 'btn-request-column-in-picker';
    reqBtn.type = 'button';
    reqBtn.addEventListener('click', () => {
        pop.hidden = true;
        document.getElementById('col-request-modal').hidden = false;
        setTimeout(() => document.getElementById('col-req-name')?.focus(), 50);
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
        grip.setPointerCapture(e.pointerId);
        row.classList.add('is-row-dragging');
        document.body.style.cursor = 'grabbing';
    });

    grip.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        const rows = [...listEl.querySelectorAll('.col-picker-row')];
        rows.forEach((r) => r.classList.remove('drop-above', 'drop-below'));
        targetKey = null;
        for (const r of rows) {
            if (r === row) continue;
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
        if (!dragging) return;
        dragging = false;
        document.body.style.cursor = '';
        try { grip.releasePointerCapture(e.pointerId); } catch {}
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

function buildTableRow(mr, visibleCols, templateCols, uid) {
    const returned = isReturnedAfterChanges(mr, uid);
    const row = el('div', `mr-table-row ${returned ? 'is-returned-row' : ''} ${mr.stale ? 'is-stale-row' : ''}`);
    row.style.gridTemplateColumns = templateCols;
    row.addEventListener('click', () => crViewer.open(mr));

    const project = getProjectById(mr.projectId);
    const author = getUserById(mr.authorId);

    for (const col of visibleCols) {
        const cell = el('div', `mr-td col-${col.key}`);
        switch (col.key) {
            case 'project': {
                const chip = el('span', 'proj-chip', project.short);
                chip.style.background = project.color;
                chip.title = `${project.name} (${project.path_with_namespace})`;
                cell.appendChild(chip);
                break;
            }
            case 'jira':
                cell.appendChild(el('span', 'mono-key', mr.jira_ticket || '—'));
                break;
            case 'title': {
                const wrap = el('div', 'td-title-wrap');
                if (returned) wrap.appendChild(el('span', 'returned-inline-tag', 'Returned'));
                wrap.appendChild(el('span', 'td-title-text', stripJiraPrefix(mr.title, mr.jira_ticket)));
                cell.appendChild(wrap);
                break;
            }
            case 'desc': {
                const d = el('span', 'td-desc', mr.description.replace(/\s+/g, ' '));
                d.addEventListener('pointerenter', (e) => showDescTooltip(e.currentTarget, mr.description));
                d.addEventListener('pointerleave', hideDescTooltip);
                cell.appendChild(d);
                break;
            }
            case 'author': {
                const av = el('span', 'avatar-mini', author.initials);
                av.style.background = author.color;
                cell.append(av, el('span', 'td-ellipsis', author.name));
                break;
            }
            case 'status': {
                if (returned) cell.appendChild(el('span', 'status-pill pill-returned', 'returned'));
                if (mr.draft) cell.appendChild(el('span', 'status-pill pill-dim', 'draft'));
                if (mr.needs_rebase) cell.appendChild(el('span', 'status-pill pill-fail', 'needs rebase'));
                if (mr.stale) cell.appendChild(el('span', 'status-pill pill-warn', 'stale'));
                if (mr.unresolved_discussions > 0) cell.appendChild(el('span', 'status-pill pill-purple', `${mr.unresolved_discussions} disc`));
                if (mr.ready) cell.appendChild(el('span', 'status-pill pill-ok', 'ready'));
                else if (mr.approved) cell.appendChild(el('span', 'status-pill pill-accent', 'approved'));
                for (const lbl of mr.labels.slice(0, 2)) {
                    cell.appendChild(el('span', 'status-pill pill-label', lbl));
                }
                break;
            }
            case 'age':
                cell.appendChild(el('span', 'mono-sm muted-sm', formatAgeClock(mr.age_seconds)));
                break;
            case 'first':
                if (mr.time_to_first_approval_seconds && mr.approvers[0]) {
                    const firstApp = getUserById(mr.approvers[0].id);
                    const av = el('span', 'avatar-mini', firstApp.initials);
                    av.style.background = firstApp.color;
                    cell.append(av, el('span', 'mono-sm muted-sm', formatDuration(mr.time_to_first_approval_seconds)));
                } else {
                    cell.appendChild(el('span', 'muted-xs', '—'));
                }
                break;
            case 'approvers': {
                const stack = el('div', 'approver-stack');
                for (const ap of mr.approvers) {
                    const u = getUserById(ap.id);
                    const av = el('span', 'avatar-mini', u.initials);
                    av.style.background = u.color;
                    av.title = `Approved by ${u.name}`;
                    stack.appendChild(av);
                }
                cell.appendChild(stack);
                break;
            }
            case 'pipe':
                cell.appendChild(renderPipelineIcon(mr.pipeline));
                break;
            case 'commits':
                cell.appendChild(el('span', 'mono-sm accent-link', `${mr.commit_count} ${mr.commit_count === 1 ? 'commit' : 'commits'}`));
                break;
            case 'changes':
                cell.append(
                    el('span', 'changes-add mono-sm', `+${mr.additions}`),
                    el('span', 'changes-del mono-sm', `-${mr.deletions}`),
                );
                break;
        }
        row.appendChild(cell);
    }
    return row;
}

function renderPipelineIcon(pipeline) {
    const span = el('span', `pipe-icon pipe-${pipeline.indicator} ${pipeline.tint ? `tint-${pipeline.tint}` : ''}`);
    span.title = `Pipeline: ${pipeline.status || 'none'}`;
    if (pipeline.indicator === 'check') {
        span.innerHTML = `<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6.2"/><path d="M5.2 8.2l1.9 1.9 3.7-4"/></svg>`;
    } else if (pipeline.indicator === 'fail') {
        span.innerHTML = `<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="8" cy="8" r="6.2"/><path d="M5.7 5.7l4.6 4.6M10.3 5.7l-4.6 4.6"/></svg>`;
    } else if (pipeline.indicator === 'spinner') {
        span.innerHTML = `<span class="pipe-spin"></span>`;
    } else {
        span.innerHTML = `<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="8" cy="8" r="5.5" stroke-dasharray="3 2"/></svg>`;
    }
    return span;
}

function showDescTooltip(anchor, mdText) {
    const tip = document.getElementById('desc-tooltip');
    tip.innerHTML = renderSafeMarkdown(mdText);
    tip.hidden = false;
    const r = anchor.getBoundingClientRect();
    const left = Math.min(window.innerWidth - 380, Math.max(12, r.left));
    const top = r.bottom + 8 + tip.offsetHeight > window.innerHeight ? Math.max(12, r.top - tip.offsetHeight - 8) : r.bottom + 8;
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
}

function hideDescTooltip() {
    document.getElementById('desc-tooltip').hidden = true;
}

// --- Setup Wizard / Settings Modal (with Live Cron Parser & Working Gaussian Color Sliders) ---

function openSettingsModal(tab = 'gitlab', wizardMode = false) {
    state.settingsTab = tab;
    state.wizardMode = wizardMode;
    document.getElementById('settings-modal-title').textContent = wizardMode
        ? 'First-Run Setup Wizard'
        : 'Settings';
    document.getElementById('settings-modal-subtitle').textContent = wizardMode
        ? 'Auto-opens only when GitLab URL, group, or shared sync token is unconfigured. Reopenable anytime via Settings.'
        : 'Configure GitLab auth, live PostgreSQL cron schedules, Darcula Gaussian color sliders, CR viewer & Toggl.';

    document.getElementById('settings-modal').hidden = false;
    renderSettingsModal();
}

function closeSettingsModal() {
    document.getElementById('settings-modal').hidden = true;
    state.wizardMode = false;
}

document.querySelectorAll('#settings-nav .settings-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
        state.settingsTab = btn.dataset.stab;
        renderSettingsModal();
    });
});

function renderSettingsModal() {
    document.querySelectorAll('#settings-nav .settings-tab').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.stab === state.settingsTab);
    });
    const content = document.getElementById('settings-content');
    content.textContent = '';

    if (state.settingsTab === 'gitlab') renderSettingsGitLab(content);
    else if (state.settingsTab === 'cron') renderSettingsCron(content);
    else if (state.settingsTab === 'theme') renderSettingsTheme(content);
    else if (state.settingsTab === 'viewer') renderSettingsViewer(content);
    else if (state.settingsTab === 'toggl') renderSettingsToggl(content);
}

function renderSettingsGitLab(container) {
    const wrap = el('div', 'settings-section');
    if (state.wizardMode) {
        const callout = el('div', 'info-callout');
        callout.textContent = 'Step 1 of Setup: Connect your GitLab instance with a shared read_api/read_repository sync token for caching & Git mirrors. Reviewers optionally add their own Personal PAT for write actions.';
        wrap.appendChild(callout);
    }

    wrap.innerHTML += `
        <h3 class="settings-h3">Shared GitLab Sync Connection (Server-Side)</h3>
        <p class="muted-sm">Stored in PostgreSQL (or <code>.env</code>). Used exclusively by background workers and bare Git mirrors — never exposed to browsers.</p>
        <div class="form-grid-2">
            <label class="field"><span>GitLab Base URL</span><input id="set-gl-url" class="text-input" value="${escapeHtml(state.prefs.gitlabUrl)}"></label>
            <label class="field"><span>GitLab Group Path</span><input id="set-gl-group" class="text-input" value="${escapeHtml(state.prefs.gitlabGroup)}"></label>
            <label class="field"><span>Shared Sync Token (read_api + read_repository)</span><input id="set-gl-token" type="password" class="text-input mono-sm" value="${escapeHtml(state.prefs.sharedSyncToken)}"></label>
            <label class="field"><span>Rate Limit (GITLAB_RPS)</span><input id="set-gl-rps" type="number" class="text-input mono-sm" min="1" max="30" value="${state.prefs.gitlabRps}"></label>
            <label class="field"><span>Jira Browse URL</span><input id="set-jira-url" class="text-input" value="${escapeHtml(state.prefs.jiraUrl)}"></label>
            <label class="field"><span>Required Approvals</span><input id="set-req-app" type="number" class="text-input mono-sm" min="1" max="5" value="${state.prefs.requiredApprovals}"></label>
        </div>
        <div class="settings-inline-actions">
            <button type="button" class="btn btn-secondary btn-sm" id="btn-test-shared">Test shared connection</button>
            <span class="muted-sm" id="test-shared-out"></span>
        </div>

        <hr class="settings-divider">

        <h3 class="settings-h3">Personal GitLab PAT (Browser-Only · Write Actions)</h3>
        <p class="muted-sm">Stays in this browser only — never stored shared on the server. Required only for Approve, Request changes, inline comments, and server-synced review checkpoints. No OAuth needed.</p>
        <div class="form-grid-2">
            <label class="field"><span>Personal Access Token (api scope)</span><input id="set-pat" type="password" class="text-input mono-sm" value="${escapeHtml(state.prefs.personalPat)}"></label>
            <div class="field"><span>Identity Check</span><button type="button" class="btn btn-secondary btn-sm" id="btn-test-pat">Verify PAT (/api/v4/user)</button></div>
        </div>
        <div class="muted-sm" id="test-pat-out"></div>
    `;
    container.appendChild(wrap);

    const bindSave = (id, key, isNum = false) => {
        const input = wrap.querySelector(`#${id}`);
        input?.addEventListener('change', () => {
            state.prefs[key] = isNum ? Number(input.value) : input.value.trim();
            saveJson(PREFS_KEY, state.prefs);
        });
    };
    bindSave('set-gl-url', 'gitlabUrl');
    bindSave('set-gl-group', 'gitlabGroup');
    bindSave('set-gl-token', 'sharedSyncToken');
    bindSave('set-gl-rps', 'gitlabRps', true);
    bindSave('set-jira-url', 'jiraUrl');
    bindSave('set-req-app', 'requiredApprovals', true);
    bindSave('set-pat', 'personalPat');

    wrap.querySelector('#btn-test-shared').addEventListener('click', () => {
        const out = wrap.querySelector('#test-shared-out');
        out.textContent = 'Connected to GitLab 17.6 · Group "platform" (4 projects) reachable.';
        out.className = 'status-text-ok';
    });
    wrap.querySelector('#btn-test-pat').addEventListener('click', () => {
        const out = wrap.querySelector('#test-pat-out');
        const me = getUserById(state.prefs.selectedUserId || 1);
        out.textContent = `Verified as ${me.name} (@${me.username}) · Write actions & server checkpoints enabled.`;
        out.className = 'status-text-ok';
    });
}

function renderSettingsCron(container) {
    const wrap = el('div', 'settings-section');

    const vpnWarn = el('div', 'warn-callout');
    vpnWarn.innerHTML = `
        <strong>VPN Requirement Warning:</strong> Scheduled cron jobs communicate directly with your internal GitLab instance. <strong>Crons will NOT run successfully while the VPN is down.</strong> Whenever a scheduled run fails due to VPN/GitLab unreachability, all online users are alerted automatically in the dashboard header.
    `;
    wrap.appendChild(vpnWarn);

    const jobs = [
        { key: 'nightly_sync', title: 'Nightly Open-MR Sync & Retention', presets: ['0 3 * * *', '0 3 * * 1-5', '0 */6 * * *'] },
        { key: 'rank_users',   title: 'Daily User Ranking',               presets: ['33 4 * * *', '0 5 * * 1-5', '15 2 * * 1'] },
    ];

    for (const job of jobs) {
        const cfg = state.prefs.crons[job.key];
        const card = el('div', 'cron-card');

        const head = el('div', 'cron-card-head');
        head.append(
            el('div', '', ''),
            el('label', 'mini-check'),
        );
        head.firstElementChild.append(
            el('strong', '', job.title),
            el('div', 'mono-sm muted-sm', `php bin/console ${cfg.command}`),
        );
        const enCb = document.createElement('input');
        enCb.type = 'checkbox';
        enCb.checked = cfg.enabled;
        enCb.addEventListener('change', () => {
            cfg.enabled = enCb.checked;
            saveJson(PREFS_KEY, state.prefs);
            showToast(`${job.title} ${cfg.enabled ? 'enabled' : 'paused'} (live — no container restart needed)`, 'info');
        });
        head.lastElementChild.append(enCb, document.createTextNode('Enabled'));

        const inputRow = el('div', 'cron-input-row');
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'text-input mono-lg';
        input.value = cfg.expression;
        input.setAttribute('aria-label', `${job.title} cron expression`);

        const presetsWrap = el('div', 'cron-presets');
        job.presets.forEach((p) => {
            const pBtn = el('button', 'btn btn-ghost btn-xs mono-sm', p);
            pBtn.type = 'button';
            pBtn.addEventListener('click', () => {
                input.value = p;
                input.dispatchEvent(new Event('input'));
            });
            presetsWrap.appendChild(pBtn);
        });
        inputRow.append(input, presetsWrap);

        const humanBox = el('div', 'cron-human-box');
        const updateHuman = () => {
            const res = describeCron(input.value);
            humanBox.classList.toggle('is-invalid', !res.valid);
            humanBox.textContent = '';
            humanBox.appendChild(el('div', 'cron-human-phrase', res.text));
            if (res.valid && res.nextRun) {
                humanBox.appendChild(el('div', 'cron-next-run mono-sm', `Next scheduled run: ${res.nextRun}`));
                cfg.expression = input.value.trim();
                saveJson(PREFS_KEY, state.prefs);
            }
        };
        input.addEventListener('input', updateHuman);
        updateHuman();

        card.append(head, inputRow, humanBox);
        wrap.appendChild(card);
    }

    container.appendChild(wrap);
}

function renderSettingsTheme(container) {
    const wrap = el('div', 'settings-section');

    const headRow = el('div', 'theme-top-row');
    headRow.appendChild(el('h3', 'settings-h3', 'Theme Presets'));
    const resetBtn = el('button', 'btn btn-ghost btn-xs', 'Reset to Darcula default');
    resetBtn.type = 'button';
    resetBtn.addEventListener('click', () => {
        const tokens = { ...THEME_PRESETS.darcula.tokens };
        state.theme = { preset: 'darcula', tokens, baseHsl: buildBaseHsl(tokens) };
        applyThemeTokens(state.theme.tokens);
        saveThemeState(state.theme);
        renderSettingsModal();
        showToast('Restored Darcula default theme', 'info');
    });
    headRow.appendChild(resetBtn);
    wrap.appendChild(headRow);

    // Preset selector grid
    const presetGrid = el('div', 'preset-grid');
    for (const [key, preset] of Object.entries(THEME_PRESETS)) {
        const btn = el('button', `preset-card ${state.theme.preset === key ? 'is-active' : ''}`);
        btn.type = 'button';
        const swatches = el('div', 'preset-swatches');
        ['--bg', '--panel', '--text', '--accent', '--ok', '--fail', '--warn'].forEach((tk) => {
            const sw = el('span', 'swatch-dot');
            sw.style.background = preset.tokens[tk];
            swatches.appendChild(sw);
        });
        btn.append(
            swatches,
            el('div', 'preset-name', preset.name),
            el('div', 'preset-sub', preset.subtitle),
        );
        btn.addEventListener('click', () => {
            const tokens = { ...preset.tokens };
            state.theme = { preset: key, tokens, baseHsl: buildBaseHsl(tokens) };
            applyThemeTokens(state.theme.tokens);
            saveThemeState(state.theme);
            renderSettingsModal();
        });
        presetGrid.appendChild(btn);
    }
    wrap.appendChild(presetGrid);

    wrap.appendChild(el('h3', 'settings-h3', 'Gaussian Lightness Sliders (Fine Extremes, Coarse Mid-Tones)'));
    wrap.appendChild(el('p', 'muted-sm', 'Each bell curve visualizes sensitivity dL/du from pure black (left) to pure white (right). Dragging near pure black or pure white gives ultra-fine control for dark surfaces and subtle highlights.'));

    const slidersGrid = el('div', 'gaussian-grid');
    const canvasDrawers = [];

    for (const meta of TOKEN_META) {
        const currentHex = state.theme.tokens[meta.key];
        const base = state.theme.baseHsl[meta.key] || hexToHsl(currentHex);
        const currentL = hexToHsl(currentHex).l;
        const initialU = lightnessToSlider(currentL);

        const card = el('div', 'gaussian-card');
        const top = el('div', 'gaussian-card-head');
        const swatch = el('span', 'token-swatch');
        swatch.style.background = currentHex;
        const hexReadout = el('span', 'mono-sm token-hex', currentHex.toUpperCase());
        const lReadout = el('span', 'muted-xs mono-sm', `L=${Math.round(currentL * 100)}%`);

        const titleCol = el('div', 'gaussian-title-col');
        titleCol.append(el('strong', '', meta.label), el('span', 'mono-xs muted-sm', meta.key));

        top.append(swatch, titleCol, lReadout, hexReadout);

        const curveCanvas = document.createElement('canvas');
        curveCanvas.className = 'gaussian-canvas';
        curveCanvas.height = 44;

        const range = document.createElement('input');
        range.type = 'range';
        range.className = 'gaussian-range';
        range.min = '0';
        range.max = '1000';
        range.step = '1';
        range.value = String(Math.round(initialU * 1000));
        range.setAttribute('aria-label', `${meta.label} Gaussian lightness slider`);

        // Track gradient reflecting true Gaussian lightness progression black -> hue -> white
        const midHex = hslToHex(base.h, base.s, 0.5);
        range.style.background = `linear-gradient(90deg, #000000 0%, ${hslToHex(base.h, base.s, 0.12)} 25%, ${midHex} 50%, ${hslToHex(base.h, base.s, 0.88)} 75%, #ffffff 100%)`;

        const redraw = (uVal, hexVal) => {
            drawGaussianCurve(curveCanvas, uVal, hexVal, state.theme.tokens['--accent']);
        };

        range.addEventListener('input', () => {
            const u = Number(range.value) / 1000;
            const mappedL = sliderToLightness(u);
            const nextHex = hslToHex(base.h, base.s, mappedL);
            state.theme.tokens[meta.key] = nextHex;
            state.theme.preset = 'custom';
            applyThemeTokens(state.theme.tokens);
            saveThemeState(state.theme);

            swatch.style.background = nextHex;
            hexReadout.textContent = nextHex.toUpperCase();
            lReadout.textContent = `L=${Math.round(mappedL * 100)}%`;
            redraw(u, nextHex);
        });

        const ends = el('div', 'gaussian-ends muted-xs');
        ends.append(
            el('span', '', 'Black (fine)'),
            el('span', '', 'Mid-tone (fast)'),
            el('span', '', 'White (fine)'),
        );

        card.append(top, curveCanvas, range, ends);
        slidersGrid.appendChild(card);
        canvasDrawers.push(() => redraw(Number(range.value) / 1000, state.theme.tokens[meta.key]));
    }

    wrap.appendChild(slidersGrid);
    container.appendChild(wrap);

    requestAnimationFrame(() => canvasDrawers.forEach((fn) => fn()));
}

function renderSettingsViewer(container) {
    const wrap = el('div', 'settings-section');
    wrap.innerHTML = `
        <h3 class="settings-h3">Sublime-Style Minimap</h3>
        <p class="muted-sm">Minimap visualizes progressive diff caching toward 100% and stays interactive for click/drag navigation even after 100% load.</p>
        <div class="seg-control" id="set-minimap-pos">
            <button type="button" class="seg-option ${state.prefs.minimapPosition === 'left' ? 'active' : ''}" data-pos="left">Left</button>
            <button type="button" class="seg-option ${state.prefs.minimapPosition === 'right' ? 'active' : ''}" data-pos="right">Right</button>
            <button type="button" class="seg-option ${state.prefs.minimapPosition === 'hidden' ? 'active' : ''}" data-pos="hidden">Hidden</button>
        </div>

        <h3 class="settings-h3" style="margin-top:18px;">Default Diff Stream Mode</h3>
        <div class="seg-control" id="set-diff-mode">
            <button type="button" class="seg-option ${state.prefs.defaultDiffMode === 'commits' ? 'active' : ''}" data-dm="commits">Commit-by-commit (vertical)</button>
            <button type="button" class="seg-option ${state.prefs.defaultDiffMode === 'squashed' ? 'active' : ''}" data-dm="squashed">Squashed MR diff</button>
        </div>

        <h3 class="settings-h3" style="margin-top:18px;">Diff Layout (Unified vs. Side-by-side)</h3>
        <p class="muted-sm">Choose single-column unified diffs or aligned two-column side-by-side diffs. Saved in <code>localStorage</code> and also switchable directly in the CR Viewer toolbar.</p>
        <div class="seg-control" id="set-diff-layout">
            <button type="button" class="seg-option ${(state.prefs.diffLayout || 'unified') === 'unified' ? 'active' : ''}" data-dl="unified">Unified</button>
            <button type="button" class="seg-option ${state.prefs.diffLayout === 'split' ? 'active' : ''}" data-dl="split">Side-by-side</button>
        </div>

        <h3 class="settings-h3" style="margin-top:18px;">Test File Patterns</h3>
        <p class="muted-sm">Files matching any pattern below are grouped after a distinct <strong>TESTS START</strong> separator within each commit and omit Cobertura coverage bars.</p>
        <label class="field">
            <span>Comma-separated patterns</span>
            <input type="text" id="set-test-patterns" class="text-input mono-sm" value="${escapeHtml(state.prefs.testPatterns.join(', '))}">
        </label>
    `;
    container.appendChild(wrap);

    wrap.querySelectorAll('#set-minimap-pos .seg-option').forEach((btn) => {
        btn.addEventListener('click', () => {
            state.prefs.minimapPosition = btn.dataset.pos;
            saveJson(PREFS_KEY, state.prefs);
            renderSettingsModal();
            showToast(`Minimap position set to ${btn.dataset.pos}`, 'info');
        });
    });
    wrap.querySelectorAll('#set-diff-mode .seg-option').forEach((btn) => {
        btn.addEventListener('click', () => {
            state.prefs.defaultDiffMode = btn.dataset.dm;
            saveJson(PREFS_KEY, state.prefs);
            renderSettingsModal();
        });
    });
    wrap.querySelectorAll('#set-diff-layout .seg-option').forEach((btn) => {
        btn.addEventListener('click', () => {
            state.prefs.diffLayout = btn.dataset.dl;
            saveJson(PREFS_KEY, state.prefs);
            renderSettingsModal();
            showToast(`CR Viewer diff layout set to ${btn.dataset.dl === 'split' ? 'Side-by-side' : 'Unified'}`, 'info');
        });
    });
    wrap.querySelector('#set-test-patterns').addEventListener('change', (e) => {
        state.prefs.testPatterns = e.target.value.split(',').map((s) => s.trim()).filter(Boolean);
        saveJson(PREFS_KEY, state.prefs);
        showToast('Updated CR Viewer test file patterns', 'info');
    });
}

function renderSettingsToggl(container) {
    const wrap = el('div', 'settings-section');
    wrap.innerHTML = `
        <h3 class="settings-h3">Toggl Track Integration (Per-User)</h3>
        <p class="muted-sm">Timer auto-starts when opening an MR, auto-pauses when switching/leaving MRs, and auto-resumes on return. Rounds per review round using <code>max(15 min, ceil(total minutes))</code>.</p>
        <div class="form-grid-2">
            <label class="field"><span>Toggl API Token</span><input id="tgl-token" type="password" class="text-input mono-sm" value="${escapeHtml(state.togglConfig.token)}"></label>
            <label class="field"><span>Default Workspace</span><input id="tgl-ws" class="text-input" value="${escapeHtml(state.togglConfig.workspace)}"></label>
            <label class="field"><span>Default Project</span><input id="tgl-proj" class="text-input" value="${escapeHtml(state.togglConfig.defaultProject)}"></label>
            <label class="field"><span>Default Tags</span><input id="tgl-tags" class="text-input" value="${escapeHtml(state.togglConfig.defaultTags)}"></label>
        </div>

        <hr class="settings-divider">
        <h3 class="settings-h3">User-Defined Toggl Entry Templates</h3>
        <p class="muted-sm">Placeholders: <code>{jira}</code>, <code>{mr_iid}</code>, <code>{mr_title}</code>, <code>{project}</code>, <code>{extra}</code></p>
        <div class="tpl-list" id="tgl-tpl-list"></div>

        <form class="tpl-add-form" id="tgl-tpl-add">
            <input type="text" id="new-tpl-name" class="text-input" placeholder="Template name (e.g. Hotfix CR)" required>
            <input type="text" id="new-tpl-proj" class="text-input" placeholder="Project (e.g. maintenance)" required>
            <input type="text" id="new-tpl-desc" class="text-input mono-sm" placeholder="Pattern (e.g. {jira} {extra})" required>
            <input type="text" id="new-tpl-tags" class="text-input" placeholder="Tags (e.g. hotfix, cr)">
            <button type="submit" class="btn btn-primary btn-sm">Add template</button>
        </form>
    `;
    container.appendChild(wrap);

    const bindCfg = (id, key) => {
        wrap.querySelector(`#${id}`).addEventListener('change', (e) => {
            state.togglConfig[key] = e.target.value.trim();
            saveTogglConfig(state.togglConfig);
        });
    };
    bindCfg('tgl-token', 'token');
    bindCfg('tgl-ws', 'workspace');
    bindCfg('tgl-proj', 'defaultProject');
    bindCfg('tgl-tags', 'defaultTags');

    const tplList = wrap.querySelector('#tgl-tpl-list');
    for (const tpl of state.togglConfig.templates) {
        const row = el('div', 'tpl-row');
        row.append(
            el('div', 'tpl-row-info', ''),
        );
        row.firstElementChild.append(
            el('strong', '', tpl.name),
            el('span', 'pill-micro', tpl.project),
            el('div', 'mono-sm muted-sm', `${tpl.description}  ·  tags: ${tpl.tags || 'none'}`),
        );
        if (state.togglConfig.templates.length > 1) {
            const del = el('button', 'btn btn-ghost btn-xs', 'Remove');
            del.type = 'button';
            del.addEventListener('click', () => {
                state.togglConfig.templates = state.togglConfig.templates.filter((t) => t.id !== tpl.id);
                saveTogglConfig(state.togglConfig);
                renderSettingsModal();
            });
            row.appendChild(del);
        }
        tplList.appendChild(row);
    }

    wrap.querySelector('#tgl-tpl-add').addEventListener('submit', (e) => {
        e.preventDefault();
        state.togglConfig.templates.push({
            id: `tpl-${Date.now()}`,
            name: wrap.querySelector('#new-tpl-name').value.trim(),
            project: wrap.querySelector('#new-tpl-proj').value.trim(),
            description: wrap.querySelector('#new-tpl-desc').value.trim(),
            tags: wrap.querySelector('#new-tpl-tags').value.trim(),
        });
        saveTogglConfig(state.togglConfig);
        renderSettingsModal();
        showToast('Added Toggl entry template', 'ok');
    });
}

// --- Full Render & Boot ---

function renderAll() {
    applySidebarLayout();
    renderColRequestBadge();
    renderSystemBanner();
    renderWorkspace();
    renderSidebar();
}

initTopbar();
renderAll();
