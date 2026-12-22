// Right Sidebar: 30-day Leaderboard (7 directional + 3 neutral) & Stacked SVG Time-Series Graphs.

import { METRICS_META, METRICS_DATA, TEAM_USERS, formatMetricVal } from './data.js';

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function latestValue(series, mode) {
    const arr = series[mode] || series.values || [];
    for (let i = arr.length - 1; i >= 0; i--) {
        if (arr[i] != null) return arr[i];
    }
    return null;
}

export function renderLeaderboard(container, { aggMode, showNeutral, selectedUserId, onToggleNeutral }) {
    container.textContent = '';

    const directional = METRICS_META.filter((m) => m.category === 'directional');
    const neutral = METRICS_META.filter((m) => m.category === 'neutral');

    const dirHead = el('div', 'lb-section-header');
    dirHead.append(
        el('span', 'lb-section-title', '30-Day Rankings · 7 Directional Metrics'),
        el('span', 'lb-section-meta', aggMode === 'median' ? 'Median' : 'Mean'),
    );
    container.appendChild(dirHead);

    for (const metric of directional) {
        container.appendChild(buildLeaderboardCard(metric, aggMode, selectedUserId));
    }

    const neutralBar = el('div', 'lb-neutral-toggle-row');
    const toggleBtn = el('button', 'btn btn-ghost btn-sm');
    toggleBtn.type = 'button';
    toggleBtn.textContent = showNeutral
        ? 'Hide 3 neutral metrics (Approvals, Discussions, MR size)'
        : 'Show 3 neutral metrics (Approvals, Discussions, MR size)';
    toggleBtn.addEventListener('click', onToggleNeutral);
    neutralBar.appendChild(toggleBtn);
    container.appendChild(neutralBar);

    if (showNeutral) {
        const neuHead = el('div', 'lb-section-header');
        neuHead.append(
            el('span', 'lb-section-title', 'Neutral Workload Metrics'),
            el('span', 'lb-section-meta', 'Context only'),
        );
        container.appendChild(neuHead);
        for (const metric of neutral) {
            container.appendChild(buildLeaderboardCard(metric, aggMode, selectedUserId));
        }
    }
}

function buildLeaderboardCard(metric, aggMode, selectedUserId) {
    const data = METRICS_DATA[metric.key];
    const mode = metric.kind === 'meanmedian' ? aggMode : 'values';

    const rows = TEAM_USERS.map((user) => ({
        user,
        value: latestValue(data.persons[String(user.id)], mode),
    })).filter((r) => r.value != null);

    if (metric.lowerBetter === true) {
        rows.sort((a, b) => a.value - b.value);
    } else {
        rows.sort((a, b) => b.value - a.value);
    }

    const maxVal = Math.max(...rows.map((r) => r.value), 1);

    const card = el('div', 'lb-card');
    const head = el('div', 'lb-card-head');

    const titleWrap = el('div', 'lb-card-title-wrap');
    titleWrap.appendChild(el('span', 'lb-card-title', metric.title));
    if (metric.kind === 'meanmedian') {
        titleWrap.appendChild(el('span', 'pill-micro', aggMode));
    }
    const tip = el('span', 'tip-badge', '?');
    tip.title = metric.tooltip;
    titleWrap.appendChild(tip);

    const dirTag = el('span', `lb-dir ${metric.category === 'neutral' ? 'is-neutral' : metric.lowerBetter ? 'is-lower' : 'is-higher'}`);
    dirTag.textContent = metric.directionLabel;

    head.append(titleWrap, dirTag);
    card.appendChild(head);

    const list = el('div', 'lb-rows');
    rows.forEach((row, idx) => {
        const item = el('div', 'lb-row');
        if (selectedUserId && Number(selectedUserId) === row.user.id) {
            item.classList.add('is-selected-user');
        }

        const rank = el('span', `lb-rank rank-${idx + 1}`, `#${idx + 1}`);
        const av = el('span', 'avatar-mini', row.user.initials);
        av.style.background = row.user.color;

        const name = el('span', 'lb-name', row.user.name);
        const barTrack = el('div', 'lb-bar-track');
        const barFill = el('div', 'lb-bar-fill');
        const pct = metric.lowerBetter === true
            ? Math.max(12, Math.round((1 - (row.value / (maxVal * 1.15))) * 100))
            : Math.max(8, Math.round((row.value / maxVal) * 100));
        barFill.style.width = `${pct}%`;
        barFill.style.background = row.user.color;
        barTrack.appendChild(barFill);

        const val = el('span', 'lb-val', formatMetricVal(metric.unit, row.value));

        item.append(rank, av, name, barTrack, val);
        list.appendChild(item);
    });

    card.appendChild(list);
    return card;
}

