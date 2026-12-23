#!/usr/bin/env node
/**
 * Reproducible Playwright screenshot generator for README.md.
 *
 * Boots tests/frontend/fixture-server.mjs on an isolated port using 100%
 * generic deterministic fixtures, renders the production public/ SPA in
 * headless Chromium at 1440x900 @2x, and writes:
 *   1. docs/screenshots/kanban-leaderboard.png  (3-column Kanban + 30-day Leaderboard)
 *   2. docs/screenshots/table-graphs.png        (Customizable MR Table + stacked Graphs)
 *   3. docs/screenshots/cr-viewer.png           (Smooth CR Viewer with Darcula syntax, coverage, discussions & minimap)
 *   4. docs/screenshots/settings-theme.png      (Settings -> Theme & Colors with Gaussian bell-curve sliders)
 *   5. docs/screenshots/settings-ops.png        (Settings -> Schedules (Cron) with English translation & VPN warning)
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const fixtureServerPath = path.join(repoRoot, 'tests/frontend/fixture-server.mjs');
const screenshotsDir = path.join(repoRoot, 'docs/screenshots');

const PORT = Number(process.env.SCREENSHOT_PORT) || 8795;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const executablePath = process.env.PLAYWRIGHT_CHROME_PATH
    || (fs.existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined);

async function waitForServer(url, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const res = await fetch(`${url}/api/data`);
            if (res.ok) {
                return;
            }
        } catch {
            // Server still starting.
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new Error(`Fixture server did not become ready at ${url} within ${timeoutMs}ms.`);
}

async function saveShot(page, filename) {
    const outPath = path.join(screenshotsDir, filename);
    await page.screenshot({ path: outPath });
    console.log(`Saved ${path.relative(repoRoot, outPath)}`);
}

async function main() {
    fs.mkdirSync(screenshotsDir, { recursive: true });

    const server = spawn(process.execPath, [fixtureServerPath], {
        env: { ...process.env, PORT: String(PORT) },
        stdio: ['ignore', 'pipe', 'pipe'],
    });

    let serverStderr = '';
    server.stderr.on('data', (chunk) => {
        serverStderr += chunk.toString();
    });

    let browser;
    try {
        await waitForServer(BASE_URL);

        browser = await chromium.launch({
            ...(executablePath ? { executablePath } : {}),
        });
        const context = await browser.newContext({
            viewport: { width: 1600, height: 920 },
            deviceScaleFactor: 2,
        });
        const page = await context.newPage();

        const consoleErrors = [];
        page.on('console', (msg) => {
            if (msg.type() === 'error') {
                consoleErrors.push(msg.text());
            }
        });
        page.on('pageerror', (err) => {
            consoleErrors.push(String(err));
        });

        // 1. 3-Column Reviewer Kanban + 30-Day Leaderboard (selected reviewer: John Roe, user=2)
        await page.goto(`${BASE_URL}/?user=2`, { waitUntil: 'networkidle' });
        await page.waitForSelector('.mr-row');
        await page.waitForSelector('.lb-card');

        await page.locator('#view-switch [data-view="kanban"]').click();
        await page.waitForSelector('.kanban-col .k-card');
        await page.waitForTimeout(450);
        await saveShot(page, 'kanban-leaderboard.png');

        // 2. 100%-width Customizable MR Table + Vertically Stacked Graphs (Mean | Median)
        await page.locator('#view-switch [data-view="table"]').click();
        await page.waitForSelector('.mr-row');
        await page.locator('#sidebar-tab-switch [data-tab="graphs"]').click();
        await page.waitForSelector('#stats-panel .uplot canvas');
        await page.waitForTimeout(500);
        await saveShot(page, 'table-graphs.png');

        // 3. Smooth CR Viewer (MR 201: Darcula PHP syntax, Cobertura gutter, TESTS START,
        //    inline GitLab discussion with Open + Copy buttons, Copy file path, minimap & Toggl bar)
        await page.locator('#user-clear').click();
        await page.waitForSelector('.mr-row[data-mr-id="201"] .col-title a');
        const mrLink = page.locator('.mr-row[data-mr-id="201"] .col-title a').first();
        await mrLink.click();
        await page.waitForSelector('#cr-viewer-overlay:not([hidden])');
        await page.waitForSelector('.cr-file-card .cr-file-copy-btn');
        await page.waitForSelector('.inline-note .note-open-gitlab');
        await page.waitForSelector('#cr-minimap canvas');
        await page.waitForTimeout(500);
        await saveShot(page, 'cr-viewer.png');

        // Close CR Viewer cleanly before opening Settings modal
        await page.locator('#cr-viewer-overlay .cr-back-btn, #cr-viewer-overlay button:has-text("Back to board")').first().click();
        await page.waitForSelector('#cr-viewer-overlay[hidden]', { state: 'attached' });
        await page.waitForTimeout(250);

        // 4. Settings -> Theme & Colors (Darcula + presets + Gaussian-curve lightness sliders)
        await page.locator('#btn-settings').click();
        await page.waitForSelector('#settings-modal:not([hidden])');
        await page.locator('#settings-nav [data-stab="theme"]').click();
        await page.waitForSelector('#settings-content canvas');
        await page.waitForTimeout(350);
        await saveShot(page, 'settings-theme.png');

        // 5. Settings -> Schedules (Cron) with English translation & VPN failure warning
        await page.locator('#settings-nav [data-stab="cron"]').click();
        await page.waitForSelector('#settings-content input[type="text"], #settings-content .cron-card');
        await page.waitForTimeout(350);
        await saveShot(page, 'settings-ops.png');

        if (consoleErrors.length > 0) {
            throw new Error(`Console/page errors during screenshot capture:\n${consoleErrors.join('\n')}`);
        }
    } catch (err) {
        if (serverStderr.trim()) {
            console.error('Fixture server stderr:\n' + serverStderr);
        }
        throw err;
    } finally {
        if (browser) {
            await browser.close();
        }
        server.kill('SIGTERM');
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
