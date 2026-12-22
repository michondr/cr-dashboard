#!/usr/bin/env node
/**
 * Reproducible Playwright screenshot generator for README.md.
 *
 * Boots tests/frontend/fixture-server.mjs on an isolated port, renders the
 * production public/ SPA with realistic deterministic fixtures in headless
 * Chromium at 1440x900 @2x, and writes:
 *   - docs/screenshot-dashboard.png  (Main MR table + right sidebar Leaderboard)
 *   - docs/screenshot-cr-viewer.png  (Smooth CR Viewer with coverage, discussions, minimap & Toggl bar)
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const fixtureServerPath = path.join(repoRoot, 'tests/frontend/fixture-server.mjs');
const docsDir = path.join(repoRoot, 'docs');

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

async function main() {
    fs.mkdirSync(docsDir, { recursive: true });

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
            viewport: { width: 1680, height: 960 },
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

        // 1. Main dashboard: Table + Right Sidebar Leaderboard (Darcula theme)
        await page.goto(BASE_URL, { waitUntil: 'networkidle' });
        await page.waitForSelector('#mr-list > .mr-row');
        await page.waitForSelector('.lb-card');
        await page.waitForTimeout(350);

        const dashboardShot = path.join(docsDir, 'screenshot-dashboard.png');
        await page.screenshot({ path: dashboardShot });
        console.log(`Saved ${path.relative(repoRoot, dashboardShot)}`);

        // 2. Smooth CR Viewer: open MR 201 to showcase commit-by-commit diff,
        //    coverage gutter, inline discussions, Sublime minimap & Toggl bar.
        const mrLink = page.locator('.mr-row[data-mr-id="201"] .col-title a').first();
        await mrLink.click();
        await page.waitForSelector('#cr-viewer-overlay:not([hidden])');
        await page.waitForSelector('.cr-file-card');
        await page.waitForSelector('#cr-minimap canvas');
        await page.waitForTimeout(450);

        const viewerShot = path.join(docsDir, 'screenshot-cr-viewer.png');
        await page.screenshot({ path: viewerShot });
        console.log(`Saved ${path.relative(repoRoot, viewerShot)}`);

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