// --- Stacked SVG Charts (with hover crosshair + end-of-line initials badges) ---

export function renderStackedGraphs(container, { aggMode, selectedUserId }) {
    container.textContent = '';

    const legend = el('div', 'graphs-legend');
    for (const user of TEAM_USERS) {
        const item = el('span', 'legend-item');
        if (selectedUserId && Number(selectedUserId) === user.id) {
            item.classList.add('is-active');
        }
        const dot = el('span', 'legend-dot');
        dot.style.background = user.color;
        item.append(dot, document.createTextNode(user.name.split(' ')[0]));
        legend.appendChild(item);
    }
    container.appendChild(legend);

    for (const metric of METRICS_META) {
        container.appendChild(buildChartCard(metric, aggMode, selectedUserId));
    }
}

function buildChartCard(metric, aggMode, selectedUserId) {
    const data = METRICS_DATA[metric.key];
    const mode = metric.kind === 'meanmedian' ? aggMode : 'values';
    const labels = data.labels;

    const card = el('div', 'graph-card');
    const head = el('div', 'graph-card-head');

    const titleWrap = el('div', 'lb-card-title-wrap');
    titleWrap.appendChild(el('span', 'lb-card-title', metric.title));
    if (metric.kind === 'meanmedian') {
        titleWrap.appendChild(el('span', 'pill-micro', aggMode));
    }
    const tip = el('span', 'tip-badge', '?');
    tip.title = metric.tooltip;
    titleWrap.appendChild(tip);

    const hoverReadout = el('span', 'graph-hover-readout', '30d trend');
    head.append(titleWrap, hoverReadout);
    card.appendChild(head);

    const wrap = el('div', 'graph-svg-wrap');
    const svgNS = 'http://www.w3.org/2000/svg';
    const W = 320;
    const H = 128;
    const padL = 38;
    const padR = 24;
    const padT = 10;
    const padB = 20;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    let minV = Infinity;
    let maxV = -Infinity;
    for (const user of TEAM_USERS) {
        const arr = data.persons[String(user.id)][mode];
        for (const v of arr) {
            if (v < minV) minV = v;
            if (v > maxV) maxV = v;
        }
    }
    if (minV === maxV) {
        minV = 0;
        maxV = maxV || 10;
    } else {
        minV = Math.max(0, minV - (maxV - minV) * 0.12);
        maxV = maxV + (maxV - minV) * 0.12;
    }

    const xFor = (i) => padL + (i / (labels.length - 1)) * plotW;
    const yFor = (v) => padT + (1 - (v - minV) / (maxV - minV)) * plotH;

    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('class', 'metric-svg');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', `${metric.title} 30-day trend chart`);

    // Horizontal grid lines + y labels
    const ticks = [minV, (minV + maxV) / 2, maxV];
    for (const tv of ticks) {
        const y = yFor(tv);
        const line = document.createElementNS(svgNS, 'line');
        line.setAttribute('x1', String(padL));
        line.setAttribute('x2', String(W - padR));
        line.setAttribute('y1', y.toFixed(1));
        line.setAttribute('y2', y.toFixed(1));
        line.setAttribute('class', 'svg-grid-line');
        svg.appendChild(line);

        const text = document.createElementNS(svgNS, 'text');
        text.setAttribute('x', String(padL - 5));
        text.setAttribute('y', (y + 3).toFixed(1));
        text.setAttribute('text-anchor', 'end');
        text.setAttribute('class', 'svg-axis-label');
        text.textContent = formatShortAxis(metric.unit, tv);
        svg.appendChild(text);
    }

    // X-axis edge labels
    [0, Math.floor(labels.length / 2), labels.length - 1].forEach((idx) => {
        const text = document.createElementNS(svgNS, 'text');
        text.setAttribute('x', xFor(idx).toFixed(1));
        text.setAttribute('y', String(H - 4));
        text.setAttribute('text-anchor', idx === 0 ? 'start' : idx === labels.length - 1 ? 'end' : 'middle');
        text.setAttribute('class', 'svg-axis-label');
        text.textContent = labels[idx];
        svg.appendChild(text);
    });

    // Series polylines + end-of-line avatar circles
    for (const user of TEAM_USERS) {
        const arr = data.persons[String(user.id)][mode];
        const isSelected = selectedUserId && Number(selectedUserId) === user.id;
        const pts = arr.map((v, i) => `${xFor(i).toFixed(1)},${yFor(v).toFixed(1)}`).join(' ');

        const poly = document.createElementNS(svgNS, 'polyline');
        poly.setAttribute('fill', 'none');
        poly.setAttribute('stroke', user.color);
        poly.setAttribute('stroke-width', isSelected ? '2.4' : '1.5');
        poly.setAttribute('stroke-opacity', !selectedUserId || isSelected ? '0.95' : '0.45');
        poly.setAttribute('points', pts);
        svg.appendChild(poly);

        const lastX = xFor(arr.length - 1);
        const lastY = yFor(arr[arr.length - 1]);
        const circle = document.createElementNS(svgNS, 'circle');
        circle.setAttribute('cx', lastX.toFixed(1));
        circle.setAttribute('cy', lastY.toFixed(1));
        circle.setAttribute('r', isSelected ? '7.5' : '6.5');
        circle.setAttribute('fill', user.color);
        circle.setAttribute('stroke', 'var(--panel)');
        circle.setAttribute('stroke-width', '1.2');
        svg.appendChild(circle);

        const init = document.createElementNS(svgNS, 'text');
        init.setAttribute('x', lastX.toFixed(1));
        init.setAttribute('y', (lastY + 2.6).toFixed(1));
        init.setAttribute('text-anchor', 'middle');
        init.setAttribute('class', 'svg-avatar-initials');
        init.textContent = user.initials;
        svg.appendChild(init);
    }

    // Hover crosshair line
    const hoverLine = document.createElementNS(svgNS, 'line');
    hoverLine.setAttribute('y1', String(padT));
    hoverLine.setAttribute('y2', String(H - padB));
    hoverLine.setAttribute('class', 'svg-hover-line');
    hoverLine.style.display = 'none';
    svg.appendChild(hoverLine);

    const tooltip = el('div', 'graph-tooltip');
    tooltip.hidden = true;

    svg.addEventListener('pointermove', (ev) => {
        const rect = svg.getBoundingClientRect();
        const relX = ((ev.clientX - rect.left) / rect.width) * W;
        const clamped = Math.max(padL, Math.min(W - padR, relX));
        const idx = Math.round(((clamped - padL) / plotW) * (labels.length - 1));
        const x = xFor(idx);
        hoverLine.setAttribute('x1', x.toFixed(1));
        hoverLine.setAttribute('x2', x.toFixed(1));
        hoverLine.style.display = '';
        hoverReadout.textContent = labels[idx];

        tooltip.textContent = '';
        tooltip.appendChild(el('div', 'gt-date', labels[idx]));
        for (const user of TEAM_USERS) {
            const val = data.persons[String(user.id)][mode][idx];
            const row = el('div', 'gt-row');
            const dot = el('span', 'legend-dot');
            dot.style.background = user.color;
            row.append(
                dot,
                el('span', 'gt-name', user.name.split(' ')[0]),
                el('span', 'gt-val', formatMetricVal(metric.unit, val)),
            );
            tooltip.appendChild(row);
        }
        tooltip.hidden = false;
        const tipLeft = idx > labels.length / 2 ? 8 : Math.max(8, rect.width - 148);
        tooltip.style.left = `${tipLeft}px`;
    });

    svg.addEventListener('pointerleave', () => {
        hoverLine.style.display = 'none';
        tooltip.hidden = true;
        hoverReadout.textContent = '30d trend';
    });

    wrap.append(svg, tooltip);
    card.appendChild(wrap);
    return card;
}

function formatShortAxis(unit, v) {
    if (unit === 'percent') return `${Math.round(v)}%`;
    if (unit === 'seconds') {
        if (v < 3600) return `${Math.round(v / 60)}m`;
        if (v < 86400) return `${Math.round(v / 3600)}h`;
        return `${(v / 86400).toFixed(1)}d`;
    }
    return String(Math.round(v));
}
