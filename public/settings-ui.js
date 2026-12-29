// Operations & Settings UI: Setup Wizard & Settings Modal (Connections & Auth,
// Cron Schedules, Theme + Gaussian Lightness Sliders, CR Viewer & Minimap, Toggl),
// Shared Column Requests badge & modal, VPN-down modal & health polling, and Cron failure banner.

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
import {
    loadTogglConfig,
    saveTogglConfig,
    resolveTogglWorkspaceId,
    resolveTogglProjectId,
    projectsForWorkspace,
    stepTogglTemplateOrder,
    moveTogglTemplateOrder,
} from './toggl.js';
import { loadViewerPrefs, saveViewerPrefs } from './viewer-prefs.js';
import { loadHiddenUsers, saveHiddenUsers, isUserHidden, toggleHiddenUser } from './hidden-users.js';
import {
    CR_SHORTCUT_ACTIONS,
    DEFAULT_CR_SHORTCUTS,
    eventToKeyCombo,
    loadShortcuts,
    saveShortcuts,
    resetShortcuts,
    findShortcutConflicts,
    formatKeyCombo,
} from './shortcuts.js';
import { setPullActivity, triggerApiShot } from './activity.js';

const PERSONAL_PAT_KEY = 'cr-dashboard-personal-pat-v2';
const VERIFIED_PAT_USER_KEY = 'cr-dashboard-verified-pat-user-v1';
const HEALTH_POLL_MS = 30_000;

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

export function loadPersonalPat() {
    try {
        return window.localStorage.getItem(PERSONAL_PAT_KEY) || '';
    } catch {
        return '';
    }
}

