import { expect, test } from '@playwright/test';

test('dashboard renders MRs, stale link and metric cells without console errors', async ({ page }) => {
    const errors = [];
    page.on('console', (message) => {
        if (message.type() === 'error') {
            errors.push(message.text());
        }
    });
    page.on('pageerror', (error) => {
        errors.push(String(error));
    });

    await page.goto('/');

    // The MR list renders rows (open MRs only; merged/closed are hidden).
    // Wait on a body row (a direct child of the list); stale rows live in a
    // hidden wrapper and would not satisfy a visibility wait.
    await page.waitForSelector('#mr-list > .mr-row');
    expect(await page.locator('.mr-row').count()).toBeGreaterThanOrEqual(6);

    // A stale MR exists and the stale link renders.
    await page.waitForSelector('.stale-link');
    expect(await page.locator('.stale-link').textContent()).toContain('stale Merge Requests');

    // The Approvers column renders approver avatars.
    expect(await page.locator('.mr-header .col-approvers').count()).toBe(1);
    expect(
        await page.locator('.col-approvers .avatar, .col-approvers .avatar-fallback').count()
    ).toBeGreaterThanOrEqual(1);

    // The leftmost project column shows the project's avatar (or its initial
    // when the project has none) and hovers to a project-name tooltip.
    expect(await page.locator('.mr-header .col-project').count()).toBe(1);
    const visibleProjects = page.locator('.mr-row .col-project:visible');
    expect(await visibleProjects.count()).toBeGreaterThanOrEqual(1);
    expect(
        await page.locator('.mr-row .col-project .project-avatar, .mr-row .col-project .project-avatar-fallback').count()
    ).toBeGreaterThanOrEqual(1);
    expect(
        await page.locator('.mr-row .col-project .project-avatar-fallback:visible').first().textContent()
    ).toBe('A');
    const firstProject = visibleProjects.first();
    expect(await firstProject.getAttribute('data-tip')).toBe('App');
    await firstProject.hover();
    await page.waitForTimeout(200);
    expect(await firstProject.evaluate((el) => getComputedStyle(el, '::after').content)).toContain('App');
    // The tooltip is anchored to the right of the avatar cell (the leftmost
    // column) so it never clips off the left edge, and it stays on-screen.
    const placement = await firstProject.evaluate((el) => {
        const style = getComputedStyle(el, '::after');
        const cell = el.getBoundingClientRect();
        const leftPx = parseFloat(style.left);
        return {
            leftPx: Number.isFinite(leftPx) ? leftPx : null,
            cellLeft: cell.left,
            cellRight: cell.right,
            viewport: window.innerWidth,
        };
    });
    expect(placement.leftPx).not.toBeNull();
    const tooltipLeftAbs = placement.cellLeft + placement.leftPx;
    expect(tooltipLeftAbs).toBeGreaterThan(placement.cellRight);
    expect(tooltipLeftAbs).toBeLessThan(placement.viewport);

    // The MR number column is gone (the title still links to the MR).
    expect(await page.locator('.mr-header .col-mr').count()).toBe(0);

    // Every status badge renders on at least one MR row.
    expect(await page.locator('.col-state .status-ready').count()).toBeGreaterThanOrEqual(1);
    expect(await page.locator('.col-state .status-stale').count()).toBeGreaterThanOrEqual(1);
    expect(await page.locator('.col-state .status-needs-rebase').count()).toBeGreaterThanOrEqual(1);
    expect(await page.locator('.col-state .status-unresolved').count()).toBeGreaterThanOrEqual(1);
    expect(await page.locator('.col-state .status-approved').count()).toBeGreaterThanOrEqual(1);
    expect(await page.locator('.col-state .status-draft').count()).toBeGreaterThanOrEqual(1);

    // A cell can stack two badges (MR 204 is approved and has an unresolved
    // discussion), wrapping onto a second row instead of clipping.
    const badgeCounts = await page.locator('.col-state').evaluateAll((cells) =>
        cells.map((cell) => cell.querySelectorAll('.badge').length)
    );
    expect(badgeCounts.some((n) => n >= 2)).toBe(true);

    // MR labels render as tag badges in the same cell as the status badges.
    expect(await page.locator('.col-state .label-badge').count()).toBeGreaterThanOrEqual(1);
    expect(await page.locator('.col-state .label-badge', { hasText: 'urgent' }).count()).toBe(1);
    // A ready MR (201) carries two labels alongside its status badge.
    const readyWithLabels = page.locator('.col-state').filter({ has: page.locator('.status-ready') });
    expect(await readyWithLabels.locator('.label-badge').count()).toBeGreaterThanOrEqual(2);

    // The Jira ticket prefix is stripped from the title text (it stays in the
    // Jira column).
    const titles = await page.locator('.col-title a').allTextContents();
    expect(titles.every((t) => !/^[A-Z][A-Z0-9]+-\d+/.test(t))).toBe(true);

    // Switch right sidebar to Graphs tab and verify all ten metric cells render.
    await page.locator('#sidebar-tab-switch [data-tab="graphs"]').click();
    await page.waitForSelector('.cell canvas');
    expect(await page.locator('.cell').count()).toBe(10);
    expect(await page.locator('.cell', { hasText: 'Discussions started' }).count()).toBe(1);

    // The pipeline indicator shows a running (spinner) pipeline on MR 204.
    expect(await page.locator('.pipe.spinner').count()).toBe(1);

    // The sync header shows a last-sync time and the daily rank refresh time.
    expect(await page.locator('#sync-status').textContent()).toContain('Last sync:');
    expect(await page.locator('#sync-status').textContent()).toContain('ranks:');

    // The "my view" user filter is present and defaults to Everyone, and each
    // user option shows their all-time MR count (ordered by it, desc).
    expect(await page.locator('#user-filter-select').count()).toBe(1);
    expect(await page.locator('#user-filter-select').inputValue()).toBe('');
    const userOptions = await page.locator('#user-filter-select option').allTextContents();
    expect(userOptions.some((t) => /\(\d+\)/.test(t))).toBe(true);
    // The highest-count user (John Roe, 7) is listed first after "Everyone".
    expect(userOptions[1]).toContain('John Roe');

    // Mean/median segmented toggle re-renders without errors.
    await page.locator('#agg-mode-switch [data-agg="median"]').click();
    expect(await page.locator('.cell').count()).toBe(10);

    expect(errors).toEqual([]);
});

test('the Changes column shows per-MR +/- line deltas from the commit stats', async ({ page }) => {
    await page.goto('/');
    await page.waitForSelector('#mr-list > .mr-row');

    // The header has a Changes column and every row has a changes cell.
    expect(await page.locator('.mr-header .col-changes').count()).toBe(1);
    expect(await page.locator('.mr-row .col-changes').count()).toBeGreaterThan(0);

    // MR 201 has one commit cached with +120 -30.
    const row201 = page.locator('.mr-row[data-mr-id="201"]');
    await expect(row201.locator('.col-changes')).toContainText('+120');
    await expect(row201.locator('.col-changes')).toContainText('-30');
    expect(await row201.locator('.changes-add').count()).toBe(1);
    expect(await row201.locator('.changes-del').count()).toBe(1);

    // MRs whose commits have no cached stats yet render an em dash, not a
    // bogus +0 -0.
    const row205 = page.locator('.mr-row[data-mr-id="205"]');
    await expect(row205.locator('.col-changes')).toContainText('—');
    expect(await row205.locator('.changes-add').count()).toBe(0);
});

test('the header shows a refresh-interval segmented control with a live countdown', async ({ page }) => {
    await page.goto('/');
    await page.waitForSelector('#mr-list > .mr-row');

    // Default is 5m, persisted via localStorage.
    const options = page.locator('#refresh-interval .seg-option');
    expect(await options.count()).toBe(4);
    await expect(page.locator('#refresh-interval .seg-option.active')).toHaveText('5m');

    const countdown = page.locator('#refresh-countdown');
    await expect(countdown).toBeVisible();
    expect(await countdown.textContent()).toMatch(/^\d{2}:\d{2}$/);

    // The countdown ticks down every second.
    const first = await countdown.textContent();
    await page.waitForTimeout(1100);
    const second = await countdown.textContent();
    expect(second).not.toBe(first);

    // Selecting "1m" updates the active option and persists to localStorage.
    await options.filter({ hasText: '1m' }).click();
    await expect(page.locator('#refresh-interval .seg-option.active')).toHaveText('1m');
    const stored = await page.evaluate(() => window.localStorage.getItem('cr-dashboard-refresh-interval'));
    expect(stored).toBe('60');

    // Selecting "Off" shows "Off" instead of a countdown.
    await options.filter({ hasText: 'Off' }).click();
    await expect(countdown).toHaveText('Off');

    // Clicking the countdown triggers an immediate POST /api/refresh.
    await options.filter({ hasText: '1m' }).click();
    const [request] = await Promise.all([
        page.waitForRequest((req) => req.url().includes('/api/refresh') && req.method() === 'POST'),
        countdown.click(),
    ]);
    expect(request.method()).toBe('POST');
});

test('the refresh split dropdown triggers Incremental and Full POST /api/refresh', async ({ page }) => {
    await page.goto('/');
    const syncNow = page.locator('#refresh-now');
    await expect(syncNow).toHaveText('Refresh');
    await expect(syncNow).toBeEnabled();

    const [incReq] = await Promise.all([
        page.waitForRequest((req) => req.url().includes('/api/refresh') && req.method() === 'POST'),
        syncNow.click(),
    ]);
    expect(incReq.url()).toContain('mode=incremental');

    await page.locator('#btn-refresh-menu').click();
    await expect(page.locator('#refresh-menu')).toBeVisible();
    const [fullReq] = await Promise.all([
        page.waitForRequest((req) => req.url().includes('/api/refresh') && req.method() === 'POST'),
        page.locator('#refresh-menu [data-refresh-mode="full"]').click(),
    ]);
    expect(fullReq.url()).toContain('mode=full');
    await expect(page.locator('#refresh-menu')).toBeHidden();
});

test('SSE refresh events fill a row\'s progress and clear it again on completion', async ({ page, request }) => {
    await page.goto('/');
    await page.waitForSelector('#mr-list > .mr-row');

    const row = page.locator('.mr-row[data-mr-id="201"]');
    await expect(row).toHaveCount(1);

    // Give the EventSource a moment to connect before priming events.
    await page.waitForTimeout(300);

    await request.post('/__test/sse', {
        data: { type: 'progress', mr_id: 201, requests_done: 2, requests_expected: 4 },
    });
    await expect(row).toHaveClass(/refresh-fetching/);
    await expect
        .poll(() => row.evaluate((el) => el.style.getPropertyValue('--refresh-progress')))
        .toBe('0.5');

    await request.post('/__test/sse', { data: { type: 'done', mr_id: 201 } });
    await expect(row).not.toHaveClass(/refresh-fetching/);
    await expect
        .poll(() => row.evaluate((el) => el.style.getPropertyValue('--refresh-progress')))
        .toBe('');
});

test('cycle_started marks queued rows and cycle_done clears any leftovers', async ({ page, request }) => {
    await page.goto('/');
    await page.waitForSelector('#mr-list > .mr-row');

    const queuedRow = page.locator('.mr-row[data-mr-id="201"]');
    const otherRow = page.locator('.mr-row[data-mr-id="202"]');
    await expect(queuedRow).toHaveCount(1);
    await expect(otherRow).toHaveCount(1);

    // Give the EventSource a moment to connect before priming events.
    await page.waitForTimeout(300);

    await request.post('/__test/sse', {
        data: { type: 'cycle_started', total: 1, mr_ids: [201] },
    });
    await expect(queuedRow).toHaveClass(/refresh-queued/);
    await expect(otherRow).not.toHaveClass(/refresh-queued/);

    await request.post('/__test/sse', { data: { type: 'cycle_done', total: 1, done: 1 } });
    await expect(queuedRow).not.toHaveClass(/refresh-queued/);
});

test('a changed event for an unknown MR splices its row in live, sorted, with no list rebuild', async ({ page, request }) => {
    await page.goto('/');
    await page.waitForSelector('#mr-list > .mr-row');

    await expect(page.locator('.mr-row[data-mr-id="210"]')).toHaveCount(0);

    // Mark a body row so we can confirm the list was patched, not rebuilt.
    await page.locator('.mr-row[data-mr-id="204"]').evaluate((el) => {
        el.dataset.testMarker = 'untouched';
    });

    // created_at must be later than every existing body MR so the new row
    // lands at the very end. Derive it from the fixture (regenerated on a
    // rolling "now", so its timestamps drift) rather than hardcoding a date.
    const fixture = await (await request.get('/api/data')).json();
    const latestCreatedAt = fixture.mrs.reduce(
        (max, mr) => (mr.created_at > max ? mr.created_at : max),
        '',
    );
    const nextCreatedAt = new Date(new Date(latestCreatedAt).getTime() + 1000).toISOString();

    await request.post('/__test/mr', {
        data: {
            id: 210,
            iid: 210,
            project: { id: 1, path_with_namespace: 'group/app', name: 'App', avatar_url: null },
            title: 'REC-210 - Brand new MR',
            jira_ticket: 'REC-210',
            description: 'Spliced in live.',
            author: { id: 3, name: 'Ann Lee', username: 'alee', avatar_url: null },
            state: 'opened',
            draft: false,
            stale: false,
            created_at: nextCreatedAt,
            merged_at: null,
            closed_at: null,
            web_url: 'https://gitlab.example.test/group/app/-/merge_requests/210',
            age_seconds: 100,
            time_to_first_approval_seconds: null,
            commit_count: 1,
            commit_diff_urls: [],
            additions: 50,
            deletions: 5,
            pipeline: { status: 'success', indicator: 'check', tint: null },
            approvers: [],
            needs_rebase: false,
            unresolved_discussions: 0,
            approved: false,
            ready: false,
        },
    });

    await page.waitForTimeout(300);
    await request.post('/__test/sse', { data: { type: 'changed', mr_id: 210 } });

    const newRow = page.locator('.mr-row[data-mr-id="210"]');
    await expect(newRow).toHaveCount(1);
    await expect(newRow).toContainText('Brand new MR');

    // Sorted position: it has the latest created_at, so it lands last.
    const idsInOrder = await page.locator('#mr-list > .mr-row').evaluateAll(
        (rows) => rows.map((row) => row.dataset.mrId)
    );
    expect(idsInOrder[idsInOrder.length - 1]).toBe('210');

    // No full rebuild: the marker on row 204 survived.
    expect(await page.locator('.mr-row[data-mr-id="204"]').getAttribute('data-test-marker')).toBe('untouched');
});

test('the topbar shows a connected-users indicator with a rate-limit tooltip', async ({ page }) => {
    await page.goto('/');
    await page.waitForSelector('#mr-list > .mr-row');

    const presence = page.locator('#presence');
    await expect(presence).toBeVisible();
    await expect(presence).toContainText('3 online');
    expect(await presence.getAttribute('title')).toContain('share the GitLab API rate limit');
});

test('description stays collapsed and hovers to a markdown-rendered tooltip', async ({ page }) => {
    await page.goto('/');
    await page.waitForSelector('#mr-list > .mr-row');

    // Descriptions are one ellipsized line, never click-expanded.
    expect(await page.locator('.desc.expanded').count()).toBe(0);
    const cellStyle = await page.locator('.mr-row .desc:visible').first().evaluate((el) => {
        const style = getComputedStyle(el);
        return {
            whiteSpace: style.whiteSpace,
            overflow: style.overflow,
            textOverflow: style.textOverflow,
            truncated: el.scrollWidth > el.clientWidth + 1,
        };
    });
    expect(cellStyle.whiteSpace).toBe('nowrap');
    expect(cellStyle.overflow).toBe('hidden');
    expect(cellStyle.textOverflow).toBe('ellipsis');
    expect(cellStyle.truncated).toBe(true);

    // MR 204 has a markdown description; the cell still shows raw text.
    const row = page.locator('.mr-row', { hasText: 'Fix login redirect' }).first();
    const cell = row.locator('.desc');
    expect(await cell.textContent()).toContain('**the redirect loop**');

    // Hovering the truncated description opens the shared tooltip with the
    // description rendered as markdown.
    await cell.hover();
    const tip = page.locator('.desc-tip');
    await expect(tip).toBeVisible();
    await expect(tip.locator('h2')).toHaveText('Summary');
    expect(await tip.locator('strong').count()).toBeGreaterThanOrEqual(1);
    expect(await tip.locator('code').count()).toBeGreaterThanOrEqual(1);
    expect(await tip.locator('pre code').count()).toBe(1);
    expect(await tip.locator('blockquote').count()).toBe(1);
    expect(await tip.textContent()).toContain('$client->getRedirect($request);');

    // Leaving the cell hides the tooltip again.
    await page.mouse.move(10, 10);
    await expect(tip).toBeHidden();
});

