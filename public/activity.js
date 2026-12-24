// Live pull indicator and independent transient API "shot" bubbles
// ("GitLab called" and "Toggl called") next to the online users counter.

const SHOT_DURATION_MS = 1600;
const LOCAL_COALESCE_MS = 180;

const shotTimers = {
    gitlab: null,
    toggl: null,
};

const lastShotAt = {
    gitlab: 0,
    toggl: 0,
};

const pullState = {
    active: false,
    total: 0,
    done: 0,
    mode: 'incremental',
};

/**
 * Formats the compact live pull indicator label from current sync progress.
 */
export function formatPullLabel({ active, total = 0, done = 0, mode = 'incremental' } = {}) {
    if (!active) {
        return 'Syncing…';
    }
    if (total > 0) {
        const clampedDone = Math.min(total, Math.max(0, done));
        return mode === 'full'
            ? `Full sync ${clampedDone}/${total}`
            : `Syncing ${clampedDone}/${total}`;
    }
    return mode === 'full' ? 'Full sync…' : 'Syncing…';
}

export function setPullActivity({ active, total, done, mode } = {}) {
    pullState.active = Boolean(active);
    if (typeof total === 'number' && total >= 0) {
        pullState.total = total;
    }
    if (typeof done === 'number' && done >= 0) {
        pullState.done = done;
    }
    if (typeof mode === 'string' && mode) {
        pullState.mode = mode;
    }
    if (!pullState.active) {
        pullState.total = 0;
        pullState.done = 0;
        pullState.mode = 'incremental';
    }

    if (typeof document === 'undefined') {
        return;
    }
    const pill = document.getElementById('pull-indicator');
    const label = document.getElementById('pull-indicator-label');
    if (label) {
        label.textContent = formatPullLabel(pullState);
    }
    if (pill) {
        pill.dataset.active = pullState.active ? 'true' : 'false';
        pill.setAttribute('aria-hidden', pullState.active ? 'false' : 'true');
    }
}

export function bumpPullDone() {
    if (!pullState.active) {
        return;
    }
    setPullActivity({
        active: true,
        total: pullState.total,
        done: pullState.done + 1,
        mode: pullState.mode,
    });
}

/**
 * Fires an independent pop-and-fade shot bubble for either 'gitlab' or 'toggl'.
 * Both bubbles manage their own DOM node and timers independently so they can
 * appear and fade out simultaneously without clobbering each other.
 */
export function triggerApiShot(service, { nowMs = Date.now(), force = false } = {}) {
    const key = service === 'toggl' ? 'toggl' : 'gitlab';
    if (!force && (nowMs - lastShotAt[key]) < LOCAL_COALESCE_MS) {
        return false;
    }
    lastShotAt[key] = nowMs;

    if (typeof document === 'undefined') {
        return true;
    }

    const node = document.getElementById(key === 'toggl' ? 'shot-toggl' : 'shot-gitlab');
    if (!node) {
        return false;
    }

    if (shotTimers[key] !== null) {
        clearTimeout(shotTimers[key]);
        shotTimers[key] = null;
    }

    node.classList.remove('is-firing');
    // Force reflow so rapid consecutive calls cleanly restart the CSS animation.
    void node.offsetWidth;
    node.dataset.active = 'true';
    node.classList.add('is-firing');

    shotTimers[key] = setTimeout(() => {
        node.classList.remove('is-firing');
        node.dataset.active = 'false';
        shotTimers[key] = null;
    }, SHOT_DURATION_MS);

    return true;
}

export function resetActivityStateForTest() {
    for (const key of ['gitlab', 'toggl']) {
        if (shotTimers[key] !== null) {
            clearTimeout(shotTimers[key]);
            shotTimers[key] = null;
        }
        lastShotAt[key] = 0;
    }
    pullState.active = false;
    pullState.total = 0;
    pullState.done = 0;
    pullState.mode = 'incremental';
}
