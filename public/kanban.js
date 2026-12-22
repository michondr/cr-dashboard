// Phase 3: 3-Column Reviewer Kanban pure classification/ordering helpers & renderer.
// Owner-locked left-to-right column order:
//   1. Rejected (waiting for fixes)     [left]
//   2. Needs my review                  [middle: Returned pinned at top + Show/Hide Drafts]
//   3. Approved (Standup)               [right: includes merged MRs + Clear approved]

export const KANBAN_COLUMN_ORDER = ['rejected', 'needs_review', 'approved'];

export const VIEW_STORAGE_KEY = 'cr-dashboard-view-v3';
export const VIEW_TABLE = 'table';
export const VIEW_KANBAN = 'kanban';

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
 * payload for a given `hideDrafts` setting. Guarantees:
 *  - Returned-after-changes MRs are pinned strictly above untouched MRs in `needs_review`.
 *  - Draft MRs are filtered out of `needs_review` (and `authored`) when `hideDrafts` is true.
 *  - Approved (Standup) keeps both open and already-merged MRs (approval takes precedence).
 */
export function prepareKanbanColumns(kanbanPayload, hideDrafts = false) {
    if (!kanbanPayload || typeof kanbanPayload !== 'object') {
        return {
            rejected: [],
            needsReturned: [],
            needsUntouched: [],
            approved: [],
            authored: [],
            standupClearedAt: null,
        };
    }

    const rejected = Array.isArray(kanbanPayload.rejected) ? [...kanbanPayload.rejected] : [];
    const rawNeeds = Array.isArray(kanbanPayload.needs_review) ? kanbanPayload.needs_review : [];
    const filteredNeeds = hideDrafts ? rawNeeds.filter((mr) => mr.draft !== true) : [...rawNeeds];

    const needsReturned = filteredNeeds.filter((mr) => mr.returned_after_changes === true);
    const needsUntouched = filteredNeeds.filter((mr) => mr.returned_after_changes !== true);

    const approved = Array.isArray(kanbanPayload.approved_standup) ? [...kanbanPayload.approved_standup] : [];
    const rawAuthored = Array.isArray(kanbanPayload.authored) ? kanbanPayload.authored : [];
    const authored = hideDrafts ? rawAuthored.filter((mr) => mr.draft !== true) : [...rawAuthored];

    return {
        rejected,
        needsReturned,
        needsUntouched,
        approved,
        authored,
        standupClearedAt: kanbanPayload.standup_cleared_at || null,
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
    showAuthoredStrip,
    jiraUrl,
    busyMrIds,
    onSelectUser,
    onToggleHideDrafts,
    onToggleAuthoredStrip,
    onClearApproved,
    onApproveMr,
    onRequestChangesMr,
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

    const cols = prepareKanbanColumns(data && data.kanban, hideDrafts);

    // Sub-toolbar above the 3 columns
    const toolbar = el('div', 'kanban-toolbar');
    const left = el('div', 'kanban-toolbar-left');
    left.append(
        el('span', 'toolbar-heading', `${activeUser.name}'s Review Board`),
        el('span', 'muted-xs', 'Rejected → Needs my review → Approved (Standup)'),
    );
    const right = el('div', 'kanban-toolbar-right');
    if (cols.authored.length > 0) {
        const authBtn = el(
            'button',
            `btn btn-ghost btn-xs ${showAuthoredStrip ? 'is-active' : ''}`,
            `Authored by me (${cols.authored.length})`,
        );
        authBtn.type = 'button';
        authBtn.id = 'btn-kanban-authored-toggle';
        authBtn.addEventListener('click', onToggleAuthoredStrip);
        right.appendChild(authBtn);
    }
    toolbar.append(left, right);
    container.appendChild(toolbar);

    // Optional collapsible Authored-by-me strip
    if (showAuthoredStrip && cols.authored.length > 0) {
        const strip = el('div', 'authored-strip');
        strip.appendChild(el('div', 'authored-strip-label', `Authored by ${activeUser.name} (${cols.authored.length})`));
        const list = el('div', 'authored-strip-cards');
        for (const mr of cols.authored) {
            list.appendChild(buildKanbanCard(mr, 'authored', {
                jiraUrl,
                busy: busyMrIds && busyMrIds.has(mr.id),
                onApproveMr,
                onRequestChangesMr,
                renderPipeline,
                avatarImage,
            }));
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
        el('h2', 'kanban-col-title', 'Rejected'),
        el('span', 'col-count', String(cols.rejected.length)),
    );
    rejHead.append(rejTitleWrap, el('span', 'muted-xs', 'Waiting for fixes'));
    colRejected.appendChild(rejHead);

    const rejBody = el('div', 'kanban-col-body');
    if (cols.rejected.length === 0) {
        rejBody.appendChild(el('div', 'kanban-col-empty', 'No MRs currently waiting on author fixes.'));
    } else {
        for (const mr of cols.rejected) {
            rejBody.appendChild(buildKanbanCard(mr, 'rejected', {
                jiraUrl,
                busy: busyMrIds && busyMrIds.has(mr.id),
                onApproveMr,
                onRequestChangesMr,
                renderPipeline,
                avatarImage,
            }));
        }
    }
    colRejected.appendChild(rejBody);

    // Column 2 (MIDDLE): Needs my review (Returned pinned at top + Show/Hide Drafts toggle)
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
    const draftsBtn = el('button', 'btn btn-ghost btn-xs kanban-drafts-toggle');
    draftsBtn.type = 'button';
    draftsBtn.id = 'btn-kanban-drafts-toggle';
    draftsBtn.textContent = hideDrafts ? 'Show drafts' : 'Hide drafts';
    draftsBtn.title = 'Toggle visibility of Draft MRs in Needs my review';
    draftsBtn.addEventListener('click', onToggleHideDrafts);
    needsHead.append(needsTitleWrap, draftsBtn);
    colNeeds.appendChild(needsHead);

    const needsBody = el('div', 'kanban-col-body');
    if (cols.needsReturned.length > 0) {
        needsBody.appendChild(el(
            'div',
            'kanban-subhead is-returned',
            `Returned after changes (${cols.needsReturned.length}) · pinned`,
        ));
        for (const mr of cols.needsReturned) {
            needsBody.appendChild(buildKanbanCard(mr, 'returned', {
                jiraUrl,
                busy: busyMrIds && busyMrIds.has(mr.id),
                onApproveMr,
                onRequestChangesMr,
                renderPipeline,
                avatarImage,
            }));
        }
    }
    if (cols.needsUntouched.length > 0) {
        if (cols.needsReturned.length > 0) {
            needsBody.appendChild(el('div', 'kanban-subhead', `Untouched (${cols.needsUntouched.length})`));
        }
        for (const mr of cols.needsUntouched) {
            needsBody.appendChild(buildKanbanCard(mr, 'new', {
                jiraUrl,
                busy: busyMrIds && busyMrIds.has(mr.id),
                onApproveMr,
                onRequestChangesMr,
                renderPipeline,
                avatarImage,
            }));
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
            'Standup shelf cleared. MRs you approve appear here (even after merge) until you click Clear approved.',
        ));
    } else {
        for (const mr of cols.approved) {
            appBody.appendChild(buildKanbanCard(mr, 'approved', {
                jiraUrl,
                busy: busyMrIds && busyMrIds.has(mr.id),
                onApproveMr,
                onRequestChangesMr,
                renderPipeline,
                avatarImage,
            }));
        }
    }
    colApproved.appendChild(appBody);

    // Strictly locked left-to-right order: Rejected -> Needs my review -> Approved (Standup)
    board.append(colRejected, colNeeds, colApproved);
    container.appendChild(board);
}

function buildKanbanCard(mr, variant, {
    jiraUrl,
    busy,
    onApproveMr,
    onRequestChangesMr,
    renderPipeline,
    avatarImage,
}) {
    const card = el(
        'article',
        `k-card k-variant-${variant}${mr.state === 'merged' ? ' is-merged' : ''}`,
    );
    card.dataset.mrId = String(mr.id);
    card.dataset.variant = variant;

    // Top row: project avatar + Jira + !iid + pipeline
    const top = el('div', 'k-card-top');
    const ids = el('div', 'k-card-ids');
    if (mr.project) {
        const projAv = avatarImage(mr.project, 'project-avatar');
        projAv.title = mr.project.path_with_namespace || mr.project.name || '';
        ids.appendChild(projAv);
    }
    if (mr.jira_ticket) {
        if (jiraUrl) {
            const jLink = el('a', 'k-jira-link mono-xs', mr.jira_ticket);
            jLink.href = jiraUrl + mr.jira_ticket;
            jLink.target = '_blank';
            jLink.rel = 'noopener noreferrer';
            ids.appendChild(jLink);
        } else {
            ids.appendChild(el('span', 'k-jira-link mono-xs', mr.jira_ticket));
        }
    }
    ids.appendChild(el('span', 'muted-xs mono-xs', `!${mr.iid}`));

    const topRight = el('div', 'k-card-right');
    if (mr.pipeline) {
        topRight.appendChild(renderPipeline(mr.pipeline));
    }
    top.append(ids, topRight);

    // Title linking to GitLab MR
    const titleWrap = el('h3', 'k-card-title');
    const titleLink = el('a', 'k-card-title-link', stripJiraPrefix(mr.title, mr.jira_ticket));
    titleLink.href = mr.web_url || '#';
    titleLink.target = '_blank';
    titleLink.rel = 'noopener noreferrer';
    titleWrap.appendChild(titleLink);

    // Status pills
    const badges = el('div', 'k-card-badges');
    if (variant === 'returned') {
        const delta = mr.new_commits_since_review || 1;
        badges.appendChild(el(
            'span',
            'status-pill pill-returned',
            `Returned after changes · +${delta} ${delta === 1 ? 'commit' : 'commits'}`,
        ));
    }
    if (mr.state === 'merged') {
        badges.appendChild(el('span', 'status-pill pill-merged', 'Merged'));
    }
    if (mr.draft) {
        badges.appendChild(el('span', 'status-pill pill-dim', 'Draft'));
    }
    if (mr.needs_rebase) {
        badges.appendChild(el('span', 'status-pill pill-fail', 'Needs rebase'));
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

    // Footer: author + changes + age
    const foot = el('div', 'k-card-foot');
    const authorWrap = el('div', 'k-card-author');
    if (mr.author) {
        authorWrap.append(avatarImage(mr.author, 'avatar'), el('span', 'muted-xs', mr.author.name));
    }
    const stats = el('div', 'k-card-stats');
    if (mr.additions != null || mr.deletions != null) {
        stats.append(
            el('span', 'changes-add mono-xs', `+${mr.additions ?? 0}`),
            el('span', 'changes-del mono-xs', `-${mr.deletions ?? 0}`),
        );
    }
    stats.appendChild(el('span', 'muted-xs mono-xs', formatCompactDuration(mr.age_seconds)));
    foot.append(authorWrap, stats);

    card.append(top, titleWrap);
    if (badges.children.length > 0) {
        card.appendChild(badges);
    }
    card.appendChild(foot);

    // Quick inline Approve / Request changes actions for open reviewer cards
    if (mr.state === 'opened' && variant !== 'authored') {
        const actions = el('div', 'k-card-actions');
        if (variant !== 'approved') {
            const approveBtn = el('button', 'btn btn-success btn-xs k-action-approve', busy ? 'Working…' : '✓ Approve');
            approveBtn.type = 'button';
            approveBtn.disabled = Boolean(busy);
            approveBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                onApproveMr(mr);
            });
            actions.appendChild(approveBtn);
        }
        if (variant !== 'rejected') {
            const rcBtn = el('button', 'btn btn-secondary btn-xs k-action-request-changes', busy ? 'Working…' : '✗ Request changes');
            rcBtn.type = 'button';
            rcBtn.disabled = Boolean(busy);
            rcBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                onRequestChangesMr(mr);
            });
            actions.appendChild(rcBtn);
        }
        card.appendChild(actions);
    }

    return card;
}