test('my view filter defaults "Show my MRs" ON and toggles authored MRs across Table and Kanban with persistence', async ({ page }) => {
    await page.goto('/?user=1');
    await page.waitForSelector('.mr-section');

    const showMyBtn = page.locator('#btn-show-my-mrs');
    await expect(showMyBtn).toBeVisible();
    await expect(showMyBtn).toBeEnabled();
    await expect(showMyBtn).toHaveText('Show my MRs');
    await expect(showMyBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(showMyBtn).toHaveClass(/is-active/);

    // Default ON: Table splits into "Authored by me" and "Awaiting my review"
    let headings = await page.locator('.mr-section-heading').allTextContents();
    expect(headings.length).toBe(2);
    expect(headings.join(' | ')).toContain('Authored by me');
    expect(headings.join(' | ')).toContain('Awaiting my review');
    expect(await page.locator('.mr-section').nth(1).locator('.status-stale').count()).toBe(0);

    // The bookmarked filter is reflected in the select, and Clear is visible.
    expect(await page.locator('#user-filter-select').inputValue()).toBe('1');
    await expect(page.locator('#user-clear')).toBeVisible();

    // Switching to Kanban shows the authored strip by default and has no duplicate Kanban authored/drafts buttons
    await page.locator('#view-switch .seg-option[data-view="kanban"]').click();
    await expect(page.locator('#kanban-authored-strip')).toBeVisible();
    await expect(page.locator('#btn-kanban-authored-toggle')).toHaveCount(0);
    await expect(page.locator('#btn-kanban-drafts-toggle')).toHaveCount(0);

    // Toggling "Show my MRs" OFF hides authored MRs in Kanban and persists in cookie + localStorage across reload
    await showMyBtn.click();
    await expect(showMyBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(showMyBtn).not.toHaveClass(/is-active/);
    await expect(page.locator('#kanban-authored-strip')).toHaveCount(0);
    const persistedCookie = await page.evaluate(() => document.cookie);
    expect(persistedCookie).toContain('cr-show-my-mrs=0');

    await page.reload();
    await expect(page.locator('#btn-show-my-mrs')).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('#kanban-authored-strip')).toHaveCount(0);

    // Table also hides "Authored by me" while "Show my MRs" is OFF
    await page.locator('#view-switch .seg-option[data-view="table"]').click();
    await expect(page.locator('.mr-section', { hasText: 'Authored by me' })).toHaveCount(0);
    await expect(page.locator('.mr-section', { hasText: 'Awaiting my review' })).toHaveCount(1);

    // Toggling back ON restores authored MRs in both Table and Kanban
    await page.locator('#btn-show-my-mrs').click();
    await expect(page.locator('#btn-show-my-mrs')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.mr-section', { hasText: 'Authored by me' })).toHaveCount(1);
});

test('the top-bar "Hide drafts" toggle filters draft MRs in Table and Kanban and persists across reloads', async ({ page }) => {
    await page.goto('/');
    await page.waitForSelector('#mr-list > .mr-row');

    const hideDraftsBtn = page.locator('#hide-drafts');
    await expect(hideDraftsBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(hideDraftsBtn).not.toHaveClass(/is-active/);
    expect(await page.locator('.col-state .status-draft').count()).toBeGreaterThanOrEqual(1);

    await hideDraftsBtn.click();
    await expect(hideDraftsBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(hideDraftsBtn).toHaveClass(/is-active/);
    await expect(page.locator('.col-state .status-draft')).toHaveCount(0);
    await expect(page.locator('.mr-row[data-mr-id="209"]')).toHaveCount(0);

    // The preference is persisted, so a reload keeps drafts hidden.
    await page.reload();
    await page.waitForSelector('#mr-list > .mr-row');
    await expect(page.locator('#hide-drafts')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.mr-row[data-mr-id="209"]')).toHaveCount(0);

    // Clicking again restores the draft row without a reload.
    await page.locator('#hide-drafts').click();
    await expect(page.locator('#hide-drafts')).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('.mr-row[data-mr-id="209"]')).toHaveCount(1);

    // "My view" section counts follow the filter too (Show my MRs is ON by default).
    await page.goto('/?user=1');
    await page.waitForSelector('.mr-section');
    const authored = page.locator('.mr-section', { hasText: 'Authored by me' });
    const countInHeading = async () => {
        const text = await authored.locator('.mr-section-heading').textContent();
        return parseInt(text.match(/\((\d+)\)/)?.[1] ?? '0', 10);
    };
    await page.locator('#hide-drafts').click();
    await expect(authored.locator('.mr-row[data-mr-id="209"]')).toHaveCount(0);
    await expect.poll(countInHeading).toBe(await authored.locator('.mr-row').count());
});

test('a changed event drops an MR I just approved from "awaiting my review"', async ({ page, request }) => {
    await page.goto('/?user=2');
    await page.waitForSelector('.mr-section');

    // MR 205 (Jane Doe, no approvers yet) is waiting on John Roe's review.
    const awaiting = page.locator('.mr-section', { hasText: 'Awaiting my review' });
    await expect(awaiting.locator('.mr-row[data-mr-id="205"]')).toHaveCount(1);
    const headingCount = async () => {
        const text = await awaiting.locator('.mr-section-heading').textContent();
        return parseInt(text.match(/\((\d+)\)/)?.[1] ?? '0', 10);
    };
    const rowsBefore = await headingCount();

    // Approve MR 205 as user 2, then fire a changed event: the row patch
    // carries the ?user=2 filter, the fixture answers 404 (approved by me),
    // and the row must leave the board instead of being spliced back in.
    const fixture = await (await request.get('/api/data')).json();
    const mr205 = fixture.mrs.find((mr) => mr.id === 205);
    mr205.approvers = [
        ...(mr205.approvers || []),
        { id: 2, name: 'John Roe', username: 'jroe', avatar_url: null, approved_at: new Date().toISOString() },
    ];
    await request.post('/__test/mr', { data: mr205 });

    await page.waitForTimeout(300);
    await request.post('/__test/sse', { data: { type: 'changed', mr_id: 205 } });

    await expect(awaiting.locator('.mr-row[data-mr-id="205"]')).toHaveCount(0);
    // The section heading count follows the row removal.
    await expect.poll(headingCount).toBe(rowsBefore - 1);
});

test('chart x-axis labels show dates, not bogus year numbers', async ({ page }) => {
    // Capture the text uPlot paints onto the chart canvases.
    await page.addInitScript(() => {
        window.__axisTexts = [];
        const orig = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function (text, x, y, ...rest) {
            if (text != null && String(text).length <= 40) {
                const canvas = this.canvas;
                const r = canvas.getBoundingClientRect();
                window.__axisTexts.push({ text: String(text), pageX: r.left + x, pageY: r.top + y });
            }
            return orig.call(this, text, x, y, ...rest);
        };
    });

    await page.goto('/');
    await page.locator('#sidebar-tab-switch [data-tab="graphs"]').click();
    await page.waitForSelector('.cell');
    await page.waitForTimeout(500);

    // The bottom strip of a metric cell is the x-axis. It must show dates
    // ("2026-07-08") and never the bogus ~58,000-year tick numbers uPlot's
    // built-in time formatter produced for millisecond data.
    const coverage = page.locator('.cell', { hasText: 'Coverage %' }).first();
    const box = await coverage.locator('.chart-wrap').boundingBox();
    const labels = await page.evaluate((bottom) => (
        window.__axisTexts
            .filter((d) => d.pageY > bottom - 42 && d.pageY < bottom)
            .map((d) => d.text)
    ), box.y + box.height);

    expect(labels.length).toBeGreaterThanOrEqual(2);
    expect(labels.some((t) => /^\d{4}-\d{2}-\d{2}$/.test(t))).toBe(true);
    expect(labels.every((t) => !/^\d{5}$/.test(t))).toBe(true);
});

test('chart cells mark each line with an avatar on its last point', async ({ page }) => {
    await page.goto('/');
    await page.locator('#sidebar-tab-switch [data-tab="graphs"]').click();
    await page.waitForSelector('.cell');
    await page.waitForTimeout(500);

    // Each metric cell with data shows one avatar marker per person at the last
    // drawn point of its line. Markers fall back to an initial for avatarless
    // users instead of a broken <img src="">.
    const coverage = page.locator('.cell', { hasText: 'Coverage %' }).first();
    const markers = coverage.locator('.avatar-point');
    expect(await markers.count()).toBeGreaterThanOrEqual(1);
    // Every marker is either an <img> with a src or an initials fallback span.
    const markerKinds = await markers.evaluateAll((els) =>
        els.map((el) => ({ tag: el.tagName, hasSrc: Boolean(el.getAttribute('src')) }))
    );
    for (const kind of markerKinds) {
        expect(kind.tag === 'IMG' ? kind.hasSrc : true).toBe(true);
    }
});

test('hovering a chart shows a toolbar with each avatar and its value at that time', async ({ page }) => {
    await page.goto('/');
    await page.locator('#sidebar-tab-switch [data-tab="graphs"]').click();
    await page.waitForSelector('.cell');
    await page.waitForTimeout(500);

    const coverage = page.locator('.cell', { hasText: 'Coverage %' }).first();
    const tip = coverage.locator('.chart-tip');
    expect(await tip.evaluate((el) => el.hidden)).toBe(true);

    // Move the cursor onto the chart: a toolbar appears with a date header and
    // one row per person, each carrying an avatar and a value.
    const box = await coverage.locator('.chart-wrap').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(200);
    expect(await tip.evaluate((el) => el.hidden)).toBe(false);
    expect(await tip.locator('.tip-head').textContent()).toMatch(/^\d{4}-\d{2}-\d{2}/);
    const rows = tip.locator('.tip-row');
    expect(await rows.count()).toBeGreaterThanOrEqual(1);
    for (let i = 0; i < await rows.count(); i++) {
        const row = rows.nth(i);
        expect(await row.locator('.tip-avatar, .tip-avatar-fallback').count()).toBe(1);
        expect(await row.locator('.tip-name').textContent()).toBeTruthy();
        expect(await row.locator('.tip-val').textContent()).toBeTruthy();
    }

    // Rows are ordered by all-time MR count (descending), matching the user
    // dropdown: John Roe (7), Jane Doe (4), Ann Lee (2).
    const names = await rows.locator('.tip-name').allTextContents();
    expect(names).toEqual(['John Roe', 'Jane Doe', 'Ann Lee']);

    // Leaving the chart hides the toolbar again.
    await page.mouse.move(10, 10);
    await page.waitForTimeout(200);
    expect(await tip.evaluate((el) => el.hidden)).toBe(true);
});

test('cell headers show the latest team-level value and update with the mean/median toggle', async ({ page }) => {
    await page.goto('/');
    await page.waitForSelector('#mr-list > .mr-row');
    await page.locator('#sidebar-tab-switch [data-tab="graphs"]').click();
    await page.waitForSelector('.cell canvas');

    // Coverage % is a "values" kind metric; its header shows the team-level
    // current value next to the title.
    const coverage = page.locator('.cell', { hasText: 'Coverage %' }).first();
    const coverageValue = coverage.locator('.cell-value');
    await expect(coverageValue).toBeVisible();
    expect(await coverageValue.textContent()).toMatch(/^·\s*[\d.]+%$/);

    // Time to review is a "meanmedian" kind metric; toggling mean/median
    // changes the displayed team value (or at minimum re-renders it) since
    // the aggregate is computed from the selected mode's per-person series.
    const review = page.locator('.cell', { hasText: 'Time to review' }).first();
    const reviewValue = review.locator('.cell-value');
    await expect(reviewValue).toBeVisible();
    const before = await reviewValue.textContent();

    await review.locator('.seg-control .seg-option', { hasText: 'median' }).click();
    await page.waitForTimeout(100);
    const afterReviewValue = page.locator('.cell', { hasText: 'Time to review' }).first().locator('.cell-value');
    await expect(afterReviewValue).toBeVisible();
    expect(await afterReviewValue.textContent()).toMatch(/^·\s*\S/);
});

test('the mean/median segmented control highlights the active mode and applies to every chart', async ({ page }) => {
    await page.goto('/');
    await page.locator('#sidebar-tab-switch [data-tab="graphs"]').click();
    await page.waitForSelector('.cell canvas');

    const review = page.locator('.cell', { hasText: 'Time to review' }).first();
    const seg = review.locator('.seg-control');
    const meanOption = seg.locator('.seg-option', { hasText: 'mean' });
    const medianOption = seg.locator('.seg-option', { hasText: 'median' });

    // Defaults to mean, shown active.
    await expect(meanOption).toHaveClass(/active/);
    await expect(medianOption).not.toHaveClass(/active/);

    await medianOption.click();
    await page.waitForTimeout(100);

    // Mode is shared: every meanmedian cell's control now shows median active,
    // including this same cell after it was rebuilt.
    const reviewAfter = page.locator('.cell', { hasText: 'Time to review' }).first();
    const segAfter = reviewAfter.locator('.seg-control');
    await expect(segAfter.locator('.seg-option', { hasText: 'median' })).toHaveClass(/active/);
    await expect(segAfter.locator('.seg-option', { hasText: 'mean' })).not.toHaveClass(/active/);

    // Scoped to cell headers: the topbar's refresh-interval control is also a
    // .seg-control but has no mean/median options.
    const otherMeanMedianControls = page.locator('.cell-header .seg-control');
    const count = await otherMeanMedianControls.count();
    expect(count).toBeGreaterThan(0);
    for (let i = 0; i < count; i++) {
        await expect(otherMeanMedianControls.nth(i).locator('.seg-option', { hasText: 'median' })).toHaveClass(/active/);
    }
});

test('a poll with unchanged data skips the rebuild', async ({ page }) => {
    await page.goto('/');
    await page.locator('#sidebar-tab-switch [data-tab="graphs"]').click();
    await page.waitForSelector('.cell canvas');
    await page.waitForTimeout(500);

    // Open a chart tooltip by hovering, then trigger a reload identical to
    // the 60s poll (same bucket/user, same meta.last_sync_at fixture). If the
    // charts were rebuilt, uPlot would tear down and recreate the canvas
    // (and the tooltip would lose its cursor-driven state); the canvas node
    // identity is the simplest signal that no rebuild happened.
    const coverage = page.locator('.cell', { hasText: 'Coverage %' }).first();
    const box = await coverage.locator('.chart-wrap').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(200);
    await expect(coverage.locator('.chart-tip')).toBeVisible();

    await page.evaluate(() => {
        document.querySelector('.cell canvas').dataset.marker = 'before-reload';
    });

    await page.evaluate(() => window.__crDashboardReload());
    await page.waitForTimeout(300);

    expect(
        await page.evaluate(() => document.querySelector('.cell canvas').dataset.marker)
    ).toBe('before-reload');
    // The tooltip the cursor was over is still shown (its uPlot instance was
    // never torn down and rebuilt).
    await expect(coverage.locator('.chart-tip')).toBeVisible();
});

test('drag-zooming one chart applies the same x-range to every chart, and double-click resets all', async ({ page }) => {
    await page.goto('/');
    await page.locator('#sidebar-tab-switch [data-tab="graphs"]').click();
    await page.waitForSelector('.cell canvas');
    await page.waitForTimeout(500);

    const originalScales = await page.evaluate(() => window.__crChartXScales());
    expect(originalScales.filter(Boolean).length).toBeGreaterThan(1);

    const coverage = page.locator('.cell', { hasText: 'Coverage %' }).first();
    const box = await coverage.locator('.chart-wrap').boundingBox();

    // Drag-select a narrow x-range on one chart.
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width * 0.2, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.6, y, { steps: 5 });
    await page.mouse.up();
    await page.waitForTimeout(200);

    const zoomedScales = await page.evaluate(() => window.__crChartXScales());
    const present = zoomedScales.filter(Boolean);
    expect(present.length).toBeGreaterThan(1);
    // Every chart shares the same zoomed x-range.
    for (const s of present) {
        expect(s.min).toBeCloseTo(present[0].min, -2);
        expect(s.max).toBeCloseTo(present[0].max, -2);
    }
    // The range actually narrowed from the full extent.
    const before = originalScales.find(Boolean);
    expect(present[0].max - present[0].min).toBeLessThan(before.max - before.min);

    // Double-click resets every chart back to its full extent.
    await coverage.locator('.chart-wrap').dblclick({ position: { x: box.width / 2, y: box.height / 2 } });
    await page.waitForTimeout(300);
    const resetScales = await page.evaluate(() => window.__crChartXScales());
    const resetPresent = resetScales.filter(Boolean);
    for (let i = 0; i < resetPresent.length; i++) {
        expect(resetPresent[i].min).toBeCloseTo(originalScales.filter(Boolean)[i].min, -2);
        expect(resetPresent[i].max).toBeCloseTo(originalScales.filter(Boolean)[i].max, -2);
    }
});

test('a user keeps the same color across every chart they appear in', async ({ page }) => {
    await page.goto('/');
    await page.locator('#sidebar-tab-switch [data-tab="graphs"]').click();
    await page.waitForSelector('.cell');
    await page.waitForTimeout(500);

    // John Roe (user id 2) appears in the "Coverage %" chart alongside two
    // other people, and in the "First response time" chart alongside only
    // one other person; the two charts assign that other person a different
    // object-key order. A stable global color mapping (keyed by user id, not
    // by per-chart series index) must still give John Roe the same color in
    // both.
    async function borderColorFor(cellTitle, personName) {
        const cell = page.locator('.cell', { hasText: cellTitle }).first();
        await cell.scrollIntoViewIfNeeded();
        const box = await cell.locator('.chart-wrap').boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.waitForTimeout(200);
        const row = cell.locator('.tip-row', { hasText: personName });
        await expect(row).toBeVisible();
        return row.evaluate((el) => getComputedStyle(el).borderLeftColor);
    }

    const coverageColor = await borderColorFor('Coverage %', 'John Roe');
    const firstResponseColor = await borderColorFor('First response time', 'John Roe');
    expect(coverageColor).toBe(firstResponseColor);
});

test('on a phone the MR table scrolls as one unit and row borders span every column', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await page.waitForSelector('#mr-list > .mr-row');

    // The table is wider than the viewport and scrolls at the panel level,
    // with the header sticking to the top while rows scroll vertically.
    const panel = page.locator('.mr-panel');
    const dims = await panel.evaluate((el) => ({
        overflowX: getComputedStyle(el).overflowX,
        scrollable: el.scrollWidth > el.clientWidth,
    }));
    expect(dims.overflowX).toBe('auto');
    expect(dims.scrollable).toBe(true);
    expect(await page.locator('.mr-header').evaluate((el) => getComputedStyle(el).position)).toBe('sticky');

    // Rows and the header span the full table width, so a row's bottom border
    // reaches the last column instead of stopping at the screen edge.
    const widths = await page.locator('.mr-row:visible').first().evaluate((row) => ({
        row: row.getBoundingClientRect().width,
        header: document.querySelector('.mr-header').getBoundingClientRect().width,
    }));
    expect(widths.row).toBeGreaterThan(600);
    expect(widths.row).toBe(widths.header);

    // Scrolling the panel right keeps the header and rows aligned as one table.
    await panel.evaluate((el) => {
        el.scrollLeft = 800;
    });
    await page.waitForTimeout(50);
    const aligned = await page.evaluate(() => {
        const header = document.querySelector('.mr-header').getBoundingClientRect().left;
        const row = [...document.querySelectorAll('.mr-row')]
            .find((el) => el.getBoundingClientRect().width > 0)
            .getBoundingClientRect().left;

        return { header, row };
    });
    expect(aligned.row).toBe(aligned.header);
});

test('on a phone the metrics stack one per row and scroll vertically', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await page.locator('#sidebar-tab-switch [data-tab="graphs"]').click();
    await page.waitForSelector('.cell canvas');

    const body = page.locator('#sidebar-body');
    const panel = page.locator('#stats-panel');
    const dims = await body.evaluate((el) => ({
        overflowY: getComputedStyle(el).overflowY,
        scrollable: el.scrollHeight > el.clientHeight,
    }));
    expect(dims.overflowY).toBe('auto');
    expect(dims.scrollable).toBe(true);

    // Every metric cell spans the full panel width (one per line).
    const widths = await panel.locator('.cell').evaluateAll((cells) =>
        cells.map((cell) => Math.round(cell.getBoundingClientRect().width))
    );
    expect(widths.length).toBeGreaterThanOrEqual(9);
    expect(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(2);
    expect(widths[0]).toBeGreaterThan(300);

    // The charts still render.
    expect(await panel.locator('canvas').count()).toBeGreaterThanOrEqual(1);
});

test('tap support on touch: chart tooltip, tip-icon, and description toggles show and dismiss on tap-outside', async ({ page }) => {
    await page.goto('/');
    await page.locator('#sidebar-tab-switch [data-tab="graphs"]').click();
    await page.waitForSelector('.cell canvas');
    await page.waitForTimeout(500);

    // Simulate a touch tap by dispatching a synthetic TouchEvent (works
    // headless without a real touchscreen).
    async function tap(locator, offset) {
        const box = await locator.boundingBox();
        const x = box.x + (offset ? offset.x : box.width / 2);
        const y = box.y + (offset ? offset.y : box.height / 2);
        await page.evaluate(({ x, y }) => {
            const target = document.elementFromPoint(x, y);
            const touch = new Touch({ identifier: 1, target, clientX: x, clientY: y });
            target.dispatchEvent(new TouchEvent('touchstart', { touches: [touch], bubbles: true, cancelable: true }));
            // Real touch devices synthesize a click after touchstart/touchend;
            // reproduce that so click-driven toggle handlers (tip-icon, desc) fire.
            target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        }, { x, y });
        return { x, y };
    }

    // Tap on a chart shows the chart tooltip.
    const coverage = page.locator('.cell', { hasText: 'Coverage %' }).first();
    await tap(coverage.locator('.chart-wrap'));
    await page.waitForTimeout(150);
    await expect(coverage.locator('.chart-tip')).toBeVisible();

    // Tapping outside the chart hides it.
    await page.evaluate(() => {
        const touch = new Touch({ identifier: 2, target: document.body, clientX: 2, clientY: 2 });
        document.body.dispatchEvent(new TouchEvent('touchstart', { touches: [touch], bubbles: true, cancelable: true }));
    });
    await page.waitForTimeout(150);
    await expect(coverage.locator('.chart-tip')).toBeHidden();

    // Tap on the (?) tip icon toggles its tooltip open.
    const tipIcon = coverage.locator('.tip-icon');
    await tap(tipIcon);
    await expect(tipIcon).toHaveClass(/open/);

    // Tapping outside closes it.
    await page.evaluate(() => {
        const touch = new Touch({ identifier: 3, target: document.body, clientX: 2, clientY: 2 });
        document.body.dispatchEvent(new TouchEvent('touchstart', { touches: [touch], bubbles: true, cancelable: true }));
    });
    await expect(tipIcon).not.toHaveClass(/open/);

    // Tap on a truncated description toggles its tooltip.
    await page.waitForSelector('#mr-list > .mr-row');
    const descs = page.locator('.col-desc');
    const count = await descs.count();
    let truncated = null;
    for (let i = 0; i < count; i++) {
        const d = descs.nth(i);
        const isTruncated = await d.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
        if (isTruncated) {
            truncated = d;
            break;
        }
    }
    test.skip(!truncated, 'no truncated description in fixture data');
    if (truncated) {
        await tap(truncated);
        await expect(page.locator('.desc-tip')).toBeVisible();
        await page.evaluate(() => {
            const touch = new Touch({ identifier: 4, target: document.body, clientX: 2, clientY: 2 });
            document.body.dispatchEvent(new TouchEvent('touchstart', { touches: [touch], bubbles: true, cancelable: true }));
        });
        await expect(page.locator('.desc-tip')).toBeHidden();
    }
});

test('clicking a stacked graph cell title expands its height; clicking again or Escape collapses it', async ({ page }) => {
    await page.goto('/');
    await page.locator('#sidebar-tab-switch [data-tab="graphs"]').click();
    await page.waitForSelector('.cell canvas');
    await page.waitForTimeout(500);

    const coverage = page.locator('.cell', { hasText: 'Coverage %' }).first();
    const beforeBox = await coverage.boundingBox();

    await coverage.locator('.cell-title').click();
    await page.waitForTimeout(200);

    expect(await page.locator('.cell.focused').count()).toBe(1);
    await expect(coverage).toHaveClass(/focused/);
    const afterBox = await coverage.boundingBox();
    expect(afterBox.height).toBeGreaterThan(beforeBox.height * 1.4);

    // Focusing a different cell moves the focus (only one at a time).
    const firstResponse = page.locator('.cell', { hasText: 'First response time' }).first();
    await firstResponse.locator('.cell-title').click();
    await page.waitForTimeout(200);
    expect(await page.locator('.cell.focused').count()).toBe(1);
    await expect(firstResponse).toHaveClass(/focused/);
    await expect(coverage).not.toHaveClass(/focused/);

    // Escape collapses the focused cell.
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    expect(await page.locator('.cell.focused').count()).toBe(0);

    // Clicking the same title again toggles focus back off.
    await coverage.locator('.cell-title').click();
    await expect(coverage).toHaveClass(/focused/);
    await coverage.locator('.cell-title').click();
    await expect(coverage).not.toHaveClass(/focused/);
});

test('Phase 3: Collapsible & pointer-resizable right sidebar persists and keeps MR table snapped to 100%', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await page.waitForSelector('#mr-list > .mr-row');

    const toggle = page.locator('#btn-sidebar-toggle');
    const sidebar = page.locator('#right-sidebar');
    const resizer = page.locator('#sidebar-resizer');

    const assertTableSnaps100 = async () => {
        const snap = await page.evaluate(() => {
            const panel = document.querySelector('#table-surface').getBoundingClientRect().width;
            const header = document.querySelector('#mr-header').getBoundingClientRect().width;
            const row = document.querySelector('#mr-list > .mr-row').getBoundingClientRect().width;
            return { panel, header, row };
        });
        expect(Math.abs(snap.header - snap.panel)).toBeLessThanOrEqual(2);
        expect(Math.abs(snap.row - snap.panel)).toBeLessThanOrEqual(2);
    };

    await expect(sidebar).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(toggle).toHaveClass(/is-active/);
    await assertTableSnaps100();

    // Pointer-drag resizer left to widen sidebar from ~390px to ~520px
    const rBox = await resizer.boundingBox();
    const initialW = (await sidebar.boundingBox()).width;
    await page.mouse.move(rBox.x + rBox.width / 2, rBox.y + 100);
    await page.mouse.down();
    await page.mouse.move(rBox.x - 130, rBox.y + 100, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(150);

    const resizedW = (await sidebar.boundingBox()).width;
    expect(resizedW).toBeGreaterThan(initialW + 80);
    await assertTableSnaps100();

    // Reload preserves resized sidebar width
    await page.reload();
    await page.waitForSelector('#mr-list > .mr-row');
    const reloadedW = (await sidebar.boundingBox()).width;
    expect(Math.abs(reloadedW - resizedW)).toBeLessThanOrEqual(4);
    await assertTableSnaps100();

    // Collapsing hides sidebar & snaps MR table to full 100% viewport width
    await toggle.click();
    await expect(sidebar).toBeHidden();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    const fullTableW = await page.locator('#table-surface').evaluate((el) => el.getBoundingClientRect().width);
    expect(fullTableW).toBeGreaterThan(1400);
    await assertTableSnaps100();

    // Reload preserves collapsed state
    await page.reload();
    await page.waitForSelector('#mr-list > .mr-row');
    await expect(sidebar).toBeHidden();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');

    // Re-expanding restores sidebar and keeps table snapped to 100%
    await toggle.click();
    await expect(sidebar).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await assertTableSnaps100();
});

test('Phase 3: Leaderboard renders 7 directional + separated 3 neutral metrics and shares Mean|Median with stacked Graphs', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await page.waitForSelector('.lb-card');

    // 7 directional metrics + 3 separated neutral metrics
    const directionalCards = page.locator('.lb-section-directional .lb-card');
    const neutralCards = page.locator('.lb-section-neutral .lb-card');
    await expect(directionalCards).toHaveCount(7);
    await expect(neutralCards).toHaveCount(3);

    const dirKeys = await directionalCards.evaluateAll((els) => els.map((e) => e.dataset.metricKey));
    expect(dirKeys).toEqual([
        'coverage',
        'time_to_review',
        'stale_count',
        'time_to_first_approve',
        'time_to_merge',
        'first_response_time',
        'merged_count',
    ]);
    const neuKeys = await neutralCards.evaluateAll((els) => els.map((e) => e.dataset.metricKey));
    expect(neuKeys).toEqual(['approvals_given', 'discussions_started', 'mr_size']);

    // Check Mean vs Median updates Leaderboard values (#1 in time_to_review flips from John Roe to Jane Doe!)
    const ttrCard = page.locator('.lb-card[data-metric-key="time_to_review"]');
    await expect(ttrCard.locator('.lb-row').first()).toContainText('John Roe');

    await page.locator('#agg-mode-switch [data-agg="median"]').click();
    await expect(ttrCard.locator('.lb-row').first()).toContainText('Jane Doe');

    // Switch to Graphs tab -> all 10 stacked uPlot charts render and reflect median mode
    await page.locator('#sidebar-tab-switch [data-tab="graphs"]').click();
    await page.waitForSelector('.cell canvas');
    await expect(page.locator('#stats-panel .cell')).toHaveCount(10);
    await expect(page.locator('#agg-mode-switch [data-agg="median"]')).toHaveClass(/active/);
});

test('Phase 3: 4-Column Kanban ordering, Returned pinning + Table highlight, Drafts toggle, Approval precedence, Merged column + Approved by me badge, independent Clear buttons, and inline actions', async ({ page, request }) => {
    await request.post('/__test/state', { data: { resetPhase3: true } });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/?user=2');
    await page.waitForSelector('.mr-section');

    // 1. Table view highlights Returned-after-changes MR 207 with compact `+2` badge + descriptive tooltip and row emphasis
    const returnedTableRow = page.locator('.mr-row[data-mr-id="207"]');
    await expect(returnedTableRow).toHaveClass(/is-returned-row/);
    await expect(returnedTableRow.locator('.status-returned')).toHaveText('+2');
    await expect(returnedTableRow.locator('.status-returned')).toHaveAttribute('title', /Returned after changes · \+2 new commits/);
    await expect(returnedTableRow.locator('.returned-inline-tag')).toHaveText('+2');

    // 2. Switch to Kanban view and verify persistence across reload
    await page.locator('#view-switch [data-view="kanban"]').click();
    await expect(page.locator('#kanban-surface')).toBeVisible();
    await expect(page.locator('#table-surface')).toBeHidden();

    await page.reload();
    await expect(page.locator('#kanban-surface')).toBeVisible();

    // 3. Owner-locked left-to-right 4-column order: Rejected -> Needs my review -> Approved -> Merged
    const cols = page.locator('#kanban-grid .kanban-col');
    await expect(cols).toHaveCount(4);
    const colOrder = await cols.evaluateAll((els) => els.map((e) => e.dataset.col));
    expect(colOrder).toEqual(['rejected', 'needs_review', 'approved', 'merged']);
    await expect(page.locator('.kanban-col[data-col="approved"] .kanban-col-title')).toHaveText('Approved');
    await expect(page.locator('.kanban-col[data-col="merged"] .kanban-col-title')).toHaveText('Merged');

    const colBoxes = await cols.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().x));
    expect(colBoxes[0]).toBeLessThan(colBoxes[1]);
    expect(colBoxes[1]).toBeLessThan(colBoxes[2]);
    expect(colBoxes[2]).toBeLessThan(colBoxes[3]);

    // 4. Rejected (left) contains MR 211
    const colRejected = page.locator('.kanban-col[data-col="rejected"]');
    await expect(colRejected.locator('.k-card[data-mr-id="211"]')).toHaveCount(1);

    // 5. Needs my review (2nd): Returned MR 207 is pinned strictly FIRST above untouched MRs with compact `+2` pill + tooltip
    const colNeeds = page.locator('.kanban-col[data-col="needs_review"]');
    const needsCards = colNeeds.locator('.k-card');
    const firstNeedsId = await needsCards.first().getAttribute('data-mr-id');
    expect(firstNeedsId).toBe('207');
    await expect(needsCards.first().locator('.pill-returned')).toHaveText('+2');
    await expect(needsCards.first().locator('.pill-returned')).toHaveAttribute('title', /Returned after changes · \+2 new commits/);

    // 6. Top-bar "Hide drafts" toggle controls Kanban Draft MR 212 (no duplicate column drafts button)
    await expect(page.locator('#btn-kanban-drafts-toggle')).toHaveCount(0);
    await expect(page.locator('#btn-kanban-authored-toggle')).toHaveCount(0);
    await expect(colNeeds.locator('.k-card[data-mr-id="212"]')).toHaveCount(1);
    await page.locator('#hide-drafts').click();
    await expect(colNeeds.locator('.k-card[data-mr-id="212"]')).toHaveCount(0);
    await page.locator('#hide-drafts').click();
    await expect(colNeeds.locator('.k-card[data-mr-id="212"]')).toHaveCount(1);

    // 7. Approved (3rd): open approved MRs ONLY (MR 204 with unresolved discussion -> approval precedence, NO merged MRs!)
    const colApproved = page.locator('.kanban-col[data-col="approved"]');
    await expect(colApproved.locator('.k-card[data-mr-id="204"]')).toHaveCount(1);
    await expect(colApproved.locator('.k-card[data-mr-id="204"] .pill-purple')).toContainText('Approved');
    await expect(colApproved.locator('.k-card[data-mr-id="204"] .pill-ci-running')).toHaveText('CI: running');
    await expect(colApproved.locator('.k-card[data-mr-id="213"]')).toHaveCount(0);
    await expect(colApproved.locator('.k-card[data-mr-id="214"]')).toHaveCount(0);

    // 7b. Merged (4th, rightmost): ALL recently merged MRs ordered newest-first (214 then 213),
    //     with crisp green "Approved by me" badge ONLY on MR 213 (approved by user 2)!
    const colMerged = page.locator('.kanban-col[data-col="merged"]');
    const mergedCardIds = await colMerged.locator('.k-card').evaluateAll((els) => els.map((e) => e.dataset.mrId));
    expect(mergedCardIds).toEqual(['214', '213']);
    await expect(colMerged.locator('.k-card[data-mr-id="213"] .pill-approved-by-me')).toHaveText('Approved by me');
    await expect(colMerged.locator('.k-card[data-mr-id="214"] .pill-approved-by-me')).toHaveCount(0);

    // Kanban cards show CI pills (CI: pass on MR 211), right column with +/- & age above bottom-right author avatar, and NO card-level Approve/Reject buttons
    const card211 = colRejected.locator('.k-card[data-mr-id="211"]');
    await expect(card211.locator('.pill-ci-pass')).toHaveText('CI: pass');
    await expect(page.locator('#kanban-grid .k-action-approve')).toHaveCount(0);
    await expect(page.locator('#kanban-grid .k-action-request-changes')).toHaveCount(0);
    const asideLayout = await card211.evaluate((card) => {
        const main = card.querySelector('.k-card-main').getBoundingClientRect();
        const aside = card.querySelector('.k-card-aside').getBoundingClientRect();
        const meta = card.querySelector('.k-card-aside .k-card-right').getBoundingClientRect();
        const avatar = card.querySelector('.k-card-aside .k-card-author-avatar').getBoundingClientRect();
        return {
            asideOnRight: aside.left >= main.right - 1,
            metaAboveAvatar: meta.bottom <= avatar.top + 1,
            avatarNearBottom: Math.abs(aside.bottom - avatar.bottom) <= 2,
            avatarNearRight: Math.abs(aside.right - avatar.right) <= 2,
        };
    });
    expect(asideLayout).toEqual({
        asideOnRight: true,
        metaAboveAvatar: true,
        avatarNearBottom: true,
        avatarNearRight: true,
    });

    // 8. Clear approved empties ONLY Approved (leaving Merged intact!), and Clear merged empties Merged independently & persists across reload
    await page.locator('#btn-clear-approved').click();
    await expect(colApproved.locator('.k-card')).toHaveCount(0);
    await expect(colMerged.locator('.k-card')).toHaveCount(2);

    await page.locator('#btn-clear-merged').click();
    await expect(colMerged.locator('.k-card')).toHaveCount(0);

    await page.reload();
    await expect(page.locator('.kanban-col[data-col="approved"] .k-card')).toHaveCount(0);
    await expect(page.locator('.kanban-col[data-col="merged"] .k-card')).toHaveCount(0);

    // 9. Opening MR 207 from Kanban into CR Viewer and approving moves it into Approved (Standup) live
    await page.evaluate(() => {
        window.localStorage.setItem('cr-dashboard-personal-pat-v2', 'glpat-john-test-token');
    });
    const card207 = page.locator('.kanban-col[data-col="needs_review"] .k-card[data-mr-id="207"]');
    await card207.click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await page.locator('#btn-cr-approve').click();
    await expect(page.locator('#toggl-modal')).toBeVisible();
    await page.locator('#btn-toggl-skip').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeHidden();
    await expect(page.locator('.kanban-col[data-col="approved"] .k-card[data-mr-id="207"]')).toHaveCount(1);
    await expect(page.locator('.kanban-col[data-col="needs_review"] .k-card[data-mr-id="207"]')).toHaveCount(0);

    // Reset fixture state so subsequent tests start clean
    await request.post('/__test/state', { data: { resetPhase3: true } });
});

test('Phase 2: Darcula default theme loads and Gaussian sliders re-theme live and persist', async ({ page }) => {
    await page.goto('/');
    await page.waitForSelector('#mr-list > .mr-row');

    const initialBg = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim());
    expect(initialBg.toLowerCase()).toBe('#2b2b2b');

    await page.locator('#btn-settings').click();
    await expect(page.locator('#settings-modal')).toBeVisible();
    await page.locator('#settings-nav [data-stab="theme"]').click();

    expect(await page.locator('.gaussian-canvas').count()).toBe(7);

    // Move --bg Gaussian slider toward lighter value and confirm live token update
    const bgSlider = page.locator('.gaussian-range[data-token="--bg"]');
    await bgSlider.fill('650');
    await bgSlider.dispatchEvent('input');

    const updatedBg = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim());
    expect(updatedBg.toLowerCase()).not.toBe('#2b2b2b');

    // Reload preserves customized theme
    await page.reload();
    await page.waitForSelector('#mr-list > .mr-row');
    const persistedBg = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim());
    expect(persistedBg.toLowerCase()).toBe(updatedBg.toLowerCase());
});

test('Phase 2: Table snaps to 100%, Columns picker stays open, reordering persists, and Request a column lives only inside picker', async ({ page, request }) => {
    await request.post('/__test/state', { data: { resetColRequests: true } });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await page.waitForSelector('#mr-list > .mr-row');

    // Table snaps strictly to 100% of container width
    const snap = await page.evaluate(() => {
        const panel = document.querySelector('.mr-panel').getBoundingClientRect().width;
        const header = document.querySelector('#mr-header').getBoundingClientRect().width;
        const row = document.querySelector('#mr-list > .mr-row').getBoundingClientRect().width;
        return { panel, header, row };
    });
    expect(Math.abs(snap.header - snap.panel)).toBeLessThanOrEqual(2);
    expect(Math.abs(snap.row - snap.panel)).toBeLessThanOrEqual(2);

    // "Request a column" must NOT be a standalone button next to Columns picker
    await expect(page.locator('#mr-toolbar > button', { hasText: /request a column/i })).toHaveCount(0);

    // Open Columns picker; verify toggling & reordering keep picker open
    await page.locator('#btn-columns-picker').click();
    const picker = page.locator('#col-picker-popover');
    await expect(picker).toBeVisible();
    await expect(picker.locator('#btn-request-column-in-picker')).toBeVisible();

    // Uncheck "Jira" -> picker stays open and column disappears while snapping to 100%
    await picker.locator('input[data-col-toggle="jira"]').uncheck();
    await expect(picker).toBeVisible();
    await expect(page.locator('#mr-header .col-jira')).toHaveCount(0);

    // Move "Title" up using move button -> picker stays open & order updates
    const titleRow = picker.locator('.col-picker-row[data-col-key="title"]');
    await titleRow.locator('button[aria-label="Move Title up"]').click();
    await expect(picker).toBeVisible();

    const orderBeforeReload = await page.locator('#mr-header .mr-th').evaluateAll((els) => els.map((e) => e.dataset.colKey));
    expect(orderBeforeReload).not.toContain('jira');

    // Reload preserves visibility & order
    await page.reload();
    await page.waitForSelector('#mr-list > .mr-row');
    const orderAfterReload = await page.locator('#mr-header .mr-th').evaluateAll((els) => els.map((e) => e.dataset.colKey));
    expect(orderAfterReload).toEqual(orderBeforeReload);

    // Open picker -> Request a column -> submits and shows persistent shared header badge
    await page.locator('#btn-columns-picker').click();
    await picker.locator('#btn-request-column-in-picker').click();
    await expect(page.locator('#col-request-modal')).toBeVisible();
    await page.locator('#col-req-name').fill('Coverage %');
    await page.locator('#col-req-desc').fill('Display latest Cobertura coverage percentage.');
    await page.locator('#col-request-form button[type="submit"]').click();

    await expect(page.locator('#col-req-badge-wrap')).toBeVisible();
    await expect(page.locator('#col-req-count')).toHaveText('1');

    // Resolve from shared header popover clears the badge
    await page.locator('#btn-col-req-badge').click();
    await expect(page.locator('#col-req-popover')).toBeVisible();
    await page.locator('#col-req-popover button', { hasText: 'Mark resolved' }).click();
    await expect(page.locator('#col-req-badge-wrap')).toBeHidden();
});

test('Phase 2: Settings Cron tab translates expressions to English with VPN warning and saves', async ({ page }) => {
    await page.goto('/');
    await page.waitForSelector('#mr-list > .mr-row');

    await page.locator('#btn-settings').click();
    await page.locator('#settings-nav [data-stab="cron"]').click();

    await expect(page.locator('.warn-callout')).toContainText('VPN');
    const nightlyCard = page.locator('.cron-card[data-job-key="nightly_sync"]');
    const exprInput = nightlyCard.locator('.cron-expr-input');
    await exprInput.fill('15 2 * * 1-5');
    await expect(nightlyCard.locator('.cron-human-phrase')).toContainText('At 02:15, Monday through Friday (UTC)');

    const [saveReq] = await Promise.all([
        page.waitForRequest((req) => req.url().includes('/api/schedules/nightly_sync') && req.method() === 'PUT'),
        nightlyCard.locator('.cron-save-btn').click(),
    ]);
    expect(saveReq.method()).toBe('PUT');
});

test('Phase 2: Setup Wizard auto-opens only when unconfigured, and VPN-down popup auto-closes on recovery', async ({ page, request }) => {
    // Unconfigured state auto-opens Setup Wizard
    await request.post('/__test/state', { data: { settings: { configured: false } } });
    await page.goto('/');
    await expect(page.locator('#settings-modal')).toBeVisible();
    await expect(page.locator('#settings-modal-title')).toHaveText('First-Run Setup Wizard');
    // Setup Wizard copy is clean user-facing product copy with clear token storage hints
    const wizardText = (await page.locator('#settings-modal').innerText()).toLowerCase();
    expect(wizardText).not.toContain('phase ');
    await expect(page.locator('#settings-gitlab-form button[type="submit"]')).toHaveText('Save connection settings');
    await expect(page.locator('#settings-content')).toContainText('AES-256-GCM');
    await expect(page.locator('#settings-content')).toContainText('app_settings');
    await expect(page.locator('#settings-content')).toContainText('localStorage');
    // Toggl tab also has zero internal phase copy
    await page.locator('#settings-nav [data-stab="toggl"]').click();
    expect((await page.locator('#settings-modal').innerText()).toLowerCase()).not.toContain('phase ');
    // CR Viewer & Minimap tab segmented controls hug their buttons (do not stretch full-width)
    await page.locator('#settings-nav [data-stab="viewer"]').click();
    for (const sel of ['#set-minimap-pos', '#set-diff-mode', '#set-diff-layout', '#set-test-placement']) {
        const dims = await page.locator(sel).evaluate((el) => {
            const buttonsWidth = [...el.querySelectorAll('.seg-option')].reduce(
                (sum, btn) => sum + btn.getBoundingClientRect().width,
                0,
            );
            return { container: el.getBoundingClientRect().width, buttons: buttonsWidth };
        });
        expect(dims.container - dims.buttons).toBeLessThanOrEqual(16);
    }
    await page.locator('#settings-nav [data-stab="gitlab"]').click();

    // Restore configured state and reload: modal must stay closed
    await request.post('/__test/state', { data: { settings: { configured: true } } });
    await page.reload();
    await page.waitForSelector('#mr-list > .mr-row');
    await expect(page.locator('#settings-modal')).toBeHidden();

    // Wait briefly for EventSource, then trigger VPN-down via Mercure health event
    await page.waitForTimeout(300);
    await request.post('/__test/sse', {
        data: {
            type: 'health',
            reachable: false,
            vpn_down: true,
            auth_error: false,
            status_code: 0,
            gitlab_url: 'https://gitlab.example.test',
            error: 'Connection timed out',
            checked_at: new Date().toISOString(),
        },
    });
    await expect(page.locator('#vpn-modal')).toBeVisible();
    await expect(page.locator('#vpn-error-detail')).toContainText('Connection timed out');

    // Clicking Retry now hits /api/health/gitlab/retry and auto-closes modal
    await page.locator('#btn-vpn-retry').click();
    await expect(page.locator('#vpn-modal')).toBeHidden();

    // 401 auth error must NOT open VPN-down modal; shows auth warning banner instead
    await request.post('/__test/sse', {
        data: {
            type: 'health',
            reachable: true,
            vpn_down: false,
            auth_error: true,
            status_code: 401,
            gitlab_url: 'https://gitlab.example.test',
            error: 'GitLab authentication error (HTTP 401)',
            checked_at: new Date().toISOString(),
        },
    });
    await expect(page.locator('#vpn-modal')).toBeHidden();
    await expect(page.locator('#system-banner-slot')).toBeVisible();
    await expect(page.locator('#system-banner-slot')).toContainText('HTTP 401');
});

test('Phase 4: Commits-behind-master column renders On master, -N behind, and unknown states in Table & Kanban', async ({ page, request }) => {
    await request.post('/__test/state', { data: { resetPhase3: true } });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await page.waitForSelector('#mr-list > .mr-row');

    await expect(page.locator('#mr-header .col-behind')).toHaveCount(1);
    await expect(page.locator('.mr-row[data-mr-id="201"] .col-behind .pill-ok')).toHaveText('On master');
    await expect(page.locator('.mr-row[data-mr-id="204"] .col-behind .pill-warn')).toHaveText('-3 behind');
    await expect(page.locator('.mr-row[data-mr-id="207"] .col-behind .pill-fail')).toHaveText('-8 behind');
    await expect(page.locator('.mr-row[data-mr-id="205"] .col-behind')).toContainText('—');

    // Kanban cards show compact -N behind pill when > 0
    await page.goto('/?user=2');
    await page.locator('#view-switch [data-view="kanban"]').click();
    await expect(page.locator('.k-card[data-mr-id="211"] .pill-behind')).toHaveText('-4 behind');
    await expect(page.locator('.k-card[data-mr-id="207"] .pill-behind')).toHaveText('-8 behind');
});

