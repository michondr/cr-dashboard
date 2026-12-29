// Shared GitLab-style circular CI status icons & pills used across
// Table view, Kanban MR cards, and CR Viewer header.

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Returns true when a pipeline is currently in progress (`running`, `pending`,
 * `created`, `preparing`, `waiting_for_resource`, `scheduled`, or spinner).
 */
export function isPipelineInProgress(pipeline) {
    const info = normalizeCiState(pipeline);
    return Boolean(info && (info.state === 'running' || info.state === 'pending'));
}

/**
 * Resolves a safe HTTP(S) GitLab pipeline URL from a pipeline object or fallback string.
 * Supports `{ url }`, `{ pipeline_url }`, or an explicit MR-level `fallbackUrl`.
 */
export function resolvePipelineUrl(pipeline, fallbackUrl = null) {
    const candidate = (pipeline && (pipeline.url || pipeline.pipeline_url)) || fallbackUrl || '';
    const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
    return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

/**
 * Normalizes a backend pipeline payload (`{ status, indicator, tint, url }`)
 * into a canonical CI state descriptor. Returns null when no pipeline exists.
 */
export function normalizeCiState(pipeline) {
    if (!pipeline || typeof pipeline !== 'object') {
        return null;
    }
    const status = String(pipeline.status || '').trim().toLowerCase();
    const indicator = String(pipeline.indicator || '').trim().toLowerCase();
    const tint = pipeline.tint ? String(pipeline.tint).trim().toLowerCase() : null;

    if (!status && (!indicator || indicator === 'none')) {
        return null;
    }

    if (
        status === 'warning'
        || status === 'success-with-warnings'
        || status === 'passed_with_warnings'
        || indicator === 'warning'
    ) {
        return {
            state: 'warning',
            label: 'CI: warn',
            tooltip: 'CI: passed with warnings',
            pillClass: 'pill-ci-warn',
            pipeClass: 'warning',
            running: false,
            tint: null,
        };
    }

    if (status === 'success' || (!status && indicator === 'check')) {
        return {
            state: 'success',
            label: 'CI: pass',
            tooltip: 'CI: passed',
            pillClass: 'pill-ci-pass',
            pipeClass: 'check',
            running: false,
            tint: null,
        };
    }

    if (status === 'failed' || status === 'error' || (!status && (indicator === 'fail' || indicator === 'cross'))) {
        return {
            state: 'error',
            label: 'CI: fail',
            tooltip: 'CI: failed',
            pillClass: 'pill-ci-fail',
            pipeClass: 'fail',
            running: false,
            tint: null,
        };
    }

    if (status === 'running' || status === 'preparing' || (!status && indicator === 'spinner')) {
        let tooltip = 'CI: running';
        if (tint === 'fail') tooltip = 'CI: running (a job failed)';
        else if (tint === 'warn') tooltip = 'CI: running (with warnings)';
        return {
            state: 'running',
            label: 'CI: running',
            tooltip,
            pillClass: 'pill-ci-running',
            pipeClass: 'spinner',
            running: true,
            tint,
        };
    }

    if (status === 'pending' || status === 'created' || status === 'waiting_for_resource' || status === 'scheduled') {
        return {
            state: 'pending',
            label: 'CI: pending',
            tooltip: `CI: ${status.replace(/_/g, ' ')}`,
            pillClass: 'pill-ci-pending',
            pipeClass: 'spinner',
            running: false,
            tint,
        };
    }

    if (status === 'canceled' || status === 'cancelled') {
        return {
            state: 'canceled',
            label: 'CI: canceled',
            tooltip: 'CI: canceled',
            pillClass: 'pill-ci-muted',
            pipeClass: 'neutral',
            running: false,
            tint: null,
        };
    }

    if (status === 'skipped' || status === 'manual') {
        return {
            state: status,
            label: `CI: ${status}`,
            tooltip: `CI: ${status}`,
            pillClass: 'pill-ci-muted',
            pipeClass: 'neutral',
            running: false,
            tint: null,
        };
    }

    return {
        state: 'neutral',
        label: `CI: ${status || indicator}`,
        tooltip: `CI: ${status || indicator}`,
        pillClass: 'pill-ci-muted',
        pipeClass: 'neutral',
        running: false,
        tint: null,
    };
}

function svgEl(tag, attrs = {}) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
        node.setAttribute(k, String(v));
    }
    return node;
}

/**
 * Renders a crisp GitLab-style circular CI status SVG icon:
 *  - success: green circle outline + dark green tint + bold checkmark
 *  - warning: amber circle outline + dark amber tint + bold !
 *  - error:   red circle outline + dark red tint + bold X
 *  - running: blue/accent circle + rotating arc indicator
 *  - pending: amber circle + pause bars
 *  - neutral: muted circle + horizontal dash
 */
