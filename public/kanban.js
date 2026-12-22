// 3-Column Reviewer Kanban pure classification/ordering helpers & renderer.
// Owner-locked left-to-right column order:
//   1. Rejected (waiting for fixes)     [left]
//   2. Needs my review                  [middle: Returned pinned at top + Show/Hide Drafts]
//   3. Approved (Standup)               [right: includes merged MRs + Clear approved]

export const KANBAN_COLUMN_ORDER = ['rejected', 'needs_review', 'approved'];

export const VIEW_STORAGE_KEY = 'cr-dashboard-view-v3';
export const SHOW_STALE_STORAGE_KEY = 'cr-dashboard-show-stale-v3';
export const VIEW_TABLE = 'table';
export const VIEW_KANBAN = 'kanban';

export function loadShowStale(storage = getLocalStorage()) {
    try {
        const raw = storage ? storage.getItem(SHOW_STALE_STORAGE_KEY) : null;
        return raw === '1' || raw === 'true';
    } catch {
        return false;
    }
}

export function saveShowStale(showStale, storage = getLocalStorage()) {
    const normalized = Boolean(showStale);
    try {
        if (storage) {
            storage.setItem(SHOW_STALE_STORAGE_KEY, normalized ? '1' : '0');
        }
    } catch {
        // Ignore storage errors
    }
    return normalized;
}

export function loadWorkspaceView(storage = getLocalStorage()) {
    try {
        const raw = storage ? storage.getItem(VIEW_STORAGE_KEY) : null;
        return raw === VIEW_KANBAN ? VIEW_KANBAN : VIEW_TABLE;
    } catch {
        return VIEW_TABLE;
    }
}

export function saveWorkspaceView(view, storage = getLocalStorage()) {
    const normalized = view === VIEW_KANBAN ? VIEW_KANBAN : VIEW_TABLE;
    try {
        if (storage) {
            storage.setItem(VIEW_STORAGE_KEY, normalized);
        }
    } catch {
        // Ignore storage errors
    }
    return normalized;
}

/**
 * Pure helper to prepare Kanban columns from an API `/api/data` or `/api/kanban`
 * payload for given `hideDrafts` and `showStale` settings. Guarantees:
 *  - Stale MRs (>60 days old) are excluded from `needs_review` by default unless `showStale` is true.
 *  - Returned-after-changes MRs are pinned strictly above untouched MRs in `needs_review`.
 *  - Draft MRs are filtered out of `needs_review` (and `authored`) when `hideDrafts` is true.
 *  - Approved (Standup) keeps open, stale, and already-merged MRs (approval takes precedence).
 */
