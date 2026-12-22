// Persisted CR Viewer & Minimap preferences (localStorage only).

export const VIEWER_PREFS_KEY = 'cr-dashboard-viewer-prefs-v4';

export const DEFAULT_VIEWER_PREFS = {
    minimapPosition: 'right', // 'left' | 'right' | 'hidden'
    defaultDiffMode: 'commits', // 'commits' | 'squashed'
    diffLayout: 'unified', // 'unified' | 'split'
    testPlacement: 'end', // 'end' | 'start'
    testPatterns: ['tests/', '*Test.*', '*.spec.*', '*.test.*'],
};

function getLocalStorage() {
    return typeof window !== 'undefined' ? window.localStorage : null;
}

export function loadViewerPrefs(storage = getLocalStorage()) {
    try {
        const raw = storage ? storage.getItem(VIEWER_PREFS_KEY) : null;
        if (!raw) {
            return { ...DEFAULT_VIEWER_PREFS, testPatterns: [...DEFAULT_VIEWER_PREFS.testPatterns] };
        }
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') {
            return { ...DEFAULT_VIEWER_PREFS, testPatterns: [...DEFAULT_VIEWER_PREFS.testPatterns] };
        }
        return {
            minimapPosition: ['left', 'right', 'hidden'].includes(parsed.minimapPosition)
                ? parsed.minimapPosition
                : DEFAULT_VIEWER_PREFS.minimapPosition,
            defaultDiffMode: parsed.defaultDiffMode === 'squashed' ? 'squashed' : 'commits',
            diffLayout: parsed.diffLayout === 'split' ? 'split' : 'unified',
            testPlacement: parsed.testPlacement === 'start' ? 'start' : 'end',
            testPatterns: Array.isArray(parsed.testPatterns) && parsed.testPatterns.length > 0
                ? parsed.testPatterns.filter((p) => typeof p === 'string' && p.trim() !== '')
                : [...DEFAULT_VIEWER_PREFS.testPatterns],
        };
    } catch {
        return { ...DEFAULT_VIEWER_PREFS, testPatterns: [...DEFAULT_VIEWER_PREFS.testPatterns] };
    }
}

export function saveViewerPrefs(prefs, storage = getLocalStorage()) {
    const normalized = {
        minimapPosition: ['left', 'right', 'hidden'].includes(prefs.minimapPosition)
            ? prefs.minimapPosition
            : DEFAULT_VIEWER_PREFS.minimapPosition,
        defaultDiffMode: prefs.defaultDiffMode === 'squashed' ? 'squashed' : 'commits',
        diffLayout: prefs.diffLayout === 'split' ? 'split' : 'unified',
        testPlacement: prefs.testPlacement === 'start' ? 'start' : 'end',
        testPatterns: Array.isArray(prefs.testPatterns) && prefs.testPatterns.length > 0
            ? prefs.testPatterns.filter((p) => typeof p === 'string' && p.trim() !== '')
            : [...DEFAULT_VIEWER_PREFS.testPatterns],
    };
    try {
        if (storage) {
            storage.setItem(VIEWER_PREFS_KEY, JSON.stringify(normalized));
        }
    } catch {
        // Ignore storage errors
    }
    return normalized;
}

/**
 * Pure helper to pair unified diff lines into aligned left/right rows
 * for Side-by-side layout.
 */
export function buildSplitHunkPairs(lines) {
    const pairs = [];
    let i = 0;
    while (i < lines.length) {
        if (lines[i].type === 'ctx') {
            pairs.push({ left: lines[i], right: lines[i] });
            i += 1;
            continue;
        }
        const dels = [];
        const adds = [];
        while (i < lines.length && lines[i].type === 'del') {
            dels.push(lines[i]);
            i += 1;
        }
        while (i < lines.length && lines[i].type === 'add') {
            adds.push(lines[i]);
            i += 1;
        }
        const count = Math.max(dels.length, adds.length);
        for (let k = 0; k < count; k++) {
            pairs.push({ left: dels[k] || null, right: adds[k] || null });
        }
    }
    return pairs;
}

/**
 * Pure client-side test-file matcher matching backend GitDiffParser::isTestFile.
 */
export function isTestFilePath(filePath, patterns = DEFAULT_VIEWER_PREFS.testPatterns) {
    const normalized = String(filePath || '').replaceAll('\\', '/').replace(/^\/+/, '');
    const lowerPath = normalized.toLowerCase();
    const base = normalized.split('/').pop() || '';
    const lowerBase = base.toLowerCase();

    for (const raw of patterns || DEFAULT_VIEWER_PREFS.testPatterns) {
        const p = String(raw || '').trim();
        if (!p) continue;
        if (p.length >= 2 && p.startsWith('/') && p.endsWith('/')) {
            try {
                if (new RegExp(p.slice(1, -1), 'i').test(normalized)) {
                    return true;
                }
            } catch {
                // Ignore invalid regex
            }
            continue;
        }
        const clean = p.replaceAll('\\', '/').replace(/^\/+/, '').toLowerCase();
        if (clean.endsWith('/')) {
            if (lowerPath.startsWith(clean) || lowerPath.includes(`/${clean}`)) {
                return true;
            }
            continue;
        }
        const escaped = clean.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.');
        const re = new RegExp(`^${escaped}$`, 'i');
        if (re.test(lowerBase) || re.test(lowerPath)) {
            return true;
        }
    }
    return false;
}

/**
 * Splits commit/MR files into ordered primary & secondary groups according to
 * `testPlacement` ('end' = production -> TESTS START -> tests;
 * 'start' = tests -> TESTS END · PRODUCTION CODE -> production).
 */
export function orderCommitFiles(files, testPatterns, testPlacement = 'end', commitTag = '') {
    const allFiles = Array.isArray(files) ? files : [];
    const prodFiles = allFiles.filter((f) => !(f.is_test ?? isTestFilePath(f.path, testPatterns)));
    const testFiles = allFiles.filter((f) => Boolean(f.is_test ?? isTestFilePath(f.path, testPatterns)));
    const suffix = commitTag ? ` in ${commitTag}` : '';

    if (testPlacement === 'start') {
        const showSeparator = testFiles.length > 0 && prodFiles.length > 0;
        const separatorLabel = showSeparator
            ? `TESTS END · PRODUCTION CODE · ${prodFiles.length} ${prodFiles.length === 1 ? 'file' : 'files'}${suffix}`
            : null;
        return {
            first: testFiles,
            firstIsTest: true,
            second: prodFiles,
            secondIsTest: false,
            separatorLabel,
            prodFiles,
            testFiles,
        };
    }

    const showSeparator = testFiles.length > 0;
    const separatorLabel = showSeparator
        ? `TESTS START · ${testFiles.length} test ${testFiles.length === 1 ? 'file' : 'files'}${suffix}`
        : null;
    return {
        first: prodFiles,
        firstIsTest: false,
        second: testFiles,
        secondIsTest: true,
        separatorLabel,
        prodFiles,
        testFiles,
    };
}
