// Stacked MR helpers: detect non-default target branches, format crisp target
// MR pills for CR Viewer top bar, Kanban cards, and Table rows, and drive
// hover cross-highlighting + click-to-open target MR diffs.

function truncateText(text, maxLen) {
    const clean = String(text || '').trim();
    if (clean.length <= maxLen) return clean;
    return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/**
 * Returns true when an MR targets a branch other than the project's default
 * branch (or other than `master`/`main` if `is_non_default_target` is unset).
 */
export function isNonDefaultTargetMr(mr) {
    if (!mr || typeof mr !== 'object') return false;
    if (typeof mr.is_non_default_target === 'boolean') {
        return mr.is_non_default_target;
    }
    const target = typeof mr.target_branch === 'string' ? mr.target_branch.trim() : '';
    if (!target) return false;
    const defaultBranch = mr.project && typeof mr.project.default_branch === 'string'
        ? mr.project.default_branch.trim()
        : '';
    if (defaultBranch) {
        return target !== defaultBranch;
    }
    return target !== 'master' && target !== 'main';
}

/**
 * Extracts normalized branch-flow metadata (`source_branch -> target`)
 * for always-visible CR diff header display:
 * - Default target (e.g. `master`): plain non-clickable branch name.
 * - Non-default target with an OPEN target MR: clickable target MR title.
 * - Non-default target with no open target MR: plain non-clickable branch name.
 */
export function formatBranchFlowMeta(mr) {
    if (!mr || typeof mr !== 'object') {
        return {
            sourceBranch: '',
            targetBranch: 'master',
            isNonDefaultTarget: false,
            targetMr: null,
            openTargetMr: null,
            targetLabel: 'master',
            targetClickable: false,
            targetTooltip: 'Target branch: master',
        };
    }
    const sourceBranch = typeof mr.source_branch === 'string' ? mr.source_branch.trim() : '';
    const defaultBranch = mr.project && typeof mr.project.default_branch === 'string' && mr.project.default_branch.trim()
        ? mr.project.default_branch.trim()
        : 'master';
    const rawTarget = typeof mr.target_branch === 'string' ? mr.target_branch.trim() : '';
    const targetBranch = rawTarget || defaultBranch;
    const isNonDefaultTarget = isNonDefaultTargetMr(mr);
    const targetMr = isNonDefaultTarget && mr.target_mr && typeof mr.target_mr === 'object' && mr.target_mr.id != null
        ? mr.target_mr
        : null;
    const openTargetMr = targetMr && String(targetMr.state || '').trim().toLowerCase() === 'opened'
        ? targetMr
        : null;

    if (openTargetMr) {
        const iid = openTargetMr.iid != null ? String(openTargetMr.iid) : String(openTargetMr.id);
        const fullTitle = typeof openTargetMr.title === 'string' ? openTargetMr.title.trim() : '';
        const targetLabel = fullTitle || `!${iid}`;
        const branchPart = targetBranch ? ` (${targetBranch})` : '';
        const titlePart = fullTitle ? `: ${fullTitle}` : '';
        return {
            sourceBranch,
            targetBranch,
            isNonDefaultTarget,
            targetMr,
            openTargetMr,
            targetLabel,
            targetClickable: true,
            targetTooltip: `!${iid}${branchPart}${titlePart} — click to open target MR diff`,
        };
    }

    return {
        sourceBranch,
        targetBranch,
        isNonDefaultTarget,
        targetMr,
        openTargetMr: null,
        targetLabel: targetBranch,
        targetClickable: false,
        targetTooltip: isNonDefaultTarget
            ? `Target branch (non-default): ${targetBranch}`
            : `Target branch: ${targetBranch}`,
    };
}

/**
 * Computes the display label, tooltip, and click metadata for a stacked MR's
 * target badge. Returns `null` for MRs targeting the default branch.
 */
export function formatTargetBadgeInfo(mr, { compact = true } = {}) {
    if (!isNonDefaultTargetMr(mr)) return null;

    const targetBranch = typeof mr.target_branch === 'string' ? mr.target_branch.trim() : '';
    const targetMr = mr.target_mr && typeof mr.target_mr === 'object' && mr.target_mr.id != null
        ? mr.target_mr
        : null;

    if (targetMr) {
        const iid = targetMr.iid != null ? String(targetMr.iid) : String(targetMr.id);
        const title = typeof targetMr.title === 'string' ? targetMr.title.trim() : '';
        const shortTitle = truncateText(title, 44);
        const label = compact
            ? `↳ !${iid}`
            : `↳ Targets !${iid}${shortTitle ? ` · ${shortTitle}` : ''}`;
        const branchPart = targetBranch ? ` (${targetBranch})` : '';
        const titlePart = title ? `: ${title}` : '';
        const tooltip = `Targets !${iid}${branchPart}${titlePart} — click to open target diff`;

        return {
            label,
            tooltip,
            clickable: true,
            targetBranch,
            targetMr,
        };
    }

    const displayBranch = targetBranch || 'feature branch';
    const label = compact
        ? `↳ ${truncateText(displayBranch, 26)}`
        : `↳ Base: ${displayBranch}`;
    const tooltip = `Targets non-default branch ${displayBranch} — diff shows only changes on top of this branch`;

    return {
        label,
        tooltip,
        clickable: false,
        targetBranch: displayBranch,
        targetMr: null,
    };
}

export function clearTargetMrHighlight(root = typeof document !== 'undefined' ? document : null) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    root.querySelectorAll('.is-target-mr-highlighted').forEach((node) => {
        node.classList.remove('is-target-mr-highlighted');
    });
}