export function prepareKanbanColumns(kanbanPayload, hideDrafts = false, showStale = false) {
    if (!kanbanPayload || typeof kanbanPayload !== 'object') {
        return {
            rejected: [],
            needsReturned: [],
            needsUntouched: [],
            approved: [],
            authored: [],
            standupClearedAt: null,
            staleNeedsReviewCount: 0,
        };
    }

    const rejected = Array.isArray(kanbanPayload.rejected) ? [...kanbanPayload.rejected] : [];
    const rawNeeds = Array.isArray(kanbanPayload.needs_review) ? kanbanPayload.needs_review : [];
    const filteredNeeds = rawNeeds.filter((mr) => {
        if (hideDrafts && mr.draft === true) return false;
        if (!showStale && mr.stale === true) return false;
        return true;
    });

    const needsReturned = filteredNeeds.filter((mr) => mr.returned_after_changes === true);
    const needsUntouched = filteredNeeds.filter((mr) => mr.returned_after_changes !== true);

    const approved = Array.isArray(kanbanPayload.approved_standup) ? [...kanbanPayload.approved_standup] : [];
    const rawAuthored = Array.isArray(kanbanPayload.authored) ? kanbanPayload.authored : [];
    const authored = hideDrafts ? rawAuthored.filter((mr) => mr.draft !== true) : [...rawAuthored];
    const staleCountFromPayload = Number(kanbanPayload.stale_needs_review_count);
    const staleNeedsReviewCount = Number.isFinite(staleCountFromPayload) && staleCountFromPayload >= 0
        ? staleCountFromPayload
        : rawNeeds.filter((mr) => mr.stale === true).length;

    return {
        rejected,
        needsReturned,
        needsUntouched,
        approved,
        authored,
        standupClearedAt: kanbanPayload.standup_cleared_at || null,
        staleNeedsReviewCount,
    };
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

function formatCompactDuration(seconds) {
    if (seconds == null || !Number.isFinite(Number(seconds))) {
        return '—';
    }
    const s = Math.max(0, Math.floor(Number(seconds)));
    if (s < 3600) {
        return `${Math.max(1, Math.floor(s / 60))}m`;
    }
    if (s < 86400) {
        return `${Math.floor(s / 3600)}h`;
    }
    return `${Math.floor(s / 86400)}d`;
}

function stripJiraPrefix(title, ticket) {
    const raw = title || '';
    if (!ticket || !raw.startsWith(ticket)) {
        return raw;
    }
    const rest = raw.slice(ticket.length).replace(/^\s*[-–:]\s*/, '');
    return rest || raw;
}

/**
 * Renders the 3-column Kanban board in the owner-locked left-to-right order:
 * Rejected -> Needs my review -> Approved (Standup).
 */
export function renderKanbanBoard(container, {
    data,
    userId,
    hideDrafts,
    showStale = false,
    showAuthoredStrip,
    jiraUrl,
    busyMrIds,
    onSelectUser,
    onToggleHideDrafts,
    onToggleShowStale,
    onToggleAuthoredStrip,
    onClearApproved,
    onApproveMr,
    onRequestChangesMr,
    onOpenMr,
    getMrTimerElapsed,
    getMrSeenCount,
    renderPipeline,
    avatarImage,
}) {
    container.textContent = '';

    // When "Everyone" is selected, offer a clean one-click reviewer picker
    if (!userId) {
        const prompt = el('div', 'kanban-empty-user');
        prompt.append(
            el('h2', 'kanban-empty-title', 'Select a reviewer for the 3-Column Kanban'),
            el(
                'p',
                'muted-sm',
                'Kanban classifies MRs relative to your personal review queue (Rejected, Needs my review with Returned pinned at top, Approved Standup). Pick a reviewer below or switch to Table view.',
            ),
        );
        const picks = el('div', 'user-quick-picks');
        for (const user of (data && data.users) || []) {
            const btn = el('button', 'btn btn-secondary btn-sm');
            btn.type = 'button';
            btn.dataset.quickUserId = String(user.id);
            btn.append(avatarImage(user, 'avatar'), document.createTextNode(user.name));
            btn.addEventListener('click', () => onSelectUser(String(user.id)));
            picks.appendChild(btn);
        }
        prompt.appendChild(picks);
        container.appendChild(prompt);
        return;
    }

    const activeUser = ((data && data.users) || []).find((u) => String(u.id) === String(userId)) || {
        id: Number(userId),
        name: `User #${userId}`,
    };

    const cols = prepareKanbanColumns(data && data.kanban, hideDrafts, showStale);

    // Sub-toolbar above the 3 columns
    const toolbar = el('div', 'surface-toolbar kanban-toolbar');
    const left = el('div', 'toolbar-left kanban-toolbar-left');
    left.append(
        el('span', 'toolbar-heading', `${activeUser.name}'s Review Board`),
        el('span', 'toolbar-hint', 'Click any MR card to open the smooth CR Viewer'),
    );
    const right = el('div', 'toolbar-right kanban-toolbar-right');
    if (cols.authored.length > 0) {
        const authBtn = el(
            'button',
            `btn btn-ghost btn-sm ${showAuthoredStrip ? 'is-active' : ''}`,
            `My authored MRs (${cols.authored.length})`,
        );
        authBtn.type = 'button';
        authBtn.id = 'btn-kanban-authored-toggle';
        authBtn.addEventListener('click', onToggleAuthoredStrip);
        right.appendChild(authBtn);
    }
    toolbar.append(left, right);
    container.appendChild(toolbar);

    const cardOpts = (mr) => ({
        jiraUrl,
        busy: busyMrIds && busyMrIds.has(mr.id),
        onApproveMr,
        onRequestChangesMr,
        onOpenMr,
        elapsedSec: getMrTimerElapsed ? getMrTimerElapsed(mr.id) : 0,
        seenCount: getMrSeenCount ? getMrSeenCount(mr.id) : 0,
        renderPipeline,
        avatarImage,
    });

    // Optional collapsible Authored-by-me strip
    if (showAuthoredStrip && cols.authored.length > 0) {
        const strip = el('div', 'authored-strip');
        strip.appendChild(el('div', 'authored-strip-label', `Authored by ${activeUser.name} (${cols.authored.length})`));
        const list = el('div', 'authored-strip-cards');
        for (const mr of cols.authored) {
            list.appendChild(buildKanbanCard(mr, 'authored', cardOpts(mr)));
        }
        strip.appendChild(list);
        container.appendChild(strip);
    }

    const board = el('div', 'kanban-grid');
    board.id = 'kanban-grid';

    // Column 1 (LEFT): Rejected (waiting for fixes)
    const colRejected = el('section', 'kanban-col');
    colRejected.dataset.col = 'rejected';
    colRejected.setAttribute('aria-label', 'Rejected');
    const rejHead = el('div', 'kanban-col-head');
    const rejTitleWrap = el('div', 'kanban-col-title-wrap');
    rejTitleWrap.append(
        el('span', 'col-dot dot-fail'),
        el('h2', 'kanban-col-title', 'Rejected (waiting for fixes)'),
        el('span', 'col-count', String(cols.rejected.length)),
    );
    rejHead.append(rejTitleWrap);
    colRejected.appendChild(rejHead);

    const rejBody = el('div', 'kanban-col-body');
    if (cols.rejected.length === 0) {
        rejBody.appendChild(el('div', 'kanban-col-empty', 'No MRs currently waiting on author fixes.'));
    } else {
        for (const mr of cols.rejected) {
            rejBody.appendChild(buildKanbanCard(mr, 'rejected', cardOpts(mr)));
        }
    }
    colRejected.appendChild(rejBody);

    // Column 2 (MIDDLE): Needs my review (Returned pinned at top + Show stale & Show/Hide Drafts toggles)
    const colNeeds = el('section', 'kanban-col');
    colNeeds.dataset.col = 'needs_review';
    colNeeds.setAttribute('aria-label', 'Needs my review');
    const needsHead = el('div', 'kanban-col-head');
    const needsTitleWrap = el('div', 'kanban-col-title-wrap');
    needsTitleWrap.append(
        el('span', 'col-dot dot-accent'),
        el('h2', 'kanban-col-title', 'Needs my review'),
        el('span', 'col-count', String(cols.needsReturned.length + cols.needsUntouched.length)),
    );
    const needsControls = el('div', 'kanban-col-controls');
    const staleBtn = el('button', `btn btn-ghost btn-xs kanban-stale-toggle${showStale ? ' is-active' : ''}`);
    staleBtn.type = 'button';
    staleBtn.id = 'btn-kanban-stale-toggle';
    staleBtn.setAttribute('aria-pressed', String(Boolean(showStale)));
    staleBtn.textContent = showStale
        ? 'Hide stale'
        : (cols.staleNeedsReviewCount > 0 ? `Show stale (${cols.staleNeedsReviewCount})` : 'Show stale');
    staleBtn.title = 'Show or hide stale MRs (>60 days old) in Needs my review';
    if (onToggleShowStale) {
        staleBtn.addEventListener('click', onToggleShowStale);
    }
    const draftsBtn = el('button', 'btn btn-ghost btn-xs kanban-drafts-toggle');
    draftsBtn.type = 'button';
    draftsBtn.id = 'btn-kanban-drafts-toggle';
    draftsBtn.setAttribute('aria-pressed', String(!hideDrafts));
    draftsBtn.textContent = hideDrafts ? 'Show drafts' : 'Hide drafts';
    draftsBtn.title = 'Toggle visibility of Draft MRs in Needs my review';
    draftsBtn.addEventListener('click', onToggleHideDrafts);
    needsControls.append(staleBtn, draftsBtn);
    needsHead.append(needsTitleWrap, needsControls);
    colNeeds.appendChild(needsHead);

    const needsBody = el('div', 'kanban-col-body');
    if (cols.needsReturned.length > 0) {
        needsBody.appendChild(el(
            'div',
            'kanban-subhead is-returned',
            `Returned after changes (${cols.needsReturned.length}) · pinned`,
        ));
        for (const mr of cols.needsReturned) {
            needsBody.appendChild(buildKanbanCard(mr, 'returned', cardOpts(mr)));
        }
    }
    if (cols.needsUntouched.length > 0) {
        if (cols.needsReturned.length > 0) {
            needsBody.appendChild(el('div', 'kanban-subhead', `New / untouched (${cols.needsUntouched.length})`));
        }
        for (const mr of cols.needsUntouched) {
            needsBody.appendChild(buildKanbanCard(mr, 'new', cardOpts(mr)));
        }
    }
    if (cols.needsReturned.length === 0 && cols.needsUntouched.length === 0) {
        needsBody.appendChild(el('div', 'kanban-col-empty', 'Inbox zero — no MRs waiting for your review.'));
    }
    colNeeds.appendChild(needsBody);

    // Column 3 (RIGHT): Approved (Standup) with Clear approved button
    const colApproved = el('section', 'kanban-col');
    colApproved.dataset.col = 'approved';
    colApproved.setAttribute('aria-label', 'Approved (Standup)');
    const appHead = el('div', 'kanban-col-head');
    const appTitleWrap = el('div', 'kanban-col-title-wrap');
    appTitleWrap.append(
        el('span', 'col-dot dot-ok'),
        el('h2', 'kanban-col-title', 'Approved (Standup)'),
        el('span', 'col-count', String(cols.approved.length)),
    );
    const clearBtn = el('button', 'btn btn-ghost btn-xs', 'Clear approved');
    clearBtn.type = 'button';
    clearBtn.id = 'btn-clear-approved';
    clearBtn.disabled = cols.approved.length === 0;
    clearBtn.title = 'Clear standup list (removes current & merged approved MRs from this column)';
    clearBtn.addEventListener('click', onClearApproved);
    appHead.append(appTitleWrap, clearBtn);
    colApproved.appendChild(appHead);

    const appBody = el('div', 'kanban-col-body');
    if (cols.approved.length === 0) {
        appBody.appendChild(el(
            'div',
            'kanban-col-empty',
            'Standup shelf cleared. MRs you approve appear here (even after merge) until cleared.',
        ));
    } else {
        for (const mr of cols.approved) {
            appBody.appendChild(buildKanbanCard(mr, 'approved', cardOpts(mr)));
        }
    }
    colApproved.appendChild(appBody);

    // Strictly locked left-to-right order: Rejected -> Needs my review -> Approved (Standup)
    board.append(colRejected, colNeeds, colApproved);
    container.appendChild(board);
}

function formatClockMini(seconds) {
    const s = Math.max(0, Math.floor(seconds));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

/**
 * Formats a GitLab pipeline summary into a compact Kanban CI status pill.
 * Returns null when the MR has no pipeline yet.
 */
export function formatCiPill(pipeline) {
    if (!pipeline || typeof pipeline !== 'object') {
        return null;
    }
    const status = String(pipeline.status || '').trim().toLowerCase();
    const indicator = String(pipeline.indicator || '').trim().toLowerCase();
    if (!status && (!indicator || indicator === 'none')) {
        return null;
    }
    if (status === 'success' || (!status && indicator === 'check')) {
        return { label: 'CI: pass', cls: 'pill-ci-pass', running: false };
    }
    if (status === 'failed' || (!status && indicator === 'cross')) {
        return { label: 'CI: fail', cls: 'pill-ci-fail', running: false };
    }
    if (status === 'running' || status === 'preparing' || (!status && indicator === 'spinner')) {
        return { label: 'CI: running', cls: 'pill-ci-running', running: true };
    }
    if (status === 'pending' || status === 'created' || status === 'waiting_for_resource' || status === 'scheduled') {
        return { label: 'CI: pending', cls: 'pill-ci-pending', running: false };
    }
    if (status === 'canceled' || status === 'cancelled') {
        return { label: 'CI: canceled', cls: 'pill-ci-muted', running: false };
    }
    if (status === 'skipped' || status === 'manual') {
        return { label: `CI: ${status}`, cls: 'pill-ci-muted', running: false };
    }
    return { label: `CI: ${status || indicator}`, cls: 'pill-ci-muted', running: false };
}

function buildKanbanCard(mr, variant, {
    jiraUrl,
    onOpenMr,
    elapsedSec,
    seenCount,
    avatarImage,
}) {
    const card = el(
        'article',
        `k-card k-variant-${variant}${mr.state === 'merged' ? ' is-merged' : ''}`,
    );
    card.dataset.mrId = String(mr.id);
    card.dataset.variant = variant;
    card.tabIndex = 0;

    if (onOpenMr) {
        card.addEventListener('click', (e) => {
            if (e.target.closest('button, a')) return;
            onOpenMr(mr);
        });
        card.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onOpenMr(mr);
            }
        });
    }

    const main = el('div', 'k-card-main');

    // Top row: project avatar + Jira + !iid on left; diff +/- + age on right
    const top = el('div', 'k-card-top');
    const ids = el('div', 'k-card-ids');
    if (mr.project) {
        const projAv = avatarImage(mr.project, 'project-avatar');
        projAv.title = mr.project.path_with_namespace || mr.project.name || '';
        ids.appendChild(projAv);
    }
    if (mr.jira_ticket) {
        if (jiraUrl) {
            const jLink = el('a', 'k-jira-link mono-key', mr.jira_ticket);
            jLink.href = jiraUrl + mr.jira_ticket;
            jLink.target = '_blank';
            jLink.rel = 'noopener noreferrer';
            ids.appendChild(jLink);
        } else {
            ids.appendChild(el('span', 'k-jira-link mono-key', mr.jira_ticket));
        }
    }
    ids.appendChild(el('span', 'muted-xs mono-sm', `!${mr.iid}`));

    const topRight = el('div', 'k-card-right');
    if (mr.additions != null || mr.deletions != null) {
        topRight.append(
            el('span', 'changes-add mono-sm', `+${mr.additions ?? 0}`),
            el('span', 'changes-del mono-sm', `-${mr.deletions ?? 0}`),
        );
    }
    topRight.appendChild(el('span', 'muted-xs mono-sm', formatCompactDuration(mr.age_seconds)));
    top.append(ids, topRight);

    // Title opens Smooth CR Viewer on normal click (Ctrl/Cmd/middle-click opens GitLab)
    const titleWrap = el('h3', 'k-card-title');
    const cleanTitle = stripJiraPrefix(mr.title, mr.jira_ticket);
    const titleLink = el('a', 'k-card-title-link', cleanTitle);
    titleLink.href = mr.web_url || '#';
    titleLink.title = cleanTitle;
    titleLink.target = '_blank';
    titleLink.rel = 'noopener noreferrer';
    if (onOpenMr) {
        titleLink.addEventListener('click', (e) => {
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
            e.preventDefault();
            e.stopPropagation();
            onOpenMr(mr);
        });
    }
    titleWrap.appendChild(titleLink);

    // Status & CI pills (compact single flex-wrap strip)
    const badges = el('div', 'k-card-badges');
    const ci = formatCiPill(mr.pipeline);
    if (ci) {
        const ciTag = mr.pipeline && mr.pipeline.url ? 'a' : 'span';
        const ciEl = el(ciTag, `status-pill pill-ci ${ci.cls}`, ci.label);
        if (ciTag === 'a') {
            ciEl.href = mr.pipeline.url;
            ciEl.target = '_blank';
            ciEl.rel = 'noopener noreferrer';
            ciEl.addEventListener('click', (e) => e.stopPropagation());
        }
        ciEl.title = `Pipeline: ${mr.pipeline.status || ci.label}`;
        badges.appendChild(ciEl);
    }
    if (variant === 'returned') {
        const delta = mr.new_commits_since_review || 1;
        badges.appendChild(el(
            'span',
            'status-pill pill-returned',
            `Returned after changes · +${delta}`,
        ));
    }
    if (mr.state === 'merged') {
        badges.appendChild(el('span', 'status-pill pill-merged', 'Merged'));
    }
    if (typeof mr.commits_behind_target === 'number' && mr.commits_behind_target > 0) {
        const cls = mr.commits_behind_target > 5 ? 'pill-fail' : 'pill-warn';
        badges.appendChild(el('span', `status-pill ${cls} pill-behind`, `-${mr.commits_behind_target} behind`));
    }
    if (mr.draft) {
        badges.appendChild(el('span', 'status-pill pill-dim', 'Draft'));
    }
    if (mr.needs_rebase) {
        badges.appendChild(el('span', 'status-pill pill-fail', 'Rebase'));
    }
    if (mr.stale) {
        badges.appendChild(el('span', 'status-pill pill-warn', 'Stale'));
    }
    if (mr.unresolved_discussions > 0) {
        const label = variant === 'approved'
            ? `${mr.unresolved_discussions} open disc · Approved`
            : `${mr.unresolved_discussions} unresolved`;
        badges.appendChild(el('span', 'status-pill pill-purple', label));
    }
    if (mr.ready && mr.state === 'opened') {
        badges.appendChild(el('span', 'status-pill pill-ok', 'Ready'));
    }
    if (seenCount > 0) {
        badges.appendChild(el('span', 'status-pill pill-seen-progress mono-sm', `${seenCount} seen`));
    }
    if (elapsedSec > 0) {
        badges.appendChild(el('span', 'status-pill pill-timer mono-sm', `⏸ ${formatClockMini(elapsedSec)}`));
    }

    main.append(top, titleWrap);
    if (badges.children.length > 0) {
        main.appendChild(badges);
    }
    card.appendChild(main);

    // Author avatar aligned cleanly on the right side of the card with full-name tooltip
    if (mr.author) {
        const aside = el('div', 'k-card-aside');
        const av = avatarImage(mr.author, 'k-card-author-avatar');
        av.title = mr.author.name || '';
        av.setAttribute('aria-label', `Author: ${mr.author.name || ''}`);
        aside.appendChild(av);
        card.appendChild(aside);
    }

    return card;
}
