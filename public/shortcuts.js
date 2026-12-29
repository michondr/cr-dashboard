// Customizable CR Viewer keyboard shortcuts & smooth 60fps key-held scroll math.
// Pure module (no required DOM globals) so every helper is unit-testable in Node.

const STORAGE_KEY = 'cr-dashboard-shortcuts-v1';

export const CR_SHORTCUT_ACTIONS = [
    { id: 'scrollDown', label: 'Scroll down (smooth hold)', defaults: ['j', 'ArrowDown'] },
    { id: 'scrollUp', label: 'Scroll up (smooth hold)', defaults: ['k', 'ArrowUp'] },
    { id: 'halfPageDown', label: 'Half-page down', defaults: ['Ctrl+d'] },
    { id: 'halfPageUp', label: 'Half-page up', defaults: ['Ctrl+u'] },
    { id: 'nextFile', label: 'Next file', defaults: ['n'] },
    { id: 'prevFile', label: 'Previous file', defaults: ['p'] },
    { id: 'nextCommit', label: 'Next commit', defaults: [']'] },
    { id: 'prevCommit', label: 'Previous commit', defaults: ['['] },
    { id: 'jumpToCheckpoint', label: 'Jump to last saved checkpoint', defaults: ["'"] },
    { id: 'toggleDiffLayout', label: 'Toggle Unified / Side-by-side', defaults: ['s'] },
    { id: 'toggleDiffMode', label: 'Toggle Commit-by-commit / Squashed', defaults: ['c'] },
    { id: 'toggleSeenCurrent', label: 'Toggle Seen on current file', defaults: ['v'] },
    { id: 'copyBranchName', label: 'Copy source branch name', defaults: ['b'] },
    { id: 'backToBoard', label: 'Back to board / close help', defaults: ['Escape'] },
    { id: 'showHelp', label: 'Toggle shortcuts help', defaults: ['?'] },
];

export const DEFAULT_CR_SHORTCUTS = Object.fromEntries(
    CR_SHORTCUT_ACTIONS.map((a) => [a.id, [...a.defaults]]),
);

const BARE_MODIFIERS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'AltGraph']);

function getLocalStorage() {
    return typeof window !== 'undefined' ? window.localStorage : null;
}

/**
 * Normalizes a key string like `"ctrl+D"` or `"ArrowDown"` into canonical form.
 */
export function normalizeKeyCombo(raw) {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';

    const parts = trimmed.split('+').map((p) => p.trim()).filter(Boolean);
    if (parts.length === 0) return '';

    let ctrl = false;
    let alt = false;
    let shift = false;
    let meta = false;
    let key = '';

    for (let i = 0; i < parts.length; i++) {
        const token = parts[i];
        const lower = token.toLowerCase();
        if (i < parts.length - 1) {
            if (lower === 'ctrl' || lower === 'control') { ctrl = true; continue; }
            if (lower === 'alt' || lower === 'option') { alt = true; continue; }
            if (lower === 'shift') { shift = true; continue; }
            if (lower === 'meta' || lower === 'cmd' || lower === 'command') { meta = true; continue; }
        }
        key = token;
    }

    if (!key || BARE_MODIFIERS.has(key)) return '';

    const keyLower = key.toLowerCase();
    if (keyLower === 'esc' || keyLower === 'escape') key = 'Escape';
    else if (keyLower === 'arrowdown' || keyLower === 'down') key = 'ArrowDown';
    else if (keyLower === 'arrowup' || keyLower === 'up') key = 'ArrowUp';
    else if (keyLower === 'arrowleft' || keyLower === 'left') key = 'ArrowLeft';
    else if (keyLower === 'arrowright' || keyLower === 'right') key = 'ArrowRight';
    else if (keyLower === 'space' || key === ' ') key = 'Space';
    else if (key.length === 1 && /[a-z]/i.test(key)) {
        key = key.toLowerCase();
    }

    // For non-alphabetic shifted symbols like `?`, `[`, `]`, ignore redundant Shift prefix
    const isAlpha = key.length === 1 && /[a-z]/.test(key);
    const isSpecialNav = key.startsWith('Arrow') || key === 'Escape' || key === 'Space' || key === 'Enter' || key === 'Tab';

    const mods = [];
    if (ctrl) mods.push('Ctrl');
    if (alt) mods.push('Alt');
    if (meta) mods.push('Meta');
    if (shift && (isAlpha || isSpecialNav)) mods.push('Shift');

    return [...mods, key].join('+');
}

/**
 * Converts a browser KeyboardEvent into a canonical combo string, or `null`
 * for bare modifier key presses.
 */
export function eventToKeyCombo(e) {
    if (!e || typeof e.key !== 'string' || BARE_MODIFIERS.has(e.key)) {
        return null;
    }
    const rawKey = e.key === ' ' ? 'Space' : e.key;
    const isAlpha = rawKey.length === 1 && /[a-z]/i.test(rawKey);
    const isSpecial = rawKey.startsWith('Arrow') || rawKey === 'Escape' || rawKey === 'Space' || rawKey === 'Enter' || rawKey === 'Tab';
    const mods = [];
    if (e.ctrlKey) mods.push('Ctrl');
    if (e.altKey) mods.push('Alt');
    if (e.metaKey) mods.push('Meta');
    if (e.shiftKey && (isAlpha || isSpecial)) mods.push('Shift');
    const keyPart = isAlpha ? rawKey.toLowerCase() : rawKey;
    const combo = normalizeKeyCombo([...mods, keyPart].join('+'));
    return combo || null;
}