export function highlightTargetMrElements(targetMrId, root = typeof document !== 'undefined' ? document : null) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    clearTargetMrHighlight(root);
    if (targetMrId == null || String(targetMrId).trim() === '') return;

    const safeId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(String(targetMrId))
        : String(targetMrId).replace(/[^0-9A-Za-z_-]/g, '');
    if (!safeId) return;

    root.querySelectorAll(`.k-card[data-mr-id="${safeId}"], .mr-row[data-mr-id="${safeId}"]`).forEach((node) => {
        node.classList.add('is-target-mr-highlighted');
    });
}

/**
 * Builds the DOM badge/button element for a stacked MR target.
 * - Hovering/focusing highlights the target MR card or table row.
 * - Clicking stops propagation and opens the target MR's diff directly.
 */
export function createTargetMrPill(mr, { compact = true, onOpenTargetMr = null, enableHoverHighlight = true } = {}) {
    const info = formatTargetBadgeInfo(mr, { compact });
    if (!info) return null;

    if (info.clickable && info.targetMr) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `target-mr-pill is-clickable${compact ? ' is-compact' : ' is-header'}`;
        btn.textContent = info.label;
        btn.title = info.tooltip;
        btn.dataset.targetMrId = String(info.targetMr.id);
        btn.dataset.targetMrIid = String(info.targetMr.iid ?? '');
        btn.dataset.targetBranch = info.targetBranch;
        btn.setAttribute('aria-label', info.tooltip);

        if (enableHoverHighlight) {
            btn.addEventListener('mouseenter', () => highlightTargetMrElements(info.targetMr.id));
            btn.addEventListener('focus', () => highlightTargetMrElements(info.targetMr.id));
            btn.addEventListener('mouseleave', () => clearTargetMrHighlight());
            btn.addEventListener('blur', () => clearTargetMrHighlight());
        }

        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            clearTargetMrHighlight();
            if (onOpenTargetMr) {
                onOpenTargetMr(info.targetMr, mr);
            } else if (info.targetMr.web_url && typeof window !== 'undefined') {
                window.open(info.targetMr.web_url, '_blank', 'noopener,noreferrer');
            }
        });

        return btn;
    }

    const span = document.createElement('span');
    span.className = `target-mr-pill is-branch-only${compact ? ' is-compact' : ' is-header'}`;
    span.textContent = info.label;
    span.title = info.tooltip;
    span.dataset.targetBranch = info.targetBranch;
    return span;
}