test('Phase 4: Smooth CR Viewer (Unified & Side-by-side, separators, coverage warning, minimap, vim, discussions, checkpoints & Toggl)', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await page.waitForSelector('#mr-list > .mr-row');

    // 1. Click MR 201 to open Smooth CR Viewer (no PAT set -> explicit localStorage fallback banner!)
    await page.locator('.mr-row[data-mr-id="201"] .col-title a').click();
    const overlay = page.locator('#cr-viewer-overlay');
    await expect(overlay).toBeVisible();

    // Generous 18px right padding on Back to board button
    const backPadRight = await page.locator('#btn-cr-back').evaluate((el) => getComputedStyle(el).paddingRight);
    expect(backPadRight).toBe('18px');

    // Progressive diff streaming reaches 100% cached, with commit boundaries & TESTS START separators
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached');
    expect(await page.locator('.cr-commit-boundary').count()).toBe(2);
    expect(await page.locator('.cr-test-separator').count()).toBe(2);

    // Production file has Cobertura coverage gutter & PhpStorm syntax highlight tokens in Unified view; no missing-coverage warning on MR 201
    await expect(page.locator('#cr-coverage-warning')).toHaveCount(0);
    expect(await page.locator('.diff-cov.cov-covered').count()).toBeGreaterThanOrEqual(1);
    expect(await page.locator('.diff-cov.cov-uncovered').count()).toBeGreaterThanOrEqual(1);
    expect(await page.locator('.diff-line .tok-keyword, .diff-line .tok-variable, .diff-line .tok-function').count()).toBeGreaterThanOrEqual(1);

    // Explicit localStorage fallback banner visible when no personal PAT is configured
    await expect(page.locator('#cr-checkpoint-fallback-banner')).toBeVisible();
    await expect(page.locator('#cr-cp-status')).toContainText('Saved to localStorage');

    // Sticky commit headers wrap each commit section, and non-test files omit PROD badges (only TEST pills appear)
    expect(await page.locator('.cr-commit-section').count()).toBe(2);
    const stickyStyle = await page.locator('.cr-commit-boundary').first().evaluate((el) => {
        const cs = getComputedStyle(el);
        return { position: cs.position, top: cs.top };
    });
    expect(stickyStyle).toEqual({ position: 'sticky', top: '0px' });
    await expect(page.locator('.file-kind-pill.is-prod')).toHaveCount(0);
    await expect(page.locator('.file-kind-pill', { hasText: 'PROD' })).toHaveCount(0);
    expect(await page.locator('.file-kind-pill.is-test').count()).toBeGreaterThanOrEqual(1);

    // Auto-save Seen flag on first file -> keeps file expanded & full opacity (no collapse, no darken) and persists across reopen
    const firstCard = page.locator('.cr-file-card').first();
    const firstSeenCb = firstCard.locator('.seen-checkbox-input');
    await firstSeenCb.check();
    await expect(firstCard).toHaveClass(/is-seen/);
    await expect(firstCard.locator('.cr-hunks-host')).toBeVisible();
    expect(await firstCard.locator('.diff-line').count()).toBeGreaterThan(0);
    const seenOpacity = await firstCard.evaluate((el) => getComputedStyle(el).opacity);
    expect(seenOpacity).toBe('1');

    // Switch Unified -> Side-by-side via CR Viewer Settings cog & verify aligned split rows WITH syntax highlight tokens
    await page.locator('#btn-cr-settings').click();
    await page.locator('#settings-nav [data-stab="viewer"]').click();
    await page.locator('#set-diff-layout [data-dl="split"]').click();
    await page.locator('#btn-settings-done').click();
    expect(await page.locator('.diff-split-row').count()).toBeGreaterThan(0);
    expect(await page.locator('.diff-split-row .tok-keyword, .diff-split-row .tok-variable, .diff-split-row .tok-function').count()).toBeGreaterThanOrEqual(1);

    // Switch Commit-by-commit -> Squashed -> back to Commit-by-commit via 'c' shortcut
    await page.keyboard.press('c');
    await expect(page.locator('.cr-commit-boundary.is-squashed')).toHaveCount(1);
    await page.keyboard.press('c');
    await expect(page.locator('.cr-commit-boundary')).toHaveCount(2);

    // Sublime minimap: Right -> Left -> Hidden -> Right (stays interactive after 100% cache!)
    await expect(page.locator('#cr-minimap')).toHaveClass(/is-right/);
    await page.locator('#cr-minimap-select').selectOption('left');
    await expect(page.locator('#cr-minimap')).toHaveClass(/is-left/);
    await page.locator('#cr-minimap-select').selectOption('hidden');
    await expect(page.locator('#cr-minimap')).toHaveCount(0);
    await page.locator('#cr-minimap-select').selectOption('right');
    await expect(page.locator('#cr-minimap')).toBeVisible();

    // Vim shortcuts: '?' toggles help overlay, 'j' scrolls, 'Escape' closes help
    await page.keyboard.press('?');
    await expect(page.locator('#vim-help-popover')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#vim-help-popover')).toBeHidden();

    // Wait until Toggl timer ticks above 00:00 on MR 201, then close & open MR 204
    await expect(page.locator('#cr-toggl-clock')).not.toHaveText('00:00', { timeout: 3000 });
    await page.locator('#btn-cr-back').click();
    await expect(overlay).toBeHidden();

    // 2. Open MR 204 -> verifies mandatory non-blocking missing-coverage warning banner!
    await page.locator('.mr-row[data-mr-id="204"] .col-title a').click();
    await expect(overlay).toBeVisible();
    await expect(page.locator('#cr-coverage-warning')).toBeVisible();
    await expect(page.locator('#cr-coverage-warning')).toContainText('No Cobertura XML artifact');
    await page.locator('#btn-cr-back').click();

    // 3. Configure personal PAT + Toggl token, reopen MR 201 -> verifies Seen persisted,
    //    Toggl auto-resumed, server checkpoint syncs (no fallback banner), inline discussions work,
    //    and Approve opens editable Toggl template modal with 15-min minimum rounding!
    await page.evaluate(() => {
        window.localStorage.setItem('cr-dashboard-personal-pat-v2', 'glpat-john-test-token');
        window.localStorage.setItem('cr-dashboard-toggl-v2', JSON.stringify({
            token: 'tgl-test-token',
            workspace: '1',
            defaultProject: 'cr',
            defaultTags: 'code-review',
            templates: [
                { id: 'tpl-cr', name: 'CR — Issue ID only', project: 'cr', description: '{jira}', tags: 'code-review' },
                { id: 'tpl-feature', name: 'Feature — Detailed', project: 'feature', description: '{jira} — {mr_title}', tags: 'feature' },
            ],
        }));
    });

    await page.locator('.mr-row[data-mr-id="201"] .col-title a').click();
    await expect(overlay).toBeVisible();
    await expect(page.locator('#cr-checkpoint-fallback-banner')).toHaveCount(0);
    // Side-by-side persisted from earlier toggle!
    await expect(page.locator('.diff-split-row').first()).toBeVisible();
    // First file remained Seen!
    await expect(page.locator('.cr-file-card').first()).toHaveClass(/is-seen/);
    // Uncheck first file so we can interact with its inline discussion
    await page.locator('.cr-file-card').first().locator('.seen-checkbox-input').uncheck();
    await expect(page.locator('.inline-disc')).toHaveCount(1);

    // Existing note has top-right "Open in GitLab" (#note_<id>) link + "Copy link" button (including plain-HTTP execCommand fallback!)
    const existingOpenLink = page.locator('.inline-note .note-open-gitlab').first();
    await expect(existingOpenLink).toHaveAttribute('target', '_blank');
    await expect(existingOpenLink).toHaveAttribute('href', /#note_\d+$/);
    const existingCopyBtn = page.locator('.inline-note .note-copy-link').first();
    await expect(existingCopyBtn).toBeVisible();
    // Simulate non-secure HTTP origin (no navigator.clipboard) -> fallback copy still succeeds and shows "Copied"
    await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    });
    await existingCopyBtn.click();
    await expect(existingCopyBtn).toHaveClass(/is-copied/);
    await expect(existingCopyBtn).toContainText('Copied');

    // File header has a compact "Copy file path" button right next to the file name (works on plain HTTP fallback too!)
    const firstFileCopyBtn = page.locator('.cr-file-card .cr-file-copy-btn').first();
    await expect(firstFileCopyBtn).toBeVisible();
    await expect(firstFileCopyBtn).toHaveAttribute('title', 'Copy file path');
    const firstFilePathText = (await page.locator('.cr-file-card .cr-file-path').first().textContent())?.trim();
    await expect(firstFileCopyBtn).toHaveAttribute('data-file-path', firstFilePathText || '');
    await firstFileCopyBtn.click();
    await expect(firstFileCopyBtn).toHaveClass(/is-copied/);
    await expect(firstFileCopyBtn).toContainText('Copied');
    // Clicking the copy button must NOT accidentally toggle Seen or collapse the file
    await expect(page.locator('.cr-file-card').first()).not.toHaveClass(/is-seen/);
    await expect(page.locator('.cr-file-card').first()).not.toHaveClass(/is-collapsed/);

    // Reply to inline discussion via Ctrl+Enter (no stray newline inserted) & verify reply note also gets Open + Copy buttons
    const replyBox = page.locator('.inline-reply-form textarea');
    await replyBox.fill('Great catch — extracted to RuntimeConfig.');
    await replyBox.press('Control+Enter');
    await expect(page.locator('.inline-note-body', { hasText: 'Great catch — extracted to RuntimeConfig.' })).toBeVisible();
    const replyText = await page.locator('.inline-note-body', { hasText: 'Great catch — extracted to RuntimeConfig.' }).textContent();
    expect(replyText).toBe('Great catch — extracted to RuntimeConfig.');
    await expect(page.locator('.inline-note .note-open-gitlab')).toHaveCount(2);
    await expect(page.locator('.inline-note .note-copy-link')).toHaveCount(2);

    await page.locator('.disc-resolve-btn').click();
    await expect(page.locator('.inline-disc')).toHaveClass(/is-resolved/);

    // Start a brand-new inline discussion thread on a diff line in Side-by-side layout via Ctrl+Enter (sending personal X-GitLab-Token!)
    const firstCommentBtn = page.locator('.diff-split-right .diff-comment-trigger').first();
    await firstCommentBtn.click({ force: true });
    await expect(page.locator('.inline-composer')).toBeVisible();
    await expect(page.locator('.inline-composer-hint').first()).toContainText('Ctrl+Enter');
    const newDiscBox = page.locator('.inline-composer textarea');
    await newDiscBox.fill('New inline note from side-by-side view');
    const [discReq] = await Promise.all([
        page.waitForRequest((req) => req.url().includes('/api/mrs/201/discussions') && req.method() === 'POST'),
        newDiscBox.press('Control+Enter'),
    ]);
    expect(discReq.headers()['x-gitlab-token']).toBe('glpat-john-test-token');
    expect(discReq.postDataJSON().body).toBe('New inline note from side-by-side view');
    await expect(page.locator('.inline-note-body', { hasText: 'New inline note from side-by-side view' })).toBeVisible();
    await expect(page.locator('.inline-note .note-open-gitlab').last()).toHaveAttribute('href', /#note_\d+$/);
    await expect(page.locator('.inline-note .note-copy-link').last()).toBeVisible();

    // Click Approve -> opens enlarged streamlined Toggl log modal with 15 min minimum rounding
    // and auto-loads real Toggl workspaces & projects from /api/toggl/metadata (workspace/tags collapsed by default!)
    await page.locator('#btn-cr-approve').click();
    await expect(page.locator('#toggl-modal')).toBeVisible();
    await expect(page.locator('#toggl-more-panel')).toBeHidden();
    await expect(page.locator('#toggl-ws-select')).toBeHidden();
    await expect(page.locator('#toggl-project-select')).toBeVisible();
    await expect(page.locator('#toggl-project-input')).toBeHidden();
    await expect(page.locator('#toggl-minutes-input')).toHaveValue('15');
    await expect(page.locator('#toggl-desc-input')).toHaveValue('REC-200');

    // Expand minimal secondary toggle to inspect workspace & tags, then collapse again before submitting!
    await page.locator('#btn-toggl-more-toggle').click();
    await expect(page.locator('#toggl-more-panel')).toBeVisible();
    await expect(page.locator('#toggl-ws-select')).toBeVisible();
    await expect(page.locator('#toggl-ws-select')).toHaveValue('4242');
    await page.locator('#btn-toggl-more-toggle').click();
    await expect(page.locator('#toggl-more-panel')).toBeHidden();

    // Switch template to Feature — Detailed and submit while secondary section stays collapsed -> sends real numeric workspace_id + project_id + tags!
    await page.locator('#toggl-tpl-select').selectOption('tpl-feature');
    await expect(page.locator('#toggl-project-select')).toHaveValue('7002');
    await expect(page.locator('#toggl-project-input')).toBeHidden();

    const [togglReq] = await Promise.all([
        page.waitForRequest((req) => req.url().includes('/api/toggl/time-entries') && req.method() === 'POST'),
        page.locator('#btn-toggl-submit').click(),
    ]);
    expect(togglReq.headers()['x-toggl-token']).toBe('tgl-test-token');
    const togglPayload = togglReq.postDataJSON();
    expect(togglPayload.workspace_id).toBe(4242);
    expect(togglPayload.project_id).toBe(7002);
    expect(togglPayload.tags).toBe('feature');
    await expect(page.locator('#toggl-modal')).toBeHidden();
    await expect(overlay).toBeHidden();

    // Verify Settings -> Toggl & Templates "Load workspaces & projects" loads selects & fires Toggl shot bubble
    await page.locator('#btn-settings').click();
    await page.locator('#settings-nav [data-stab="toggl"]').click();
    await expect(page.locator('#tgl-ws-select')).toHaveValue('4242');
    await expect(page.locator('#tgl-proj-select')).toBeVisible();
    await page.locator('#btn-toggl-load-meta').click();
    await expect(page.locator('#tgl-meta-status')).toContainText('Loaded 1 workspace, 2 projects.');
    await expect(page.locator('#shot-toggl')).toHaveAttribute('data-active', 'true');

    // Verify Settings has the CR Viewer & Minimap tab with Test File Placement toggle
    await page.locator('#settings-nav [data-stab="viewer"]').click();
    await expect(page.locator('#set-minimap-pos')).toBeVisible();
    await expect(page.locator('#set-diff-layout')).toBeVisible();
    await expect(page.locator('#set-test-placement')).toBeVisible();

    // Switch Test File Placement to "Start of each commit" and verify CR Viewer puts tests first
    await page.locator('#set-test-placement [data-tp="start"]').click();
    await page.locator('#btn-settings-done').click();

    await page.locator('.mr-row[data-mr-id="201"] .col-title a').first().click();
    await expect(overlay).toBeVisible();
    await page.waitForSelector('.cr-file-card');
    const startOrder = await page.locator('.cr-file-card').evaluateAll((cards) =>
        cards.map((c) => ({ path: c.dataset.filePath, isTest: c.classList.contains('is-test-file') })),
    );
    expect(startOrder[0].isTest).toBe(true);
    expect(startOrder[1].isTest).toBe(false);
    await expect(page.locator('.cr-test-sep-pill').first()).toContainText('TESTS END · PRODUCTION CODE');
    await page.locator('#btn-cr-back').click();

    // Restore default "End of each commit" and verify production files return first
    await page.locator('#btn-settings').click();
    await page.locator('#settings-nav [data-stab="viewer"]').click();
    await page.locator('#set-test-placement [data-tp="end"]').click();
    await page.locator('#btn-settings-done').click();

    await page.locator('.mr-row[data-mr-id="201"] .col-title a').first().click();
    await page.waitForSelector('.cr-file-card');
    const endOrder = await page.locator('.cr-file-card').evaluateAll((cards) =>
        cards.map((c) => ({ path: c.dataset.filePath, isTest: c.classList.contains('is-test-file') })),
    );
    expect(endOrder[0].isTest).toBe(false);
    expect(endOrder[1].isTest).toBe(true);
    await expect(page.locator('.cr-test-sep-pill').first()).toContainText('TESTS START');
    await page.locator('#btn-cr-back').click();

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('Live pull indicator and independent GitLab/Toggl shot bubbles animate next to online counter without shifting header controls', async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await page.waitForSelector('#mr-list > .mr-row');
    await page.waitForTimeout(300);

    // Capture horizontal positions of left (#presence) and right (#user-filter-select, #btn-settings) controls
    const beforePos = await page.evaluate(() => ({
        presenceLeft: document.getElementById('presence').getBoundingClientRect().left,
        userSelectLeft: document.getElementById('user-filter-select').getBoundingClientRect().left,
        settingsLeft: document.getElementById('btn-settings').getBoundingClientRect().left,
    }));

    // Idle initially
    await expect(page.locator('#pull-indicator')).toHaveAttribute('data-active', 'false');
    await expect(page.locator('#shot-gitlab')).toHaveAttribute('data-active', 'false');
    await expect(page.locator('#shot-toggl')).toHaveAttribute('data-active', 'false');

    // Start a refresh cycle -> pull indicator becomes active and GitLab shot fires
    await request.post('/__test/sse', {
        data: { type: 'cycle_started', total: 4, mr_ids: [201, 202, 204, 205], mode: 'incremental' },
    });
    await expect(page.locator('#pull-indicator')).toHaveAttribute('data-active', 'true');
    await expect(page.locator('#pull-indicator-label')).toHaveText('Syncing 0/4');
    await expect(page.locator('#shot-gitlab')).toHaveClass(/is-firing/);

    // Fire an independent Toggl api_call event while GitLab shot & pull indicator are active
    await request.post('/__test/sse', {
        data: { type: 'api_call', service: 'toggl', operation: 'time_entries' },
    });
    await expect(page.locator('#shot-toggl')).toHaveClass(/is-firing/);
    // Both bubbles are active simultaneously!
    await expect(page.locator('#shot-gitlab')).toHaveAttribute('data-active', 'true');
    await expect(page.locator('#shot-toggl')).toHaveAttribute('data-active', 'true');

    // Progress increments pull indicator counter
    await request.post('/__test/sse', { data: { type: 'done', mr_id: 201 } });
    await expect(page.locator('#pull-indicator-label')).toHaveText('Syncing 1/4');

    // Header controls to the left and right must not shift by even 1px
    const duringPos = await page.evaluate(() => ({
        presenceLeft: document.getElementById('presence').getBoundingClientRect().left,
        userSelectLeft: document.getElementById('user-filter-select').getBoundingClientRect().left,
        settingsLeft: document.getElementById('btn-settings').getBoundingClientRect().left,
    }));
    expect(Math.abs(duringPos.presenceLeft - beforePos.presenceLeft)).toBeLessThanOrEqual(1);
    expect(Math.abs(duringPos.userSelectLeft - beforePos.userSelectLeft)).toBeLessThanOrEqual(1);
    expect(Math.abs(duringPos.settingsLeft - beforePos.settingsLeft)).toBeLessThanOrEqual(1);

    // Cycle completion hides pull indicator smoothly
    await request.post('/__test/sse', { data: { type: 'cycle_done', total: 4, done: 4 } });
    await expect(page.locator('#pull-indicator')).toHaveAttribute('data-active', 'false');

    // Both shot bubbles fade back to inactive automatically after ~1.6s
    await expect(page.locator('#shot-gitlab')).toHaveAttribute('data-active', 'false', { timeout: 3000 });
    await expect(page.locator('#shot-toggl')).toHaveAttribute('data-active', 'false', { timeout: 3000 });
});

test('SSE sync_complete reconciles missed new MRs into Table & Kanban without page reload', async ({ page, request }) => {
    await request.post('/__test/state', { data: { resetPhase3: true } });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await page.waitForSelector('#mr-list > .mr-row');
    await page.waitForTimeout(300);

    const beforeCount = await page.locator('#mr-list .mr-row').count();

    // Add a brand-new MR server-side WITHOUT sending a per-MR `changed` SSE event,
    // simulating a missed per-MR event or a scheduled cron sync, then emit `sync_complete`.
    await request.post('/__test/mr', {
        data: {
            id: 9901,
            iid: 991,
            project: { id: 10, path_with_namespace: 'team/app', name: 'App', avatar_url: null },
            jira_ticket: 'REC-991',
            title: 'REC-991 - Reconciled via sync_complete',
            description: 'Added while per-MR changed event was missed.',
            author: { id: 1, name: 'Jane Doe', username: 'jane', avatar_url: null },
            state: 'opened',
            draft: false,
            stale: false,
            created_at: '2026-12-22T15:00:00+00:00',
            updated_at: '2026-12-22T15:00:00+00:00',
            web_url: 'https://gitlab.example.test/team/app/-/merge_requests/991',
            approvers: [],
            approvals_count: 0,
            unresolved_discussions: 0,
            pipeline: { status: 'success', url: null },
            commit_count: 1,
            commit_diff_urls: [],
            additions: 12,
            deletions: 3,
            commits_behind_target: 0,
            target_branch: 'master',
            source_branch: 'feat/reconcile',
        },
    });
    await request.post('/__test/sse', {
        data: { type: 'sync_complete', source: 'cron', job_key: 'sync_incremental' },
    });

    await expect(page.locator('#mr-list .mr-row[data-mr-id="9901"]')).toHaveCount(1);
    await expect(page.locator('#mr-list .mr-row')).toHaveCount(beforeCount + 1);
    await expect(page.locator('#table-heading')).toContainText(`(${beforeCount + 1})`);
});

test('Settings -> Users & Filters hides users from Table, Leaderboard, and top-right user select and persists', async ({ page, request }) => {
    await request.post('/__test/state', { data: { resetPhase3: true } });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/?user=1');
    await page.waitForSelector('#mr-list .mr-row');

    // Jane Doe (id=1) is currently selected and present in user select & Leaderboard
    await expect(page.locator('#user-filter-select')).toHaveValue('1');
    await expect(page.locator('#sidebar-leaderboard')).toContainText('Jane Doe');

    // Open Settings -> Users & Filters, search for Jane, and hide her
    await page.locator('#btn-settings').click();
    await page.locator('#settings-nav [data-stab="users"]').click();
    await expect(page.locator('#hidden-users-list')).toBeVisible();
    await page.locator('#hidden-users-search').fill('jane');
    await expect(page.locator('#hidden-users-list .hidden-user-row')).toHaveCount(1);
    await page.locator('#hidden-users-list input[data-hide-user-id="1"]').check();
    await expect(page.locator('#hidden-users-count')).toContainText('1 hidden');
    await page.locator('#btn-settings-done').click();

    // Jane Doe is gracefully deselected (falls back to Everyone), absent from dropdown, Table MRs, and Leaderboard
    await expect(page.locator('#user-filter-select')).toHaveValue('');
    await expect(page.locator('#user-filter-select option[value="1"]')).toHaveCount(0);
    await expect(page.locator('#sidebar-leaderboard')).not.toContainText('Jane Doe');
    await expect(page.locator('#mr-list .mr-row[data-author-name="Jane Doe"]')).toHaveCount(0);

    // Persists across reload
    await page.reload();
    await page.waitForSelector('#mr-list > .mr-row');
    await expect(page.locator('#user-filter-select option[value="1"]')).toHaveCount(0);
    await expect(page.locator('#sidebar-leaderboard')).not.toContainText('Jane Doe');

    // Reset / Show all restores Jane Doe cleanly
    await page.locator('#btn-settings').click();
    await page.locator('#settings-nav [data-stab="users"]').click();
    await page.locator('#btn-hidden-users-reset').click();
    await expect(page.locator('#hidden-users-count')).toContainText('0 hidden');
    await page.locator('#btn-settings-done').click();

    await expect(page.locator('#user-filter-select option[value="1"]')).toHaveCount(1);
    await expect(page.locator('#sidebar-leaderboard')).toContainText('Jane Doe');
});

test('Stale MRs are excluded from Kanban Needs my review by default and toggled cleanly via Show stale', async ({ page, request }) => {
    await request.post('/__test/state', { data: { resetPhase3: true } });
    await page.setViewportSize({ width: 1440, height: 900 });
    // User 1 (Jane Doe): MR 202 is stale (authored by John Roe)
    await page.goto('/?user=1');
    await page.waitForSelector('.mr-section');

    // In Table "Awaiting my review", stale MR 202 is excluded by default
    await expect(page.locator('.mr-row[data-mr-id="202"]')).toHaveCount(0);

    // Switch to Kanban view
    await page.locator('#view-switch [data-view="kanban"]').click();
    await expect(page.locator('#kanban-surface')).toBeVisible();

    const colNeeds = page.locator('.kanban-col[data-col="needs_review"]');
    const staleBtn = page.locator('#btn-kanban-stale-toggle');
    await expect(staleBtn).toBeVisible();
    await expect(staleBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(staleBtn).toContainText('Show stale (1)');
    await expect(colNeeds.locator('.k-card[data-mr-id="202"]')).toHaveCount(0);
    const countWithoutStale = Number(await colNeeds.locator('.col-count').innerText());

    // Toggle Show stale ON -> MR 202 appears in Needs my review, count increments by 1, persists across reload
    await staleBtn.click();
    await expect(staleBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(staleBtn).toHaveText('Hide stale');
    await expect(colNeeds.locator('.k-card[data-mr-id="202"]')).toHaveCount(1);
    await expect(colNeeds.locator('.col-count')).toHaveText(String(countWithoutStale + 1));

    await page.reload();
    await expect(page.locator('#kanban-surface')).toBeVisible();
    await expect(page.locator('#btn-kanban-stale-toggle')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.kanban-col[data-col="needs_review"] .k-card[data-mr-id="202"]')).toHaveCount(1);

    // Toggle Hide stale back OFF -> MR 202 disappears again
    await page.locator('#btn-kanban-stale-toggle').click();
    await expect(page.locator('#btn-kanban-stale-toggle')).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('.kanban-col[data-col="needs_review"] .k-card[data-mr-id="202"]')).toHaveCount(0);
});

test('Large 45-file MR uses manifest-first lazy loading and DOM virtualization to keep mounted files bounded', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    await request.post('/__test/mr', {
        data: {
            id: 9500,
            iid: 950,
            project: { id: 1, path_with_namespace: 'group/app', name: 'App', avatar_url: null },
            jira_ticket: 'REC-950',
            title: 'REC-950 - Large 45-file virtualized MR',
            description: 'Verifies manifest-first lazy loading and file-level DOM virtualization.',
            author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
            state: 'opened',
            draft: false,
            stale: false,
            created_at: '2026-11-24T14:00:00+00:00',
            updated_at: '2026-11-24T14:30:00+00:00',
            web_url: 'https://gitlab.example.test/group/app/-/merge_requests/950',
            approvers: [],
            approvals_count: 0,
            unresolved_discussions: 0,
            pipeline: { status: 'success', indicator: 'check', tint: null },
            commit_count: 2,
            commit_diff_urls: [],
            additions: 630,
            deletions: 180,
            commits_behind_target: 0,
            target_branch: 'master',
            source_branch: 'feat/large-mr',
            head_sha: 'c9500big200',
            __largeFileCount: 45,
        },
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await page.waitForSelector('.mr-row[data-mr-id="9500"]');

    const diffRequests = [];
    page.on('request', (req) => {
        if (req.url().includes('/api/mrs/9500/diff')) {
            diffRequests.push(req.url());
        }
    });

    await page.locator('.mr-row[data-mr-id="9500"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('.cr-file-card')).toHaveCount(45);

    // Initial request uses manifest=1&initial_limit=4 (never loads all 45 files at once!)
    expect(diffRequests[0]).toContain('manifest=1');
    expect(diffRequests[0]).toContain('initial_limit=4');

    // Wait for gentle background preload to reach 100% cached
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached', { timeout: 10000 });

    // Even at 100% cached, ONLY a bounded window (<= 10) of files is mounted in the DOM!
    const topStats = await page.evaluate(() => ({
        totalCards: document.querySelectorAll('.cr-file-card').length,
        mountedCards: document.querySelectorAll('.cr-file-card[data-virtual-state="mounted"]').length,
        dehydratedCards: document.querySelectorAll('.cr-file-card[data-virtual-state="dehydrated"]').length,
    }));
    expect(topStats.totalCards).toBe(45);
    expect(topStats.mountedCards).toBeGreaterThan(0);
    expect(topStats.mountedCards).toBeLessThanOrEqual(10);
    expect(topStats.dehydratedCards).toBeGreaterThanOrEqual(35);

    // Scroll to the bottom of the 45-file MR -> bottom files mount & top files dehydrate!
    await page.evaluate(() => {
        const scroller = document.getElementById('cr-diff-scroll');
        scroller.scrollTop = scroller.scrollHeight;
    });
    await page.waitForTimeout(200);
    const bottomStats = await page.evaluate(() => ({
        mountedCards: document.querySelectorAll('.cr-file-card[data-virtual-state="mounted"]').length,
        firstState: document.querySelectorAll('.cr-file-card')[0].dataset.virtualState,
        lastState: document.querySelectorAll('.cr-file-card')[44].dataset.virtualState,
    }));
    expect(bottomStats.mountedCards).toBeGreaterThan(0);
    expect(bottomStats.mountedCards).toBeLessThanOrEqual(10);
    expect(bottomStats.firstState).toBe('dehydrated');
    expect(bottomStats.lastState).toBe('mounted');

    await page.locator('#btn-cr-back').click();
    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('Kanban cards show rotating refresh-fetching border on live SSE refresh matching table row condition', async ({ page, request }) => {
    await request.post('/__test/state', { data: { resetPhase3: true } });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/?user=2');
    await page.locator('#view-switch [data-view="kanban"]').click();
    await page.waitForSelector('.k-card[data-mr-id="207"]');
    await page.waitForTimeout(300);

    const card207 = page.locator('.k-card[data-mr-id="207"]');

    await request.post('/__test/sse', {
        data: { type: 'cycle_started', total: 2, mr_ids: [207, 201], mode: 'incremental' },
    });
    await expect(card207).toHaveClass(/refresh-queued/);

    await request.post('/__test/sse', {
        data: { type: 'progress', mr_id: 207, requests_done: 2, requests_expected: 4 },
    });
    await expect(card207).toHaveClass(/refresh-fetching/);
    const animName = await card207.evaluate((el) => getComputedStyle(el).animationName);
    expect(animName).toBe('ciBorderSpin');

    await request.post('/__test/sse', {
        data: { type: 'done', mr_id: 207 },
    });
    await expect(card207).not.toHaveClass(/refresh-fetching/);
    await expect(card207).not.toHaveClass(/refresh-queued/);
});

test('GitLab-style circular CI icons render for success, warning, error, and running across Table, Kanban, and CR Viewer', async ({ page, request }) => {
    await request.post('/__test/state', { data: { resetPhase3: true } });

    const makeMr = (id, iid, title, pipeline) => ({
        id,
        iid,
        project_id: 1,
        project: { id: 1, name: 'App', path_with_namespace: 'group/app', avatar_url: null },
        jira_ticket: `REC-${id}`,
        title: `REC-${id} - ${title}`,
        description: 'CI icon test',
        author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
        state: 'opened',
        draft: false,
        needs_rebase: false,
        stale: false,
        approved: false,
        ready: false,
        labels: [],
        age_seconds: 1800,
        created_at: '2026-11-24T13:00:00+00:00',
        updated_at: '2026-11-24T14:00:00+00:00',
        web_url: `https://gitlab.example.test/group/app/-/merge_requests/${iid}`,
        approvers: [],
        approvals_count: 0,
        unresolved_discussions: 0,
        pipeline,
        commit_count: 1,
        commit_diff_urls: [],
        additions: 10,
        deletions: 2,
        commits_behind_target: 0,
        target_branch: 'master',
        source_branch: `feat/ci-${id}`,
        head_sha: `sha_ci_${id}`,
    });

    await request.post('/__test/mr', {
        data: makeMr(9601, 961, 'CI warning MR', { status: 'warning', indicator: 'warning', tint: null }),
    });
    await request.post('/__test/mr', {
        data: makeMr(9602, 962, 'CI error MR', { status: 'failed', indicator: 'fail', tint: null }),
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/?user=2');
    await page.waitForSelector('.mr-row[data-mr-id="9601"]');

    // Table view renders GitLab circular SVG icons for success, warning, error, and running
    await expect(page.locator('.mr-row[data-mr-id="211"] .ci-icon-success svg')).toHaveCount(1);
    await expect(page.locator('.mr-row[data-mr-id="9601"] .ci-icon-warning svg')).toHaveCount(1);
    await expect(page.locator('.mr-row[data-mr-id="9602"] .ci-icon-error svg')).toHaveCount(1);

    // Kanban cards render circular SVG icons inside CI pills for success, warning, error, and running
    await page.locator('#view-switch [data-view="kanban"]').click();
    await page.waitForSelector('.k-card[data-mr-id="9601"]');
    await expect(page.locator('.k-card[data-mr-id="211"] .pill-ci-pass .ci-icon-success svg')).toHaveCount(1);
    await expect(page.locator('.k-card[data-mr-id="9601"] .pill-ci-warn .ci-icon-warning svg')).toHaveCount(1);
    await expect(page.locator('.k-card[data-mr-id="9601"] .pill-ci-warn')).toHaveText('CI: warn');
    await expect(page.locator('.k-card[data-mr-id="9602"] .pill-ci-fail .ci-icon-error svg')).toHaveCount(1);
    await expect(page.locator('.k-card[data-mr-id="9602"] .pill-ci-fail')).toHaveText('CI: fail');
    await expect(page.locator('.k-card[data-mr-id="204"] .pill-ci-running .ci-icon-running svg')).toHaveCount(1);

    // CR Viewer header also displays the GitLab circular CI icon pill
    await page.locator('.k-card[data-mr-id="9601"]').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('.cr-header .pill-ci-warn .ci-icon-warning svg')).toHaveCount(1);
    await page.locator('#btn-cr-back').click();

    await request.post('/__test/state', { data: { resetPhase3: true } });
});

test('CR Viewer pins file header flush below sticky commit header (Commit-by-commit) and at top (Squashed) across Unified & Side-by-side', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    await request.post('/__test/mr', {
        data: {
            id: 9801,
            iid: 981,
            project: { id: 1, path_with_namespace: 'group/app', name: 'App', avatar_url: null },
            jira_ticket: 'REC-981',
            title: 'REC-981 - Sticky file headers below sticky commit headers',
            description: 'Verifies sticky filename bar alignment across modes and layouts.',
            author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
            state: 'opened',
            draft: false,
            stale: false,
            created_at: '2026-11-24T15:00:00+00:00',
            updated_at: '2026-11-24T15:10:00+00:00',
            web_url: 'https://gitlab.example.test/group/app/-/merge_requests/981',
            approvers: [],
            approvals_count: 0,
            unresolved_discussions: 0,
            pipeline: { status: 'success', indicator: 'check', tint: null },
            commit_count: 2,
            commit_diff_urls: [],
            additions: 168,
            deletions: 48,
            commits_behind_target: 0,
            target_branch: 'master',
            source_branch: 'feat/sticky-file-header',
            head_sha: 'c9801big200',
            __largeFileCount: 12,
        },
    });

    await page.setViewportSize({ width: 1440, height: 760 });
    await page.goto('/');
    await page.waitForSelector('.mr-row[data-mr-id="9801"]');
    await page.locator('.mr-row[data-mr-id="9801"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached', { timeout: 10000 });
    await expect(page.locator('.cr-file-card')).toHaveCount(12);

    const measureStickyInCommitMode = async (fileIdx) => page.evaluate((idx) => {
        const scroller = document.getElementById('cr-diff-scroll');
        const cards = [...scroller.querySelectorAll('.cr-file-card')];
        const card = cards[idx];
        const section = card.closest('.cr-commit-section');
        const commitBoundary = section.querySelector('.cr-commit-boundary');
        const fileHead = card.querySelector('.cr-file-head');
        const firstRow = card.querySelector('.diff-line, .diff-split-row');

        // Scroll partway into this tall file so both commit header and file header are stuck
        scroller.scrollTop = card.offsetTop + 180;
        const scrollerRect = scroller.getBoundingClientRect();
        const commitRect = commitBoundary.getBoundingClientRect();
        const headRect = fileHead.getBoundingClientRect();
        const firstRowRect = firstRow ? firstRow.getBoundingClientRect() : null;

        const hitEl = document.elementFromPoint(headRect.left + headRect.width / 2, headRect.top + headRect.height / 2);
        return {
            scrollerTop: scrollerRect.top,
            commitTop: commitRect.top,
            commitBottom: commitRect.bottom,
            commitHeight: commitRect.height,
            headTop: headRect.top,
            headBottom: headRect.bottom,
            headPosition: getComputedStyle(fileHead).position,
            headZ: Number(getComputedStyle(fileHead).zIndex),
            commitZ: Number(getComputedStyle(commitBoundary).zIndex),
            firstRowTop: firstRowRect ? firstRowRect.top : null,
            hitInsideFileHead: Boolean(hitEl && fileHead.contains(hitEl)),
            cssVar: section.style.getPropertyValue('--cr-commit-sticky-h'),
            virtualState: card.dataset.virtualState,
        };
    }, fileIdx);

    // 1. Commit-by-commit + Unified: commit bar pinned at top, file header flush below it
    await expect(page.locator('.cr-commit-boundary.is-squashed')).toHaveCount(0);
    await expect(page.locator('.diff-line').first()).toBeVisible();
    const unifiedMetrics = await measureStickyInCommitMode(0);
    expect(unifiedMetrics.headPosition).toBe('sticky');
    expect(unifiedMetrics.commitZ).toBeGreaterThan(unifiedMetrics.headZ);
    expect(Math.abs(unifiedMetrics.commitTop - unifiedMetrics.scrollerTop)).toBeLessThanOrEqual(1);
    expect(unifiedMetrics.headTop - unifiedMetrics.commitBottom).toBeGreaterThanOrEqual(-0.5);
    expect(unifiedMetrics.headTop - unifiedMetrics.commitBottom).toBeLessThanOrEqual(1);
    expect(unifiedMetrics.firstRowTop).toBeLessThan(unifiedMetrics.headBottom);
    expect(unifiedMetrics.hitInsideFileHead).toBe(true);
    expect(unifiedMetrics.virtualState).toBe('mounted');

    // Scrolling into the next file pins file #1 flush beneath the same commit header
    const secondFileMetrics = await measureStickyInCommitMode(1);
    expect(Math.abs(secondFileMetrics.commitTop - secondFileMetrics.scrollerTop)).toBeLessThanOrEqual(1);
    expect(secondFileMetrics.headTop - secondFileMetrics.commitBottom).toBeGreaterThanOrEqual(-0.5);
    expect(secondFileMetrics.headTop - secondFileMetrics.commitBottom).toBeLessThanOrEqual(1);
    expect(secondFileMetrics.hitInsideFileHead).toBe(true);

    // Vim 'n' jump lands with next file's header cleanly visible below the sticky commit bar
    await page.evaluate(() => {
        const scroller = document.getElementById('cr-diff-scroll');
        scroller.scrollTop = 0;
    });
    await page.waitForTimeout(80);
    await page.keyboard.press('n');
    await page.waitForTimeout(80);
    const afterVimJump = await page.evaluate(() => {
        const scroller = document.getElementById('cr-diff-scroll');
        const secondCard = scroller.querySelectorAll('.cr-file-card')[1];
        const commitRect = secondCard.closest('.cr-commit-section').querySelector('.cr-commit-boundary').getBoundingClientRect();
        const headRect = secondCard.querySelector('.cr-file-head').getBoundingClientRect();
        return { commitBottom: commitRect.bottom, headTop: headRect.top };
    });
    expect(afterVimJump.headTop).toBeGreaterThanOrEqual(afterVimJump.commitBottom - 0.5);

    // Dynamic ResizeObserver check: narrow viewport wraps commit card taller -> file header stays flush!
    await page.setViewportSize({ width: 640, height: 760 });
    await page.waitForTimeout(150);
    const wrappedMetrics = await measureStickyInCommitMode(0);
    expect(wrappedMetrics.commitHeight).toBeGreaterThan(unifiedMetrics.commitHeight);
    expect(wrappedMetrics.headTop - wrappedMetrics.commitBottom).toBeGreaterThanOrEqual(-0.5);
    expect(wrappedMetrics.headTop - wrappedMetrics.commitBottom).toBeLessThanOrEqual(1);
    await page.setViewportSize({ width: 1440, height: 760 });
    await page.waitForTimeout(150);

    // 2. Commit-by-commit + Side-by-side: remains flush with zero overlap
    await page.keyboard.press('s');
    await expect(page.locator('.diff-split-row').first()).toBeVisible();
    const splitMetrics = await measureStickyInCommitMode(0);
    expect(Math.abs(splitMetrics.commitTop - splitMetrics.scrollerTop)).toBeLessThanOrEqual(1);
    expect(splitMetrics.headTop - splitMetrics.commitBottom).toBeGreaterThanOrEqual(-0.5);
    expect(splitMetrics.headTop - splitMetrics.commitBottom).toBeLessThanOrEqual(1);
    expect(splitMetrics.firstRowTop).toBeLessThan(splitMetrics.headBottom);
    expect(splitMetrics.hitInsideFileHead).toBe(true);

    // 3. Squashed mode (both Side-by-side and Unified): file header pins directly at top: 0 of scroll container
    await page.keyboard.press('c');
    await expect(page.locator('.cr-commit-boundary.is-squashed')).toHaveCount(1);
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached', { timeout: 10000 });

    const measureSquashed = async () => page.evaluate(() => {
        const scroller = document.getElementById('cr-diff-scroll');
        const firstCard = scroller.querySelector('.cr-file-card');
        const fileHead = firstCard.querySelector('.cr-file-head');
        const squashedBanner = scroller.querySelector('.cr-commit-boundary.is-squashed');
        const firstRow = firstCard.querySelector('.diff-line, .diff-split-row');

        scroller.scrollTop = firstCard.offsetTop + 180;
        const scrollerRect = scroller.getBoundingClientRect();
        const headRect = fileHead.getBoundingClientRect();
        const bannerRect = squashedBanner.getBoundingClientRect();
        const firstRowRect = firstRow ? firstRow.getBoundingClientRect() : null;
        const hitEl = document.elementFromPoint(headRect.left + headRect.width / 2, headRect.top + headRect.height / 2);

        return {
            scrollerTop: scrollerRect.top,
            headTop: headRect.top,
            headBottom: headRect.bottom,
            bannerBottom: bannerRect.bottom,
            bannerPosition: getComputedStyle(squashedBanner).position,
            firstRowTop: firstRowRect ? firstRowRect.top : null,
            hitInsideFileHead: Boolean(hitEl && fileHead.contains(hitEl)),
        };
    });

    const squashedSplit = await measureSquashed();
    expect(squashedSplit.bannerPosition).toBe('static');
    expect(squashedSplit.bannerBottom).toBeLessThanOrEqual(squashedSplit.scrollerTop + 1);
    expect(Math.abs(squashedSplit.headTop - squashedSplit.scrollerTop)).toBeLessThanOrEqual(1);
    expect(squashedSplit.firstRowTop).toBeLessThan(squashedSplit.headBottom);
    expect(squashedSplit.hitInsideFileHead).toBe(true);

    // Switch back to Unified in Squashed mode -> still pins cleanly at top: 0
    await page.keyboard.press('s');
    await expect(page.locator('.diff-line').first()).toBeVisible();
    const squashedUnified = await measureSquashed();
    expect(Math.abs(squashedUnified.headTop - squashedUnified.scrollerTop)).toBeLessThanOrEqual(1);
    expect(squashedUnified.firstRowTop).toBeLessThan(squashedUnified.headBottom);
    expect(squashedUnified.hitInsideFileHead).toBe(true);

    // Restore default mode/layout & verify real mouse-wheel scroll + IndexedDB cache reopen keeps sticky file headers intact
    await page.keyboard.press('c');
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached', { timeout: 10000 });
    await page.locator('#btn-cr-back').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeHidden();

    // Reopen MR (served from IndexedDB cache) and scroll via real mouse wheel
    await page.locator('.mr-row[data-mr-id="9801"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('.cr-file-card[data-virtual-state="mounted"]').first()).toBeVisible();
    await page.evaluate(() => {
        document.getElementById('cr-diff-scroll').scrollTop = 0;
    });
    const scrollerBox = await page.locator('#cr-diff-scroll').boundingBox();
    await page.mouse.move(scrollerBox.x + scrollerBox.width / 2, scrollerBox.y + scrollerBox.height / 2);
    await page.mouse.wheel(0, 260);
    await page.waitForTimeout(200);
    const wheelMetrics = await page.evaluate(() => {
        const scroller = document.getElementById('cr-diff-scroll');
        const firstCard = scroller.querySelector('.cr-file-card');
        const commitRect = firstCard.closest('.cr-commit-section').querySelector('.cr-commit-boundary').getBoundingClientRect();
        const headRect = firstCard.querySelector('.cr-file-head').getBoundingClientRect();
        return {
            scrollTop: scroller.scrollTop,
            commitTop: commitRect.top,
            commitBottom: commitRect.bottom,
            headTop: headRect.top,
            scrollerTop: scroller.getBoundingClientRect().top,
        };
    });
    expect(wheelMetrics.scrollTop).toBeGreaterThan(100);
    expect(Math.abs(wheelMetrics.commitTop - wheelMetrics.scrollerTop)).toBeLessThanOrEqual(1);
    expect(wheelMetrics.headTop - wheelMetrics.commitBottom).toBeGreaterThanOrEqual(-0.5);
    expect(wheelMetrics.headTop - wheelMetrics.commitBottom).toBeLessThanOrEqual(1);

    await page.locator('#btn-cr-back').click();
    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('CI status indicators are clickable pipeline links across Table, Kanban, and CR Viewer without triggering CR Viewer on click', async ({ page, request }) => {
    await request.post('/__test/state', { data: { resetPhase3: true } });

    const makeMr = (id, iid, title, pipeline, pipelineUrl) => ({
        id,
        iid,
        project_id: 1,
        project: { id: 1, name: 'App', path_with_namespace: 'group/app', avatar_url: null },
        jira_ticket: `REC-${id}`,
        title: `REC-${id} - ${title}`,
        description: 'Clickable CI link test',
        author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
        state: 'opened',
        draft: false,
        needs_rebase: false,
        stale: false,
        approved: false,
        ready: false,
        labels: [],
        age_seconds: 1800,
        created_at: '2026-11-24T13:00:00+00:00',
        updated_at: '2026-11-24T14:00:00+00:00',
        web_url: `https://gitlab.example.test/group/app/-/merge_requests/${iid}`,
        approvers: [],
        approvals_count: 0,
        unresolved_discussions: 0,
        pipeline,
        pipeline_url: pipelineUrl,
        commit_count: 1,
        commit_diff_urls: [],
        additions: 10,
        deletions: 2,
        commits_behind_target: 0,
        target_branch: 'master',
        source_branch: `feat/ci-link-${id}`,
        head_sha: `sha_ci_link_${id}`,
    });

    await request.post('/__test/mr', {
        data: makeMr(
            9701,
            971,
            'MR with clickable pipeline URL',
            {
                id: 88701,
                status: 'warning',
                indicator: 'warning',
                tint: null,
                url: 'https://gitlab.example.test/group/app/-/pipelines/88701',
            },
            'https://gitlab.example.test/group/app/-/pipelines/88701',
        ),
    });
    await request.post('/__test/mr', {
        data: makeMr(
            9702,
            972,
            'MR without pipeline URL',
            { id: null, status: 'failed', indicator: 'fail', tint: null, url: null },
            null,
        ),
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/?user=2');
    await page.waitForSelector('.mr-row[data-mr-id="9701"]');

    // Prevent actual external navigation while letting click propagation run normally
    await page.evaluate(() => {
        window.__openedLinks = [];
        document.addEventListener('click', (e) => {
            const link = e.target.closest('a[target="_blank"]');
            if (link && link.href.includes('/-/pipelines/')) {
                window.__openedLinks.push(link.href);
                e.preventDefault();
            }
        });
    });

    // 1. Table view: MR 9701 renders clickable <a> link; MR 9702 renders non-clickable <span>
    const tableCiLink = page.locator('.mr-row[data-mr-id="9701"] .col-pipe a.ci-icon-link');
    await expect(tableCiLink).toHaveCount(1);
    await expect(tableCiLink).toHaveAttribute('href', 'https://gitlab.example.test/group/app/-/pipelines/88701');
    await expect(tableCiLink).toHaveAttribute('target', '_blank');
    await expect(tableCiLink).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(tableCiLink).toHaveAttribute('title', /open pipeline in GitLab/);

    await expect(page.locator('.mr-row[data-mr-id="9702"] .col-pipe a')).toHaveCount(0);
    await expect(page.locator('.mr-row[data-mr-id="9702"] .col-pipe span.ci-icon-error')).toHaveCount(1);

    // Clicking Table CI link does NOT open CR Viewer!
    await tableCiLink.click();
    await page.waitForTimeout(150);
    await expect(page.locator('#cr-viewer-overlay')).not.toBeVisible();

    // Also verify fixture MR 211 has a valid clickable link in Table view
    await expect(page.locator('.mr-row[data-mr-id="211"] .col-pipe a.ci-icon-link')).toHaveAttribute(
        'href',
        'https://gitlab.example.test/group/app/-/pipelines/21101',
    );

    // 2. Kanban view: CI pills are clickable <a> links (including animated running pill), and clicking does NOT open CR Viewer
    await page.locator('#view-switch [data-view="kanban"]').click();
    await page.waitForSelector('.k-card[data-mr-id="9701"]');

    const kanbanCiLink = page.locator('.k-card[data-mr-id="9701"] a.pill-ci.pill-ci-warn');
    await expect(kanbanCiLink).toHaveCount(1);
    await expect(kanbanCiLink).toHaveAttribute('href', 'https://gitlab.example.test/group/app/-/pipelines/88701');
    await expect(kanbanCiLink).toHaveAttribute('target', '_blank');
    await expect(kanbanCiLink).toHaveAttribute('rel', 'noopener noreferrer');

    await expect(page.locator('.k-card[data-mr-id="9702"] a.pill-ci')).toHaveCount(0);
    await expect(page.locator('.k-card[data-mr-id="9702"] span.pill-ci-fail')).toHaveCount(1);

    // Running Kanban CI pill (MR 204) is clickable <a> AND retains rotating animated border
    const runningPill = page.locator('.k-card[data-mr-id="204"] a.pill-ci.pill-ci-running');
    await expect(runningPill).toHaveCount(1);
    await expect(runningPill).toHaveAttribute('href', 'https://gitlab.example.test/group/app/-/pipelines/12');
    await expect(runningPill).toHaveAttribute('target', '_blank');
    const runningAnim = await runningPill.evaluate((el) => getComputedStyle(el).animationName);
    expect(runningAnim).toBe('ciBorderSpin');

    // Clicking Kanban CI pill does NOT open CR Viewer!
    await kanbanCiLink.click();
    await page.waitForTimeout(150);
    await expect(page.locator('#cr-viewer-overlay')).not.toBeVisible();

    // 3. CR Viewer header: CI pill is a clickable <a> link with exact pipeline URL
    await page.locator('.k-card[data-mr-id="9701"]').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    const headerCiLink = page.locator('.cr-header a.pill-ci.pill-ci-warn');
    await expect(headerCiLink).toHaveCount(1);
    await expect(headerCiLink).toHaveAttribute('href', 'https://gitlab.example.test/group/app/-/pipelines/88701');
    await expect(headerCiLink).toHaveAttribute('target', '_blank');
    await expect(headerCiLink).toHaveAttribute('rel', 'noopener noreferrer');

    await page.locator('#btn-cr-back').click();
    await request.post('/__test/state', { data: { resetPhase3: true } });
});

test('Settings -> Toggl & Templates supports Up/Down and drag reordering, persists across reload, and drives CR Viewer Toggl modal order & default', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await page.waitForSelector('#mr-list > .mr-row');

    const getSettingsTemplateIds = () => page.locator('#toggl-tpl-list .tpl-row').evaluateAll(
        (rows) => rows.map((r) => r.dataset.tplId),
    );

    // Open Settings -> Toggl & Templates and add a 3rd template
    await page.locator('#btn-settings').click();
    await page.locator('#settings-nav [data-stab="toggl"]').click();
    await expect(page.locator('#toggl-tpl-list .tpl-row')).toHaveCount(2);
    expect(await getSettingsTemplateIds()).toEqual(['tpl-cr', 'tpl-feature']);

    // First row has disabled Move Up + Default badge; last row has disabled Move Down
    await expect(page.locator('#toggl-tpl-list .tpl-row').first().locator('.tpl-default-pill')).toHaveText('Default');
    await expect(page.locator('#toggl-tpl-list .tpl-row').first().locator('[data-tpl-move="up"]')).toBeDisabled();
    await expect(page.locator('#toggl-tpl-list .tpl-row').last().locator('[data-tpl-move="down"]')).toBeDisabled();

    // Add 3rd template -> appended at the end preserving existing order
    const addForm = page.locator('.tpl-add-form');
    await addForm.locator('input').nth(0).fill('Hotfix CR');
    await addForm.locator('input').nth(1).fill('hotfix');
    await addForm.locator('input').nth(2).fill('{jira} hotfix');
    await addForm.locator('input').nth(3).fill('urgent, hotfix');
    await addForm.locator('button[type="submit"]').click();

    await expect(page.locator('#toggl-tpl-list .tpl-row')).toHaveCount(3);
    const idsAfterAdd = await getSettingsTemplateIds();
    const hotfixId = idsAfterAdd[2];
    expect(idsAfterAdd.slice(0, 2)).toEqual(['tpl-cr', 'tpl-feature']);

    // Reorder via Move Up button twice -> Hotfix CR becomes first (Default)
    await page.locator(`#toggl-tpl-list .tpl-move-btn[data-tpl-id="${hotfixId}"][data-tpl-move="up"]`).click();
    expect(await getSettingsTemplateIds()).toEqual(['tpl-cr', hotfixId, 'tpl-feature']);
    await page.locator(`#toggl-tpl-list .tpl-move-btn[data-tpl-id="${hotfixId}"][data-tpl-move="up"]`).click();
    expect(await getSettingsTemplateIds()).toEqual([hotfixId, 'tpl-cr', 'tpl-feature']);
    await expect(page.locator('#toggl-tpl-list .tpl-row').first().locator('.tpl-default-pill')).toHaveText('Default');

    // Reorder via Move Down button -> swaps back one slot
    await page.locator(`#toggl-tpl-list .tpl-move-btn[data-tpl-id="${hotfixId}"][data-tpl-move="down"]`).click();
    expect(await getSettingsTemplateIds()).toEqual(['tpl-cr', hotfixId, 'tpl-feature']);

    // Reorder via pointer drag-and-drop on grip handle: drag tpl-feature above tpl-cr (first slot)
    const sourceGrip = page.locator('#toggl-tpl-list .tpl-row[data-tpl-id="tpl-feature"] .tpl-drag-grip');
    const targetRow = page.locator('#toggl-tpl-list .tpl-row[data-tpl-id="tpl-cr"]');
    const srcBox = await sourceGrip.boundingBox();
    const tgtBox = await targetRow.boundingBox();
    await page.mouse.move(srcBox.x + srcBox.width / 2, srcBox.y + srcBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(tgtBox.x + tgtBox.width / 2, tgtBox.y + 4, { steps: 8 });
    await page.mouse.up();

    expect(await getSettingsTemplateIds()).toEqual(['tpl-feature', 'tpl-cr', hotfixId]);
    await expect(page.locator('#toggl-tpl-list .tpl-row').first()).toHaveAttribute('data-tpl-id', 'tpl-feature');
    await expect(page.locator('#toggl-tpl-list .tpl-row').first().locator('.tpl-default-pill')).toHaveText('Default');

    // Reload page -> custom template order persists in localStorage
    await page.reload();
    await page.waitForSelector('#mr-list > .mr-row');
    await page.locator('#btn-settings').click();
    await page.locator('#settings-nav [data-stab="toggl"]').click();
    expect(await getSettingsTemplateIds()).toEqual(['tpl-feature', 'tpl-cr', hotfixId]);
    await page.locator('#btn-settings-done').click();

    // Open CR Viewer on MR 201 and click "Finish & log" -> Toggl modal dropdown matches exact custom order & pre-selects top template!
    await page.locator('.mr-row[data-mr-id="201"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await page.locator('#cr-toggl-finish').click();
    await expect(page.locator('#toggl-modal')).toBeVisible();

    const modalOptionValues = await page.locator('#toggl-tpl-select option').evaluateAll(
        (opts) => opts.map((o) => o.value),
    );
    expect(modalOptionValues).toEqual(['tpl-feature', 'tpl-cr', hotfixId]);
    await expect(page.locator('#toggl-tpl-select')).toHaveValue('tpl-feature');
    await expect(page.locator('#toggl-project-input')).toHaveValue('feature');
    // Secondary tags input is collapsed by default; expand to verify template tags populated accurately
    await expect(page.locator('#toggl-more-panel')).toBeHidden();
    await page.locator('#btn-toggl-more-toggle').click();
    await expect(page.locator('#toggl-tags-input')).toHaveValue('feature, review');

    await page.locator('#btn-toggl-close').click();
    await page.locator('#btn-cr-back').click();
    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('CR Viewer renders MR description above diffs, minimap commit separation + hover popup (Left & Right), and clickable sticky commit bar expand/collapse', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    await request.post('/__test/mr', {
        data: {
            id: 9850,
            iid: 985,
            project: { id: 1, path_with_namespace: 'group/app', name: 'App', avatar_url: null },
            jira_ticket: 'REC-985',
            title: 'REC-985 - Rich MR description and multi-line commits',
            description: [
                '## Overview',
                '',
                'Implements **safe rendering** with `renderMarkdown()` and link [RFC](https://docs.example.test/rfc).',
                '',
                '- [x] Rendered above first commit',
                '- [ ] Follow-up cleanup <script>alert("xss")</script>',
                '',
                '```php',
                'return true;',
                '```',
            ].join('\n'),
            author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
            state: 'opened',
            draft: false,
            stale: false,
            created_at: '2026-11-24T15:30:00+00:00',
            updated_at: '2026-11-24T15:35:00+00:00',
            web_url: 'https://gitlab.example.test/group/app/-/merge_requests/985',
            approvers: [],
            approvals_count: 0,
            unresolved_discussions: 0,
            pipeline: { status: 'success', indicator: 'check', tint: null },
            commit_count: 2,
            commit_diff_urls: [],
            additions: 168,
            deletions: 48,
            commits_behind_target: 0,
            target_branch: 'master',
            source_branch: 'feat/mr-desc-and-minimap',
            head_sha: 'c9850big200',
            __largeFileCount: 12,
        },
    });

    await page.setViewportSize({ width: 1440, height: 820 });
    await page.goto('/');
    await page.waitForSelector('.mr-row[data-mr-id="9850"]');
    await page.locator('.mr-row[data-mr-id="9850"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached', { timeout: 10000 });

    // 1. MR Description panel renders ABOVE the first commit with XSS-safe Markdown
    const descPanel = page.locator('#cr-mr-desc');
    await expect(descPanel).toBeVisible();
    await expect(descPanel.locator('h2')).toHaveText('Overview');
    await expect(descPanel.locator('strong')).toHaveText('safe rendering');
    await expect(descPanel.locator('code').first()).toHaveText('renderMarkdown()');
    await expect(descPanel.locator('pre code')).toHaveText('return true;');
    const rfcLink = descPanel.locator('a', { hasText: 'RFC' });
    await expect(rfcLink).toHaveAttribute('href', 'https://docs.example.test/rfc');
    await expect(rfcLink).toHaveAttribute('target', '_blank');
    await expect(rfcLink).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(descPanel.locator('input[type="checkbox"][checked]')).toHaveCount(1);
    await expect(descPanel.locator('input[type="checkbox"]:not([checked])')).toHaveCount(1);
    expect(await descPanel.locator('script').count()).toBe(0);
    await expect(descPanel).toContainText('<script>alert("xss")</script>');

    const aboveDiffs = await page.evaluate(() => {
        const descRect = document.getElementById('cr-mr-desc').getBoundingClientRect();
        const firstCommitRect = document.querySelector('.cr-commit-section').getBoundingClientRect();
        return descRect.bottom <= firstCommitRect.top + 2;
    });
    expect(aboveDiffs).toBe(true);

    // Collapse & re-expand MR description toggle
    await page.locator('#btn-cr-desc-toggle').click();
    await expect(page.locator('#btn-cr-desc-toggle')).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#cr-mr-desc-body')).toBeHidden();
    await page.locator('#btn-cr-desc-toggle').click();
    await expect(page.locator('#btn-cr-desc-toggle')).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#cr-mr-desc-body')).toBeVisible();

    // 2. Scroll past MR Description into file 0 -> sticky commit bar + sticky file header pin flush;
    //    clicking sticky commit bar expands full commit title + multi-line body while keeping file header flush!
    const measureFlush = () => page.evaluate(() => {
        const scroller = document.getElementById('cr-diff-scroll');
        const card = scroller.querySelector('.cr-file-card');
        const section = card.closest('.cr-commit-section');
        const boundary = section.querySelector('.cr-commit-boundary');
        const head = card.querySelector('.cr-file-head');
        const bRect = boundary.getBoundingClientRect();
        const hRect = head.getBoundingClientRect();
        return {
            commitHeight: bRect.height,
            commitBottom: bRect.bottom,
            headTop: hRect.top,
            gap: hRect.top - bRect.bottom,
        };
    });

    // 1b. Commit description renders uncollapsed in normal flow right below Commit 1 bar
    // (showing ONLY description, NOT repeating commit title!) and smoothly glides upward
    // underneath the sticky commit bar with zero scrollTop jump!
    const firstFlowDesc = page.locator('.cr-commit-section').first().locator('.cr-commit-body-flow');
    await expect(firstFlowDesc).toBeVisible();
    await expect(firstFlowDesc).toContainText('Splits monolithic handlers into focused services.');
    await expect(firstFlowDesc).not.toContainText('feat: large refactor across core modules');

    const flowBeforeScroll = await page.evaluate(() => {
        const scroller = document.getElementById('cr-diff-scroll');
        const section = scroller.querySelector('.cr-commit-section');
        scroller.scrollTop = section.offsetTop;
        const bRect = section.querySelector('.cr-commit-boundary').getBoundingClientRect();
        const fRect = section.querySelector('.cr-commit-body-flow').getBoundingClientRect();
        return {
            scrollTop: scroller.scrollTop,
            flowTop: fRect.top,
            flowBottom: fRect.bottom,
            boundaryBottom: bRect.bottom,
        };
    });
    expect(flowBeforeScroll.flowBottom).toBeGreaterThan(flowBeforeScroll.boundaryBottom + 20);

    // Scroll down by 24px -> flow description glides smoothly up by ~24px beneath sticky commit bar
    const flowMidScroll = await page.evaluate(() => {
        const scroller = document.getElementById('cr-diff-scroll');
        const section = scroller.querySelector('.cr-commit-section');
        scroller.scrollTop = section.offsetTop + 24;
        const bRect = section.querySelector('.cr-commit-boundary').getBoundingClientRect();
        const fRect = section.querySelector('.cr-commit-body-flow').getBoundingClientRect();
        return {
            scrollTop: scroller.scrollTop,
            flowTop: fRect.top,
            boundaryBottom: bRect.bottom,
        };
    });
    expect(Math.abs((flowBeforeScroll.flowTop - flowMidScroll.flowTop) - 24)).toBeLessThanOrEqual(2);

    await page.evaluate(() => {
        const scroller = document.getElementById('cr-diff-scroll');
        const card = scroller.querySelector('.cr-file-card');
        scroller.scrollTop = card.offsetTop + 180;
    });
    await page.waitForTimeout(100);
    const beforeExpand = await measureFlush();
    expect(beforeExpand.gap).toBeGreaterThanOrEqual(-0.5);
    expect(beforeExpand.gap).toBeLessThanOrEqual(1);

    const firstCommitToggle = page.locator('.cr-commit-section').first().locator('.cr-commit-card-toggle');
    await expect(firstCommitToggle).toHaveAttribute('aria-expanded', 'false');
    await firstCommitToggle.click();
    await expect(firstCommitToggle).toHaveAttribute('aria-expanded', 'true');
    const expandedPanel = page.locator('.cr-commit-section').first().locator('.cr-commit-desc-panel');
    await expect(expandedPanel).toBeVisible();
    await expect(expandedPanel.locator('.cr-commit-desc-body')).toContainText('Splits monolithic handlers into focused services.');
    await expect(expandedPanel.locator('.cr-commit-desc-body')).toContainText('Preserves API payload compatibility');

    await page.waitForTimeout(100);
    const whileExpanded = await measureFlush();
    expect(whileExpanded.commitHeight).toBeGreaterThan(beforeExpand.commitHeight + 25);
    expect(whileExpanded.gap).toBeGreaterThanOrEqual(-0.5);
    expect(whileExpanded.gap).toBeLessThanOrEqual(1);

    // Scrolling back to top of Commit 1 auto-closes the sticky peek drawer so description is not duplicated
    await page.evaluate(() => {
        const scroller = document.getElementById('cr-diff-scroll');
        const section = scroller.querySelector('.cr-commit-section');
        scroller.scrollTop = section.offsetTop;
    });
    await expect(expandedPanel).toBeHidden();
    await expect(firstFlowDesc).toBeVisible();

    // Scroll back down into file 1, expand and collapse again to confirm sticky flush restore
    await page.evaluate(() => {
        const scroller = document.getElementById('cr-diff-scroll');
        const card = scroller.querySelector('.cr-file-card');
        scroller.scrollTop = card.offsetTop + 180;
    });
    await page.waitForTimeout(100);
    await firstCommitToggle.click();
    await expect(expandedPanel).toBeVisible();
    await firstCommitToggle.click();
    await expect(expandedPanel).toBeHidden();
    await page.waitForTimeout(100);
    const afterCollapse = await measureFlush();
    expect(Math.abs(afterCollapse.commitHeight - beforeExpand.commitHeight)).toBeLessThanOrEqual(1);
    expect(afterCollapse.gap).toBeGreaterThanOrEqual(-0.5);
    expect(afterCollapse.gap).toBeLessThanOrEqual(1);

    // 3. Minimap hover popup (Right minimap -> popup to the LEFT of minimap, pointer-events: none)
    const canvasWrap = page.locator('.minimap-canvas-wrap');
    const minimapBox = await page.locator('#cr-minimap').boundingBox();
    const wrapBox = await canvasWrap.boundingBox();
    const pop = page.locator('#cr-minimap-commit-popover');

    // Hover top commit block in Right minimap
    await page.mouse.move(wrapBox.x + wrapBox.width / 2, wrapBox.y + 40);
    await expect(pop).toBeVisible();
    await expect(pop.locator('.minimap-pop-title')).toContainText('feat: large refactor across core modules');
    await expect(pop.locator('.minimap-pop-body')).toContainText('Splits monolithic handlers into focused services.');
    const rightPopGeom = await pop.evaluate((el) => ({
        rect: el.getBoundingClientRect().toJSON(),
        pointerEvents: getComputedStyle(el).pointerEvents,
        viewportH: window.innerHeight,
    }));
    expect(rightPopGeom.pointerEvents).toBe('none');
    expect(rightPopGeom.rect.right).toBeLessThanOrEqual(minimapBox.x + 1);
    expect(rightPopGeom.rect.top).toBeGreaterThanOrEqual(0);
    expect(rightPopGeom.rect.bottom).toBeLessThanOrEqual(rightPopGeom.viewportH);

    // Hover lower commit block -> updates to Commit 2 title & description
    await page.mouse.move(wrapBox.x + wrapBox.width / 2, wrapBox.y + wrapBox.height - 40);
    await expect(pop.locator('.minimap-pop-title')).toContainText('feat: secondary batch of module updates & tests');
    await expect(pop.locator('.minimap-pop-body')).toContainText('Completes migration of remaining module boundaries');

    // Switch minimap to Left -> hover displays popup to the RIGHT of the minimap
    await page.locator('#cr-minimap-select').selectOption('left');
    await expect(page.locator('#cr-minimap')).toHaveClass(/is-left/);
    const leftMinimapBox = await page.locator('#cr-minimap').boundingBox();
    const leftWrapBox = await page.locator('.minimap-canvas-wrap').boundingBox();
    await page.mouse.move(leftWrapBox.x + leftWrapBox.width / 2, leftWrapBox.y + 40);
    await expect(pop).toBeVisible();
    const leftPopRect = await pop.boundingBox();
    expect(leftPopRect.x).toBeGreaterThanOrEqual(leftMinimapBox.x + leftMinimapBox.width - 1);

    // Moving cursor away hides popup
    await page.mouse.move(leftMinimapBox.x + leftMinimapBox.width + 260, leftWrapBox.y + 40);
    await expect(pop).toBeHidden();

    // Restore minimap to Right and verify empty-description MR (MR 212) shows compact muted bar
    await page.locator('#cr-minimap-select').selectOption('right');
    await page.locator('#btn-cr-back').click();
    await page.locator('.mr-row[data-mr-id="212"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#cr-mr-desc')).toHaveClass(/is-empty/);
    await expect(page.locator('#cr-mr-desc')).toContainText('No description provided.');
    await expect(page.locator('#btn-cr-desc-toggle')).toHaveCount(0);

    await page.locator('#btn-cr-back').click();
    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('CR checkpoint restores the exact same file and line row after full page reload without downward drift', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    await request.post('/__test/mr', {
        data: {
            id: 9860,
            iid: 986,
            project: { id: 1, path_with_namespace: 'group/app', name: 'App', avatar_url: null },
            jira_ticket: 'REC-986',
            title: 'REC-986 - File-anchored checkpoint restore precision',
            description: [
                '## Checkpoint Restore Test',
                '',
                'Paragraph 1 explaining the change in detail.',
                '',
                '- [x] Item 1',
                '- [x] Item 2',
                '- [ ] Item 3',
                '',
                '```php',
                'echo "tall description above virtualized files";',
                '```',
            ].join('\n'),
            author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
            state: 'opened',
            draft: false,
            stale: false,
            created_at: '2026-11-24T15:40:00+00:00',
            updated_at: '2026-11-24T15:45:00+00:00',
            web_url: 'https://gitlab.example.test/group/app/-/merge_requests/986',
            approvers: [],
            approvals_count: 0,
            unresolved_discussions: 0,
            pipeline: { status: 'success', indicator: 'check', tint: null },
            commit_count: 2,
            commit_diff_urls: [],
            additions: 420,
            deletions: 120,
            commits_behind_target: 0,
            target_branch: 'master',
            source_branch: 'feat/checkpoint-anchor',
            head_sha: 'c9860big200',
            __largeFileCount: 30,
        },
    });

    await page.setViewportSize({ width: 1440, height: 820 });
    await page.goto('/');
    await page.evaluate(() => {
        window.localStorage.setItem('cr-dashboard-personal-pat-v2', 'glpat-john-test-token');
    });
    await page.waitForSelector('.mr-row[data-mr-id="9860"]');
    await page.locator('.mr-row[data-mr-id="9860"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached', { timeout: 10000 });

    // Scroll partway into file #18 (well down a 30-file virtualized MR, inside commit 2!)
    const targetCard = page.locator('.cr-file-card').nth(18);
    const targetPath = await targetCard.getAttribute('data-file-path');
    await page.evaluate(() => {
        const scroller = document.getElementById('cr-diff-scroll');
        const card = scroller.querySelectorAll('.cr-file-card')[18];
        const boundary = card.closest('.cr-commit-section').querySelector('.cr-commit-boundary');
        const stickyH = boundary ? boundary.getBoundingClientRect().height : 0;
        scroller.scrollTop = card.offsetTop - stickyH + 220;
    });
    await expect(targetCard).toHaveAttribute('data-virtual-state', 'mounted', { timeout: 5000 });
    await page.waitForTimeout(450); // allow debounced server + local checkpoint save to complete

    // Measure exact viewport Y of line row #10 inside file #18 BEFORE reload
    const beforeReload = await page.evaluate(() => {
        const card = document.querySelectorAll('.cr-file-card')[18];
        const row = card.querySelectorAll('.diff-line')[10];
        return {
            path: card.dataset.filePath,
            rowText: row?.textContent?.trim() || '',
            rowTop: row ? row.getBoundingClientRect().top : null,
            scrollTop: document.getElementById('cr-diff-scroll').scrollTop,
        };
    });
    expect(beforeReload.path).toBe(targetPath);
    expect(beforeReload.rowTop).not.toBeNull();

    // Perform a FULL page reload (wiping all in-memory measured heights!) — ?mr=9860 auto-reopens MR 9860!
    await page.reload();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible({ timeout: 10000 });
    const reopenedCard = page.locator(`.cr-file-card[data-file-path="${targetPath}"]`).first();
    await expect(reopenedCard).toHaveAttribute('data-virtual-state', 'mounted', { timeout: 10000 });
    await page.waitForTimeout(500); // wait for all async loads (discussions/coverage/hydration) to settle

    // Verify exact same file & line row #10 lands at the EXACT same viewport Y (within 4px, zero downward drift!)
    const afterReload = await page.evaluate((path) => {
        const card = document.querySelector(`.cr-file-card[data-file-path="${path}"]`);
        const row = card ? card.querySelectorAll('.diff-line')[10] : null;
        return {
            mounted: card?.dataset.virtualState || null,
            rowText: row?.textContent?.trim() || '',
            rowTop: row ? row.getBoundingClientRect().top : null,
        };
    }, targetPath);

    expect(afterReload.mounted).toBe('mounted');
    expect(afterReload.rowText).toBe(beforeReload.rowText);
    expect(afterReload.rowTop).not.toBeNull();
    expect(Math.abs(afterReload.rowTop - beforeReload.rowTop)).toBeLessThanOrEqual(4);

    await page.locator('#btn-cr-back').click();
    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('CR Viewer expands hidden context lines above, between (small & large gaps), and below hunks across Unified, Side-by-side, and virtualization', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    await page.setViewportSize({ width: 1440, height: 860 });
    await page.goto('/');
    await page.waitForSelector('.mr-row[data-mr-id="201"]');
    await page.locator('.mr-row[data-mr-id="201"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached', { timeout: 10000 });

    const firstCard = page.locator('.cr-file-card[data-file-path="src/Service/ReviewHandler.php"]').first();
    await expect(firstCard).toHaveAttribute('data-virtual-state', 'mounted');

    // Verify all 4 collapsed gaps exist: top (1..17), small between (26..40), large between (45..77), bottom (82..95)
    await expect(firstCard.locator('.diff-expand-row[data-gap-kind="top"] button')).toHaveText('↑ Show all 17 hidden lines');
    await expect(firstCard.locator('.diff-expand-row[data-gap-from="26"][data-gap-to="40"] button')).toHaveText('↕ Expand all 15 hidden lines');
    const largeGapRow = firstCard.locator('.diff-expand-row[data-gap-from="45"][data-gap-to="77"]');
    await expect(largeGapRow.locator('button')).toHaveCount(3);
    await expect(firstCard.locator('.diff-expand-row[data-gap-kind="bottom"] button')).toHaveText('↓ Show all 14 hidden lines');

    // 1. Expand top gap -> lines 1..17 appear with PhpStorm Darcula syntax highlighting!
    await firstCard.locator('.diff-expand-row[data-gap-kind="top"] button').click();
    await expect(firstCard.locator('.diff-expand-row[data-gap-kind="top"]')).toHaveCount(0);
    await expect(firstCard).toContainText('declare(strict_types=1);');
    expect(await firstCard.locator('.diff-expanded-ctx .tok-keyword').count()).toBeGreaterThanOrEqual(1);

    // 2. Expand small between gap (26..40) -> all 15 lines expand seamlessly
    await firstCard.locator('.diff-expand-row[data-gap-from="26"][data-gap-to="40"] button').click();
    await expect(firstCard.locator('.diff-expand-row[data-gap-from="26"]')).toHaveCount(0);
    await expect(firstCard).toContainText('contextLine30');

    // 3. Expand large between gap downward by 20 lines (45..64) -> remaining 13 lines (65..77) collapse to single button
    await largeGapRow.locator('button[data-expand-dir="down"]').click();
    await expect(firstCard).toContainText('contextLine50');
    await expect(firstCard.locator('.diff-expand-row[data-gap-from="65"][data-gap-to="77"] button')).toHaveText('↕ Expand all 13 hidden lines');

    // 4. Expand bottom gap (82..95) -> lines down to 95 appear
    await firstCard.locator('.diff-expand-row[data-gap-kind="bottom"] button').click();
    await expect(firstCard.locator('.diff-expand-row[data-gap-kind="bottom"]')).toHaveCount(0);
    await expect(firstCard).toContainText('contextLine95');

    // 5. Switch Unified -> Side-by-side -> all expanded context lines stay expanded with syntax highlighting!
    await page.keyboard.press('s');
    await expect(firstCard.locator('.diff-split-row.diff-expanded-ctx').first()).toBeVisible();
    await expect(firstCard).toContainText('contextLine30');
    await expect(firstCard).toContainText('contextLine95');
    expect(await firstCard.locator('.diff-split-row.diff-expanded-ctx .tok-keyword').count()).toBeGreaterThanOrEqual(1);

    // 6. Verify expanded context survives virtualization dehydration & re-hydration!
    await page.keyboard.press('s');
    await page.evaluate(() => {
        const scroller = document.getElementById('cr-diff-scroll');
        scroller.scrollTop = scroller.scrollHeight;
    });
    await page.waitForTimeout(150);
    await page.evaluate(() => {
        document.getElementById('cr-diff-scroll').scrollTop = 0;
    });
    await expect(firstCard).toHaveAttribute('data-virtual-state', 'mounted');
    await expect(firstCard).toContainText('declare(strict_types=1);');
    await expect(firstCard).toContainText('contextLine30');
    await expect(firstCard).toContainText('contextLine95');

    await page.locator('#btn-cr-back').click();
    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('CR Viewer supports Prev/Next commit jump controls & shortcuts, customizable Settings shortcuts, and 60fps key-held smooth scrolling', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    await page.setViewportSize({ width: 1440, height: 820 });
    await page.goto('/');
    await page.waitForSelector('.mr-row[data-mr-id="201"]');
    await page.locator('.mr-row[data-mr-id="201"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached', { timeout: 10000 });

    // 1. Commit nav buttons & live counter in Commit-by-commit mode
    const commitNav = page.locator('#cr-commit-nav');
    await expect(commitNav).toBeVisible();
    await expect(page.locator('#cr-commit-counter')).toHaveText('Commit 1 / 2');
    await expect(page.locator('#btn-cr-prev-commit')).toBeDisabled();
    await expect(page.locator('#btn-cr-next-commit')).toBeEnabled();

    // Click Next commit button -> jumps to Commit 2 / 2
    await page.locator('#btn-cr-next-commit').click();
    await expect(page.locator('#cr-commit-counter')).toHaveText('Commit 2 / 2');
    await expect(page.locator('#btn-cr-prev-commit')).toBeEnabled();
    await expect(page.locator('#btn-cr-next-commit')).toBeDisabled();

    // Click Prev commit button -> jumps back to Commit 1 / 2
    await page.locator('#btn-cr-prev-commit').click();
    await expect(page.locator('#cr-commit-counter')).toHaveText('Commit 1 / 2');

    // Keyboard shortcuts `]` and `[` jump between commits too
    await page.keyboard.press(']');
    await expect(page.locator('#cr-commit-counter')).toHaveText('Commit 2 / 2');
    await page.keyboard.press('[');
    await expect(page.locator('#cr-commit-counter')).toHaveText('Commit 1 / 2');

    // Squashed mode hides commit nav cleanly
    await page.keyboard.press('c');
    await expect(commitNav).toBeHidden();
    await page.keyboard.press('c');
    await expect(commitNav).toBeVisible();

    // 2. Smooth 60fps key-held scrolling via ArrowDown (advances across multiple frames & stops on keyup)
    await page.evaluate(() => { document.getElementById('cr-diff-scroll').scrollTop = 0; });
    await page.keyboard.down('ArrowDown');
    const samples = [];
    for (let i = 0; i < 4; i++) {
        await page.waitForTimeout(70);
        samples.push(await page.evaluate(() => document.getElementById('cr-diff-scroll').scrollTop));
    }
    await page.keyboard.up('ArrowDown');
    const afterUp = await page.evaluate(() => document.getElementById('cr-diff-scroll').scrollTop);
    await page.waitForTimeout(140);
    const afterSettle = await page.evaluate(() => document.getElementById('cr-diff-scroll').scrollTop);

    expect(samples[0]).toBeGreaterThan(0);
    expect(samples[3]).toBeGreaterThan(samples[1]);
    expect(Math.abs(afterSettle - afterUp)).toBeLessThanOrEqual(2);

    // Close CR Viewer -> customize `nextCommit` in Settings -> Keyboard Shortcuts to `Alt+m`
    await page.locator('#btn-cr-back').click();
    await page.locator('#btn-settings').click();
    await page.locator('#settings-nav [data-stab="shortcuts"]').click();
    await expect(page.locator('#settings-shortcut-list .shortcut-row')).toHaveCount(15);

    await page.locator('[data-record-action="nextCommit"]').click();
    await expect(page.locator('.shortcut-row[data-shortcut-action="nextCommit"] .shortcut-recording-pill')).toBeVisible();
    await page.keyboard.press('Alt+m');
    await expect(page.locator('.shortcut-row[data-shortcut-action="nextCommit"] kbd')).toHaveText('Alt+m');
    await page.locator('#btn-settings-done').click();

    // Reload page -> custom binding persists, updates `?` help overlay, and executes in CR Viewer
    await page.reload();
    await page.waitForSelector('.mr-row[data-mr-id="201"]');
    await page.locator('.mr-row[data-mr-id="201"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached', { timeout: 10000 });

    await page.keyboard.press('?');
    await expect(page.locator('#vim-help-popover')).toBeVisible();
    await expect(page.locator('#vim-help-popover')).toContainText('Alt+m');
    await page.keyboard.press('Escape');
    await expect(page.locator('#vim-help-popover')).toBeHidden();

    // Old `]` no longer jumps, new `Alt+m` jumps to Commit 2 / 2!
    await page.keyboard.press(']');
    await expect(page.locator('#cr-commit-counter')).toHaveText('Commit 1 / 2');
    await page.keyboard.press('Alt+m');
    await expect(page.locator('#cr-commit-counter')).toHaveText('Commit 2 / 2');

    // Reset shortcuts to defaults in Settings and verify `]` works again
    await page.locator('#btn-cr-back').click();
    await page.locator('#btn-settings').click();
    await page.locator('#settings-nav [data-stab="shortcuts"]').click();
    await page.locator('#btn-shortcuts-reset').click();
    await expect(page.locator('.shortcut-row[data-shortcut-action="nextCommit"] kbd')).toHaveText(']');
    await page.locator('#btn-settings-done').click();

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('CR Viewer lets reviewer edit and delete own discussion notes inline and lists my discussions in Approve & Request changes modals', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    await page.setViewportSize({ width: 1440, height: 860 });
    await page.goto('/');
    await page.waitForSelector('.mr-row[data-mr-id="201"]');

    // Configure & verify personal PAT (verifies as John Roe @jroe id=2, matching pre-seeded note 20101)
    await page.locator('#btn-settings').click();
    await page.locator('#set-personal-pat').fill('glpat-jroe-write-ok');
    await page.getByRole('button', { name: 'Verify PAT' }).click();
    await expect(page.locator('#test-pat-out')).toContainText('Verified as John Roe');
    await page.locator('#btn-settings-done').click();

    // Open MR 201 in CR Viewer
    await page.locator('.mr-row[data-mr-id="201"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached', { timeout: 10000 });

    // Pre-seeded discussion authored by John Roe shows Edit & Delete buttons
    const firstNote = page.locator('.inline-note[data-note-id="20101"]');
    await expect(firstNote).toBeVisible();
    await expect(firstNote.locator('.note-edit-btn')).toBeVisible();
    await expect(firstNote.locator('.note-delete-btn')).toBeVisible();

    // 1. Open inline editor, press Escape -> cancels cleanly without changing text or closing CR Viewer
    await firstNote.locator('.note-edit-btn').click();
    const editArea = firstNote.locator('.inline-note-edit-textarea');
    await expect(editArea).toBeVisible();
    await editArea.fill('Temporary discarded edit');
    await editArea.press('Escape');
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(firstNote.locator('.inline-note-body')).toContainText('Should max retries be configurable');

    // 2. Edit inline with Markdown inline code + fenced PHP block and save via Ctrl+Enter ->
    //    renders formatted <code> + highlighted <pre><code> AND reopening Edit preserves exact raw Markdown!
    const mdEditBody = 'Updated: make max retries configurable via `RuntimeConfig`.\n```php\nreturn $this->config->maxRetries();\n```';
    await firstNote.locator('.note-edit-btn').click();
    await firstNote.locator('.inline-note-edit-textarea').fill(mdEditBody);
    await firstNote.locator('.inline-note-edit-textarea').press('Control+Enter');
    await expect(firstNote.locator('.inline-note-body')).toContainText('Updated: make max retries configurable via RuntimeConfig.');
    await expect(firstNote.locator('.inline-note-body p code')).toHaveText('RuntimeConfig');
    await expect(firstNote.locator('.inline-note-body pre.cr-md-code code .tok-keyword')).toContainText('return');

    // Reopen Edit -> textarea holds original raw Markdown (with backticks, never HTML!), then cancel cleanly
    await firstNote.locator('.note-edit-btn').click();
    await expect(firstNote.locator('.inline-note-edit-textarea')).toHaveValue(mdEditBody);
    await firstNote.locator('.inline-note-edit-textarea').press('Escape');

    // 3. Add a second inline discussion during this session
    const addBtn = page.locator('.cr-file-card[data-file-path="src/Service/ReviewHandler.php"] .diff-line.diff-add .diff-comment-trigger').first();
    await addBtn.click();
    const composerArea = page.locator('.inline-composer textarea');
    await composerArea.fill('Session note to delete later');
    await composerArea.press('Control+Enter');
    await expect(page.locator('.inline-note-body', { hasText: 'Session note to delete later' })).toBeVisible();

    // 4. Open Request changes modal -> wide layout with natural content-driven height,
    //    collapse icon directly to the LEFT of Entry template on the SAME single row,
    //    only Template/Project/Description/Time visible by default, and Workspace/Load/Tags collapsed underneath!
    await page.locator('#btn-cr-request-changes').click();
    await expect(page.locator('#toggl-modal')).toBeVisible();
    const modalBox = await page.locator('#toggl-modal .modal-dialog').boundingBox();
    expect(modalBox.width).toBeGreaterThanOrEqual(1080);
    const myDiscBox = page.locator('#toggl-my-discussions');
    await expect(myDiscBox).toBeVisible();
    const discBox = await myDiscBox.boundingBox();
    const toggleBox = await page.locator('#btn-toggl-more-toggle').boundingBox();
    const tplBox = await page.locator('#toggl-tpl-select').boundingBox();
    const descInputBox = await page.locator('#toggl-desc-input').boundingBox();
    const minutesInputBox = await page.locator('#toggl-minutes-input').boundingBox();
    expect(discBox.width).toBeGreaterThanOrEqual(modalBox.width - 64);
    expect(toggleBox.x + toggleBox.width).toBeLessThanOrEqual(tplBox.x + 2);
    expect(Math.abs((toggleBox.y + toggleBox.height / 2) - (tplBox.y + tplBox.height / 2))).toBeLessThanOrEqual(4);
    expect(Math.abs(tplBox.y - descInputBox.y)).toBeLessThanOrEqual(4);
    expect(Math.abs(descInputBox.y - minutesInputBox.y)).toBeLessThanOrEqual(4);
    await expect(page.locator('#btn-toggl-more-toggle')).toBeVisible();
    await expect(page.locator('#toggl-more-panel')).toBeHidden();
    await expect(page.locator('#toggl-tags-input')).toBeHidden();
    await expect(page.locator('#btn-toggl-refresh-meta')).toBeHidden();
    // Clicking the minimal uncollapse button reveals Workspace, Load from Toggl & Tags underneath; clicking again hides them
    await page.locator('#btn-toggl-more-toggle').click();
    await expect(page.locator('#toggl-more-panel')).toBeVisible();
    await expect(page.locator('#toggl-tags-input')).toBeVisible();
    await expect(page.locator('#btn-toggl-refresh-meta')).toBeVisible();
    await page.locator('#btn-toggl-more-toggle').click();
    await expect(page.locator('#toggl-more-panel')).toBeHidden();
    await expect(myDiscBox.locator('.review-my-disc-head')).toHaveText('Your discussions on this MR (2)');
    await expect(myDiscBox.locator('.review-my-disc-item')).toHaveCount(2);
    await expect(myDiscBox).toContainText('src/Service/ReviewHandler.php:21');
    await expect(myDiscBox).toContainText('Unresolved');
    await expect(myDiscBox).toContainText('Updated: make max retries configurable via RuntimeConfig.');
    await expect(myDiscBox.locator('a[href*="#note_20101"]')).toHaveCount(1);
    await page.locator('#btn-toggl-close').click();

    // 5. Open Approve modal -> also shows the exact same 2 discussions!
    await page.locator('#btn-cr-approve').click();
    await expect(page.locator('#toggl-modal')).toBeVisible();
    await expect(myDiscBox.locator('.review-my-disc-head')).toHaveText('Your discussions on this MR (2)');
    await page.locator('#btn-toggl-close').click();

    // 6. Delete the session discussion via compact inline confirmation -> removes single-note thread cleanly!
    const sessionNote = page.locator('.inline-note', { hasText: 'Session note to delete later' });
    await sessionNote.locator('.note-delete-btn').click();
    await expect(sessionNote.locator('.inline-note-delete-confirm')).toBeVisible();
    await sessionNote.locator('.note-delete-confirm-btn').click();
    await expect(page.locator('.inline-note-body', { hasText: 'Session note to delete later' })).toHaveCount(0);

    // Approve modal now lists only 1 discussion
    await page.locator('#btn-cr-approve').click();
    await expect(myDiscBox.locator('.review-my-disc-head')).toHaveText('Your discussions on this MR (1)');
    await expect(myDiscBox.locator('.review-my-disc-item')).toHaveCount(1);
    await page.locator('#btn-toggl-close').click();

    // Delete the remaining discussion too -> Approve modal shows compact 0-discussions state
    await firstNote.locator('.note-delete-btn').click();
    await firstNote.locator('.note-delete-confirm-btn').click();
    await expect(page.locator('.inline-disc')).toHaveCount(0);

    await page.locator('#btn-cr-approve').click();
    await expect(myDiscBox.locator('.review-my-disc-head')).toHaveText('Your discussions on this MR (0)');
    await expect(myDiscBox).toContainText('You haven\'t left any discussions on this MR yet.');
    await page.locator('#btn-toggl-close').click();

    await page.locator('#btn-cr-back').click();
    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('CR Viewer renders GFM Markdown tables inside MR description with alignment, inline formatting, escaped pipes, and XSS safety', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    await request.post('/__test/mr', {
        data: {
            id: 9851,
            iid: 986,
            project: { id: 1, path_with_namespace: 'group/app', name: 'App', avatar_url: null },
            jira_ticket: 'REC-986',
            title: 'REC-986 - MR description with GFM Markdown table',
            description: [
                '## Summary',
                '',
                '| Service | Mode | Latency |',
                '| :--- | :---: | ---: |',
                '| `CalendarOAuth` **store** | [Spec](https://docs.example.test/spec) | 14ms |',
                '| Pipe `a \\| b` | *fast* <script>alert(1)</script> | 2ms |',
            ].join('\n'),
            author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
            state: 'opened',
            draft: false,
            stale: false,
            created_at: '2026-11-24T15:30:00+00:00',
            updated_at: '2026-11-24T15:35:00+00:00',
            web_url: 'https://gitlab.example.test/group/app/-/merge_requests/986',
            approvers: [],
            approvals_count: 0,
            unresolved_discussions: 0,
            pipeline: { status: 'success', indicator: 'check', tint: null },
            commit_count: 1,
            commit_diff_urls: [],
            additions: 12,
            deletions: 4,
            commits_behind_target: 0,
            target_branch: 'master',
            source_branch: 'feat/md-table',
            head_sha: 'c9851a100',
        },
    });

    await page.setViewportSize({ width: 1440, height: 820 });
    await page.goto('/');
    await page.waitForSelector('.mr-row[data-mr-id="9851"]');
    await page.locator('.mr-row[data-mr-id="9851"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();

    const tableWrap = page.locator('#cr-mr-desc .cr-md-table-wrap');
    await expect(tableWrap).toBeVisible();
    const table = tableWrap.locator('table.cr-md-table');
    await expect(table.locator('thead th')).toHaveCount(3);
    await expect(table.locator('tbody tr')).toHaveCount(2);

    // Alignment styles preserved cleanly
    await expect(table.locator('thead th').nth(0)).toHaveCSS('text-align', 'left');
    await expect(table.locator('thead th').nth(1)).toHaveCSS('text-align', 'center');
    await expect(table.locator('thead th').nth(2)).toHaveCSS('text-align', 'right');

    // Inline code, bold, safe external link, escaped pipe, and XSS escaping inside cells
    const row0 = table.locator('tbody tr').nth(0);
    await expect(row0.locator('td').nth(0).locator('code')).toHaveText('CalendarOAuth');
    await expect(row0.locator('td').nth(0).locator('strong')).toHaveText('store');
    await expect(row0.locator('td').nth(1).locator('a')).toHaveAttribute('href', 'https://docs.example.test/spec');
    await expect(row0.locator('td').nth(1).locator('a')).toHaveAttribute('target', '_blank');
    await expect(row0.locator('td').nth(2)).toHaveText('14ms');

    const row1 = table.locator('tbody tr').nth(1);
    await expect(row1.locator('td').nth(0)).toContainText('a | b');
    await expect(row1.locator('td').nth(1).locator('em')).toHaveText('fast');
    await expect(row1.locator('td').nth(1)).toContainText('<script>alert(1)</script>');
    expect(await page.locator('#cr-mr-desc script').count()).toBe(0);

    await page.locator('#btn-cr-back').click();
    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('CR Viewer Jump to last saved checkpoint button and shortcut return accurately to saved file and row after scrolling away or jumping commits', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    await request.post('/__test/mr', {
        data: {
            id: 9852,
            iid: 987,
            project: { id: 1, path_with_namespace: 'group/app', name: 'App', avatar_url: null },
            jira_ticket: 'REC-987',
            title: 'REC-987 - Jump to saved checkpoint verification',
            description: '## Context\n\nTall description block.\n\n- Item 1\n- Item 2\n- Item 3\n- Item 4\n- Item 5',
            author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
            state: 'opened',
            draft: false,
            stale: false,
            created_at: '2026-11-24T15:30:00+00:00',
            updated_at: '2026-11-24T15:35:00+00:00',
            web_url: 'https://gitlab.example.test/group/app/-/merge_requests/987',
            approvers: [],
            approvals_count: 0,
            unresolved_discussions: 0,
            pipeline: { status: 'success', indicator: 'check', tint: null },
            commit_count: 2,
            commit_diff_urls: [],
            additions: 168,
            deletions: 48,
            commits_behind_target: 0,
            target_branch: 'master',
            source_branch: 'feat/jump-checkpoint',
            head_sha: 'c9852big200',
            __largeFileCount: 12,
        },
    });

    await page.setViewportSize({ width: 1440, height: 820 });
    await page.goto('/');
    await page.waitForSelector('.mr-row[data-mr-id="9852"]');
    await page.locator('.mr-row[data-mr-id="9852"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached', { timeout: 10000 });

    // Initially disabled when no checkpoint has been saved yet
    const cpBtn = page.locator('#btn-cr-jump-checkpoint');
    await expect(cpBtn).toBeVisible();
    await expect(cpBtn).toBeDisabled();

    // Scroll to file #6 partway down its rows and wait for checkpoint auto-save
    const targetCard = page.locator('.cr-file-card').nth(5);
    const targetPath = await targetCard.getAttribute('data-file-path');
    await page.evaluate((idx) => {
        const scroller = document.getElementById('cr-diff-scroll');
        const card = document.querySelectorAll('.cr-file-card')[idx];
        scroller.scrollTop = card.offsetTop;
    }, 5);
    await expect(targetCard).toHaveAttribute('data-virtual-state', 'mounted', { timeout: 10000 });

    await page.evaluate((idx) => {
        const scroller = document.getElementById('cr-diff-scroll');
        const card = document.querySelectorAll('.cr-file-card')[idx];
        const row = card.querySelectorAll('.diff-line')[8];
        const section = card.closest('.cr-commit-section');
        const stickyH = section ? section.querySelector('.cr-commit-boundary').getBoundingClientRect().height : 0;
        const scTop = scroller.getBoundingClientRect().top;
        scroller.scrollTop += (row.getBoundingClientRect().top - (scTop + stickyH + 64));
    }, 5);
    await page.waitForTimeout(450);

    // Button is now enabled with tooltip naming the saved file!
    await expect(cpBtn).toBeEnabled();
    await expect(cpBtn).toHaveAttribute('title', new RegExp(targetPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

    const savedRow = await page.evaluate((path) => {
        const card = document.querySelector(`.cr-file-card[data-file-path="${path}"]`);
        const row = card ? card.querySelectorAll('.diff-line')[8] : null;
        return { text: row?.textContent?.trim() || '', top: row ? row.getBoundingClientRect().top : null };
    }, targetPath);

    // 1. Scroll all the way up to the MR description -> wait >300ms (debounce must NOT erase saved diff checkpoint!) -> click Jump to checkpoint
    await page.evaluate(() => { document.getElementById('cr-diff-scroll').scrollTop = 0; });
    await page.waitForTimeout(400);
    await expect(cpBtn).toBeEnabled();
    await cpBtn.click();
    await expect(targetCard).toHaveAttribute('data-virtual-state', 'mounted', { timeout: 10000 });
    await page.waitForTimeout(200);

    const afterBtnJump = await page.evaluate((path) => {
        const card = document.querySelector(`.cr-file-card[data-file-path="${path}"]`);
        const row = card ? card.querySelectorAll('.diff-line')[8] : null;
        return { text: row?.textContent?.trim() || '', top: row ? row.getBoundingClientRect().top : null };
    }, targetPath);
    expect(afterBtnJump.text).toBe(savedRow.text);
    expect(Math.abs(afterBtnJump.top - savedRow.top)).toBeLessThanOrEqual(4);

    // 2. Jump to Commit 2 via Next commit button -> press `'` shortcut -> snaps right back to exact saved file & row!
    await page.locator('#btn-cr-next-commit').click();
    await expect(page.locator('#cr-commit-counter')).toHaveText('Commit 2 / 2');
    await page.waitForTimeout(350);
    await page.keyboard.press("'");
    await expect(targetCard).toHaveAttribute('data-virtual-state', 'mounted', { timeout: 10000 });
    await page.waitForTimeout(200);

    const afterKeyJump = await page.evaluate((path) => {
        const card = document.querySelector(`.cr-file-card[data-file-path="${path}"]`);
        const row = card ? card.querySelectorAll('.diff-line')[8] : null;
        return { text: row?.textContent?.trim() || '', top: row ? row.getBoundingClientRect().top : null };
    }, targetPath);
    expect(afterKeyJump.text).toBe(savedRow.text);
    expect(Math.abs(afterKeyJump.top - savedRow.top)).toBeLessThanOrEqual(4);

    await page.locator('#btn-cr-back').click();
    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('Scheduled cron failure banner permanently dismisses on Dismiss and Run sync now and stays gone after reload', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', {
        data: {
            resetSchedules: true,
            cronFailedJob: {
                job_key: 'nightly_sync',
                last_status: 'vpn_failed',
                last_error: 'Scheduled cron failed because GitLab/VPN was unreachable: Connection timed out',
            },
        },
    });

    await page.setViewportSize({ width: 1440, height: 860 });
    await page.goto('/');
    await page.waitForSelector('#mr-list > .mr-row');

    // (a) Banner appears on load -> clicking Dismiss calls server dismiss endpoint and stays gone after page.reload()
    const banner = page.locator('#system-banner-slot');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('Scheduled cron failed');

    const [dismissReq] = await Promise.all([
        page.waitForRequest((req) => req.url().includes('/api/schedules/nightly_sync/dismiss-error') && req.method() === 'POST'),
        banner.getByRole('button', { name: 'Dismiss' }).click(),
    ]);
    expect(dismissReq.method()).toBe('POST');
    await expect(banner).toBeHidden();

    await page.reload();
    await page.waitForSelector('#mr-list > .mr-row');
    await page.waitForTimeout(200);
    await expect(banner).toBeHidden();

    // (b) A fresh future cron failure re-surfaces the banner -> clicking Run sync now triggers refresh + dismisses permanently
    await request.post('/__test/state', {
        data: {
            cronFailedJob: {
                job_key: 'nightly_sync',
                last_status: 'vpn_failed',
                last_error: 'Scheduled cron failed again: VPN offline',
            },
        },
    });
    await page.reload();
    await page.waitForSelector('#mr-list > .mr-row');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('VPN offline');

    const [refreshReq, dismissOnSyncReq] = await Promise.all([
        page.waitForRequest((req) => req.url().includes('/api/refresh') && req.method() === 'POST'),
        page.waitForRequest((req) => req.url().includes('/api/schedules/nightly_sync/dismiss-error') && req.method() === 'POST'),
        banner.getByRole('button', { name: 'Run sync now' }).click(),
    ]);
    expect(refreshReq.method()).toBe('POST');
    expect(dismissOnSyncReq.method()).toBe('POST');
    await expect(banner).toBeHidden();

    await page.reload();
    await page.waitForSelector('#mr-list > .mr-row');
    await page.waitForTimeout(200);
    await expect(banner).toBeHidden();

    await request.post('/__test/state', { data: { resetSchedules: true } });
    expect(errors).toEqual([]);
});

test('Stacked MRs show only child commits in diff, render clickable target link in CR top bar, and hover-highlight + click-to-open target MR in Table and Kanban', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });

    // Seed parent MR (9901: feature/stack-parent -> master), stacked child MR (9902: feature/stack-child -> feature/stack-parent),
    // and non-default branch-only MR (9903: feat/hotfix -> release/2026 with no matching target MR)
    await request.post('/__test/mr', {
        data: {
            id: 9901,
            iid: 991,
            project: { id: 1, path_with_namespace: 'group/app', name: 'App', avatar_url: null, default_branch: 'master' },
            jira_ticket: 'REC-991',
            title: 'REC-991 - Parent stack foundation',
            description: 'Parent MR description',
            author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
            state: 'opened',
            draft: false,
            stale: false,
            created_at: '2026-11-24T14:00:00+00:00',
            updated_at: '2026-11-24T14:30:00+00:00',
            web_url: 'https://gitlab.example.test/group/app/-/merge_requests/991',
            approvers: [],
            approvals_count: 0,
            unresolved_discussions: 0,
            pipeline: { status: 'success', indicator: 'check', tint: null },
            commit_count: 2,
            commit_diff_urls: [],
            additions: 24,
            deletions: 4,
            commits_behind_target: 0,
            target_branch: 'master',
            source_branch: 'feature/stack-parent',
            head_sha: 'p9901head',
            __customCommits: [
                {
                    index: 0,
                    sha: 'p9901head',
                    short_sha: 'p9901hea',
                    title: 'Parent commit P1',
                    description: 'Parent foundation work',
                    author_name: 'Jane Doe',
                    committed_at: '2026-11-24T14:15:00+00:00',
                    additions: 2,
                    deletions: 0,
                    files: [{
                        path: 'src/ParentFoundation.php',
                        old_path: 'src/ParentFoundation.php',
                        status: 'added',
                        blob_sha: 'blob_parent_1',
                        is_test: false,
                        additions: 2,
                        deletions: 0,
                        binary: false,
                        total_lines: 2,
                        hunks: [{
                            header: '@@ -0,0 +1,2 @@',
                            old_start: 0,
                            new_start: 1,
                            lines: [
                                { type: 'add', old_no: null, new_no: 1, text: '<?php' },
                                { type: 'add', old_no: null, new_no: 2, text: 'final class ParentFoundation {}' },
                            ],
                        }],
                    }],
                },
            ],
        },
    });

    await request.post('/__test/mr', {
        data: {
            id: 9902,
            iid: 992,
            project: { id: 1, path_with_namespace: 'group/app', name: 'App', avatar_url: null, default_branch: 'master' },
            jira_ticket: 'REC-992',
            title: 'REC-992 - Child feature on top of parent stack',
            description: 'Child MR description',
            author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
            state: 'opened',
            draft: false,
            stale: false,
            created_at: '2026-11-24T15:00:00+00:00',
            updated_at: '2026-11-24T15:30:00+00:00',
            web_url: 'https://gitlab.example.test/group/app/-/merge_requests/992',
            approvers: [],
            approvals_count: 0,
            unresolved_discussions: 0,
            pipeline: { status: 'success', indicator: 'check', tint: null },
            commit_count: 1,
            commit_diff_urls: [],
            additions: 2,
            deletions: 0,
            commits_behind_target: 0,
            target_branch: 'feature/stack-parent',
            source_branch: 'feature/stack-child',
            head_sha: 'c9902head',
            __customCommits: [
                {
                    index: 0,
                    sha: 'c9902head',
                    short_sha: 'c9902hea',
                    title: 'Child stacked commit C1',
                    description: 'Only child commit changes',
                    author_name: 'Jane Doe',
                    committed_at: '2026-11-24T15:20:00+00:00',
                    additions: 2,
                    deletions: 0,
                    files: [{
                        path: 'src/ChildFeature.php',
                        old_path: 'src/ChildFeature.php',
                        status: 'added',
                        blob_sha: 'blob_child_1',
                        is_test: false,
                        additions: 2,
                        deletions: 0,
                        binary: false,
                        total_lines: 2,
                        hunks: [{
                            header: '@@ -0,0 +1,2 @@',
                            old_start: 0,
                            new_start: 1,
                            lines: [
                                { type: 'add', old_no: null, new_no: 1, text: '<?php' },
                                { type: 'add', old_no: null, new_no: 2, text: 'final class ChildFeature {}' },
                            ],
                        }],
                    }],
                },
            ],
        },
    });

    await request.post('/__test/mr', {
        data: {
            id: 9903,
            iid: 993,
            project: { id: 1, path_with_namespace: 'group/app', name: 'App', avatar_url: null, default_branch: 'master' },
            jira_ticket: 'REC-993',
            title: 'REC-993 - Release branch patch',
            description: 'Release patch',
            author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
            state: 'opened',
            draft: false,
            stale: false,
            created_at: '2026-11-24T15:40:00+00:00',
            updated_at: '2026-11-24T15:45:00+00:00',
            web_url: 'https://gitlab.example.test/group/app/-/merge_requests/993',
            approvers: [],
            approvals_count: 0,
            unresolved_discussions: 0,
            pipeline: { status: 'success', indicator: 'check', tint: null },
            commit_count: 1,
            commit_diff_urls: [],
            additions: 4,
            deletions: 1,
            commits_behind_target: 0,
            target_branch: 'release/2026',
            source_branch: 'fix/release-patch',
            head_sha: 'r9903head',
        },
    });

    await page.setViewportSize({ width: 1440, height: 860 });
    await page.goto('/?user=2');
    await page.waitForSelector('.mr-row[data-mr-id="9902"]');

    // 1. Table view: child row displays target pill `↳ !991`, hover highlights parent row 9901, leave clears, click opens parent 9901!
    const tableTargetPill = page.locator('.mr-row[data-mr-id="9902"] button.target-mr-pill');
    await expect(tableTargetPill).toHaveText('↳ !991');
    const parentRow = page.locator('.mr-row[data-mr-id="9901"]');
    await tableTargetPill.hover();
    await expect(parentRow).toHaveClass(/is-target-mr-highlighted/);
    await page.mouse.move(5, 5);
    await expect(parentRow).not.toHaveClass(/is-target-mr-highlighted/);

    // Branch-only MR 9903 renders non-clickable pill `↳ release/2026`
    await expect(page.locator('.mr-row[data-mr-id="9903"] span.target-mr-pill.is-branch-only')).toHaveText('↳ release/2026');

    // Click table target pill -> opens parent MR !991 directly (NOT child !992)
    await tableTargetPill.click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('.cr-header .cr-iid')).toHaveText('!991');
    await expect(page.locator('.cr-file-card[data-file-path="src/ParentFoundation.php"]')).toBeVisible();
    await page.locator('#btn-cr-back').click();

    // 2. Open child MR 9902 in CR Viewer -> shows ONLY child commit C1 & src/ChildFeature.php + top-bar target link!
    await page.locator('.mr-row[data-mr-id="9902"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('.cr-header .cr-iid')).toHaveText('!992');
    await expect(page.locator('.cr-commit-section')).toHaveCount(1);
    await expect(page.locator('.cr-commit-title').first()).toHaveText('Child stacked commit C1');
    await expect(page.locator('.cr-file-card[data-file-path="src/ChildFeature.php"]')).toBeVisible();
    await expect(page.locator('.cr-file-card[data-file-path="src/ParentFoundation.php"]')).toHaveCount(0);

    // No separate target pill in CR Viewer header; target slot itself is a clickable button showing the open target MR title!
    await expect(page.locator('#cr-target-branch-slot')).toHaveCount(0);
    await expect(page.locator('.cr-header .target-mr-pill')).toHaveCount(0);
    const headerTargetBtn = page.locator('button#cr-target-branch-name.is-clickable');
    await expect(headerTargetBtn).toBeVisible();
    await expect(headerTargetBtn).toHaveText('REC-991 - Parent stack foundation');
    await expect(headerTargetBtn).toHaveAttribute(
        'title',
        '!991 (feature/stack-parent): REC-991 - Parent stack foundation — click to open target MR diff',
    );

    // Click target MR title in CR diff branch flow -> switches smoothly to parent MR !991 diff inside CR Viewer!
    // Parent MR !991 targets master -> renders plain non-clickable `span#cr-target-branch-name` (`master`) with no target pill!
    await headerTargetBtn.click();
    await expect(page.locator('.cr-header .cr-iid')).toHaveText('!991');
    await expect(page.locator('.cr-file-card[data-file-path="src/ParentFoundation.php"]')).toBeVisible();
    await expect(page.locator('span#cr-target-branch-name')).toHaveText('master');
    await expect(page.locator('button#cr-target-branch-name')).toHaveCount(0);
    await expect(page.locator('.cr-header .target-mr-pill')).toHaveCount(0);
    await page.locator('#btn-cr-back').click();

    // 2b. Open non-default branch-only MR 9903 (targets `release/2026` with NO open MR) -> plain non-clickable branch name & no target pill!
    await page.locator('.mr-row[data-mr-id="9903"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('span#cr-target-branch-name')).toHaveText('release/2026');
    await expect(page.locator('button#cr-target-branch-name')).toHaveCount(0);
    await expect(page.locator('.cr-header .target-mr-pill')).toHaveCount(0);
    await page.locator('#btn-cr-back').click();

    // 3. Kanban view: child card 9902 displays `↳ !991`, hover highlights parent card 9901, leave clears, click opens parent !991!
    await page.locator('#view-switch [data-view="kanban"]').click();
    await page.waitForSelector('.k-card[data-mr-id="9902"]');
    const kanbanTargetPill = page.locator('.k-card[data-mr-id="9902"] button.target-mr-pill');
    await expect(kanbanTargetPill).toHaveText('↳ !991');
    const parentCard = page.locator('.k-card[data-mr-id="9901"]');
    await kanbanTargetPill.hover();
    await expect(parentCard).toHaveClass(/is-target-mr-highlighted/);
    await page.mouse.move(5, 5);
    await expect(parentCard).not.toHaveClass(/is-target-mr-highlighted/);

    await kanbanTargetPill.click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('.cr-header .cr-iid')).toHaveText('!991');
    await page.locator('#btn-cr-back').click();

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('Live SSE sync card refreshes preserve scroll position in Kanban columns, Table, and Right Sidebar without resetting to top', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });

    // Seed enough MRs in Needs my review so both Kanban column and Table have plenty of scroll range
    for (let i = 0; i < 12; i += 1) {
        const id = 9950 + i;
        await request.post('/__test/mr', {
            data: {
                id,
                iid: 950 + i,
                project: { id: 1, path_with_namespace: 'group/app', name: 'App', avatar_url: null },
                jira_ticket: `REC-${950 + i}`,
                title: `REC-${950 + i} - Scroll preservation sync test card #${i + 1}`,
                description: 'Scroll persistence fixture MR',
                author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
                state: 'opened',
                draft: false,
                stale: false,
                created_at: `2026-11-24T10:${String(i).padStart(2, '0')}:00+00:00`,
                updated_at: `2026-11-24T11:${String(i).padStart(2, '0')}:00+00:00`,
                web_url: `https://gitlab.example.test/group/app/-/merge_requests/${950 + i}`,
                approvers: [],
                approvals_count: 0,
                unresolved_discussions: 0,
                pipeline: { status: 'success', indicator: 'check', tint: null },
                commit_count: 1,
                commit_diff_urls: [],
                additions: 10 + i,
                deletions: 2,
                commits_behind_target: 0,
                target_branch: 'master',
                source_branch: `feat/scroll-${i}`,
                head_sha: `c995${i}a001`,
            },
        });
    }

    await page.setViewportSize({ width: 1440, height: 560 });
    await page.goto('/?user=2');
    await page.waitForSelector('.mr-row[data-mr-id="9961"]');

    // 1. Switch to Kanban view, scroll Needs my review column AND Right Sidebar partway down
    await page.locator('#view-switch [data-view="kanban"]').click();
    await page.waitForSelector('.kanban-col[data-col="needs_review"] .k-card[data-mr-id="9961"]');
    await page.waitForTimeout(300); // wait for EventSource connect

    const initialKanbanScroll = await page.evaluate(() => {
        const colBody = document.querySelector('.kanban-col[data-col="needs_review"] .kanban-col-body');
        const sidebarBody = document.getElementById('sidebar-body');
        const untouchedCard = colBody.querySelector('.k-card[data-mr-id="9955"]');
        window.__savedColBodyRef = colBody;
        window.__savedUntouchedCardRef = untouchedCard;
        colBody.scrollTop = 260;
        if (sidebarBody) sidebarBody.scrollTop = 180;
        return {
            colScrollTop: colBody.scrollTop,
            sidebarScrollTop: sidebarBody ? sidebarBody.scrollTop : 0,
        };
    });
    expect(initialKanbanScroll.colScrollTop).toBeGreaterThanOrEqual(180);

    // Trigger a live SSE sync cycle refreshing MR 9951 (above the viewport!) -> fetching -> changed -> done -> cycle_done
    await request.post('/__test/sse', { data: { type: 'cycle_started', total: 2, mr_ids: [9951, 9958] } });
    await request.post('/__test/sse', { data: { type: 'progress', mr_id: 9951, requests_done: 1, requests_expected: 2 } });
    await request.post('/__test/mr', {
        data: {
            id: 9951,
            iid: 951,
            project: { id: 1, path_with_namespace: 'group/app', name: 'App', avatar_url: null },
            jira_ticket: 'REC-951',
            title: 'REC-951 - Updated title during live sync refresh',
            description: 'Updated description',
            author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
            state: 'opened',
            draft: false,
            stale: false,
            created_at: '2026-11-24T10:01:00+00:00',
            updated_at: '2026-11-24T12:01:00+00:00',
            web_url: 'https://gitlab.example.test/group/app/-/merge_requests/951',
            approvers: [],
            approvals_count: 0,
            unresolved_discussions: 2,
            pipeline: { status: 'running', indicator: 'running', tint: null },
            commit_count: 2,
            commit_diff_urls: [],
            additions: 42,
            deletions: 7,
            commits_behind_target: 3,
            target_branch: 'master',
            source_branch: 'feat/scroll-1',
            head_sha: 'c9951a002',
        },
    });
    await request.post('/__test/sse', { data: { type: 'changed', mr_id: 9951 } });
    await request.post('/__test/sse', { data: { type: 'done', mr_id: 9951 } });
    await request.post('/__test/sse', { data: { type: 'cycle_done', total: 2, done: 2 } });

    // Wait for debounced scheduleKanbanSync (350ms) + refreshChartsAndMeta() to settle
    await expect(page.locator('.kanban-col[data-col="needs_review"] .k-card[data-mr-id="9951"] .k-card-title-link'))
        .toContainText('Updated title during live sync refresh', { timeout: 5000 });
    await page.waitForTimeout(500);

    const afterKanbanSync = await page.evaluate(() => {
        const colBody = document.querySelector('.kanban-col[data-col="needs_review"] .kanban-col-body');
        const sidebarBody = document.getElementById('sidebar-body');
        const untouchedCard = colBody.querySelector('.k-card[data-mr-id="9955"]');
        return {
            sameColBodyDom: colBody === window.__savedColBodyRef,
            sameUntouchedCardDom: untouchedCard === window.__savedUntouchedCardRef,
            colScrollTop: colBody.scrollTop,
            sidebarScrollTop: sidebarBody ? sidebarBody.scrollTop : 0,
        };
    });
    expect(afterKanbanSync.sameColBodyDom).toBe(true);
    expect(afterKanbanSync.sameUntouchedCardDom).toBe(true);
    expect(afterKanbanSync.colScrollTop).toBeGreaterThanOrEqual(initialKanbanScroll.colScrollTop - 25);
    if (initialKanbanScroll.sidebarScrollTop > 50) {
        expect(afterKanbanSync.sidebarScrollTop).toBeGreaterThanOrEqual(initialKanbanScroll.sidebarScrollTop - 5);
    }

    // 2. Switch to Table view, scroll #table-scroll-wrap down, trigger live SSE changed + cycle_done + sync_complete
    await page.locator('#view-switch [data-view="table"]').click();
    await page.waitForSelector('#table-scroll-wrap .mr-row[data-mr-id="9961"]');

    const initialTableScroll = await page.evaluate(() => {
        const wrap = document.getElementById('table-scroll-wrap');
        wrap.scrollTop = 220;
        return wrap.scrollTop;
    });
    expect(initialTableScroll).toBeGreaterThanOrEqual(150);

    await request.post('/__test/sse', { data: { type: 'progress', mr_id: 9952, requests_done: 1, requests_expected: 2 } });
    await request.post('/__test/sse', { data: { type: 'changed', mr_id: 9952 } });
    await request.post('/__test/sse', { data: { type: 'done', mr_id: 9952 } });
    await request.post('/__test/sse', { data: { type: 'cycle_done', total: 1, done: 1 } });
    await request.post('/__test/sse', { data: { type: 'sync_complete' } });
    await page.waitForTimeout(500);

    const afterTableScroll = await page.evaluate(() => document.getElementById('table-scroll-wrap').scrollTop);
    expect(Math.abs(afterTableScroll - initialTableScroll)).toBeLessThanOrEqual(25);

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('CR Diff View shows source -> target branch for default and stacked MRs, copies branch on click & customizable shortcut (b), and auto-marks trailing files Seen at bottom', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });

    // Seed a default-target multi-file MR (9970) and a stacked-target MR (9971 targeting 9970)
    await request.post('/__test/mr', {
        data: {
            id: 9970,
            iid: 970,
            project: { id: 1, path_with_namespace: 'group/app', name: 'App', avatar_url: null, default_branch: 'master' },
            jira_ticket: 'REC-970',
            title: 'REC-970 - Branch display and end-of-diff auto-seen verification',
            description: 'Verifies source -> target branch chip, copy shortcut, and trailing auto-seen.',
            author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
            state: 'opened',
            draft: false,
            stale: false,
            created_at: '2026-11-24T12:00:00+00:00',
            updated_at: '2026-11-24T12:05:00+00:00',
            web_url: 'https://gitlab.example.test/group/app/-/merge_requests/970',
            approvers: [],
            approvals_count: 0,
            unresolved_discussions: 0,
            pipeline: { status: 'success', indicator: 'check', tint: null },
            commit_count: 2,
            commit_diff_urls: [],
            additions: 120,
            deletions: 30,
            commits_behind_target: 0,
            target_branch: 'master',
            source_branch: 'feature/rec-970-copy-branch',
            head_sha: 'c9970head001',
            __largeFileCount: 6,
        },
    });
    await request.post('/__test/mr', {
        data: {
            id: 9971,
            iid: 971,
            project: { id: 1, path_with_namespace: 'group/app', name: 'App', avatar_url: null, default_branch: 'master' },
            jira_ticket: 'REC-971',
            title: 'REC-971 - Stacked child showing source -> feature target + clickable target MR',
            description: 'Stacked child MR',
            author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
            state: 'opened',
            draft: false,
            stale: false,
            created_at: '2026-11-24T12:10:00+00:00',
            updated_at: '2026-11-24T12:15:00+00:00',
            web_url: 'https://gitlab.example.test/group/app/-/merge_requests/971',
            approvers: [],
            approvals_count: 0,
            unresolved_discussions: 0,
            pipeline: { status: 'success', indicator: 'check', tint: null },
            commit_count: 1,
            commit_diff_urls: [],
            additions: 15,
            deletions: 3,
            commits_behind_target: 0,
            target_branch: 'feature/rec-970-copy-branch',
            source_branch: 'feature/rec-971-stacked-child',
            head_sha: 'c9971head002',
        },
    });

    await page.addInitScript(() => {
        window.__copiedTexts = [];
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {
                writeText: async (text) => {
                    window.__copiedTexts.push(text);
                },
            },
        });
    });

    await page.setViewportSize({ width: 1440, height: 820 });
    await page.goto('/');
    await page.waitForSelector('.mr-row[data-mr-id="9970"]');

    // 1. Open default-target MR 9970 -> ALWAYS shows `feature/rec-970-copy-branch → master`!
    await page.locator('.mr-row[data-mr-id="9970"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached', { timeout: 10000 });

    const copyBtn = page.locator('#btn-cr-copy-branch');
    await expect(copyBtn).toBeVisible();
    await expect(copyBtn.locator('.cr-branch-name')).toHaveText('feature/rec-970-copy-branch');
    await expect(copyBtn).toHaveAttribute('title', /Shortcut: b/);
    await expect(page.locator('span#cr-target-branch-name')).toHaveText('master');
    await expect(page.locator('button#cr-target-branch-name')).toHaveCount(0);
    await expect(page.locator('#cr-target-branch-slot')).toHaveCount(0);
    await expect(page.locator('.cr-header .target-mr-pill')).toHaveCount(0);

    // Checkpoint pill sits to the LEFT of source -> target, and `#cr-branch-flow` has zero phantom trailing width after `master`
    const headerFlowGeom = await page.evaluate(() => {
        const cp = document.getElementById('cr-cp-status').getBoundingClientRect();
        const flow = document.getElementById('cr-branch-flow').getBoundingClientRect();
        const target = document.getElementById('cr-target-branch-name').getBoundingClientRect();
        return {
            cpRight: cp.right,
            flowLeft: flow.left,
            flowRight: flow.right,
            targetRight: target.right,
        };
    });
    expect(headerFlowGeom.cpRight).toBeLessThanOrEqual(headerFlowGeom.flowLeft + 2);
    expect(Math.abs(headerFlowGeom.flowRight - headerFlowGeom.targetRight)).toBeLessThanOrEqual(2);

    // Click branch chip -> copies source_branch & flashes `✓ Copied`
    await copyBtn.click();
    await expect(copyBtn).toHaveClass(/is-copied/);
    await expect(copyBtn.locator('.cr-branch-name')).toHaveText('✓ Copied');
    expect(await page.evaluate(() => window.__copiedTexts.at(-1))).toBe('feature/rec-970-copy-branch');

    // Wait for flash reset or press `b` shortcut -> copies source_branch without closing CR Viewer!
    await page.evaluate(() => { window.__copiedTexts = []; });
    await page.keyboard.press('b');
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    expect(await page.evaluate(() => window.__copiedTexts)).toEqual(['feature/rec-970-copy-branch']);

    // Verify `?` help overlay lists `Copy source branch name` with `b`
    await page.keyboard.press('?');
    await expect(page.locator('#vim-help-popover')).toBeVisible();
    await expect(page.locator('#vim-help-popover')).toContainText('Copy source branch name');
    await page.keyboard.press('Escape');
    await expect(page.locator('#vim-help-popover')).toBeHidden();

    // 2. End-of-diff footer exists & scrolling smoothly to the very bottom auto-marks the trailing files as Seen!
    await expect(page.locator('#cr-diff-end-footer')).toContainText('End of diff');
    const lastCard = page.locator('.cr-file-card').last();
    await expect(lastCard).not.toHaveClass(/is-seen/);

    // Scroll down in steps to the very bottom so all trailing files hydrate and auto-mark Seen
    await page.evaluate(async () => {
        const scroller = document.getElementById('cr-diff-scroll');
        const step = Math.max(250, Math.round(scroller.clientHeight * 0.6));
        while (scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 4) {
            scroller.scrollTop = Math.min(scroller.scrollHeight, scroller.scrollTop + step);
            await new Promise((r) => setTimeout(r, 90));
        }
        // Final nudge right to the absolute bottom
        scroller.scrollTop = scroller.scrollHeight;
        await new Promise((r) => setTimeout(r, 150));
    });

    await expect(lastCard).toHaveClass(/is-seen/, { timeout: 5000 });
    const lastPath = await lastCard.getAttribute('data-file-path');
    expect(lastPath).toBeTruthy();

    // Wait for checkpoint persistence, reload page — ?mr=9970 auto-reopens MR 9970 -> last file STILL Seen!
    await page.waitForTimeout(350);
    await page.reload();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible({ timeout: 10000 });
    await expect(page.locator(`.cr-file-card[data-file-path="${lastPath}"]`)).toHaveClass(/is-seen/, { timeout: 5000 });

    // Manually uncheck the last file -> stays unchecked even when nudging scroll at bottom!
    const lastCardReloaded = page.locator(`.cr-file-card[data-file-path="${lastPath}"]`);
    await lastCardReloaded.scrollIntoViewIfNeeded();
    await lastCardReloaded.locator('.seen-checkbox-input').click();
    await expect(lastCardReloaded).not.toHaveClass(/is-seen/);
    await page.evaluate(async () => {
        const scroller = document.getElementById('cr-diff-scroll');
        scroller.scrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight - 40);
        await new Promise((r) => setTimeout(r, 60));
        scroller.scrollTop = scroller.scrollHeight;
        await new Promise((r) => setTimeout(r, 120));
    });
    await expect(lastCardReloaded).not.toHaveClass(/is-seen/);

    await page.locator('#btn-cr-back').click();

    // 3. Rebind `copyBranchName` in Settings -> Keyboard Shortcuts to `y`, persist across reload, and verify `y` works!
    await page.locator('#btn-settings').click();
    await page.locator('#settings-nav [data-stab="shortcuts"]').click();
    const copyRow = page.locator('.shortcut-row[data-shortcut-action="copyBranchName"]');
    await expect(copyRow).toBeVisible();
    await page.locator('[data-record-action="copyBranchName"]').click();
    await page.keyboard.press('y');
    await expect(copyRow.locator('kbd')).toHaveText('y');
    await page.locator('#btn-settings-done').click();

    await page.reload();
    await page.waitForSelector('.mr-row[data-mr-id="9971"]');

    // 4. Open stacked child MR 9971 -> shows `feature/rec-971-stacked-child → <clickable parent MR title>` (NO separate target pill) + rebound `y` shortcut!
    await page.locator('.mr-row[data-mr-id="9971"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#btn-cr-copy-branch .cr-branch-name')).toHaveText('feature/rec-971-stacked-child');
    await expect(page.locator('#btn-cr-copy-branch')).toHaveAttribute('title', /Shortcut: y/);
    await expect(page.locator('button#cr-target-branch-name.is-clickable')).toHaveText('REC-970 - Branch display and end-of-diff auto-seen verification');
    await expect(page.locator('#cr-target-branch-slot')).toHaveCount(0);
    await expect(page.locator('.cr-header .target-mr-pill')).toHaveCount(0);

    await page.evaluate(() => { window.__copiedTexts = []; });
    await page.keyboard.press('b'); // old binding no longer copies
    expect(await page.evaluate(() => window.__copiedTexts)).toEqual([]);
    await page.keyboard.press('y'); // new rebound binding copies!
    expect(await page.evaluate(() => window.__copiedTexts)).toEqual(['feature/rec-971-stacked-child']);

    await page.locator('#btn-cr-back').click();

    // Reset shortcuts back to defaults cleanly
    await page.locator('#btn-settings').click();
    await page.locator('#settings-nav [data-stab="shortcuts"]').click();
    await page.locator('#btn-shortcuts-reset').click();
    await expect(page.locator('.shortcut-row[data-shortcut-action="copyBranchName"] kbd')).toHaveText('b');
    await page.locator('#btn-settings-done').click();

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('Approve / Request changes modal supports per-note Resolve/Unresolve, Resolve all, per-note Delete, and Delete all synced live with CR Viewer diff', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await page.waitForSelector('.mr-row[data-mr-id="201"]');

    // Configure & verify personal PAT (verifies as John Roe @jroe id=2, matching pre-seeded note 20101)
    await page.locator('#btn-settings').click();
    await page.locator('#set-personal-pat').fill('glpat-jroe-write-ok');
    await page.getByRole('button', { name: 'Verify PAT' }).click();
    await expect(page.locator('#test-pat-out')).toContainText('Verified as John Roe');
    await page.locator('#btn-settings-done').click();

    // Open MR 201 (starts with 1 existing unresolved discussion authored by John Roe)
    await page.locator('.mr-row[data-mr-id="201"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached', { timeout: 10000 });
    await expect(page.locator('.inline-disc')).toHaveCount(1);

    // Add two more inline discussions so we have 3 total unresolved discussions by John Roe
    const commentTriggers = page.locator('.cr-file-card[data-file-path="src/Service/ReviewHandler.php"] .diff-line.diff-add .diff-comment-trigger');
    await commentTriggers.nth(0).click();
    await page.locator('.inline-composer textarea').fill('Modal action note alpha');
    await page.locator('.inline-composer textarea').press('Control+Enter');
    await expect(page.locator('.inline-note-body', { hasText: 'Modal action note alpha' })).toBeVisible();

    await commentTriggers.nth(1).click();
    await page.locator('.inline-composer textarea').fill('Modal action note beta');
    await page.locator('.inline-composer textarea').press('Control+Enter');
    await expect(page.locator('.inline-note-body', { hasText: 'Modal action note beta' })).toBeVisible();
    await expect(page.locator('.inline-disc')).toHaveCount(3);

    // Open Request changes modal -> shows all 3 discussions + Resolve all + Delete all
    await page.locator('#btn-cr-request-changes').click();
    await expect(page.locator('#toggl-modal')).toBeVisible();
    const myDisc = page.locator('#toggl-my-discussions');
    await expect(myDisc.locator('.review-my-disc-head')).toHaveText('Your discussions on this MR (3)');
    await expect(myDisc.locator('.review-my-disc-item')).toHaveCount(3);
    await expect(myDisc.locator('#btn-review-resolve-all')).toBeVisible();
    await expect(myDisc.locator('#btn-review-delete-all')).toBeVisible();

    // 1. Per-item Resolve & Unresolve -> updates modal pill + button, auto-collapses on Resolve, expands on Unresolve, AND syncs underlying CR Viewer diff live!
    const alphaRow = myDisc.locator('.review-my-disc-item', { hasText: 'Modal action note alpha' });
    await expect(alphaRow.locator('.disc-status-pill')).toHaveText('Unresolved');
    await alphaRow.locator('.review-disc-resolve-btn').click();
    await expect(alphaRow.locator('.disc-status-pill')).toHaveText('Resolved');
    await expect(alphaRow.locator('.review-disc-resolve-btn')).toHaveText('Unresolve');
    await expect(alphaRow).toHaveClass(/is-collapsed/);
    // Underlying CR Viewer thread synced to Resolved & collapsed live
    await expect(page.locator('.inline-disc', { hasText: 'Modal action note alpha' }).locator('.disc-status-pill')).toHaveText('Resolved');
    await expect(page.locator('.inline-disc', { hasText: 'Modal action note alpha' })).toHaveClass(/is-collapsed/);

    // Unresolve it back -> returns to Unresolved & expanded in both modal and diff
    await alphaRow.locator('.review-disc-resolve-btn').click();
    await expect(alphaRow.locator('.disc-status-pill')).toHaveText('Unresolved');
    await expect(alphaRow.locator('.review-disc-resolve-btn')).toHaveText('Resolve');
    await expect(alphaRow).not.toHaveClass(/is-collapsed/);
    await expect(page.locator('.inline-disc', { hasText: 'Modal action note alpha' }).locator('.disc-status-pill')).toHaveText('Unresolved');
    await expect(page.locator('.inline-disc', { hasText: 'Modal action note alpha' })).not.toHaveClass(/is-collapsed/);

    // 2. Resolve all -> resolves & collapses all 3 discussions, hides Resolve all button, and syncs underlying diff!
    await myDisc.locator('#btn-review-resolve-all').click();
    await expect(myDisc.locator('#btn-review-resolve-all')).toHaveCount(0);
    await expect(myDisc.locator('.review-my-disc-item .disc-status-pill.is-resolved')).toHaveCount(3);
    await expect(myDisc.locator('.review-my-disc-item.is-collapsed')).toHaveCount(3);
    await expect(page.locator('.inline-disc .disc-status-pill.is-resolved')).toHaveCount(3);
    await expect(page.locator('.inline-disc.is-collapsed')).toHaveCount(3);

    // 3. Expand collapsed alphaRow to access per-note Delete -> Cancel keeps note intact; Confirm deletes from modal AND diff!
    await alphaRow.locator('.review-my-disc-toggle').click();
    await expect(alphaRow).not.toHaveClass(/is-collapsed/);
    await alphaRow.locator('.review-disc-delete-btn').click();
    await expect(alphaRow.locator('.review-disc-delete-confirm')).toBeVisible();
    await alphaRow.locator('.review-disc-delete-cancel-btn').click();
    await expect(alphaRow.locator('.review-disc-delete-confirm')).toHaveCount(0);
    await expect(myDisc.locator('.review-my-disc-item')).toHaveCount(3);

    await alphaRow.locator('.review-disc-delete-btn').click();
    await alphaRow.locator('.review-disc-delete-confirm-btn').click();
    await expect(myDisc.locator('.review-my-disc-head')).toHaveText('Your discussions on this MR (2)');
    await expect(myDisc.locator('.review-my-disc-item')).toHaveCount(2);
    await expect(page.locator('.inline-note-body', { hasText: 'Modal action note alpha' })).toHaveCount(0);
    await expect(page.locator('.inline-disc')).toHaveCount(2);

    // 4. Delete all with inline Cancel -> keeps remaining 2; Confirm -> deletes all remaining from modal & diff!
    await myDisc.locator('#btn-review-delete-all').click();
    await expect(myDisc.locator('.review-disc-delete-all-confirm')).toContainText('Delete all 2 notes?');
    await myDisc.locator('#btn-review-delete-all-cancel').click();
    await expect(myDisc.locator('.review-disc-delete-all-confirm')).toHaveCount(0);
    await expect(myDisc.locator('.review-my-disc-item')).toHaveCount(2);

    await myDisc.locator('#btn-review-delete-all').click();
    await myDisc.locator('#btn-review-delete-all-confirm').click();
    await expect(myDisc.locator('.review-my-disc-head')).toHaveText('Your discussions on this MR (0)');
    await expect(myDisc.locator('.review-my-disc-item')).toHaveCount(0);
    await expect(myDisc.locator('#btn-review-delete-all')).toHaveCount(0);
    await expect(myDisc.locator('#btn-review-resolve-all')).toHaveCount(0);
    await expect(myDisc).toContainText('You haven\'t left any discussions on this MR yet.');
    await expect(page.locator('.inline-disc')).toHaveCount(0);
    // 0-discussion box stays compact instead of artificially tall!
    const emptyDiscBox = await myDisc.boundingBox();
    expect(emptyDiscBox.height).toBeLessThanOrEqual(120);

    await page.locator('#btn-toggl-close').click();
    await page.locator('#btn-cr-back').click();

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('Returned MR displays thread replies everywhere and never drops outdated or general discussions (3-tier placement + modal replies)', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await page.waitForSelector('.mr-row[data-mr-id="207"]');

    await page.locator('#btn-settings').click();
    await page.locator('#set-personal-pat').fill('glpat-jroe-write-ok');
    await page.getByRole('button', { name: 'Verify PAT' }).click();
    await expect(page.locator('#test-pat-out')).toContainText('Verified as John Roe');
    await page.locator('#btn-settings-done').click();

    // Open returned MR 207
    await page.locator('.mr-row[data-mr-id="207"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached', { timeout: 10000 });

    // Tier 1: Inline discussion with OLD head_sha renders on line 21 WITH both root note & author reply,
    // Markdown inline <code> + Darcula-highlighted <pre><code>, real <img> avatar for John Roe, and initials fallback for Jane Doe!
    const inlineDisc = page.locator('.inline-disc[data-discussion-id="disc_207_1"]');
    await expect(inlineDisc).toBeVisible();
    await expect(inlineDisc).toContainText('Should max retries be configurable via RuntimeConfig');
    await expect(inlineDisc).toContainText('Good catch — extracted to RuntimeConfig::maxRetries()');
    await expect(inlineDisc.locator('.inline-note').nth(0).locator('.inline-note-body code').first()).toHaveText('RuntimeConfig');
    await expect(inlineDisc.locator('.inline-note').nth(1).locator('.inline-note-body pre.cr-md-code code .tok-variable')).toContainText('$limit');
    await expect(inlineDisc.locator('.inline-note').nth(0).locator('img.cr-note-avatar')).toHaveCount(1);
    await expect(inlineDisc.locator('.inline-note').nth(1).locator('.avatar-mini')).toHaveText('JD');

    // Tier 2: Outdated discussion on ReviewHandler.php line 999 renders in file-level fallback block WITH reply!
    const fileOutdated = page.locator('.cr-file-outdated-discs');
    await expect(fileOutdated).toBeVisible();
    await expect(fileOutdated).toContainText('Old line 999 guard looked unreachable');
    await expect(fileOutdated).toContainText('Removed that dead branch during the rework.');
    await expect(fileOutdated.locator('.disc-outdated-pill')).toContainText('Outdated · line 999');

    // Tier 3: General MR discussion & removed-file discussion render in MR Discussions panel WITH replies!
    // Already-resolved removed-file thread starts collapsed by default and expands on click to reveal its reply!
    const mrDiscPanel = page.locator('#cr-mr-discussions');
    await expect(mrDiscPanel).toBeVisible();
    await expect(mrDiscPanel).toContainText('MR Discussions (2)');
    await expect(mrDiscPanel).toContainText('General MR question: did we verify migration rollback on staging?');
    await expect(mrDiscPanel).toContainText('Yes, ran migrate down + up cleanly on staging.');
    await expect(mrDiscPanel).toContainText('src/Service/DeletedAfterRework.php:14');
    const resolvedRemovedThread = mrDiscPanel.locator('.inline-disc[data-discussion-id="disc_207_removed_file"]');
    await expect(resolvedRemovedThread).toHaveClass(/is-resolved/);
    await expect(resolvedRemovedThread).toHaveClass(/is-collapsed/);
    await expect(resolvedRemovedThread.locator('.inline-disc-collapsed-preview')).toContainText('Please drop this temporary adapter file');
    await expect(resolvedRemovedThread.locator('.inline-disc-notes')).toHaveCount(0);
    await resolvedRemovedThread.locator('.inline-disc-head').click();
    await expect(resolvedRemovedThread).not.toHaveClass(/is-collapsed/);
    await expect(resolvedRemovedThread).toContainText('Confirmed deleted in the latest push!');

    // Review modal shows all 4 threads involving John Roe WITH all chronological replies & Delete only on own notes!
    await page.locator('#btn-cr-request-changes').click();
    await expect(page.locator('#toggl-modal')).toBeVisible();
    const myDisc = page.locator('#toggl-my-discussions');
    await expect(myDisc.locator('.review-my-disc-head')).toHaveText('Your discussions on this MR (4)');
    await expect(myDisc).toContainText('Good catch — extracted to RuntimeConfig::maxRetries()');
    await expect(myDisc).toContainText('Removed that dead branch during the rework.');
    await expect(myDisc).toContainText('Yes, ran migrate down + up cleanly on staging.');
    // Resolved thread starts collapsed in modal too; click to expand & reveal reply
    const modalResolvedThread = myDisc.locator('.review-my-disc-item[data-discussion-id="disc_207_removed_file"]');
    await expect(modalResolvedThread).toHaveClass(/is-collapsed/);
    await modalResolvedThread.locator('.review-my-disc-toggle').click();
    await expect(modalResolvedThread).not.toHaveClass(/is-collapsed/);
    await expect(modalResolvedThread).toContainText('Confirmed deleted in the latest push!');

    // Own note gets Delete button, real avatar img, and rendered Markdown <code>; author reply renders highlighted fenced PHP block!
    const thread1 = myDisc.locator('.review-my-disc-item[data-discussion-id="disc_207_1"]');
    await expect(thread1.locator('.review-my-disc-note')).toHaveCount(2);
    await expect(thread1.locator('.review-my-disc-note').nth(0).locator('.review-my-disc-body code').first()).toHaveText('RuntimeConfig');
    await expect(thread1.locator('.review-my-disc-note').nth(1).locator('.review-my-disc-body pre.cr-md-code code .tok-variable')).toContainText('$limit');
    await expect(thread1.locator('.review-my-disc-note').nth(0).locator('img.cr-note-avatar')).toHaveCount(1);
    await expect(thread1.locator('.review-my-disc-note').nth(1).locator('.avatar-mini')).toHaveText('JD');
    await expect(thread1.locator('.review-disc-delete-btn')).toHaveCount(1);

    await page.locator('#btn-toggl-close').click();
    await page.locator('#btn-cr-back').click();

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('Decluttered CR Viewer header removes mode/layout switches, places Settings cog on right, and applies viewer settings live', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    await page.setViewportSize({ width: 1440, height: 860 });
    await page.goto('/');
    await page.waitForSelector('.mr-row[data-mr-id="201"]');
    await page.locator('.mr-row[data-mr-id="201"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached', { timeout: 10000 });

    // Mode & Layout switches are removed from the CR Viewer header
    await expect(page.locator('#cr-diff-mode-switch')).toHaveCount(0);
    await expect(page.locator('#cr-diff-layout-switch')).toHaveCount(0);

    // Settings cog sits on the far right of CR Viewer header
    const settingsBtn = page.locator('#btn-cr-settings');
    await expect(settingsBtn).toBeVisible();
    const approveBox = await page.locator('#btn-cr-approve').boundingBox();
    const settingsBox = await settingsBtn.boundingBox();
    expect(settingsBox.x).toBeGreaterThan(approveBox.x);

    // Clicking CR Viewer Settings cog opens the exact homepage Settings modal without closing CR Viewer
    await settingsBtn.click();
    await expect(page.locator('#settings-modal')).toBeVisible();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#settings-nav .settings-tab')).toHaveCount(7);

    // Switch layout to Side-by-side and mode to Squashed live from Settings
    await page.locator('#settings-nav [data-stab="viewer"]').click();
    await page.locator('#set-diff-layout [data-dl="split"]').click();
    await expect(page.locator('.diff-split-row').first()).toBeVisible();

    await page.locator('#set-diff-mode [data-dm="squashed"]').click();
    await expect(page.locator('.cr-commit-boundary.is-squashed')).toHaveCount(1);

    // Restore Commit-by-commit + Unified live from Settings & close
    await page.locator('#set-diff-mode [data-dm="commits"]').click();
    await expect(page.locator('.cr-commit-boundary')).toHaveCount(2);
    await page.locator('#set-diff-layout [data-dl="unified"]').click();
    await expect(page.locator('.diff-line').first()).toBeVisible();
    await page.locator('#btn-settings-done').click();

    // Keyboard shortcuts 's' and 'c' continue working cleanly too
    await page.keyboard.press('s');
    await expect(page.locator('.diff-split-row').first()).toBeVisible();
    await page.keyboard.press('s');
    await expect(page.locator('.diff-line').first()).toBeVisible();

    await page.locator('#btn-cr-back').click();
    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('Clicking outside on modal backdrop closes Settings, Approve/Request changes, Request a column, and Shortcuts overlays without closing on inside clicks or drag-out', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    await page.setViewportSize({ width: 1440, height: 860 });
    await page.goto('/');
    await page.waitForSelector('.mr-row[data-mr-id="201"]');

    // 1. Settings modal: inside click & drag-from-inside-to-backdrop keep it open; direct backdrop click closes it
    await page.locator('#btn-settings').click();
    const settingsModal = page.locator('#settings-modal');
    await expect(settingsModal).toBeVisible();
    await page.locator('#settings-modal .modal-title').click();
    await expect(settingsModal).toBeVisible();

    // Simulate selecting text inside modal input and releasing outside on backdrop -> must NOT close!
    const patInputBox = await page.locator('#set-personal-pat').boundingBox();
    await page.mouse.move(patInputBox.x + 12, patInputBox.y + patInputBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(10, 10);
    await page.mouse.up();
    await expect(settingsModal).toBeVisible();

    // Direct backdrop click closes Settings modal
    await page.mouse.click(10, 10);
    await expect(settingsModal).toBeHidden();

    // 2. Request a column modal
    await page.locator('#btn-columns-picker').click();
    await page.locator('.col-request-trigger').click();
    const colReqModal = page.locator('#col-request-modal');
    await expect(colReqModal).toBeVisible();
    await page.locator('#col-req-name').click();
    await expect(colReqModal).toBeVisible();
    await page.mouse.click(10, 10);
    await expect(colReqModal).toBeHidden();

    // 3. CR Viewer: Approve / Request changes modal & '?' Shortcuts help popover
    await page.locator('.mr-row[data-mr-id="201"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached', { timeout: 10000 });

    await page.locator('#btn-cr-approve').click();
    const togglModal = page.locator('#toggl-modal');
    await expect(togglModal).toBeVisible();
    await page.locator('#toggl-desc-input').click();
    await expect(togglModal).toBeVisible();
    // Drag from description input to backdrop -> stays open
    const descBox = await page.locator('#toggl-desc-input').boundingBox();
    await page.mouse.move(descBox.x + 10, descBox.y + descBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(10, 10);
    await page.mouse.up();
    await expect(togglModal).toBeVisible();
    // Direct backdrop click closes Toggl/Review modal
    await page.mouse.click(10, 10);
    await expect(togglModal).toBeHidden();

    // '?' Shortcuts help popover: click inside keeps open; click outside closes
    await page.keyboard.press('?');
    const vimPop = page.locator('#vim-help-popover');
    await expect(vimPop).toBeVisible();
    await vimPop.locator('.vim-help-head strong').click();
    await expect(vimPop).toBeVisible();
    await page.mouse.click(40, 200);
    await expect(vimPop).toBeHidden();

    await page.locator('#btn-cr-back').click();
    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('CR Viewer header checkpoint seen counter preserves exact X/N seen count after leaving halfway and returning (same session and after full page reload)', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    await request.post('/__test/mr', {
        data: {
            id: 9801,
            iid: 981,
            project: { id: 1, path_with_namespace: 'group/app', name: 'App', avatar_url: null },
            jira_ticket: 'REC-981',
            title: 'REC-981 - Checkpoint seen counter persistence MR',
            description: 'Verifies checkpoint seen counter stays accurate on leave & return.',
            author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
            state: 'opened',
            draft: false,
            stale: false,
            created_at: '2026-11-24T15:00:00+00:00',
            updated_at: '2026-11-24T15:10:00+00:00',
            web_url: 'https://gitlab.example.test/group/app/-/merge_requests/981',
            approvers: [],
            approvals_count: 0,
            unresolved_discussions: 0,
            pipeline: { status: 'success', indicator: 'check', tint: null },
            commit_count: 2,
            commit_diff_urls: [],
            additions: 168,
            deletions: 48,
            commits_behind_target: 0,
            target_branch: 'master',
            source_branch: 'feat/checkpoint-seen-counter',
            head_sha: 'c9801big200',
            __largeFileCount: 12,
        },
    });
    await page.setViewportSize({ width: 1440, height: 820 });
    await page.goto('/');
    await page.waitForSelector('.mr-row[data-mr-id="9801"]');

    // Configure personal PAT so server checkpoints are active
    await page.locator('#btn-settings').click();
    await page.locator('#set-personal-pat').fill('glpat-jroe-write-ok');
    await page.getByRole('button', { name: 'Verify PAT' }).click();
    await expect(page.locator('#test-pat-out')).toContainText('Verified as John Roe');
    await page.locator('#btn-settings-done').click();

    // Open large virtualized multi-file MR 9801
    await page.locator('.mr-row[data-mr-id="9801"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached', { timeout: 10000 });

    // Scroll halfway down step-by-step so multiple earlier files are hydrated & auto-marked Seen
    const scroller = page.locator('#cr-diff-scroll');
    for (let step = 1; step <= 6; step++) {
        await scroller.evaluate((el, s) => {
            el.scrollTop = s * 420;
        }, step);
        await page.waitForTimeout(140);
    }
    // Wait for debounced checkpoint save to finish
    await page.waitForTimeout(450);

    const cpTextBeforeLeave = await page.locator('#cr-cp-status').textContent();
    const matchBefore = cpTextBeforeLeave && cpTextBeforeLeave.match(/(\d+)\/(\d+)\s+seen/);
    expect(matchBefore).not.toBeNull();
    const seenBefore = Number(matchBefore[1]);
    const totalBefore = Number(matchBefore[2]);
    expect(seenBefore).toBeGreaterThanOrEqual(3);
    expect(totalBefore).toBeGreaterThan(seenBefore);

    // 1. Same-session Leave -> Return immediately: header must show exact X/N seen (NEVER 0/N!)
    await page.locator('#btn-cr-back').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeHidden();

    await page.locator('.mr-row[data-mr-id="9801"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached', { timeout: 10000 });
    await expect(page.locator('#cr-cp-status')).toContainText(`${seenBefore}/${totalBefore} seen`);
    const scrollAfterReturn = await scroller.evaluate((el) => el.scrollTop);
    expect(scrollAfterReturn).toBeGreaterThan(600);

    // Scrolling back to top verifies earlier virtualized files retained their Seen checkmark!
    await scroller.evaluate((el) => { el.scrollTop = 0; });
    await page.waitForTimeout(180);
    await expect(page.locator('.cr-file-card').first()).toHaveClass(/is-seen/);
    await expect(page.locator('#cr-cp-status')).toContainText(`${seenBefore}/${totalBefore} seen`);

    // Scroll back halfway before reload
    await scroller.evaluate((el) => { el.scrollTop = 2400; });
    await page.waitForTimeout(450);

    // 2. Leave to board, full page reload -> Reopen MR 9801: header still shows exact seen count (>= seenBefore, never 0!)
    await page.locator('#btn-cr-back').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeHidden();
    await page.reload();
    await page.waitForSelector('.mr-row[data-mr-id="9801"]');
    await page.locator('.mr-row[data-mr-id="9801"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached', { timeout: 10000 });
    await expect(page.locator('#cr-cp-status')).toContainText(`${seenBefore}/${totalBefore} seen`);
    const scrollAfterReload = await scroller.evaluate((el) => el.scrollTop);
    expect(scrollAfterReload).toBeGreaterThan(600);

    await page.locator('#btn-cr-back').click();
    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('Resolved discussion threads start collapsed, collapse automatically on Resolve, expand on Unresolve, and toggle cleanly on click', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    await page.setViewportSize({ width: 1440, height: 860 });
    await page.goto('/');
    await page.waitForSelector('.mr-row[data-mr-id="207"]');

    await page.locator('#btn-settings').click();
    await page.locator('#set-personal-pat').fill('glpat-jroe-write-ok');
    await page.getByRole('button', { name: 'Verify PAT' }).click();
    await expect(page.locator('#test-pat-out')).toContainText('Verified as John Roe');
    await page.locator('#btn-settings-done').click();

    await page.locator('.mr-row[data-mr-id="207"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached', { timeout: 10000 });

    // 1. Already-resolved thread starts collapsed with 1-line summary preview; clicking expands without changing resolved state
    const resolvedThread = page.locator('.inline-disc[data-discussion-id="disc_207_removed_file"]');
    await expect(resolvedThread).toHaveClass(/is-resolved/);
    await expect(resolvedThread).toHaveClass(/is-collapsed/);
    await expect(resolvedThread.locator('.inline-disc-collapsed-preview')).toBeVisible();
    await expect(resolvedThread.locator('.inline-disc-notes')).toHaveCount(0);

    await resolvedThread.locator('.inline-disc-head').click();
    await expect(resolvedThread).not.toHaveClass(/is-collapsed/);
    await expect(resolvedThread).toHaveClass(/is-resolved/);
    await expect(resolvedThread.locator('.inline-disc-notes')).toBeVisible();
    await expect(resolvedThread).toContainText('Confirmed deleted in the latest push!');

    // 2. Open inline thread starts expanded -> clicking Resolve immediately collapses it -> clicking Unresolve expands it back!
    const openThread = page.locator('.inline-disc[data-discussion-id="disc_207_1"]');
    await expect(openThread).not.toHaveClass(/is-collapsed/);
    await expect(openThread.locator('.inline-disc-notes')).toBeVisible();

    await openThread.locator('.disc-resolve-btn').click();
    await expect(openThread).toHaveClass(/is-resolved/);
    await expect(openThread).toHaveClass(/is-collapsed/);
    await expect(openThread.locator('.inline-disc-notes')).toHaveCount(0);
    await expect(openThread.locator('.inline-disc-collapsed-preview')).toContainText('Should max retries be configurable via RuntimeConfig');
    expect(await openThread.locator('.inline-disc-collapsed-preview').textContent()).not.toContain('`');
    await expect(openThread.locator('.inline-disc-collapsed-preview img.cr-note-avatar')).toHaveCount(1);

    await openThread.locator('.disc-resolve-btn').click();
    await expect(openThread).not.toHaveClass(/is-resolved/);
    await expect(openThread).not.toHaveClass(/is-collapsed/);
    await expect(openThread.locator('.inline-disc-notes')).toBeVisible();

    await page.locator('#btn-cr-back').click();
    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('Open CR Viewer updates CI pill live via Mercure SSE and active-pipeline polling, auto-clears coverage warning, and paints Cobertura bars without resetting scroll or Toggl timer', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });

    // Seed MR 9980 (Mercure SSE live update path) and MR 9981 (active-pipeline polling path)
    await request.post('/__test/mr', {
        data: {
            id: 9980,
            iid: 980,
            project: { id: 1, path_with_namespace: 'group/app', name: 'App', avatar_url: null, default_branch: 'master' },
            jira_ticket: 'REC-980',
            title: 'REC-980 - Live CI pill & coverage auto-resolve via SSE',
            description: 'Verifies live CI pill updates and Cobertura coverage resolution when pipeline finishes.',
            author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
            state: 'opened',
            draft: false,
            stale: false,
            created_at: '2026-12-28T10:00:00+00:00',
            updated_at: '2026-12-29T10:00:00+00:00',
            web_url: 'https://gitlab.example.test/group/app/-/merge_requests/980',
            approvers: [],
            approvals_count: 0,
            unresolved_discussions: 0,
            pipeline: { status: 'running', indicator: 'running', tint: null, url: 'https://gitlab.example.test/group/app/-/pipelines/99801' },
            pipeline_url: 'https://gitlab.example.test/group/app/-/pipelines/99801',
            commit_count: 2,
            commit_diff_urls: [],
            additions: 24,
            deletions: 4,
            commits_behind_target: 0,
            target_branch: 'master',
            source_branch: 'feat/live-ci-sse',
            head_sha: 'c9980a001',
        },
    });
    await request.post('/__test/mr', {
        data: {
            id: 9981,
            iid: 981,
            project: { id: 1, path_with_namespace: 'group/app', name: 'App', avatar_url: null, default_branch: 'master' },
            jira_ticket: 'REC-981',
            title: 'REC-981 - Live CI pill & coverage auto-resolve via active polling',
            description: 'Verifies active pipeline polling resolves CI status and Cobertura coverage.',
            author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
            state: 'opened',
            draft: false,
            stale: false,
            created_at: '2026-12-28T11:00:00+00:00',
            updated_at: '2026-12-29T11:00:00+00:00',
            web_url: 'https://gitlab.example.test/group/app/-/merge_requests/981',
            approvers: [],
            approvals_count: 0,
            unresolved_discussions: 0,
            pipeline: { status: 'running', indicator: 'running', tint: null, url: 'https://gitlab.example.test/group/app/-/pipelines/99811' },
            pipeline_url: 'https://gitlab.example.test/group/app/-/pipelines/99811',
            commit_count: 2,
            commit_diff_urls: [],
            additions: 18,
            deletions: 3,
            commits_behind_target: 0,
            target_branch: 'master',
            source_branch: 'feat/live-ci-poll',
            head_sha: 'c9981a001',
        },
    });

    await request.post('/__test/state', {
        data: {
            coverageOverride: {
                mrId: 9980,
                payload: {
                    available: false,
                    commit_sha: 'c9980a001',
                    pipeline_id: 99801,
                    pipeline_url: 'https://gitlab.example.test/group/app/-/pipelines/99801',
                    reason: 'Latest pipeline (#99801) is still running — coverage will be available once it finishes.',
                    files: {},
                    cached: false,
                    vpn_down: false,
                },
            },
        },
    });
    await request.post('/__test/state', {
        data: {
            coverageOverride: {
                mrId: 9981,
                payload: {
                    available: false,
                    commit_sha: 'c9981a001',
                    pipeline_id: 99811,
                    pipeline_url: 'https://gitlab.example.test/group/app/-/pipelines/99811',
                    reason: 'Latest pipeline (#99811) is still running — coverage will be available once it finishes.',
                    files: {},
                    cached: false,
                    vpn_down: false,
                },
            },
        },
    });

    await page.setViewportSize({ width: 1440, height: 760 });
    await page.goto('/?user=2');
    await page.waitForSelector('.mr-row[data-mr-id="9980"]');
    await page.waitForTimeout(250); // let EventSource connect

    // --- Part A: Mercure SSE live CI transition + coverage auto-resolve ---
    await page.locator('.mr-row[data-mr-id="9980"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached', { timeout: 10000 });

    // Initial state: CI running pill + coverage unavailable banner + zero coverage gutters
    const ciLink = page.locator('#cr-ci-slot a.pill-ci-link');
    await expect(ciLink).toContainText('CI: running');
    await expect(ciLink).toHaveAttribute('href', 'https://gitlab.example.test/group/app/-/pipelines/99801');
    await expect(page.locator('#cr-coverage-warning')).toBeVisible();
    await expect(page.locator('.cov-covered, .cov-uncovered')).toHaveCount(0);

    // Scroll partway down & let Toggl timer tick so we verify neither resets on live CI/coverage update
    const scroller = page.locator('#cr-diff-scroll');
    const savedScroll = await scroller.evaluate((el) => {
        el.scrollTop = 180;
        return el.scrollTop;
    });
    expect(savedScroll).toBeGreaterThanOrEqual(120);
    await page.waitForTimeout(1200);
    const timerBefore = await page.locator('#cr-toggl-clock').textContent();

    // Flip MR 9980 pipeline to success + Cobertura coverage available, then send Mercure `changed` event
    await request.post('/__test/state', {
        data: {
            mrPipelinePatch: {
                mrId: 9980,
                pipeline: {
                    status: 'success',
                    indicator: 'check',
                    tint: null,
                    url: 'https://gitlab.example.test/group/app/-/pipelines/99802',
                },
                pipeline_url: 'https://gitlab.example.test/group/app/-/pipelines/99802',
            },
            coverageOverride: {
                mrId: 9980,
                payload: {
                    available: true,
                    commit_sha: 'c9980a001',
                    pipeline_id: 99802,
                    pipeline_url: 'https://gitlab.example.test/group/app/-/pipelines/99802',
                    reason: null,
                    files: {
                        'src/Service/ReviewHandler.php': {
                            lines: { 20: 4, 21: 4, 22: 0, 24: 4 },
                            covered: 3,
                            uncovered: 1,
                        },
                        'src/Service/TimeoutGuard.php': {
                            lines: { 3: 6 },
                            covered: 1,
                            uncovered: 0,
                        },
                    },
                    cached: false,
                    vpn_down: false,
                },
            },
        },
    });
    await request.post('/__test/sse', { data: { type: 'changed', mr_id: 9980 } });

    // Header CI pill updates in-place, warning banner disappears, Cobertura bars appear live!
    await expect(page.locator('#cr-ci-slot a.pill-ci-link')).toContainText('CI: pass', { timeout: 5000 });
    await expect(page.locator('#cr-ci-slot a.pill-ci-link')).toHaveAttribute(
        'href',
        'https://gitlab.example.test/group/app/-/pipelines/99802',
    );
    await expect(page.locator('#cr-coverage-warning')).toHaveCount(0, { timeout: 5000 });
    await expect(page.locator('.cov-covered').first()).toBeVisible({ timeout: 5000 });
    await expect(page.locator('.cov-uncovered').first()).toBeVisible({ timeout: 5000 });

    const scrollAfter = await scroller.evaluate((el) => el.scrollTop);
    expect(Math.abs(scrollAfter - savedScroll)).toBeLessThanOrEqual(15);
    const timerAfter = await page.locator('#cr-toggl-clock').textContent();
    expect(timerAfter >= timerBefore).toBe(true);

    await page.locator('#btn-cr-back').click();

    // --- Part B: Active-pipeline polling path (NO SSE event needed!) ---
    await page.evaluate(() => { window.__crPipelinePollMs = 180; });
    await page.locator('.mr-row[data-mr-id="9981"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#cr-ci-slot a.pill-ci-link')).toContainText('CI: running');
    await expect(page.locator('#cr-coverage-warning')).toBeVisible();

    // Update backend pipeline-status & coverage WITHOUT firing any Mercure SSE event
    await request.post('/__test/state', {
        data: {
            pipelineStatusOverride: {
                mrId: 9981,
                payload: {
                    pipeline_id: 99812,
                    pipeline: {
                        status: 'warning',
                        indicator: 'warn',
                        tint: null,
                        url: 'https://gitlab.example.test/group/app/-/pipelines/99812',
                    },
                    pipeline_url: 'https://gitlab.example.test/group/app/-/pipelines/99812',
                },
            },
            coverageOverride: {
                mrId: 9981,
                payload: {
                    available: true,
                    commit_sha: 'c9981a001',
                    pipeline_id: 99812,
                    pipeline_url: 'https://gitlab.example.test/group/app/-/pipelines/99812',
                    reason: null,
                    files: {
                        'src/Service/ReviewHandler.php': {
                            lines: { 20: 5, 21: 5, 22: 0 },
                            covered: 2,
                            uncovered: 1,
                        },
                    },
                    cached: false,
                    vpn_down: false,
                },
            },
        },
    });

    await expect(page.locator('#cr-ci-slot a.pill-ci-link')).toContainText('CI: warn', { timeout: 5000 });
    await expect(page.locator('#cr-ci-slot a.pill-ci-link')).toHaveAttribute(
        'href',
        'https://gitlab.example.test/group/app/-/pipelines/99812',
    );
    await expect(page.locator('#cr-coverage-warning')).toHaveCount(0, { timeout: 5000 });
    await expect(page.locator('.cov-covered').first()).toBeVisible({ timeout: 5000 });

    await page.evaluate(() => { delete window.__crPipelinePollMs; });
    await page.locator('#btn-cr-back').click();
    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('Jira links normalize to /browse/<KEY> across Table, Kanban, and CR Viewer header next to GitLab link', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', {
        data: {
            resetPhase3: true,
            resetPhase4: true,
            settings: { jira_url: 'https://example.atlassian.net' },
        },
    });

    await page.setViewportSize({ width: 1440, height: 820 });
    await page.goto('/?user=2');
    await page.waitForSelector('.mr-row[data-mr-id="211"]');

    // 1. Table Jira column link points to /browse/REC-311 (even though jira_url omitted /browse)
    const tableJiraLink = page.locator('.mr-row[data-mr-id="211"] .col-jira a');
    await expect(tableJiraLink).toHaveText('REC-311');
    await expect(tableJiraLink).toHaveAttribute('href', 'https://example.atlassian.net/browse/REC-311');
    await expect(tableJiraLink).toHaveAttribute('target', '_blank');

    // 2. Kanban card Jira link points to /browse/REC-311
    await page.locator('#view-switch [data-view="kanban"]').click();
    const kanbanJiraLink = page.locator('.k-card[data-mr-id="211"] .k-jira-link');
    await expect(kanbanJiraLink).toHaveText('REC-311');
    await expect(kanbanJiraLink).toHaveAttribute('href', 'https://example.atlassian.net/browse/REC-311');

    // 3. CR Viewer header renders Jira link right next to GitLab link with /browse/REC-311
    await page.locator('.k-card[data-mr-id="211"] .k-card-title-link').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    const crGitlabLink = page.locator('.cr-title-line .cr-gitlab-link');
    const crJiraLink = page.locator('#btn-cr-jira-link');
    await expect(crGitlabLink).toBeVisible();
    await expect(crJiraLink).toBeVisible();
    await expect(crJiraLink).toHaveText('Jira ↗');
    await expect(crJiraLink).toHaveAttribute('href', 'https://example.atlassian.net/browse/REC-311');
    await expect(crJiraLink).toHaveAttribute('target', '_blank');

    const [glBox, jiraBox] = await Promise.all([crGitlabLink.boundingBox(), crJiraLink.boundingBox()]);
    expect(glBox).not.toBeNull();
    expect(jiraBox).not.toBeNull();
    expect(jiraBox.x).toBeGreaterThanOrEqual(glBox.x + glBox.width - 1);
    expect(Math.abs(jiraBox.y - glBox.y)).toBeLessThanOrEqual(6);

    await page.locator('#btn-cr-back').click();
    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('Approve and Request changes optimistically close CR Viewer immediately on submit, reconcile on success, and reopen with preserved form and partial-failure guard on error', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => {
        if (m.type() === 'error' && !m.text().includes('Failed to load resource: the server responded with a status of')) {
            errors.push(m.text());
        }
    });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    await page.setViewportSize({ width: 1440, height: 840 });
    await page.goto('/?user=2');
    await page.waitForSelector('.mr-row[data-mr-id="207"]');

    // Configure Personal GitLab PAT and Toggl token + metadata
    await page.locator('#btn-settings').click();
    await page.locator('#set-personal-pat').fill('glpat-jroe-opt-ok');
    await page.getByRole('button', { name: 'Verify PAT' }).click();
    await expect(page.locator('#test-pat-out')).toContainText('Verified as John Roe');
    await page.locator('#settings-nav [data-stab="toggl"]').click();
    await page.locator('#tgl-token').fill('tgl-opt-token');
    await page.locator('#btn-toggl-load-meta').click();
    await expect(page.locator('#tgl-meta-status')).toContainText('Loaded 1 workspace, 2 projects.');
    await page.locator('#btn-settings-done').click();

    await page.locator('#view-switch [data-view="kanban"]').click();
    await expect(page.locator('.kanban-col[data-col="needs_review"] .k-card[data-mr-id="207"]')).toHaveCount(1);

    const needsCountBeforeApprove = Number(await page.locator('.kanban-col[data-col="needs_review"] .col-count').textContent());
    const approvedCountBeforeApprove = Number(await page.locator('.kanban-col[data-col="approved"] .col-count').textContent());

    // --- 1. Delayed Success Path (550ms GitLab delay): modal, CR Viewer close AND Kanban card moves IMMEDIATELY before response finishes ---
    await request.post('/__test/state', {
        data: {
            reviewActionBehavior: { delayMs: 550 },
            togglBehavior: null,
        },
    });

    await page.locator('.kanban-col[data-col="needs_review"] .k-card[data-mr-id="207"] .k-card-title-link').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await page.locator('#btn-cr-approve').click();
    await expect(page.locator('#toggl-modal')).toBeVisible();

    let approveResponseFinished = false;
    const approveRespPromise = page
        .waitForResponse((r) => r.url().includes('/api/mrs/207/approve') && r.request().method() === 'POST')
        .then((r) => {
            approveResponseFinished = true;
            return r;
        });

    await page.locator('#btn-toggl-submit').click();

    // Modal, CR Viewer, AND Kanban card move MUST happen BEFORE the 550ms GitLab HTTP response returns!
    await expect(page.locator('#toggl-modal')).toBeHidden({ timeout: 250 });
    await expect(page.locator('#cr-viewer-overlay')).toBeHidden({ timeout: 250 });
    await expect(page.locator('.kanban-col[data-col="approved"] .k-card[data-mr-id="207"]')).toHaveCount(1, { timeout: 250 });
    await expect(page.locator('.kanban-col[data-col="needs_review"] .k-card[data-mr-id="207"]')).toHaveCount(0);
    await expect(page.locator('.kanban-col[data-col="approved"] .k-card[data-mr-id="207"]')).toHaveClass(/is-optimistic-pending/);
    await expect(page.locator('.kanban-col[data-col="approved"] .col-count')).toHaveText(String(approvedCountBeforeApprove + 1));
    await expect(page.locator('.kanban-col[data-col="needs_review"] .col-count')).toHaveText(String(needsCountBeforeApprove - 1));
    expect(approveResponseFinished).toBe(false);

    // Even if a background reload / SSE refresh arrives mid-flight, card 207 stays optimistically in Approved without flickering back!
    await page.evaluate(() => window.__crDashboardReload && window.__crDashboardReload());
    await expect(page.locator('.kanban-col[data-col="approved"] .k-card[data-mr-id="207"]')).toHaveCount(1);
    expect(approveResponseFinished).toBe(false);

    await approveRespPromise;
    await expect(page.locator('.kanban-col[data-col="approved"] .k-card[data-mr-id="207"]')).toHaveCount(1, { timeout: 5000 });
    await expect(page.locator('.kanban-col[data-col="approved"] .k-card[data-mr-id="207"]')).not.toHaveClass(/is-optimistic-pending/, { timeout: 5000 });
    await expect(page.locator('.kanban-col[data-col="needs_review"] .k-card[data-mr-id="207"]')).toHaveCount(0);

    // --- 2. GitLab Failure Path (HTTP 500, 450ms delay): card moves optimistically to Rejected, then ROLLS BACK to Needs my review on failure ---
    const needsCountBeforeRejectFail = Number(await page.locator('.kanban-col[data-col="needs_review"] .col-count').textContent());
    const rejectedCountBeforeRejectFail = Number(await page.locator('.kanban-col[data-col="rejected"] .col-count').textContent());

    await request.post('/__test/state', {
        data: {
            reviewActionBehavior: { delayMs: 450, status: 500, error: 'GitLab upstream timeout' },
            togglBehavior: null,
        },
    });

    await page.locator('.kanban-col[data-col="needs_review"] .k-card[data-mr-id="205"] .k-card-title-link').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await page.waitForTimeout(1100);
    await page.locator('#btn-cr-request-changes').click();
    await expect(page.locator('#toggl-modal')).toBeVisible();

    await page.locator('#toggl-desc-input').fill('Custom rollback review note');
    await page.locator('#toggl-minutes-input').fill('22');

    let failRespFinished = false;
    const failRespPromise = page
        .waitForResponse((r) => r.url().includes('/api/mrs/205/request-changes') && r.request().method() === 'POST')
        .then((r) => {
            failRespFinished = true;
            return r;
        });

    await page.locator('#btn-toggl-submit').click();
    await expect(page.locator('#toggl-modal')).toBeHidden({ timeout: 250 });
    await expect(page.locator('#cr-viewer-overlay')).toBeHidden({ timeout: 250 });
    // Card 205 is ALREADY optimistically moved to Rejected before HTTP 500 arrives!
    await expect(page.locator('.kanban-col[data-col="rejected"] .k-card[data-mr-id="205"]')).toHaveCount(1, { timeout: 250 });
    await expect(page.locator('.kanban-col[data-col="needs_review"] .k-card[data-mr-id="205"]')).toHaveCount(0);
    await expect(page.locator('.kanban-col[data-col="rejected"] .col-count')).toHaveText(String(rejectedCountBeforeRejectFail + 1));
    await expect(page.locator('.kanban-col[data-col="needs_review"] .col-count')).toHaveText(String(needsCountBeforeRejectFail - 1));
    expect(failRespFinished).toBe(false);

    await failRespPromise;
    // On GitLab 500 failure, card 205 rolls back to exact original column (Needs my review) with restored counts!
    await expect(page.locator('.kanban-col[data-col="needs_review"] .k-card[data-mr-id="205"]')).toHaveCount(1, { timeout: 5000 });
    await expect(page.locator('.kanban-col[data-col="rejected"] .k-card[data-mr-id="205"]')).toHaveCount(0);
    await expect(page.locator('.kanban-col[data-col="needs_review"] .col-count')).toHaveText(String(needsCountBeforeRejectFail));
    await expect(page.locator('.kanban-col[data-col="rejected"] .col-count')).toHaveText(String(rejectedCountBeforeRejectFail));

    await expect(page.locator('#cr-viewer-overlay')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('.cr-header .cr-iid')).toHaveText('!205');
    await expect(page.locator('#toggl-modal')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('#toggl-modal-error')).toContainText('GitLab upstream timeout');
    await expect(page.locator('#toggl-desc-input')).toHaveValue('Custom rollback review note');
    await expect(page.locator('#toggl-minutes-input')).toHaveValue('22');
    await expect(page.locator('#btn-toggl-submit')).toHaveText('Request Changes & Log');

    // --- 3. Partial Failure Guard (GitLab 200 OK, Toggl 403 fail): card STAYS in Rejected (no rollback!) & retry only calls Toggl ---
    await request.post('/__test/state', {
        data: {
            reviewActionBehavior: null,
            togglBehavior: { delayMs: 250, status: 403, error: 'Toggl workspace permission denied' },
        },
    });

    await page.locator('#btn-toggl-submit').click();
    await expect(page.locator('#toggl-modal')).toBeHidden({ timeout: 250 });
    await expect(page.locator('#cr-viewer-overlay')).toBeHidden({ timeout: 250 });

    await expect(page.locator('#cr-viewer-overlay')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('#toggl-modal')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('#toggl-modal-error')).toContainText('Requested changes on GitLab, but Toggl failed: Toggl workspace permission denied');
    // GitLab succeeded so card 205 MUST remain in Rejected (no rollback on Toggl-only error!)
    await expect(page.locator('.kanban-col[data-col="rejected"] .k-card[data-mr-id="205"]')).toHaveCount(1);
    await expect(page.locator('.kanban-col[data-col="needs_review"] .k-card[data-mr-id="205"]')).toHaveCount(0);
    await expect(page.locator('#btn-toggl-submit')).toHaveText('Retry Toggl log');
    await expect(page.locator('#btn-toggl-skip')).toHaveText('Skip Toggl');
    await expect(page.locator('#toggl-desc-input')).toHaveValue('Custom rollback review note');
    await expect(page.locator('#toggl-minutes-input')).toHaveValue('22');

    const beforeRetryStats = await (await request.get('/__test/toggl')).json();
    const mr205CallsBeforeRetry = beforeRetryStats.reviewActionCalls.filter((c) => c.mrId === 205).length;
    expect(mr205CallsBeforeRetry).toBe(2);

    await request.post('/__test/state', { data: { togglBehavior: null } });
    const togglRetryPromise = page.waitForResponse(
        (r) => r.url().includes('/api/toggl/time-entries') && r.request().method() === 'POST',
    );
    await page.locator('#btn-toggl-submit').click();
    await expect(page.locator('#toggl-modal')).toBeHidden({ timeout: 200 });
    await expect(page.locator('#cr-viewer-overlay')).toBeHidden({ timeout: 200 });
    await togglRetryPromise;

    const afterRetryStats = await (await request.get('/__test/toggl')).json();
    const mr205CallsAfterRetry = afterRetryStats.reviewActionCalls.filter((c) => c.mrId === 205).length;
    expect(mr205CallsAfterRetry).toBe(2);
    expect(afterRetryStats.entries.some((e) => e.description === 'Custom rollback review note' && e.duration === 22 * 60)).toBe(true);

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('CR Viewer syncs ?mr=<id> to URL, auto-reopens on full page reload with checkpoint, and supports browser Back/Forward across board and stacked MRs', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => {
        if (m.type() === 'error' && !m.text().includes('Failed to load resource: the server responded with a status of 404')) {
            errors.push(m.text());
        }
    });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });

    await request.post('/__test/mr', {
        data: {
            id: 9991,
            iid: 991,
            project: { id: 1, path_with_namespace: 'group/app', name: 'App', avatar_url: null, default_branch: 'master' },
            jira_ticket: 'REC-991',
            title: 'REC-991 - History routing parent MR',
            description: 'Parent MR for browser history Back/Forward verification.',
            author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
            state: 'opened',
            draft: false,
            stale: false,
            created_at: '2026-12-28T10:00:00+00:00',
            updated_at: '2026-12-29T10:00:00+00:00',
            web_url: 'https://gitlab.example.test/group/app/-/merge_requests/991',
            approvers: [],
            approvals_count: 0,
            unresolved_discussions: 0,
            pipeline: { status: 'success', indicator: 'check', tint: null },
            commit_count: 2,
            commit_diff_urls: [],
            additions: 15,
            deletions: 2,
            commits_behind_target: 0,
            target_branch: 'master',
            source_branch: 'feat/history-parent',
            head_sha: 'c9991a001',
        },
    });
    await request.post('/__test/mr', {
        data: {
            id: 9992,
            iid: 992,
            project: { id: 1, path_with_namespace: 'group/app', name: 'App', avatar_url: null, default_branch: 'master' },
            jira_ticket: 'REC-992',
            title: 'REC-992 - History routing stacked child MR',
            description: 'Child MR targeting feat/history-parent.',
            author: { id: 1, name: 'Jane Doe', username: 'jdoe', avatar_url: null },
            state: 'opened',
            draft: false,
            stale: false,
            created_at: '2026-12-28T11:00:00+00:00',
            updated_at: '2026-12-29T11:00:00+00:00',
            web_url: 'https://gitlab.example.test/group/app/-/merge_requests/992',
            approvers: [],
            approvals_count: 0,
            unresolved_discussions: 0,
            pipeline: { status: 'success', indicator: 'check', tint: null },
            commit_count: 2,
            commit_diff_urls: [],
            additions: 22,
            deletions: 4,
            commits_behind_target: 0,
            target_branch: 'feat/history-parent',
            source_branch: 'feat/history-child',
            is_non_default_target: true,
            target_mr: { id: 9991, iid: 991, title: 'REC-991 - History routing parent MR', state: 'opened' },
            head_sha: 'c9992a001',
        },
    });

    await page.setViewportSize({ width: 1440, height: 820 });
    await page.goto('/?user=2');
    await page.waitForSelector('.mr-row[data-mr-id="9992"]');

    // 1. Opening child MR 9992 pushes GitLab iid ?user=2&mr=992 (NOT internal DB id 9992!)
    await page.locator('.mr-row[data-mr-id="9992"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('.cr-header .cr-iid')).toHaveText('!992');
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached', { timeout: 10000 });
    expect(new URL(page.url()).searchParams.get('user')).toBe('2');
    expect(new URL(page.url()).searchParams.get('mr')).toBe('992');

    const firstFileCard = page.locator('.cr-file-card').first();
    await firstFileCard.locator('.seen-checkbox-input').click();
    await expect(firstFileCard).toHaveClass(/is-seen/);
    await page.waitForTimeout(350);

    // 2. Full page.reload() while on /?user=2&mr=992 automatically reopens MR !992 with its saved Seen checkpoint!
    await page.reload();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('.cr-header .cr-iid')).toHaveText('!992');
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached', { timeout: 10000 });
    await expect(page.locator('.cr-file-card').first()).toHaveClass(/is-seen/, { timeout: 5000 });
    expect(new URL(page.url()).searchParams.get('user')).toBe('2');
    expect(new URL(page.url()).searchParams.get('mr')).toBe('992');

    // 3. Stacked MR jump (!992 -> !991) updates URL to ?mr=991; Back returns to 992; Back again exits to board; Forward returns to 992!
    await page.locator('#cr-target-branch-name').click();
    await expect(page.locator('.cr-header .cr-iid')).toHaveText('!991', { timeout: 10000 });
    expect(new URL(page.url()).searchParams.get('mr')).toBe('991');

    await page.goBack();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('.cr-header .cr-iid')).toHaveText('!992', { timeout: 10000 });
    expect(new URL(page.url()).searchParams.get('mr')).toBe('992');

    await page.goBack();
    await expect(page.locator('#cr-viewer-overlay')).toBeHidden({ timeout: 5000 });
    expect(new URL(page.url()).searchParams.get('mr')).toBeNull();
    expect(new URL(page.url()).searchParams.get('user')).toBe('2');

    await page.goForward();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('.cr-header .cr-iid')).toHaveText('!992');
    expect(new URL(page.url()).searchParams.get('mr')).toBe('992');

    // 4. Closing via Back to board button pushes board URL without mr
    await page.locator('#btn-cr-back').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeHidden();
    expect(new URL(page.url()).searchParams.get('mr')).toBeNull();
    expect(new URL(page.url()).searchParams.get('user')).toBe('2');

    // 5. Direct deep link to a merged MR by GitLab iid (/?user=2&mr=213) resolves via /api/mr/by-iid/213 cleanly
    await page.goto('/?user=2&mr=213');
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('.cr-header .cr-iid')).toHaveText('!213');
    await expect(page.locator('#cr-mr-state-pill')).toHaveText('Merged');
    expect(new URL(page.url()).searchParams.get('mr')).toBe('213');

    // 6. Invalid deep link (/?user=2&mr=999999) gracefully clears mr without breaking
    await page.goto('/?user=2&mr=999999');
    await page.waitForSelector('.mr-row[data-mr-id="9992"]');
    await expect(page.locator('#cr-viewer-overlay')).toBeHidden();
    await expect.poll(() => new URL(page.url()).searchParams.get('mr'), { timeout: 5000 }).toBeNull();

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('CR Viewer top-bar Discussions icon+count button sits left of plain Request changes button, updates live, and opens threaded Discussions modal', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    await page.setViewportSize({ width: 1440, height: 840 });
    await page.goto('/?user=2');
    await page.waitForSelector('.mr-row[data-mr-id="205"]');

    // Configure Personal GitLab PAT so we can add, resolve, unresolve, and delete discussions
    await page.locator('#btn-settings').click();
    await page.locator('#set-personal-pat').fill('glpat-jroe-write-ok');
    await page.getByRole('button', { name: 'Verify PAT' }).click();
    await expect(page.locator('#test-pat-out')).toContainText('Verified as John Roe');
    await page.locator('#btn-settings-done').click();

    // Open MR 205 (starts with 0 discussions -> plain "Request changes" & Discussions button shows 0 directly to its left)
    await page.locator('.mr-row[data-mr-id="205"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#cr-cache-status')).toHaveText('100% cached', { timeout: 10000 });

    const discBtn = page.locator('#btn-cr-discussions');
    const discCount = discBtn.locator('.cr-discussions-count');
    const reqBtn = page.locator('#btn-cr-request-changes');
    const approveBtn = page.locator('#btn-cr-approve');

    await expect(reqBtn).toHaveText('Request changes');
    await expect(discCount).toHaveText('0');
    await expect(discBtn).not.toHaveClass(/has-unresolved/);

    // Verify Discussions button sits strictly to the LEFT of Request changes & Approve
    const headerOrder = await page.evaluate(() => {
        const d = document.getElementById('btn-cr-discussions').getBoundingClientRect();
        const r = document.getElementById('btn-cr-request-changes').getBoundingClientRect();
        const a = document.getElementById('btn-cr-approve').getBoundingClientRect();
        return { discLeftOfReq: d.right <= r.left + 2, reqLeftOfApprove: r.right <= a.left + 2 };
    });
    expect(headerOrder).toEqual({ discLeftOfReq: true, reqLeftOfApprove: true });
    await expect(approveBtn).toBeVisible();

    // 1. Post first inline discussion -> Discussions button shows 1 + highlighted, Request changes stays plain!
    const firstFile = page.locator('.cr-file-card').first();
    const commentTriggers = firstFile.locator('.diff-line.diff-add .diff-comment-trigger');
    await commentTriggers.nth(0).click();
    await page.locator('.inline-composer textarea').fill('First `unresolved` review comment');
    await page.locator('.inline-composer textarea').press('Control+Enter');
    await expect(discCount).toHaveText('1');
    await expect(discBtn).toHaveClass(/has-unresolved/);
    await expect(reqBtn).toHaveText('Request changes');

    // 2. Post second inline discussion -> Discussions button shows 2, Request changes stays plain!
    await commentTriggers.nth(1).click();
    await page.locator('.inline-composer textarea').fill('Second unresolved review comment');
    await page.locator('.inline-composer textarea').press('Control+Enter');
    await expect(discCount).toHaveText('2');
    await expect(discBtn).toHaveAttribute('title', /2 unresolved discussions \(2 total\)/);
    await expect(reqBtn).toHaveText('Request changes');

    // 3. Resolve & unresolve inline -> badge updates 2 -> 1 -> 2
    const firstThread = firstFile.locator('.inline-disc').first();
    await firstThread.locator('.disc-resolve-btn').click();
    await expect(discCount).toHaveText('1');

    await firstThread.locator('.disc-resolve-btn').click();
    await expect(discCount).toHaveText('2');

    // 4. Click top-bar Discussions button -> opens dedicated Discussions modal with Markdown, avatars, file:line jump, Resolve all & Delete!
    await discBtn.click();
    const discModal = page.locator('#cr-discussions-modal');
    await expect(discModal).toBeVisible();
    await expect(discModal.locator('.review-my-disc-head')).toContainText('Discussions (2 unresolved / 2 total)');
    await expect(discModal.locator('.review-my-disc-item')).toHaveCount(2);
    await expect(discModal.locator('.review-my-disc-body code').first()).toHaveText('unresolved');
    await expect(discModal.locator('.review-my-disc-loc-btn').first()).toBeVisible();

    // Resolve all inside Discussions modal -> live-syncs top-bar badge to 0 AND collapses threads!
    await page.locator('#btn-disc-modal-resolve-all').click();
    await expect(discCount).toHaveText('0');
    await expect(discBtn).not.toHaveClass(/has-unresolved/);
    await expect(discModal.locator('.review-my-disc-head')).toContainText('Discussions (0 unresolved / 2 total)');
    await expect(discModal.locator('.review-my-disc-item.is-collapsed')).toHaveCount(2);

    // Unresolve 1 thread inside Discussions modal -> badge updates to 1, then delete it -> badge returns to 0!
    const firstModalThread = discModal.locator('.review-my-disc-item').first();
    await firstModalThread.locator('.review-disc-resolve-btn').click();
    await expect(discCount).toHaveText('1');
    await expect(firstModalThread).not.toHaveClass(/is-collapsed/);

    await firstModalThread.locator('.review-disc-delete-btn').click();
    await firstModalThread.locator('.review-disc-delete-confirm-btn').click();
    await expect(discCount).toHaveText('0');
    await expect(discModal.locator('.review-my-disc-item')).toHaveCount(1);

    // Clicking outside on backdrop closes Discussions modal cleanly (while keeping CR Viewer open!)
    await discModal.click({ position: { x: 8, y: 8 } });
    await expect(discModal).toBeHidden();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();

    await page.locator('#btn-cr-back').click();
    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('Already-merged MR shows Merged badge with disabled Approve/Request changes while keeping Finish & log available, and 409 already-merged response recovers cleanly without blaming PAT', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => {
        if (m.type() === 'error' && !m.text().includes('Failed to load resource: the server responded with a status of')) {
            errors.push(m.text());
        }
    });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    await page.setViewportSize({ width: 1440, height: 840 });
    await page.goto('/?user=2');
    await page.waitForSelector('.mr-row[data-mr-id="207"]');

    await page.locator('#btn-settings').click();
    await page.locator('#set-personal-pat').fill('glpat-jroe-write-ok');
    await page.getByRole('button', { name: 'Verify PAT' }).click();
    await expect(page.locator('#test-pat-out')).toContainText('Verified as John Roe');
    await page.locator('#btn-settings-done').click();

    // 1. Open already-merged MR 213 from Kanban Merged column -> Merged badge shown, Approve & Request changes disabled, Finish & log enabled!
    await page.locator('#view-switch [data-view="kanban"]').click();
    const mergedCard = page.locator('.kanban-col[data-col="merged"] .k-card[data-mr-id="213"] .k-card-title-link');
    await expect(mergedCard).toBeVisible();
    await mergedCard.click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#cr-mr-state-pill')).toHaveText('Merged');
    await expect(page.locator('#btn-cr-approve')).toBeDisabled();
    await expect(page.locator('#btn-cr-request-changes')).toBeDisabled();
    await expect(page.locator('#cr-viewer-overlay').getByRole('button', { name: 'Finish & log' })).toBeEnabled();
    await page.locator('#btn-cr-back').click();

    // 2. Open MR 207 which gets merged server-side just before Approve -> 409 mr_already_merged reopens CR Viewer with Merged badge + disabled buttons + clear error + Log to Toggl available!
    await request.post('/__test/state', {
        data: {
            reviewActionBehavior: {
                delayMs: 150,
                status: 409,
                auth_error: false,
                error_code: 'mr_already_merged',
                mr_state: 'merged',
                error: 'This MR (!207) is already merged on GitLab and cannot be approved.',
            },
        },
    });
    await page.locator('.kanban-col[data-col="needs_review"] .k-card[data-mr-id="207"] .k-card-title-link').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await page.locator('#btn-cr-approve').click();
    await expect(page.locator('#toggl-modal')).toBeVisible();
    await page.locator('#btn-toggl-submit').click();

    await expect(page.locator('#cr-viewer-overlay')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('#cr-mr-state-pill')).toHaveText('Merged', { timeout: 5000 });
    await expect(page.locator('#btn-cr-approve')).toBeDisabled();
    await expect(page.locator('#btn-cr-request-changes')).toBeDisabled();
    await expect(page.locator('#toggl-modal')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('#toggl-modal-error')).toContainText('already merged on GitLab');
    await expect(page.locator('#btn-toggl-submit')).toHaveText('Log to Toggl');

    await page.locator('#btn-toggl-close').click();
    await page.locator('#btn-cr-back').click();
    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    expect(errors).toEqual([]);
});

test('MR description renders collapsible <details>/<summary> blocks and loads authenticated /uploads/ screenshot images visibly', async ({ page, request }) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await request.post('/__test/state', { data: { resetPhase3: true, resetPhase4: true } });
    await page.setViewportSize({ width: 1440, height: 840 });
    await page.goto('/?user=2');
    await page.waitForSelector('.mr-row[data-mr-id="211"]');

    await page.locator('.mr-row[data-mr-id="211"] .col-title a').click();
    await expect(page.locator('#cr-viewer-overlay')).toBeVisible();
    await expect(page.locator('#cr-mr-desc')).toBeVisible();

    const details = page.locator('#cr-mr-desc-body details.cr-md-details');
    await expect(details).toHaveCount(1);
    await expect(details.locator('summary')).toHaveText('Screenshots');
    await expect(details).not.toHaveAttribute('open', '');

    // Toggle <details> open -> proxied /uploads/ image loads visibly with naturalWidth > 0!
    await details.locator('summary').click();
    await expect(details).toHaveAttribute('open', '');

    const img = details.locator('img.cr-md-img');
    await expect(img).toBeVisible();
    await expect(img).toHaveAttribute(
        'src',
        '/api/projects/1/uploads/882ca8f19fd7b9d5a396cdfe8c188db7/preview-1440.png',
    );
    await expect.poll(async () => img.evaluate((el) => el.complete && el.naturalWidth > 0), { timeout: 5000 }).toBe(true);

    // Clicking summary again collapses it cleanly
    await details.locator('summary').click();
    await expect(details).not.toHaveAttribute('open', '');

    await page.locator('#btn-cr-back').click();
    expect(errors).toEqual([]);
});