export function loadShortcuts(storage = getLocalStorage()) {
    const base = {};
    for (const action of CR_SHORTCUT_ACTIONS) {
        base[action.id] = [...action.defaults];
    }
    try {
        const raw = storage ? storage.getItem(STORAGE_KEY) : null;
        if (!raw) return base;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return base;
        const hadSavedCopyBranch = Array.isArray(parsed.copyBranchName);
        for (const action of CR_SHORTCUT_ACTIONS) {
            if (Array.isArray(parsed[action.id])) {
                base[action.id] = [...new Set(parsed[action.id].map(normalizeKeyCombo).filter(Boolean))];
            }
        }
        // Seamless migration for users who saved shortcuts before `copyBranchName`
        // claimed default `b`: strip legacy `b` from untouched `backToBoard` default.
        if (
            !hadSavedCopyBranch
            && Array.isArray(base.backToBoard)
            && base.backToBoard.length === 2
            && base.backToBoard.includes('Escape')
            && base.backToBoard.includes('b')
        ) {
            base.backToBoard = ['Escape'];
        }
    } catch {
        // Ignore storage errors
    }
    return base;
}

export function saveShortcuts(shortcuts, storage = getLocalStorage()) {
    const clean = {};
    for (const action of CR_SHORTCUT_ACTIONS) {
        const list = shortcuts && Array.isArray(shortcuts[action.id])
            ? shortcuts[action.id]
            : action.defaults;
        clean[action.id] = [...new Set(list.map(normalizeKeyCombo).filter(Boolean))];
    }
    try {
        if (storage) {
            storage.setItem(STORAGE_KEY, JSON.stringify(clean));
        }
    } catch {
        // Ignore storage errors
    }
    return clean;
}

export function resetShortcuts(storage = getLocalStorage()) {
    const defaults = {};
    for (const action of CR_SHORTCUT_ACTIONS) {
        defaults[action.id] = [...action.defaults];
    }
    return saveShortcuts(defaults, storage);
}

/**
 * Matches a KeyboardEvent against active shortcut bindings and returns the
 * matching action ID (or `null` if unbound).
 */
export function matchShortcutAction(e, shortcuts) {
    const combo = eventToKeyCombo(e);
    if (!combo) return null;
    const map = shortcuts || DEFAULT_CR_SHORTCUTS;
    for (const action of CR_SHORTCUT_ACTIONS) {
        const list = Array.isArray(map[action.id]) ? map[action.id] : [];
        if (list.includes(combo)) {
            return action.id;
        }
    }
    return null;
}

/**
 * Finds other actions that currently bind `combo` (for inline Settings warnings).
 */
export function findShortcutConflicts(shortcuts, actionId, combo) {
    const norm = normalizeKeyCombo(combo);
    if (!norm) return [];
    const map = shortcuts || DEFAULT_CR_SHORTCUTS;
    const conflicts = [];
    for (const action of CR_SHORTCUT_ACTIONS) {
        if (action.id === actionId) continue;
        const list = Array.isArray(map[action.id]) ? map[action.id] : [];
        if (list.includes(norm)) {
            conflicts.push({ actionId: action.id, label: action.label });
        }
    }
    return conflicts;
}

export function formatKeyCombo(combo) {
    const norm = normalizeKeyCombo(combo);
    if (!norm) return '';
    return norm
        .replace(/\bArrowDown\b/g, '↓')
        .replace(/\bArrowUp\b/g, '↑')
        .replace(/\bArrowLeft\b/g, '←')
        .replace(/\bArrowRight\b/g, '→')
        .replace(/\bEscape\b/g, 'Esc');
}

/**
 * Computes the per-frame pixel delta for silky-smooth 60-120fps key-held scrolling
 * using real elapsed frame time (`dtMs`, clamped to 50ms) and a subtle ease-in ramp.
 */
export function computeSmoothScrollStep(
    heldMs,
    dtMs,
    direction,
    { minSpeedPxSec = 520, maxSpeedPxSec = 1080, rampMs = 180 } = {},
) {
    const dir = direction > 0 ? 1 : direction < 0 ? -1 : 0;
    if (dir === 0) return 0;
    const dt = Math.min(50, Math.max(0, Number(dtMs) || 0));
    if (dt <= 0) return 0;
    const held = Math.max(0, Number(heldMs) || 0);
    const t = rampMs > 0 ? Math.min(1, held / rampMs) : 1;
    // Ease-out quad ramp from minSpeedPxSec up to maxSpeedPxSec
    const speed = minSpeedPxSec + (maxSpeedPxSec - minSpeedPxSec) * (t * (2 - t));
    return dir * speed * (dt / 1000);
}