export function loadVerifiedPatUser() {
    try {
        const raw = window.localStorage.getItem(VERIFIED_PAT_USER_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return null;
        if (!parsed.username && !parsed.id) return null;
        return {
            id: Number(parsed.id) || 0,
            name: String(parsed.name || ''),
            username: String(parsed.username || ''),
        };
    } catch {
        return null;
    }
}

function saveVerifiedPatUser(user) {
    try {
        if (user && (user.username || user.id)) {
            window.localStorage.setItem(VERIFIED_PAT_USER_KEY, JSON.stringify({
                id: Number(user.id) || 0,
                name: String(user.name || ''),
                username: String(user.username || ''),
            }));
        } else {
            window.localStorage.removeItem(VERIFIED_PAT_USER_KEY);
        }
    } catch {
        // Ignore storage errors
    }
}

function savePersonalPat(pat) {
    try {
        const prev = window.localStorage.getItem(PERSONAL_PAT_KEY) || '';
        if (pat) {
            window.localStorage.setItem(PERSONAL_PAT_KEY, pat);
            if (prev !== pat) {
                saveVerifiedPatUser(null);
            }
        } else {
            window.localStorage.removeItem(PERSONAL_PAT_KEY);
            saveVerifiedPatUser(null);
        }
    } catch {
        // Ignore storage errors
    }
}

export function showToast(message, tone = 'info') {
    const stack = document.getElementById('toast-stack');
    if (!stack) return;
    const toast = el('div', `toast toast-${tone}`, message);
    stack.appendChild(toast);
    setTimeout(() => {
        toast.classList.add('is-leaving');
        setTimeout(() => toast.remove(), 220);
    }, 3600);
}

export class Phase2UiController {
    constructor({
        onThemeChanged,
        onTriggerRefresh,
        onSettingsSaved,
        onViewerPrefsChanged,
        onShortcutsChanged,
        getActiveUserName,
        getAllUsers,
        onHiddenUsersChanged,
    }) {
        this.onThemeChanged = onThemeChanged || (() => {});
        this.onTriggerRefresh = onTriggerRefresh || (() => {});
        this.onSettingsSaved = onSettingsSaved || (() => {});
        this.onViewerPrefsChanged = onViewerPrefsChanged || (() => {});
        this.onShortcutsChanged = onShortcutsChanged || (() => {});
        this.getActiveUserName = getActiveUserName || (() => '');
        this.getAllUsers = getAllUsers || (() => []);
        this.onHiddenUsersChanged = onHiddenUsersChanged || (() => {});

        this.theme = loadThemeState();
        this.togglConfig = loadTogglConfig();
        this.viewerPrefs = loadViewerPrefs();
        this.hiddenUsers = loadHiddenUsers();
        this.shortcuts = loadShortcuts();
        this.recordingShortcutAction = null;
        this.shortcutConflictWarning = null;
        this.boundShortcutCapture = null;
        this.hiddenUsersQuery = '';
        this.serverSettings = null;
        this.schedules = [];
        this.colRequests = [];
        this.settingsTab = 'gitlab';
        this.wizardMode = false;
        this.vpnDown = false;
        this.authBannerError = null;
        this.cronFailAlert = null;
        this.healthTimer = null;

        applyThemeTokens(this.theme.tokens);
    }

    async init() {
        this.bindStaticControls();
        await Promise.all([
            this.loadSettings({ autoOpenWizard: true }),
            this.loadSchedules(),
            this.loadColumnRequests(),
            this.checkHealth(false),
        ]);

        this.healthTimer = setInterval(() => {
            if (document.visibilityState !== 'hidden') {
                this.checkHealth(false);
            }
        }, HEALTH_POLL_MS);
    }

    bindStaticControls() {
        const settingsBtn = document.getElementById('btn-settings');
        if (settingsBtn) {
            settingsBtn.addEventListener('click', () => this.openSettingsModal(this.settingsTab, false));
        }

        const closeBtn = document.getElementById('btn-settings-close');
        const doneBtn = document.getElementById('btn-settings-done');
        if (closeBtn) closeBtn.addEventListener('click', () => this.closeSettingsModal());
        if (doneBtn) doneBtn.addEventListener('click', () => this.closeSettingsModal());

        document.querySelectorAll('#settings-nav .settings-tab').forEach((btn) => {
            btn.addEventListener('click', () => {
                this.stopShortcutRecording();
                this.settingsTab = btn.dataset.stab || 'gitlab';
                this.renderSettingsModal();
            });
        });

        // Shared column requests badge popover
        const colReqBtn = document.getElementById('btn-col-req-badge');
        const colReqPop = document.getElementById('col-req-popover');
        if (colReqBtn && colReqPop) {
            colReqBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                const willOpen = colReqPop.hidden;
                if (willOpen) {
                    this.renderColRequestsPopover();
                }
                colReqPop.hidden = !willOpen;
            });
        }

        // Request a column modal
        const colReqClose = document.getElementById('btn-col-req-close');
        const colReqCancel = document.getElementById('btn-col-req-cancel');
        const colReqForm = document.getElementById('col-request-form');
        if (colReqClose) colReqClose.addEventListener('click', () => this.closeColumnRequestModal());
        if (colReqCancel) colReqCancel.addEventListener('click', () => this.closeColumnRequestModal());
        if (colReqForm) {
            colReqForm.addEventListener('submit', async (e) => {
                e.preventDefault();
                await this.submitColumnRequest();
            });
        }

        // VPN modal retry & settings escape hatch
        const vpnSettingsBtn = document.getElementById('btn-vpn-settings');
        if (vpnSettingsBtn) {
            vpnSettingsBtn.addEventListener('click', () => {
                const modal = document.getElementById('vpn-modal');
                if (modal) modal.hidden = true;
                this.openSettingsModal('gitlab', false);
            });
        }
        const retryBtn = document.getElementById('btn-vpn-retry');
        if (retryBtn) {
            retryBtn.addEventListener('click', async () => {
                retryBtn.disabled = true;
                retryBtn.textContent = 'Probing GitLab…';
                const statusEl = document.getElementById('vpn-probe-status');
                if (statusEl) {
                    statusEl.textContent = 'Running fresh GET /api/v4/version connectivity probe…';
                }
                try {
                    await this.checkHealth(true);
                } finally {
                    retryBtn.disabled = false;
                    retryBtn.textContent = 'Retry now';
                }
            });
        }

        const settingsModal = document.getElementById('settings-modal');
        if (settingsModal) {
            this.bindBackdropDismiss(settingsModal, () => {
                if (!this.wizardMode) {
                    this.closeSettingsModal();
                }
            });
        }

        const colRequestModal = document.getElementById('col-request-modal');
        if (colRequestModal) {
            this.bindBackdropDismiss(colRequestModal, () => {
                this.closeColumnRequestModal();
            });
        }

        const vpnModal = document.getElementById('vpn-modal');
        if (vpnModal) {
            this.bindBackdropDismiss(vpnModal, () => {
                vpnModal.hidden = true;
            });
        }

        document.addEventListener('keydown', (e) => {
            if (this.recordingShortcutAction) return;
            if (e.key === 'Escape') {
                const settingsModalEl = document.getElementById('settings-modal');
                if (settingsModalEl && !settingsModalEl.hidden && !this.wizardMode) {
                    this.closeSettingsModal();
                }
                const colModal = document.getElementById('col-request-modal');
                if (colModal && !colModal.hidden) {
                    this.closeColumnRequestModal();
                }
            }
        });
    }

    bindBackdropDismiss(backdropEl, onDismiss) {
        let downOnBackdrop = false;
        const onPointerDown = (e) => {
            downOnBackdrop = e.target === backdropEl;
        };
        backdropEl.addEventListener('pointerdown', onPointerDown);
        backdropEl.addEventListener('mousedown', onPointerDown);
        backdropEl.addEventListener('click', (e) => {
            const shouldClose = downOnBackdrop && e.target === backdropEl;
            downOnBackdrop = false;
            if (shouldClose) {
                onDismiss();
            }
        });
    }

    openColumnRequestModal() {
        const modal = document.getElementById('col-request-modal');
        if (!modal) return;
        const byInput = document.getElementById('col-req-by');
        if (byInput && !byInput.value) {
            byInput.value = this.getActiveUserName() || '';
        }
        modal.hidden = false;
        setTimeout(() => document.getElementById('col-req-name')?.focus(), 40);
    }

    closeColumnRequestModal() {
        const modal = document.getElementById('col-request-modal');
        if (modal) modal.hidden = true;
    }

    // --- Mercure SSE Event Handlers ---

    handleHealthEvent(payload) {
        if (!payload || typeof payload !== 'object') return;
        this.applyHealthState(payload);
    }

    handleSystemEvent(payload) {
        if (!payload || typeof payload !== 'object') return;
        if (payload.type === 'column_requests_changed') {
            this.loadColumnRequests();
        } else if (payload.type === 'cron_failed') {
            this.cronFailAlert = {
                jobKey: payload.job_key || null,
                job: `${payload.title || payload.job_key || 'Scheduled job'} (${payload.cron_expression || ''})`,
                time: payload.occurred_at || '',
                reason: payload.reason || 'Scheduled run failed because VPN/GitLab was unreachable.',
                vpnDown: Boolean(payload.vpn_down),
            };
            this.renderSystemBanner();
            this.loadSchedules();
        } else if (payload.type === 'cron_error_dismissed') {
            if (!payload.job_key || !this.cronFailAlert || this.cronFailAlert.jobKey === payload.job_key) {
                this.cronFailAlert = null;
                this.renderSystemBanner();
            }
            this.loadSchedules();
        }
    }

    // --- Settings API ---

    async loadSettings({ autoOpenWizard = false } = {}) {
        try {
            const resp = await fetch('/api/settings');
            if (!resp.ok) return;
            this.serverSettings = await resp.json();
            if (autoOpenWizard && this.serverSettings && this.serverSettings.configured === false) {
                this.openSettingsModal('gitlab', true);
            }
        } catch {
            // Leave settings unloaded when offline
        }
    }

    openSettingsModal(tab = 'gitlab', wizardMode = false) {
        this.settingsTab = tab;
        this.wizardMode = wizardMode;
        this.viewerPrefs = loadViewerPrefs();
        this.shortcuts = loadShortcuts();
        const modal = document.getElementById('settings-modal');
        const title = document.getElementById('settings-modal-title');
        const sub = document.getElementById('settings-modal-subtitle');
        if (title) {
            title.textContent = wizardMode ? 'First-Run Setup Wizard' : 'Settings';
        }
        if (sub) {
            sub.textContent = wizardMode
                ? 'Connect your GitLab instance and optional integrations to start syncing merge requests.'
                : 'Configure connections, scheduled syncs, theme colors, CR viewer, and Toggl.';
        }
        if (modal) {
            modal.hidden = false;
        }
        this.renderSettingsModal();
    }

    closeSettingsModal() {
        this.stopShortcutRecording();
        const modal = document.getElementById('settings-modal');
        if (modal) modal.hidden = true;
        this.wizardMode = false;
        if (this.vpnDown) {
            const vpnModal = document.getElementById('vpn-modal');
            if (vpnModal) vpnModal.hidden = false;
        }
    }

    renderSettingsModal() {
        document.querySelectorAll('#settings-nav .settings-tab').forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.stab === this.settingsTab);
        });
        const content = document.getElementById('settings-content');
        if (!content) return;
        content.textContent = '';

        if (this.settingsTab === 'gitlab') {
            this.renderSettingsGitLab(content);
        } else if (this.settingsTab === 'cron') {
            this.renderSettingsCron(content);
        } else if (this.settingsTab === 'theme') {
            this.renderSettingsTheme(content);
        } else if (this.settingsTab === 'viewer') {
            this.renderSettingsViewer(content);
        } else if (this.settingsTab === 'shortcuts') {
            this.renderSettingsShortcuts(content);
        } else if (this.settingsTab === 'users') {
            this.renderSettingsUsers(content);
        } else if (this.settingsTab === 'toggl') {
            this.renderSettingsToggl(content);
        }
    }

    renderSettingsGitLab(container) {
        const s = this.serverSettings || {
            configured: false,
            gitlab_url: '',
            gitlab_group: '',
            gitlab_projects: '',
            gitlab_rps: 8,
            required_approvals: 2,
            jira_url: '',
            slack_channel: '',
            app_url: '',
            has_sync_token: false,
            sync_token_preview: '',
            token_source: 'none',
        };

        const wrap = el('div', 'settings-section');
        if (this.wizardMode) {
            wrap.appendChild(el(
                'div',
                'info-callout',
                'Welcome! Enter your GitLab connection details and shared sync token below to start syncing. Changes apply immediately without restarting the container.',
            ));
        }

        wrap.appendChild(el('h3', 'settings-h3', 'Shared Server Connections'));
        wrap.appendChild(el(
            'p',
            'muted-sm',
            'Shared across all users on this instance. Used by background syncs, local Git mirrors, and issue links.',
        ));

        const form = el('form', 'form-stack');
        form.id = 'settings-gitlab-form';

        form.appendChild(el('div', 'settings-group-label', 'GitLab (Required)'));
        const gitlabGrid = el('div', 'form-grid-2');
        const urlInput = this.buildField(
            gitlabGrid,
            'GitLab Base URL',
            'set-gl-url',
            'url',
            s.gitlab_url || '',
            'https://gitlab.example.com',
        );
        const groupInput = this.buildField(
            gitlabGrid,
            'GitLab Group Path / ID',
            'set-gl-group',
            'text',
            s.gitlab_group || '',
            'my-org/backend',
        );

        const tokenLabel = s.has_sync_token
            ? 'Shared Sync Token (leave blank to keep current)'
            : 'Shared Sync Token';
        const tokenPlaceholder = s.has_sync_token
            ? `Configured (${s.sync_token_preview || '••••'} via ${s.token_source}) — leave blank to keep`
            : 'glpat-... (read_api + read_repository scopes)';
        const tokenInput = this.buildField(
            gitlabGrid,
            tokenLabel,
            'set-gl-token',
            'password',
            '',
            tokenPlaceholder,
            {
                span2: true,
                hint: 'Stored encrypted (AES-256-GCM) in the server\'s PostgreSQL database (app_settings) for background sync and Git mirrors — never sent back to browsers.',
            },
        );
        tokenInput.classList.add('mono-sm');

        const rpsInput = this.buildField(
            gitlabGrid,
            'Rate Limit (requests/sec)',
            'set-gl-rps',
            'number',
            String(s.gitlab_rps ?? 8),
            '8',
        );
        rpsInput.min = '0.5';
        rpsInput.max = '50';
        rpsInput.step = '0.5';
        rpsInput.classList.add('mono-sm');

        const reqAppInput = this.buildField(
            gitlabGrid,
            'Required Approvals',
            'set-req-app',
            'number',
            String(s.required_approvals ?? 2),
            '2',
        );
        reqAppInput.min = '1';
        reqAppInput.max = '10';
        reqAppInput.classList.add('mono-sm');

        const projectsInput = this.buildField(
            gitlabGrid,
            'Project Filter (optional, comma-separated)',
            'set-gl-projects',
            'text',
            s.gitlab_projects || '',
            'my-org/app, my-org/lib',
            { span2: true },
        );
        form.appendChild(gitlabGrid);

        form.appendChild(el('div', 'settings-group-label', 'Integrations & Links (Optional)'));
        const integrationsGrid = el('div', 'form-grid-2');
        const jiraInput = this.buildField(
            integrationsGrid,
            'Jira Browse URL (optional)',
            'set-jira-url',
            'url',
            s.jira_url || '',
            'https://jira.example.com/browse/',
        );
        const appUrlInput = this.buildField(
            integrationsGrid,
            'Dashboard Public URL (optional)',
            'set-app-url',
            'url',
            s.app_url || '',
            'https://cr.example.com',
        );
        form.appendChild(integrationsGrid);

        const actions = el('div', 'settings-inline-actions');
        const saveBtn = el('button', 'btn btn-primary btn-sm', 'Save connection settings');
        saveBtn.type = 'submit';
        const testBtn = el('button', 'btn btn-secondary btn-sm', 'Test GitLab connection');
        testBtn.type = 'button';
        testBtn.id = 'btn-test-shared';
        const out = el('span', 'muted-sm', '');
        out.id = 'test-shared-out';
        actions.append(saveBtn, testBtn, out);
        form.appendChild(actions);

        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            saveBtn.disabled = true;
            try {
                const payload = {
                    gitlab_url: urlInput.value.trim(),
                    gitlab_group: groupInput.value.trim(),
                    gitlab_projects: projectsInput.value.trim(),
                    gitlab_rps: Number(rpsInput.value) || 8,
                    required_approvals: Number(reqAppInput.value) || 2,
                    jira_url: jiraInput.value.trim(),
                    app_url: appUrlInput.value.trim(),
                };
                if (tokenInput.value.trim() !== '') {
                    payload.gitlab_token = tokenInput.value.trim();
                }

                const resp = await fetch('/api/settings', {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                });
                if (!resp.ok) {
                    throw new Error(`HTTP ${resp.status}`);
                }
                this.serverSettings = await resp.json();
                tokenInput.value = '';
                const syncStarted = Boolean(this.serverSettings.initial_sync_queued);
                if (syncStarted) {
                    setPullActivity({ active: true, total: 0, done: 0, mode: 'full' });
                    triggerApiShot('gitlab');
                }
                showToast(
                    syncStarted
                        ? 'Saved connection settings — initial full sync started'
                        : 'Saved connection settings',
                    'ok',
                );
                this.onSettingsSaved(this.serverSettings);
                if (this.wizardMode && this.serverSettings.configured) {
                    this.wizardMode = false;
                }
                this.renderSettingsModal();
                const freshOut = document.getElementById('test-shared-out');
                if (freshOut) {
                    freshOut.textContent = syncStarted
                        ? 'Saved live — initial full sync queued.'
                        : 'Saved live to server settings.';
                    freshOut.className = 'status-text-ok';
                }
                this.checkHealth(true);
            } catch (err) {
                out.textContent = `Save failed: ${err.message}`;
                out.className = 'status-text-fail';
            } finally {
                saveBtn.disabled = false;
            }
        });

        testBtn.addEventListener('click', async () => {
            testBtn.disabled = true;
            out.textContent = 'Testing GitLab connection…';
            out.className = 'muted-sm';
            triggerApiShot('gitlab');
            try {
                const payload = {
                    gitlab_url: urlInput.value.trim(),
                    gitlab_group: groupInput.value.trim(),
                };
                if (tokenInput.value.trim() !== '') {
                    payload.gitlab_token = tokenInput.value.trim();
                }
                const resp = await fetch('/api/settings/test-gitlab', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                });
                const body = await resp.json();
                out.textContent = body.message || (body.ok ? 'Connected!' : 'Connection failed.');
                out.className = body.ok ? 'status-text-ok' : 'status-text-fail';
            } catch (err) {
                out.textContent = `Test failed: ${err.message}`;
                out.className = 'status-text-fail';
            } finally {
                testBtn.disabled = false;
            }
        });

        wrap.appendChild(form);
        wrap.appendChild(el('hr', 'settings-divider'));

        // Personal GitLab PAT (browser-local ONLY)
        wrap.appendChild(el('h3', 'settings-h3', 'Personal GitLab PAT (This Browser Only)'));
        wrap.appendChild(el(
            'p',
            'muted-sm',
            'Stored only in this browser\'s localStorage — never saved in PostgreSQL or shared with other users. Used for your personal Approve, Request changes, inline comments, and review checkpoints.',
        ));

        const patGrid = el('div', 'form-grid-2');
        const patInput = this.buildField(
            patGrid,
            'Personal Access Token (api scope)',
            'set-personal-pat',
            'password',
            loadPersonalPat(),
            'glpat-... (kept only in this browser)',
            { hint: 'Forwarded per write request via X-GitLab-Token; never stored on the server.' },
        );
        patInput.classList.add('mono-sm');

        const patActionWrap = el('div', 'field');
        patActionWrap.appendChild(el('span', '', 'Browser Storage & Verification'));
        const patBtns = el('div', 'settings-inline-actions');
        const savePatBtn = el('button', 'btn btn-secondary btn-sm', 'Save in browser');
        savePatBtn.type = 'button';
        const verifyPatBtn = el('button', 'btn btn-secondary btn-sm', 'Verify PAT');
        verifyPatBtn.type = 'button';
        const clearPatBtn = el('button', 'btn btn-ghost btn-sm', 'Clear');
        clearPatBtn.type = 'button';
        patBtns.append(savePatBtn, verifyPatBtn, clearPatBtn);
        patActionWrap.appendChild(patBtns);
        patGrid.appendChild(patActionWrap);
        wrap.appendChild(patGrid);

        const patOut = el('div', 'muted-sm', loadPersonalPat() ? 'Personal PAT stored locally in this browser.' : 'No personal PAT saved in this browser.');
        patOut.id = 'test-pat-out';
        wrap.appendChild(patOut);

        savePatBtn.addEventListener('click', () => {
            savePersonalPat(patInput.value.trim());
            patOut.textContent = patInput.value.trim()
                ? 'Saved personal PAT to browser localStorage only.'
                : 'Cleared personal PAT from browser localStorage.';
            patOut.className = 'status-text-ok';
            showToast('Updated browser-local personal PAT', 'info');
        });
        clearPatBtn.addEventListener('click', () => {
            patInput.value = '';
            savePersonalPat('');
            patOut.textContent = 'Cleared personal PAT from browser localStorage.';
            patOut.className = 'muted-sm';
        });
        verifyPatBtn.addEventListener('click', async () => {
            const pat = patInput.value.trim();
            if (!pat) {
                patOut.textContent = 'Enter a personal PAT first.';
                patOut.className = 'status-text-fail';
                return;
            }
            savePersonalPat(pat);
            verifyPatBtn.disabled = true;
            patOut.textContent = 'Verifying PAT against GitLab /api/v4/user…';
            patOut.className = 'muted-sm';
            triggerApiShot('gitlab');
            try {
                const resp = await fetch('/api/settings/verify-pat', {
                    method: 'POST',
                    headers: { 'X-GitLab-Token': pat },
                });
                const body = await resp.json();
                patOut.textContent = body.message || (body.ok ? 'Verified.' : 'Verification failed.');
                if (!body.ok) {
                    saveVerifiedPatUser(null);
                    patOut.className = 'status-text-fail';
                } else {
                    if (body.user) {
                        saveVerifiedPatUser(body.user);
                    }
                    patOut.className = body.scope_warning ? 'status-text-warn' : 'status-text-ok';
                }
            } catch (err) {
                patOut.textContent = `Verification failed: ${err.message}`;
                patOut.className = 'status-text-fail';
            } finally {
                verifyPatBtn.disabled = false;
            }
        });

        container.appendChild(wrap);
    }

    // --- Schedules (Cron) ---

    async loadSchedules() {
        try {
            const resp = await fetch('/api/schedules');
            if (!resp.ok) return;
            const body = await resp.json();
            this.schedules = Array.isArray(body.schedules) ? body.schedules : [];
            const activeFail = this.schedules.find((j) => (
                j.has_active_error === true
                || (j.has_active_error === undefined && j.last_status === 'vpn_failed' && !j.error_dismissed_at)
            ));
            if (activeFail) {
                this.cronFailAlert = {
                    jobKey: activeFail.job_key || null,
                    job: `${activeFail.title} (${activeFail.cron_expression})`,
                    time: activeFail.last_run_at || '',
                    reason: activeFail.last_error || 'Scheduled cron could not run because VPN/GitLab was unreachable.',
                    vpnDown: activeFail.last_status === 'vpn_failed',
                };
                this.renderSystemBanner();
            } else if (this.cronFailAlert) {
                this.cronFailAlert = null;
                this.renderSystemBanner();
            }
        } catch {
            // Ignore offline errors
        }
    }

    async dismissCronFailAlert(jobKey = null) {
        this.cronFailAlert = null;
        this.renderSystemBanner();
        const url = jobKey
            ? `/api/schedules/${encodeURIComponent(jobKey)}/dismiss-error`
            : '/api/schedules/dismiss-errors';
        try {
            const resp = await fetch(url, { method: 'POST' });
            if (resp.ok) {
                const body = await resp.json().catch(() => null);
                if (body && Array.isArray(body.schedules)) {
                    this.schedules = body.schedules;
                } else if (body && body.schedule && body.schedule.job_key) {
                    this.schedules = this.schedules.map((s) => (
                        s.job_key === body.schedule.job_key ? body.schedule : s
                    ));
                }
            }
        } catch {
            // Leave dismissed locally if offline
        }
    }

    renderSettingsCron(container) {
        const wrap = el('div', 'settings-section');

        const vpnWarn = el('div', 'warn-callout');
        vpnWarn.append(
            el('strong', '', 'VPN Requirement Warning: '),
            document.createTextNode(
                'Scheduled cron jobs communicate directly with GitLab. Crons will NOT run when VPN is down, and online users will be notified automatically when a scheduled run fails due to VPN/GitLab unreachability.',
            ),
        );
        wrap.appendChild(vpnWarn);

        const jobs = this.schedules.length > 0 ? this.schedules : [
            {
                job_key: 'nightly_sync',
                title: 'Nightly Open-MR Sync & Retention',
                command: 'app:sync --refresh-open --notify-slack',
                cron_expression: '0 3 * * *',
                enabled: true,
                last_status: null,
                last_error: null,
            },
            {
                job_key: 'rank_users',
                title: 'Daily User Ranking',
                command: 'app:rank-users',
                cron_expression: '33 4 * * *',
                enabled: true,
                last_status: null,
                last_error: null,
            },
        ];

        const presetsByJob = {
            nightly_sync: ['0 3 * * *', '0 3 * * 1-5', '0 */6 * * *'],
            rank_users: ['33 4 * * *', '0 5 * * 1-5', '15 2 * * 1'],
        };

        for (const job of jobs) {
            const card = el('div', 'cron-card');
            card.dataset.jobKey = job.job_key;

            const head = el('div', 'cron-card-head');
            const titleBox = el('div', '');
            titleBox.append(
                el('strong', '', job.title),
                el('div', 'mono-sm muted-sm', `php bin/console ${job.command}`),
            );
            const enLabel = el('label', 'mini-check');
            const enCb = document.createElement('input');
            enCb.type = 'checkbox';
            enCb.checked = Boolean(job.enabled);
            enLabel.append(enCb, document.createTextNode('Enabled'));
            head.append(titleBox, enLabel);

            const inputRow = el('div', 'cron-input-row');
            const input = document.createElement('input');
            input.type = 'text';
            input.className = 'text-input mono-lg cron-expr-input';
            input.value = job.cron_expression;
            input.setAttribute('aria-label', `${job.title} cron expression`);

            const saveBtn = el('button', 'btn btn-primary btn-sm cron-save-btn', 'Save');
            saveBtn.type = 'button';

            const presetsWrap = el('div', 'cron-presets');
            for (const preset of presetsByJob[job.job_key] || []) {
                const pBtn = el('button', 'btn btn-ghost btn-xs mono-sm', preset);
                pBtn.type = 'button';
                pBtn.addEventListener('click', () => {
                    input.value = preset;
                    input.dispatchEvent(new Event('input'));
                });
                presetsWrap.appendChild(pBtn);
            }
            inputRow.append(input, saveBtn, presetsWrap);

            const humanBox = el('div', 'cron-human-box');
            const saveFeedback = el('div', 'muted-xs', '');

            const updateHuman = () => {
                const res = describeCron(input.value);
                humanBox.classList.toggle('is-invalid', !res.valid);
                saveBtn.disabled = !res.valid;
                humanBox.textContent = '';
                humanBox.appendChild(el('div', 'cron-human-phrase', res.text));
                if (res.valid && res.nextRun) {
                    humanBox.appendChild(el('div', 'cron-next-run mono-sm', `Next scheduled run: ${res.nextRun}`));
                }
            };
            input.addEventListener('input', updateHuman);
            updateHuman();

            const persistJob = async () => {
                const res = describeCron(input.value);
                if (!res.valid) return;
                saveBtn.disabled = true;
                try {
                    const resp = await fetch(`/api/schedules/${encodeURIComponent(job.job_key)}`, {
                        method: 'PUT',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            cron_expression: input.value.trim(),
                            enabled: enCb.checked,
                        }),
                    });
                    const body = await resp.json();
                    if (!resp.ok) {
                        throw new Error(body.error || `HTTP ${resp.status}`);
                    }
                    Object.assign(job, body.schedule);
                    saveFeedback.textContent = 'Saved live to database (no container restart needed).';
                    saveFeedback.className = 'status-text-ok';
                    showToast(`Updated ${job.title} schedule`, 'ok');
                } catch (err) {
                    saveFeedback.textContent = `Failed to save: ${err.message}`;
                    saveFeedback.className = 'status-text-fail';
                } finally {
                    saveBtn.disabled = false;
                }
            };

            saveBtn.addEventListener('click', persistJob);
            enCb.addEventListener('change', persistJob);

            card.append(head, inputRow, humanBox);
            if (job.last_status) {
                const statusLine = el(
                    'div',
                    `muted-xs cron-last-run ${job.last_status === 'vpn_failed' ? 'status-text-fail' : ''}`,
                    `Last run: ${job.last_status}${job.last_run_at ? ` at ${job.last_run_at}` : ''}${job.last_error ? ` — ${job.last_error}` : ''}`,
                );
                card.appendChild(statusLine);
            }
            card.appendChild(saveFeedback);
            wrap.appendChild(card);
        }

        container.appendChild(wrap);
    }

    // --- Theme & Gaussian Lightness Sliders ---

    renderSettingsTheme(container) {
        const wrap = el('div', 'settings-section');

        const headRow = el('div', 'theme-top-row');
        headRow.appendChild(el('h3', 'settings-h3', 'Theme Presets'));
        const resetBtn = el('button', 'btn btn-ghost btn-xs', 'Reset to Darcula default');
        resetBtn.type = 'button';
        resetBtn.id = 'btn-theme-reset';
        resetBtn.addEventListener('click', () => {
            const tokens = { ...THEME_PRESETS.darcula.tokens };
            this.theme = { preset: 'darcula', tokens, baseHsl: buildBaseHsl(tokens) };
            applyThemeTokens(this.theme.tokens);
            saveThemeState(this.theme);
            this.onThemeChanged(this.theme.tokens);
            this.renderSettingsModal();
            showToast('Restored Darcula default theme', 'info');
        });
        headRow.appendChild(resetBtn);
        wrap.appendChild(headRow);

        const presetGrid = el('div', 'preset-grid');
        for (const [key, preset] of Object.entries(THEME_PRESETS)) {
            const btn = el('button', `preset-card ${this.theme.preset === key ? 'is-active' : ''}`);
            btn.type = 'button';
            btn.dataset.preset = key;
            const swatches = el('div', 'preset-swatches');
            for (const tk of ['--bg', '--panel', '--text', '--accent', '--ok', '--fail', '--warn']) {
                const sw = el('span', 'swatch-dot');
                sw.style.background = preset.tokens[tk];
                swatches.appendChild(sw);
            }
            btn.append(
                swatches,
                el('div', 'preset-name', preset.name),
                el('div', 'preset-sub', preset.subtitle),
            );
            btn.addEventListener('click', () => {
                const tokens = { ...preset.tokens };
                this.theme = { preset: key, tokens, baseHsl: buildBaseHsl(tokens) };
                applyThemeTokens(this.theme.tokens);
                saveThemeState(this.theme);
                this.onThemeChanged(this.theme.tokens);
                this.renderSettingsModal();
            });
            presetGrid.appendChild(btn);
        }
        wrap.appendChild(presetGrid);

        wrap.appendChild(el('h3', 'settings-h3', 'Gaussian Lightness Sliders (Fine Extremes, Coarse Mid-Tones)'));
        wrap.appendChild(el(
            'p',
            'muted-sm',
            'Each bell curve visualizes sensitivity dL/du from pure black (left) to pure white (right). Dragging near extremes gives ultra-fine control for dark surfaces and highlights.',
        ));

        const slidersGrid = el('div', 'gaussian-grid');
        const canvasDrawers = [];

        for (const meta of TOKEN_META) {
            const currentHex = this.theme.tokens[meta.key];
            const base = this.theme.baseHsl[meta.key] || hexToHsl(currentHex);
            const currentL = hexToHsl(currentHex).l;
            const initialU = lightnessToSlider(currentL);

            const card = el('div', 'gaussian-card');
            card.dataset.tokenKey = meta.key;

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
            range.dataset.token = meta.key;
            range.min = '0';
            range.max = '1000';
            range.step = '1';
            range.value = String(Math.round(initialU * 1000));
            range.setAttribute('aria-label', `${meta.label} Gaussian lightness slider`);

            const midHex = hslToHex(base.h, base.s, 0.5);
            range.style.background = `linear-gradient(90deg, #000000 0%, ${hslToHex(base.h, base.s, 0.12)} 25%, ${midHex} 50%, ${hslToHex(base.h, base.s, 0.88)} 75%, #ffffff 100%)`;

            const redraw = (uVal, hexVal) => {
                drawGaussianCurve(curveCanvas, uVal, hexVal, this.theme.tokens['--accent']);
            };

            range.addEventListener('input', () => {
                const u = Number(range.value) / 1000;
                const mappedL = sliderToLightness(u);
                const nextHex = hslToHex(base.h, base.s, mappedL);
                this.theme.tokens[meta.key] = nextHex;
                this.theme.preset = 'custom';
                applyThemeTokens(this.theme.tokens);
                saveThemeState(this.theme);
                this.onThemeChanged(this.theme.tokens);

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
            canvasDrawers.push(() => redraw(Number(range.value) / 1000, this.theme.tokens[meta.key]));
        }

        wrap.appendChild(slidersGrid);
        container.appendChild(wrap);
        requestAnimationFrame(() => canvasDrawers.forEach((fn) => fn()));
    }

    // --- CR Viewer & Minimap Settings ---

    renderSettingsViewer(container) {
        this.viewerPrefs = loadViewerPrefs();
        const wrap = el('div', 'settings-section');

        wrap.appendChild(el('h3', 'settings-h3', 'Sublime-Style Minimap'));
        wrap.appendChild(el(
            'p',
            'muted-sm',
            'Minimap visualizes progressive diff caching toward 100% and stays interactive for click/drag navigation even after 100% load.',
        ));

        const posSeg = el('div', 'seg-control');
        posSeg.id = 'set-minimap-pos';
        for (const [val, label] of [['left', 'Left'], ['right', 'Right'], ['hidden', 'Hidden']]) {
            const btn = el('button', `seg-option ${this.viewerPrefs.minimapPosition === val ? 'active' : ''}`, label);
            btn.type = 'button';
            btn.dataset.pos = val;
            btn.addEventListener('click', () => {
                this.viewerPrefs = saveViewerPrefs({ ...this.viewerPrefs, minimapPosition: val });
                this.onViewerPrefsChanged(this.viewerPrefs);
                this.renderSettingsModal();
                showToast(`Minimap position set to ${val}`, 'info');
            });
            posSeg.appendChild(btn);
        }
        wrap.appendChild(posSeg);

        const dmHead = el('h3', 'settings-h3', 'Default Diff Stream Mode');
        dmHead.style.marginTop = '14px';
        wrap.appendChild(dmHead);
        const dmSeg = el('div', 'seg-control');
        dmSeg.id = 'set-diff-mode';
        for (const [val, label] of [['commits', 'Commit-by-commit (vertical)'], ['squashed', 'Squashed MR diff']]) {
            const btn = el('button', `seg-option ${this.viewerPrefs.defaultDiffMode === val ? 'active' : ''}`, label);
            btn.type = 'button';
            btn.dataset.dm = val;
            btn.addEventListener('click', () => {
                this.viewerPrefs = saveViewerPrefs({ ...this.viewerPrefs, defaultDiffMode: val });
                this.onViewerPrefsChanged(this.viewerPrefs);
                this.renderSettingsModal();
            });
            dmSeg.appendChild(btn);
        }
        wrap.appendChild(dmSeg);

        const dlHead = el('h3', 'settings-h3', 'Diff Layout (Unified vs. Side-by-side)');
        dlHead.style.marginTop = '14px';
        wrap.appendChild(dlHead);
        wrap.appendChild(el(
            'p',
            'muted-sm',
            'Choose single-column unified diffs or aligned two-column side-by-side diffs. Saved in localStorage and also toggleable with the keyboard shortcut (default: s).',
        ));
        const dlSeg = el('div', 'seg-control');
        dlSeg.id = 'set-diff-layout';
        for (const [val, label] of [['unified', 'Unified'], ['split', 'Side-by-side']]) {
            const btn = el('button', `seg-option ${this.viewerPrefs.diffLayout === val ? 'active' : ''}`, label);
            btn.type = 'button';
            btn.dataset.dl = val;
            btn.addEventListener('click', () => {
                this.viewerPrefs = saveViewerPrefs({ ...this.viewerPrefs, diffLayout: val });
                this.onViewerPrefsChanged(this.viewerPrefs);
                this.renderSettingsModal();
                showToast(`CR Viewer diff layout set to ${val === 'split' ? 'Side-by-side' : 'Unified'}`, 'info');
            });
            dlSeg.appendChild(btn);
        }
        wrap.appendChild(dlSeg);

        const patHead = el('h3', 'settings-h3', 'Test File Patterns & Placement');
        patHead.style.marginTop = '14px';
        wrap.appendChild(patHead);
        wrap.appendChild(el(
            'p',
            'muted-sm',
            'Files matching any pattern below are separated from production code within each commit and omit Cobertura coverage bars.',
        ));

        const tpLabel = el('div', 'settings-group-label', 'Test File Placement');
        wrap.appendChild(tpLabel);
        const tpSeg = el('div', 'seg-control');
        tpSeg.id = 'set-test-placement';
        for (const [val, label] of [
            ['end', 'End of each commit (default)'],
            ['start', 'Start of each commit'],
        ]) {
            const btn = el('button', `seg-option ${(this.viewerPrefs.testPlacement || 'end') === val ? 'active' : ''}`, label);
            btn.type = 'button';
            btn.dataset.tp = val;
            btn.addEventListener('click', () => {
                this.viewerPrefs = saveViewerPrefs({ ...this.viewerPrefs, testPlacement: val });
                this.onViewerPrefsChanged(this.viewerPrefs);
                this.renderSettingsModal();
                showToast(
                    val === 'start'
                        ? 'Test files will appear at the start of each commit diff'
                        : 'Test files will appear at the end of each commit diff',
                    'info',
                );
            });
            tpSeg.appendChild(btn);
        }
        wrap.appendChild(tpSeg);

        const patInput = this.buildField(
            wrap,
            'Comma-separated patterns',
            'set-test-patterns',
            'text',
            (this.viewerPrefs.testPatterns || []).join(', '),
            'tests/, *Test.*, *.spec.*, *.test.*',
        );
        patInput.classList.add('mono-sm');
        patInput.addEventListener('change', () => {
            const patterns = patInput.value.split(',').map((s) => s.trim()).filter(Boolean);
            this.viewerPrefs = saveViewerPrefs({ ...this.viewerPrefs, testPatterns: patterns });
            this.onViewerPrefsChanged(this.viewerPrefs);
            showToast('Updated CR Viewer test file patterns', 'info');
        });

        container.appendChild(wrap);
    }

    // --- Hidden Users & Filters (This Browser Only) ---

    renderSettingsUsers(container) {
        this.hiddenUsers = loadHiddenUsers();
        const wrap = el('div', 'settings-section');
        wrap.appendChild(el('h3', 'settings-h3', 'Hidden Users (This Browser Only)'));
        wrap.appendChild(el(
            'p',
            'muted-sm',
            'Hide users who are not relevant to your reviews. Hidden users are excluded from open MRs (Table & Kanban), stacked graphs, 30-day leaderboard rankings, and the top-right user selector. Stored only in this browser\'s localStorage so teammates are unaffected.',
        ));

        const allUsers = [...(this.getAllUsers() || [])].sort(
            (a, b) => (b.mr_count ?? 0) - (a.mr_count ?? 0) || String(a.name || '').localeCompare(String(b.name || '')),
        );

        const toolbar = el('div', 'hidden-users-toolbar');
        const searchInput = document.createElement('input');
        searchInput.id = 'hidden-users-search';
        searchInput.type = 'search';
        searchInput.className = 'text-input';
        searchInput.placeholder = 'Filter users by name or @username…';
        searchInput.value = this.hiddenUsersQuery || '';

        const countPill = el('span', 'pill-micro', '');
        countPill.id = 'hidden-users-count';

        const resetBtn = el('button', 'btn btn-ghost btn-sm', 'Reset / Show all');
        resetBtn.type = 'button';
        resetBtn.id = 'btn-hidden-users-reset';

        toolbar.append(searchInput, countPill, resetBtn);
        wrap.appendChild(toolbar);

        const listEl = el('div', 'hidden-users-list');
        listEl.id = 'hidden-users-list';
        wrap.appendChild(listEl);

        const renderRows = () => {
            const hiddenCount = allUsers.filter((u) => isUserHidden(u, this.hiddenUsers)).length;
            countPill.textContent = `${hiddenCount} hidden of ${allUsers.length} user${allUsers.length === 1 ? '' : 's'}`;
            resetBtn.disabled = this.hiddenUsers.length === 0;

            listEl.textContent = '';
            const q = (this.hiddenUsersQuery || '').trim().toLowerCase();
            const filtered = allUsers.filter((u) => {
                if (!q) return true;
                return String(u.name || '').toLowerCase().includes(q)
                    || String(u.username || '').toLowerCase().includes(q);
            });

            if (filtered.length === 0) {
                listEl.appendChild(el(
                    'div',
                    'muted-sm',
                    allUsers.length === 0
                        ? 'No synced users yet. Run a GitLab sync first.'
                        : 'No users match your search filter.',
                ));
                return;
            }

            for (const user of filtered) {
                const hidden = isUserHidden(user, this.hiddenUsers);
                const row = el('label', `hidden-user-row ${hidden ? 'is-hidden-user' : ''}`);
                row.dataset.userId = String(user.id);

                const cb = document.createElement('input');
                cb.type = 'checkbox';
                cb.checked = hidden;
                cb.dataset.hideUserId = String(user.id);
                cb.setAttribute('aria-label', `Hide ${user.name}`);
                cb.addEventListener('change', () => {
                    this.hiddenUsers = saveHiddenUsers(toggleHiddenUser(this.hiddenUsers, user));
                    this.onHiddenUsersChanged(this.hiddenUsers);
                    renderRows();
                });

                const info = el('div', 'hidden-user-info');
                info.append(
                    el('span', 'hidden-user-name', user.name || `User #${user.id}`),
                    el('span', 'hidden-user-handle', `@${user.username || user.id}`),
                );
                const mrMeta = el('span', 'hidden-user-meta', `${user.mr_count ?? 0}`);
                mrMeta.title = `${user.mr_count ?? 0} total MRs`;

                row.append(cb, info, mrMeta);
                if (hidden) {
                    row.appendChild(el('span', 'pill-micro pill-warn hidden-user-badge', 'Hidden'));
                }
                listEl.appendChild(row);
            }
        };

        searchInput.addEventListener('input', () => {
            this.hiddenUsersQuery = searchInput.value;
            renderRows();
        });

        resetBtn.addEventListener('click', () => {
            this.hiddenUsers = saveHiddenUsers([]);
            this.onHiddenUsersChanged(this.hiddenUsers);
            renderRows();
            showToast('Showing all users', 'info');
        });

        renderRows();
        container.appendChild(wrap);
    }

    // --- Toggl & Templates (This Browser Only) ---

    renderSettingsToggl(container) {
        this.togglConfig = loadTogglConfig();
        const wrap = el('div', 'settings-section');
        wrap.appendChild(el('h3', 'settings-h3', 'Toggl Track Integration (This Browser Only)'));
        wrap.appendChild(el(
            'p',
            'muted-sm',
            'Stored only in this browser\'s localStorage — never saved on the server or shared with other users. Used by the CR Viewer\'s automatic review timers and rounded time logging (minimum 15 min).',
        ));

        const grid = el('div', 'form-grid-2');
        const tokInput = this.buildField(
            grid,
            'Personal Toggl API Token',
            'tgl-token',
            'password',
            this.togglConfig.token,
            'Toggl API token (kept only in this browser)',
            {
                span2: true,
                hint: 'Sent only via X-Toggl-Token when loading workspaces or logging time; never stored on the server.',
            },
        );
        tokInput.classList.add('mono-sm');

        const loadBar = el('div', 'settings-inline-actions field-span-2');
        const loadMetaBtn = el('button', 'btn btn-secondary btn-sm', 'Load workspaces & projects');
        loadMetaBtn.type = 'button';
        loadMetaBtn.id = 'btn-toggl-load-meta';
        const metaStatus = el('span', 'muted-sm', '');
        metaStatus.id = 'tgl-meta-status';
        if ((this.togglConfig.workspaces || []).length > 0) {
            const wsCount = this.togglConfig.workspaces.length;
            const projCount = (this.togglConfig.projects || []).filter((p) => p.active !== false).length;
            metaStatus.textContent = `Loaded ${wsCount} workspace${wsCount === 1 ? '' : 's'}, ${projCount} project${projCount === 1 ? '' : 's'}.`;
            metaStatus.className = 'status-text-ok';
        } else if (this.togglConfig.togglMetaError) {
            metaStatus.textContent = this.togglConfig.togglMetaError;
            metaStatus.className = 'status-text-fail';
        }
        loadBar.append(loadMetaBtn, metaStatus);
        grid.appendChild(loadBar);

        const loadTogglMetadata = async () => {
            const token = tokInput.value.trim();
            this.togglConfig.token = token;
            saveTogglConfig(this.togglConfig);
            if (!token) {
                metaStatus.textContent = 'Enter your Personal Toggl API Token first.';
                metaStatus.className = 'status-text-fail';
                return;
            }
            loadMetaBtn.disabled = true;
            metaStatus.textContent = 'Loading workspaces & projects from Toggl…';
            metaStatus.className = 'muted-sm';
            triggerApiShot('toggl');
            try {
                const resp = await fetch('/api/toggl/metadata', {
                    headers: { 'X-Toggl-Token': token },
                });
                const body = await resp.json().catch(() => ({}));
                if (!resp.ok || !body.ok) {
                    const errMsg = body.error || `Failed to load Toggl metadata (HTTP ${resp.status})`;
                    this.togglConfig.togglMetaError = errMsg;
                    metaStatus.textContent = errMsg;
                    metaStatus.className = 'status-text-fail';
                    return;
                }
                const workspaces = Array.isArray(body.workspaces) ? body.workspaces : [];
                const projects = Array.isArray(body.projects) ? body.projects : [];
                const tags = Array.isArray(body.tags) ? body.tags : [];
                this.togglConfig.workspaces = workspaces;
                this.togglConfig.projects = projects;
                this.togglConfig.tags = tags;
                delete this.togglConfig.togglMetaError;

                const currentWsId = resolveTogglWorkspaceId(this.togglConfig);
                const validCurrent = workspaces.find((w) => Number(w.id) === Number(currentWsId));
                const chosenWs = validCurrent
                    || workspaces.find((w) => Number(w.id) === Number(body.default_workspace_id))
                    || workspaces[0]
                    || null;
                if (chosenWs) {
                    this.togglConfig.workspaceId = Number(chosenWs.id);
                    this.togglConfig.workspace = chosenWs.name || String(chosenWs.id);
                }
                const matchedProjId = resolveTogglProjectId(
                    this.togglConfig.defaultProject,
                    projects,
                    this.togglConfig.workspaceId,
                );
                if (matchedProjId) {
                    this.togglConfig.defaultProjectId = matchedProjId;
                }
                saveTogglConfig(this.togglConfig);
                showToast(
                    `Loaded ${workspaces.length} Toggl workspace${workspaces.length === 1 ? '' : 's'} & ${projects.length} project${projects.length === 1 ? '' : 's'}`,
                    'ok',
                );
                this.renderSettingsModal();
            } catch (err) {
                metaStatus.textContent = `Load failed: ${err.message}`;
                metaStatus.className = 'status-text-fail';
            } finally {
                loadMetaBtn.disabled = false;
            }
        };

        loadMetaBtn.addEventListener('click', loadTogglMetadata);
        tokInput.addEventListener('change', () => {
            const nextToken = tokInput.value.trim();
            this.togglConfig.token = nextToken;
            saveTogglConfig(this.togglConfig);
            if (nextToken) {
                loadTogglMetadata();
            } else {
                showToast('Cleared browser-local Toggl token', 'info');
            }
        });

        const selectedWsId = resolveTogglWorkspaceId(this.togglConfig);
        const workspaces = Array.isArray(this.togglConfig.workspaces) ? this.togglConfig.workspaces : [];
        if (workspaces.length > 0) {
            const wsField = el('label', 'field');
            wsField.appendChild(el('span', '', 'Default Workspace'));
            const wsSel = document.createElement('select');
            wsSel.id = 'tgl-ws-select';
            wsSel.className = 'text-input';
            for (const ws of workspaces) {
                const opt = document.createElement('option');
                opt.value = String(ws.id);
                opt.textContent = `${ws.name} (#${ws.id})`;
                wsSel.appendChild(opt);
            }
            if (selectedWsId && workspaces.some((w) => Number(w.id) === selectedWsId)) {
                wsSel.value = String(selectedWsId);
            }
            wsSel.addEventListener('change', () => {
                const wsObj = workspaces.find((w) => String(w.id) === wsSel.value);
                this.togglConfig.workspaceId = wsObj ? Number(wsObj.id) : null;
                this.togglConfig.workspace = wsObj ? wsObj.name : wsSel.value;
                saveTogglConfig(this.togglConfig);
                this.renderSettingsModal();
                showToast('Updated default Toggl workspace', 'info');
            });
            wsField.appendChild(wsSel);
            grid.appendChild(wsField);
        } else {
            const wsInput = this.buildField(
                grid,
                'Default Workspace ID',
                'tgl-ws',
                'text',
                this.togglConfig.workspaceId ? String(this.togglConfig.workspaceId) : this.togglConfig.workspace,
                'Numeric workspace ID (or click Load workspaces)',
            );
            wsInput.classList.add('mono-sm');
            wsInput.addEventListener('change', () => {
                const val = wsInput.value.trim();
                this.togglConfig.workspace = val;
                this.togglConfig.workspaceId = /^\d+$/.test(val) ? Number(val) : null;
                saveTogglConfig(this.togglConfig);
                showToast('Saved browser-local Toggl workspace', 'info');
            });
        }

        const wsProjects = projectsForWorkspace(this.togglConfig.projects, selectedWsId);
        if (wsProjects.length > 0) {
            const projField = el('label', 'field');
            projField.appendChild(el('span', '', 'Default Project'));
            const projSel = document.createElement('select');
            projSel.id = 'tgl-proj-select';
            projSel.className = 'text-input';
            const noneOpt = document.createElement('option');
            noneOpt.value = '';
            noneOpt.textContent = 'No project (optional)';
            projSel.appendChild(noneOpt);
            for (const p of wsProjects) {
                const opt = document.createElement('option');
                opt.value = String(p.id);
                opt.textContent = p.name;
                projSel.appendChild(opt);
            }
            const currentProjId = this.togglConfig.defaultProjectId
                || resolveTogglProjectId(this.togglConfig.defaultProject, wsProjects, selectedWsId);
            projSel.value = currentProjId && wsProjects.some((p) => Number(p.id) === Number(currentProjId))
                ? String(currentProjId)
                : '';
            projSel.addEventListener('change', () => {
                const pObj = wsProjects.find((p) => String(p.id) === projSel.value);
                this.togglConfig.defaultProjectId = pObj ? Number(pObj.id) : null;
                this.togglConfig.defaultProject = pObj ? pObj.name : '';
                saveTogglConfig(this.togglConfig);
                showToast('Updated default Toggl project', 'info');
            });
            projField.appendChild(projSel);
            grid.appendChild(projField);
        } else {
            const projInput = this.buildField(
                grid,
                'Default Project (optional)',
                'tgl-proj',
                'text',
                this.togglConfig.defaultProject,
                'cr (resolved by name once loaded)',
            );
            projInput.addEventListener('change', () => {
                this.togglConfig.defaultProject = projInput.value.trim();
                this.togglConfig.defaultProjectId = resolveTogglProjectId(
                    this.togglConfig.defaultProject,
                    this.togglConfig.projects,
                    selectedWsId,
                );
                saveTogglConfig(this.togglConfig);
                showToast('Saved browser-local Toggl project', 'info');
            });
        }

        const tagsInput = this.buildField(
            grid,
            'Default Tags',
            'tgl-tags',
            'text',
            this.togglConfig.defaultTags,
            'code-review',
            { span2: true },
        );
        tagsInput.addEventListener('change', () => {
            this.togglConfig.defaultTags = tagsInput.value.trim();
            saveTogglConfig(this.togglConfig);
            showToast('Saved browser-local Toggl tags', 'info');
        });
        wrap.appendChild(grid);

        wrap.appendChild(el('hr', 'settings-divider'));
        wrap.appendChild(el('h3', 'settings-h3', 'Reusable Toggl Entry Templates'));
        wrap.appendChild(el(
            'p',
            'muted-sm',
            'Supported placeholders: {jira}, {mr_iid}, {mr_title}, {project}, {extra}. Drag handle or arrows to reorder — the first template is pre-selected by default when logging time.',
        ));

        const tplList = el('div', 'tpl-list');
        tplList.id = 'toggl-tpl-list';
        const templates = Array.isArray(this.togglConfig.templates) ? this.togglConfig.templates : [];

        const commitTemplateOrder = (nextTemplates, focusSelector = null) => {
            this.togglConfig.templates = nextTemplates;
            saveTogglConfig(this.togglConfig);
            this.renderSettingsModal();
            if (focusSelector) {
                const targetBtn = document.querySelector(focusSelector);
                if (targetBtn && typeof targetBtn.focus === 'function') {
                    targetBtn.focus();
                }
            }
        };

        templates.forEach((tpl, idx) => {
            const row = el('div', 'tpl-row');
            row.dataset.tplId = tpl.id;

            const grip = el('span', 'tpl-drag-grip');
            grip.title = `Drag to reorder ${tpl.name}`;
            grip.setAttribute('aria-label', `Drag to reorder ${tpl.name}`);
            grip.innerHTML = '<svg width="12" height="14" viewBox="0 0 12 14" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="3" r="1.2"/><circle cx="8.5" cy="3" r="1.2"/><circle cx="3.5" cy="7" r="1.2"/><circle cx="8.5" cy="7" r="1.2"/><circle cx="3.5" cy="11" r="1.2"/><circle cx="8.5" cy="11" r="1.2"/></svg>';
            this.attachTemplateRowDrag(grip, row, tpl.id, tplList, (sourceId, targetId, placeAfter) => {
                const result = moveTogglTemplateOrder(this.togglConfig.templates, sourceId, targetId, placeAfter);
                if (result.moved) {
                    commitTemplateOrder(result.templates);
                }
            });

            const info = el('div', 'tpl-row-info');
            info.append(
                el('strong', '', tpl.name),
                ...(idx === 0 ? [el('span', 'pill-micro tpl-default-pill', 'Default')] : []),
                el('span', 'pill-micro', tpl.project),
                el('div', 'mono-sm muted-sm', `${tpl.description} · tags: ${tpl.tags || 'none'}`),
            );

            const actions = el('div', 'tpl-row-actions');
            const moveWrap = el('div', 'tpl-move-controls');

            const upBtn = el('button', 'tpl-move-btn');
            upBtn.type = 'button';
            upBtn.dataset.tplMove = 'up';
            upBtn.dataset.tplId = tpl.id;
            upBtn.title = `Move ${tpl.name} up`;
            upBtn.setAttribute('aria-label', `Move ${tpl.name} up`);
            upBtn.disabled = idx === 0;
            upBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M2.5 7.5L6 4l3.5 3.5"/></svg>';
            upBtn.addEventListener('click', () => {
                const result = stepTogglTemplateOrder(this.togglConfig.templates, tpl.id, -1);
                if (result.moved) {
                    const nextIdx = result.templates.findIndex((t) => t.id === tpl.id);
                    const nextDir = nextIdx === 0 ? 'down' : 'up';
                    commitTemplateOrder(
                        result.templates,
                        `#toggl-tpl-list .tpl-move-btn[data-tpl-id="${CSS.escape(tpl.id)}"][data-tpl-move="${nextDir}"]`,
                    );
                }
            });

            const downBtn = el('button', 'tpl-move-btn');
            downBtn.type = 'button';
            downBtn.dataset.tplMove = 'down';
            downBtn.dataset.tplId = tpl.id;
            downBtn.title = `Move ${tpl.name} down`;
            downBtn.setAttribute('aria-label', `Move ${tpl.name} down`);
            downBtn.disabled = idx === templates.length - 1;
            downBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M2.5 4.5L6 8l3.5-3.5"/></svg>';
            downBtn.addEventListener('click', () => {
                const result = stepTogglTemplateOrder(this.togglConfig.templates, tpl.id, 1);
                if (result.moved) {
                    const nextIdx = result.templates.findIndex((t) => t.id === tpl.id);
                    const nextDir = nextIdx === result.templates.length - 1 ? 'up' : 'down';
                    commitTemplateOrder(
                        result.templates,
                        `#toggl-tpl-list .tpl-move-btn[data-tpl-id="${CSS.escape(tpl.id)}"][data-tpl-move="${nextDir}"]`,
                    );
                }
            });

            moveWrap.append(upBtn, downBtn);
            actions.appendChild(moveWrap);

            if (templates.length > 1) {
                const del = el('button', 'btn btn-ghost btn-xs', 'Remove');
                del.type = 'button';
                del.dataset.tplRemove = tpl.id;
                del.addEventListener('click', () => {
                    this.togglConfig.templates = this.togglConfig.templates.filter((t) => t.id !== tpl.id);
                    saveTogglConfig(this.togglConfig);
                    this.renderSettingsModal();
                });
                actions.appendChild(del);
            }

            row.append(grip, info, actions);
            tplList.appendChild(row);
        });
        wrap.appendChild(tplList);

        const addForm = el('form', 'tpl-add-form');
        const nameIn = el('input', 'text-input');
        nameIn.type = 'text';
        nameIn.placeholder = 'Template name (e.g. Hotfix CR)';
        nameIn.required = true;
        const projIn = el('input', 'text-input');
        projIn.type = 'text';
        projIn.placeholder = 'Project (e.g. cr)';
        projIn.required = true;
        const descIn = el('input', 'text-input mono-sm');
        descIn.type = 'text';
        descIn.placeholder = 'Pattern (e.g. {jira} {extra})';
        descIn.required = true;
        const tagsIn = el('input', 'text-input');
        tagsIn.type = 'text';
        tagsIn.placeholder = 'Tags (comma-separated)';
        const addBtn = el('button', 'btn btn-primary btn-sm', 'Add template');
        addBtn.type = 'submit';
        addForm.append(nameIn, projIn, descIn, tagsIn, addBtn);
        addForm.addEventListener('submit', (e) => {
            e.preventDefault();
            this.togglConfig.templates.push({
                id: `tpl-${Date.now()}`,
                name: nameIn.value.trim(),
                project: projIn.value.trim(),
                description: descIn.value.trim(),
                tags: tagsIn.value.trim(),
            });
            saveTogglConfig(this.togglConfig);
            this.renderSettingsModal();
            showToast('Added Toggl entry template', 'ok');
        });
        wrap.appendChild(addForm);

        container.appendChild(wrap);
    }

    attachTemplateRowDrag(grip, row, tplId, listEl, onDrop) {
        let dragging = false;
        let targetId = null;
        let placeAfter = false;

        const clearMarkers = () => {
            listEl.querySelectorAll('.tpl-row').forEach((r) => {
                r.classList.remove('is-row-dragging', 'drop-above', 'drop-below');
            });
        };

        grip.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            dragging = true;
            targetId = null;
            try {
                grip.setPointerCapture(e.pointerId);
            } catch {
                // Ignore synthetic pointer events
            }
            row.classList.add('is-row-dragging');
            document.body.style.cursor = 'grabbing';
        });

        grip.addEventListener('pointermove', (e) => {
            if (!dragging) return;
            const rows = [...listEl.querySelectorAll('.tpl-row')];
            rows.forEach((r) => r.classList.remove('drop-above', 'drop-below'));
            targetId = null;
            for (const r of rows) {
                if (r === row) continue;
                const rect = r.getBoundingClientRect();
                if (e.clientY >= rect.top - 4 && e.clientY <= rect.bottom + 4) {
                    targetId = r.dataset.tplId;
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
            try {
                grip.releasePointerCapture(e.pointerId);
            } catch {
                // Ignore
            }
            clearMarkers();
            if (targetId && targetId !== tplId) {
                onDrop(tplId, targetId, placeAfter);
            }
        };

        grip.addEventListener('pointerup', end);
        grip.addEventListener('pointercancel', end);
    }

    // --- Shared Column Requests ---

    async loadColumnRequests() {
        try {
            const resp = await fetch('/api/column-requests');
            if (!resp.ok) return;
            const body = await resp.json();
            this.colRequests = Array.isArray(body.requests) ? body.requests : [];
            this.renderColRequestBadge();
            const pop = document.getElementById('col-req-popover');
            if (pop && !pop.hidden) {
                this.renderColRequestsPopover();
            }
        } catch {
            // Ignore offline errors
        }
    }

    async submitColumnRequest() {
        const nameEl = document.getElementById('col-req-name');
        const descEl = document.getElementById('col-req-desc');
        const byEl = document.getElementById('col-req-by');
        if (!nameEl || !descEl) return;

        try {
            const resp = await fetch('/api/column-requests', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    column_name: nameEl.value.trim(),
                    description: descEl.value.trim(),
                    requested_by: byEl ? byEl.value.trim() : '',
                }),
            });
            if (!resp.ok) {
                const err = await resp.json().catch(() => ({}));
                throw new Error(err.error || `HTTP ${resp.status}`);
            }
            nameEl.value = '';
            descEl.value = '';
            this.closeColumnRequestModal();
            await this.loadColumnRequests();
            showToast('Column request submitted for all team members', 'ok');
        } catch (err) {
            showToast(`Could not submit column request: ${err.message}`, 'fail');
        }
    }

    renderColRequestBadge() {
        const openReqs = this.colRequests.filter((r) => r.status === 'open');
        const wrap = document.getElementById('col-req-badge-wrap');
        const countEl = document.getElementById('col-req-count');
        const pluralEl = document.getElementById('col-req-plural');
        if (!wrap || !countEl) return;
        wrap.hidden = openReqs.length === 0;
        countEl.textContent = String(openReqs.length);
        if (pluralEl) {
            pluralEl.textContent = openReqs.length === 1 ? '' : 's';
        }
    }

    renderColRequestsPopover() {
        const pop = document.getElementById('col-req-popover');
        if (!pop) return;
        pop.textContent = '';

        const openReqs = this.colRequests.filter((r) => r.status === 'open');
        const head = el('div', 'pop-head');
        head.appendChild(el('strong', '', `Shared Column Requests (${openReqs.length})`));
        pop.appendChild(head);

        if (openReqs.length === 0) {
            pop.appendChild(el('div', 'muted-sm pop-empty', 'No pending column requests.'));
            return;
        }

        for (const req of openReqs) {
            const card = el('div', 'col-req-item');
            card.append(
                el('div', 'col-req-title', req.column_name),
                el('div', 'col-req-desc', req.description),
                el('div', 'col-req-meta', `${req.requested_by ? `Requested by ${req.requested_by}` : 'Team request'}${req.created_at ? ` · ${req.created_at}` : ''}`),
            );
            const actions = el('div', 'col-req-actions');

            const resolveBtn = el('button', 'btn btn-success btn-xs', 'Mark resolved');
            resolveBtn.type = 'button';
            resolveBtn.addEventListener('click', async (e) => {
                e.stopPropagation();
                await this.updateColumnRequest(req.id, 'resolved');
            });

            const dismissBtn = el('button', 'btn btn-ghost btn-xs', 'Dismiss');
            dismissBtn.type = 'button';
            dismissBtn.addEventListener('click', async (e) => {
                e.stopPropagation();
                await this.deleteColumnRequest(req.id);
            });

            actions.append(resolveBtn, dismissBtn);
            card.appendChild(actions);
            pop.appendChild(card);
        }
    }

    async updateColumnRequest(id, status) {
        try {
            const resp = await fetch(`/api/column-requests/${encodeURIComponent(String(id))}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ status }),
            });
            if (resp.ok) {
                await this.loadColumnRequests();
                showToast(`Marked column request as ${status}`, 'ok');
            }
        } catch {
            // Ignore network errors
        }
    }

    async deleteColumnRequest(id) {
        try {
            const resp = await fetch(`/api/column-requests/${encodeURIComponent(String(id))}`, {
                method: 'DELETE',
            });
            if (resp.ok) {
                await this.loadColumnRequests();
                showToast('Dismissed column request', 'info');
            }
        } catch {
            // Ignore network errors
        }
    }

    // --- VPN Down / GitLab Healthcheck ---

    async checkHealth(force = false) {
        try {
            if (force) {
                triggerApiShot('gitlab');
            }
            const resp = force
                ? await fetch('/api/health/gitlab/retry', { method: 'POST' })
                : await fetch('/api/health/gitlab');
            if (!resp.ok) return;
            const health = await resp.json();
            this.applyHealthState(health);
        } catch {
            // Browser-to-dashboard network hiccup: don't spuriously show GitLab VPN modal
        }
    }

    applyHealthState(health) {
        const modal = document.getElementById('vpn-modal');
        const wasDown = this.vpnDown;

        // 401/403 auth errors NEVER trigger the VPN-down popup.
        if (health.auth_error) {
            this.vpnDown = false;
            if (modal) modal.hidden = true;
            this.authBannerError = health.error || 'GitLab authentication error (401/403). Update your sync token in Settings.';
            this.renderSystemBanner();
            return;
        }

        this.authBannerError = null;

        if (health.vpn_down) {
            this.vpnDown = true;
            if (modal) {
                const urlNode = document.getElementById('vpn-gitlab-url');
                const detailNode = document.getElementById('vpn-error-detail');
                const checkedNode = document.getElementById('vpn-checked-at');
                const probeStatus = document.getElementById('vpn-probe-status');
                if (urlNode) urlNode.textContent = health.gitlab_url || 'GitLab';
                if (detailNode) detailNode.textContent = health.error || 'Network / DNS / timeout / 5xx error.';
                if (checkedNode) checkedNode.textContent = health.checked_at ? `Last check: ${health.checked_at}` : '';
                if (probeStatus) {
                    probeStatus.textContent = 'Checking every 30s while online. This dialog closes automatically once connectivity recovers.';
                }
                const settingsModal = document.getElementById('settings-modal');
                // Never cover Settings while the user is actively editing URL/credentials.
                if (!settingsModal || settingsModal.hidden) {
                    modal.hidden = false;
                }
            }
        } else {
            this.vpnDown = false;
            if (modal && !modal.hidden) {
                modal.hidden = true;
                if (wasDown) {
                    showToast('GitLab connectivity restored — VPN dialog closed.', 'ok');
                }
            }
        }

        this.renderSystemBanner();
    }

    renderSystemBanner() {
        const slot = document.getElementById('system-banner-slot');
        if (!slot) return;
        slot.textContent = '';

        if (!this.cronFailAlert && !this.authBannerError) {
            slot.hidden = true;
            return;
        }

        slot.hidden = false;
        if (this.authBannerError) {
            const bar = el('div', 'sys-alert-bar sys-alert-warn');
            const msg = el('div', 'sys-alert-text');
            msg.append(
                el('strong', '', 'GitLab auth/permission error: '),
                document.createTextNode(this.authBannerError),
            );
            const openSettings = el('button', 'btn btn-secondary btn-xs', 'Open Settings');
            openSettings.type = 'button';
            openSettings.addEventListener('click', () => this.openSettingsModal('gitlab', false));
            const dismiss = el('button', 'btn btn-ghost btn-xs', 'Dismiss');
            dismiss.type = 'button';
            dismiss.addEventListener('click', () => {
                this.authBannerError = null;
                this.renderSystemBanner();
            });
            bar.append(msg, openSettings, dismiss);
            slot.appendChild(bar);
        }

        if (this.cronFailAlert) {
            const alert = this.cronFailAlert;
            const bar = el('div', 'sys-alert-bar');
            const msg = el('div', 'sys-alert-text');
            msg.append(
                el('strong', '', `Scheduled cron failed (${alert.job}${alert.time ? ` · ${alert.time}` : ''}): `),
                document.createTextNode(alert.reason),
            );
            const retryBtn = el('button', 'btn btn-secondary btn-xs', 'Run sync now');
            retryBtn.type = 'button';
            retryBtn.addEventListener('click', () => {
                this.dismissCronFailAlert(alert.jobKey || null);
                this.onTriggerRefresh('incremental');
            });
            const dismissBtn = el('button', 'btn btn-ghost btn-xs', 'Dismiss');
            dismissBtn.type = 'button';
            dismissBtn.addEventListener('click', () => {
                this.dismissCronFailAlert(alert.jobKey || null);
            });
            bar.append(msg, retryBtn, dismissBtn);
            slot.appendChild(bar);
        }
    }

    stopShortcutRecording() {
        if (this.boundShortcutCapture) {
            window.removeEventListener('keydown', this.boundShortcutCapture, true);
            this.boundShortcutCapture = null;
        }
        this.recordingShortcutAction = null;
    }

    startShortcutRecording(actionId) {
        this.stopShortcutRecording();
        this.recordingShortcutAction = actionId;
        this.shortcutConflictWarning = null;

        this.boundShortcutCapture = (e) => {
            if (!this.recordingShortcutAction) return;
            e.preventDefault();
            e.stopPropagation();

            if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
                this.stopShortcutRecording();
                this.renderSettingsModal();
                return;
            }

            const combo = eventToKeyCombo(e);
            if (!combo) return; // Ignore bare modifier presses

            const currentAction = this.recordingShortcutAction;
            const conflicts = findShortcutConflicts(this.shortcuts, currentAction, combo);
            const nextMap = { ...this.shortcuts };

            // Keep ArrowDown/ArrowUp smooth companion when binding a letter for scrollDown/scrollUp
            if (currentAction === 'scrollDown' && combo !== 'ArrowDown') {
                nextMap[currentAction] = [combo, 'ArrowDown'];
            } else if (currentAction === 'scrollUp' && combo !== 'ArrowUp') {
                nextMap[currentAction] = [combo, 'ArrowUp'];
            } else {
                nextMap[currentAction] = [combo];
            }

            this.shortcuts = saveShortcuts(nextMap);
            this.stopShortcutRecording();
            if (conflicts.length > 0) {
                const names = conflicts.map((c) => c.label).join(', ');
                this.shortcutConflictWarning = `Key "${formatKeyCombo(combo)}" is also bound to: ${names}.`;
            } else {
                this.shortcutConflictWarning = null;
            }
            this.onShortcutsChanged(this.shortcuts);
            this.renderSettingsModal();
        };

        window.addEventListener('keydown', this.boundShortcutCapture, true);
        this.renderSettingsModal();
    }

    renderSettingsShortcuts(container) {
        this.shortcuts = loadShortcuts();

        const wrap = el('div', 'settings-section');
        const topRow = el('div', 'settings-head-row');
        const headingGroup = el('div', '');
        headingGroup.append(
            el('h3', 'settings-h3', 'CR Viewer Keyboard Shortcuts'),
            el('p', 'muted-sm', 'Click Record on any action and press a key or modifier combo (e.g. Ctrl+d, Shift+n). Press Esc to cancel recording. Stored in this browser.'),
        );
        const resetAllBtn = el('button', 'btn btn-secondary btn-xs', 'Reset to defaults');
        resetAllBtn.id = 'btn-shortcuts-reset';
        resetAllBtn.type = 'button';
        resetAllBtn.addEventListener('click', () => {
            this.stopShortcutRecording();
            this.shortcutConflictWarning = null;
            this.shortcuts = resetShortcuts();
            this.onShortcutsChanged(this.shortcuts);
            this.renderSettingsModal();
            showToast('Keyboard shortcuts reset to defaults.', 'info');
        });
        topRow.append(headingGroup, resetAllBtn);
        wrap.appendChild(topRow);

        if (this.shortcutConflictWarning) {
            const warn = el('div', 'cr-banner is-warn');
            warn.id = 'shortcut-conflict-warning';
            warn.setAttribute('role', 'alert');
            warn.textContent = this.shortcutConflictWarning;
            wrap.appendChild(warn);
        }

        const list = el('div', 'shortcut-list');
        list.id = 'settings-shortcut-list';

        for (const action of CR_SHORTCUT_ACTIONS) {
            const isRecording = this.recordingShortcutAction === action.id;
            const boundKeys = Array.isArray(this.shortcuts[action.id]) ? this.shortcuts[action.id] : [];
            const row = el('div', `shortcut-row ${isRecording ? 'is-recording' : ''}`);
            row.dataset.shortcutAction = action.id;

            const labelCol = el('div', 'shortcut-label-col');
            labelCol.appendChild(el('span', 'shortcut-label', action.label));
            const defaultLabel = action.defaults.map(formatKeyCombo).join(' / ');
            labelCol.appendChild(el('span', 'muted-xs mono-xs', `Default: ${defaultLabel}`));

            const keysCol = el('div', 'shortcut-keys-col');
            if (isRecording) {
                keysCol.appendChild(el('span', 'shortcut-recording-pill mono-xs', 'Press key… (Esc cancels)'));
            } else if (boundKeys.length === 0) {
                keysCol.appendChild(el('span', 'muted-xs', 'Unbound'));
            } else {
                boundKeys.forEach((combo, idx) => {
                    if (idx > 0) keysCol.appendChild(el('span', 'muted-xs', '/'));
                    const kbd = document.createElement('kbd');
                    kbd.textContent = formatKeyCombo(combo);
                    keysCol.appendChild(kbd);
                });
            }

            const actionsCol = el('div', 'shortcut-actions-col');
            const recBtn = el('button', `btn ${isRecording ? 'btn-primary' : 'btn-secondary'} btn-xs`, isRecording ? 'Cancel' : 'Record…');
            recBtn.type = 'button';
            recBtn.dataset.recordAction = action.id;
            recBtn.addEventListener('click', () => {
                if (isRecording) {
                    this.stopShortcutRecording();
                    this.renderSettingsModal();
                } else {
                    this.startShortcutRecording(action.id);
                }
            });

            const clearBtn = el('button', 'btn btn-ghost btn-xs', 'Clear');
            clearBtn.type = 'button';
            clearBtn.disabled = boundKeys.length === 0;
            clearBtn.addEventListener('click', () => {
                this.stopShortcutRecording();
                this.shortcutConflictWarning = null;
                this.shortcuts = saveShortcuts({ ...this.shortcuts, [action.id]: [] });
                this.onShortcutsChanged(this.shortcuts);
                this.renderSettingsModal();
            });

            const defBtn = el('button', 'btn btn-ghost btn-xs', 'Default');
            defBtn.type = 'button';
            const isDefault = JSON.stringify(boundKeys) === JSON.stringify(DEFAULT_CR_SHORTCUTS[action.id]);
            defBtn.disabled = isDefault;
            defBtn.addEventListener('click', () => {
                this.stopShortcutRecording();
                this.shortcutConflictWarning = null;
                this.shortcuts = saveShortcuts({ ...this.shortcuts, [action.id]: [...action.defaults] });
                this.onShortcutsChanged(this.shortcuts);
                this.renderSettingsModal();
            });

            actionsCol.append(recBtn, clearBtn, defBtn);
            row.append(labelCol, keysCol, actionsCol);
            list.appendChild(row);
        }

        wrap.appendChild(list);
        container.appendChild(wrap);
    }

    buildField(parent, labelText, id, type, value, placeholder, options = {}) {
        const label = el('label', options.span2 ? 'field field-span-2' : 'field');
        label.appendChild(el('span', '', labelText));
        const input = document.createElement('input');
        input.id = id;
        input.type = type;
        input.className = 'text-input';
        input.value = value;
        if (placeholder) input.placeholder = placeholder;
        label.appendChild(input);
        if (options.hint) {
            label.appendChild(el('small', 'field-hint', options.hint));
        }
        parent.appendChild(label);
        return input;
    }
}