export function renderCiStatusIcon(
    pipeline,
    { size = 18, includePipeClasses = false, link = false, fallbackUrl = null } = {},
) {
    const info = normalizeCiState(pipeline);
    if (!info) {
        return null;
    }

    const url = link ? resolvePipelineUrl(pipeline, fallbackUrl) : null;
    const isLink = Boolean(url);

    const classes = ['ci-icon', `ci-icon-${info.state}`];
    if (isLink) {
        classes.push('ci-icon-link');
    }
    if (includePipeClasses) {
        classes.push('pipe', info.pipeClass);
    }
    if (info.tint === 'fail') {
        classes.push('tint-fail');
    } else if (info.tint === 'warn') {
        classes.push('tint-warn');
    }

    const wrap = document.createElement(isLink ? 'a' : 'span');
    wrap.className = classes.join(' ');
    wrap.dataset.ciState = info.state;
    if (isLink) {
        const label = `${info.tooltip} — open pipeline in GitLab`;
        wrap.href = url;
        wrap.target = '_blank';
        wrap.rel = 'noopener noreferrer';
        wrap.title = label;
        wrap.setAttribute('aria-label', label);
        wrap.addEventListener('click', (e) => e.stopPropagation());
    } else {
        wrap.title = info.tooltip;
        wrap.setAttribute('aria-label', info.tooltip);
        wrap.setAttribute('role', 'img');
    }

    const svg = svgEl('svg', {
        class: 'ci-icon-svg',
        width: size,
        height: size,
        viewBox: '0 0 20 20',
        fill: 'none',
        'aria-hidden': 'true',
    });

    // Outer GitLab-style tinted circle + colored border ring
    svg.appendChild(svgEl('circle', {
        class: 'ci-icon-bg',
        cx: 10,
        cy: 10,
        r: 8.2,
        'stroke-width': 1.75,
    }));

    if (info.state === 'success') {
        svg.appendChild(svgEl('path', {
            class: 'ci-icon-glyph',
            d: 'M6.3 10.2L8.8 12.7L13.9 7.3',
            'stroke-width': 2.15,
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
        }));
    } else if (info.state === 'warning') {
        svg.appendChild(svgEl('path', {
            class: 'ci-icon-glyph',
            d: 'M10 6.1V10.9',
            'stroke-width': 2.25,
            'stroke-linecap': 'round',
        }));
        svg.appendChild(svgEl('circle', {
            class: 'ci-icon-dot',
            cx: 10,
            cy: 14,
            r: 1.25,
        }));
    } else if (info.state === 'error') {
        svg.appendChild(svgEl('path', {
            class: 'ci-icon-glyph',
            d: 'M7 7L13 13M13 7L7 13',
            'stroke-width': 2.15,
            'stroke-linecap': 'round',
        }));
    } else if (info.state === 'running') {
        svg.appendChild(svgEl('circle', {
            class: 'ci-icon-track',
            cx: 10,
            cy: 10,
            r: 4.5,
            'stroke-width': 1.9,
        }));
        svg.appendChild(svgEl('path', {
            class: 'ci-icon-arc',
            d: 'M10 5.5A4.5 4.5 0 0 1 14.5 10',
            'stroke-width': 2.1,
            'stroke-linecap': 'round',
        }));
    } else if (info.state === 'pending') {
        svg.appendChild(svgEl('path', {
            class: 'ci-icon-glyph',
            d: 'M8.2 7.2V12.8M11.8 7.2V12.8',
            'stroke-width': 2,
            'stroke-linecap': 'round',
        }));
    } else {
        svg.appendChild(svgEl('path', {
            class: 'ci-icon-glyph',
            d: 'M6.8 10H13.2',
            'stroke-width': 2,
            'stroke-linecap': 'round',
        }));
    }

    wrap.appendChild(svg);
    return wrap;
}

/**
 * Renders a compact CI status pill containing the GitLab circular SVG icon
 * and short status text (e.g. "CI: pass", "CI: warn", "CI: fail", "CI: running").
 */
export function renderCiPill(pipeline, { iconSize = 14, fallbackUrl = null } = {}) {
    const info = normalizeCiState(pipeline);
    if (!info) {
        return null;
    }

    const url = resolvePipelineUrl(pipeline, fallbackUrl);
    const isLink = Boolean(url);
    const pill = document.createElement(isLink ? 'a' : 'span');
    pill.className = `status-pill pill-ci ${info.pillClass}${isLink ? ' pill-ci-link' : ''}`;
    pill.dataset.ciState = info.state;
    if (isLink) {
        const label = `${info.tooltip} — open pipeline in GitLab`;
        pill.href = url;
        pill.target = '_blank';
        pill.rel = 'noopener noreferrer';
        pill.title = label;
        pill.setAttribute('aria-label', label);
        pill.addEventListener('click', (e) => e.stopPropagation());
    } else {
        pill.title = info.tooltip;
    }

    const icon = renderCiStatusIcon(pipeline, { size: iconSize, includePipeClasses: false, link: false });
    if (icon) {
        icon.removeAttribute('title');
        icon.removeAttribute('aria-label');
        icon.removeAttribute('role');
        icon.setAttribute('aria-hidden', 'true');
        pill.appendChild(icon);
    }
    const text = document.createElement('span');
    text.className = 'pill-ci-label';
    text.textContent = info.label;
    pill.appendChild(text);

    return pill;
}
