// Pure DOM virtualization & lazy-chunk scheduling helpers for the Smooth CR Viewer.
// Keeps the browser DOM footprint tiny (only a bounded window of files mounted)
// even on 50–200+ file merge requests with thousands of diff lines.

export const INITIAL_MANIFEST_FILES = 4;
export const FETCH_BATCH_SIZE = 4;
export const DEFAULT_MAX_MOUNTED_FILES = 10;

/**
 * Estimates a file diff body height in pixels from lightweight manifest stats
 * before the file's diff lines are hydrated for the first time.
 */
export function estimateFileBodyHeight(fileMeta, layout = 'unified') {
    if (!fileMeta || typeof fileMeta !== 'object') {
        return 140;
    }
    const rawEst = Number(fileMeta.estimated_lines);
    const lines = Number.isFinite(rawEst) && rawEst > 0
        ? rawEst
        : Math.max(6, (Number(fileMeta.additions) || 0) + (Number(fileMeta.deletions) || 0) + 8);
    const perLine = layout === 'split' ? 19 : 21;
    // Cap initial estimate so huge generated files don't distort scrollbars before measurement
    return Math.min(2200, Math.max(84, Math.round(lines * perLine + 38)));
}

/**
 * Computes which file keys should currently have mounted diff line DOM nodes.
 *
 * @param {Array<{key: string, top: number, height: number, pinned?: boolean, seen?: boolean}>} items
 * @param {number} scrollTop
 * @param {number} viewportHeight
 * @param {number} overscanPx
 * @param {number} maxMounted
 * @returns {Set<string>}
 */
export function computeVirtualWindow(
    items,
    scrollTop,
    viewportHeight,
    overscanPx = 900,
    maxMounted = DEFAULT_MAX_MOUNTED_FILES,
) {
    const mounted = new Set();
    if (!Array.isArray(items) || items.length === 0) {
        return mounted;
    }

    const viewH = Math.max(200, Number(viewportHeight) || 800);
    const overscan = Math.max(200, Number(overscanPx) || 900);
    const windowTop = scrollTop - overscan;
    const windowBottom = scrollTop + viewH + overscan;
    const viewportCenter = scrollTop + viewH * 0.5;

    const candidates = [];
    for (const item of items) {
        if (!item || !item.key) continue;
        if (item.pinned) {
            mounted.add(item.key);
            continue;
        }
        if (item.seen) {
            // Seen & collapsed files never need diff line DOM nodes mounted
            continue;
        }
        const top = Number(item.top) || 0;
        const height = Math.max(24, Number(item.height) || 84);
        const bottom = top + height;
        if (bottom >= windowTop && top <= windowBottom) {
            const center = top + height * 0.5;
            const distance = Math.abs(center - viewportCenter);
            candidates.push({ key: item.key, distance });
        }
    }

    const cap = Math.max(1, Number(maxMounted) || DEFAULT_MAX_MOUNTED_FILES);
    if (candidates.length > cap) {
        candidates.sort((a, b) => a.distance - b.distance);
        candidates.length = cap;
    }

    for (const c of candidates) {
        mounted.add(c.key);
    }

    return mounted;
}

/**
 * Picks the next small batch of unloaded files to fetch (grouped by commitSha
 * so a single targeted `git` command serves the whole batch), strictly
 * prioritizing `priorityKeys` (visible / jumped-to / checkpoint files) over
 * sequential background preloading.
 *
 * @param {Array<{key: string, commitSha: string, path: string, oldPath?: string|null}>} orderedItems
 * @param {Set<string>|Map<string, any>} loadedKeys
 * @param {Set<string>} inFlightKeys
 * @param {Iterable<string>} priorityKeys
 * @param {number} batchSize
 * @returns {{ commitSha: string, items: Array<{key: string, commitSha: string, path: string, oldPath?: string|null}>, isPriority: boolean } | null}
 */
export function pickNextFetchBatch(
    orderedItems,
    loadedKeys,
    inFlightKeys,
    priorityKeys = [],
    batchSize = FETCH_BATCH_SIZE,
) {
    if (!Array.isArray(orderedItems) || orderedItems.length === 0) {
        return null;
    }
    const isLoaded = (k) => (loadedKeys && typeof loadedKeys.has === 'function' ? loadedKeys.has(k) : false);
    const isBusy = (k) => (inFlightKeys && typeof inFlightKeys.has === 'function' ? inFlightKeys.has(k) : false);
    const byKey = new Map(orderedItems.map((it) => [it.key, it]));
    const limit = Math.max(1, Number(batchSize) || FETCH_BATCH_SIZE);

    // 1. Drain priority queue first (anchor commit = first unloaded priority item)
    let anchor = null;
    let isPriority = false;
    for (const pk of priorityKeys || []) {
        if (isLoaded(pk) || isBusy(pk)) continue;
        const item = byKey.get(pk);
        if (item) {
            anchor = item;
            isPriority = true;
            break;
        }
    }

    // 2. Otherwise pick first unloaded item sequentially for gentle background preload
    if (!anchor) {
        for (const item of orderedItems) {
            if (!isLoaded(item.key) && !isBusy(item.key)) {
                anchor = item;
                break;
            }
        }
    }

    if (!anchor) {
        return null;
    }

    const commitSha = anchor.commitSha;
    const chosen = [anchor];
    const chosenSet = new Set([anchor.key]);

    // Fill remaining batch slots from same commit: other priority keys first, then neighbors
    if (isPriority) {
        for (const pk of priorityKeys || []) {
            if (chosen.length >= limit) break;
            if (chosenSet.has(pk) || isLoaded(pk) || isBusy(pk)) continue;
            const item = byKey.get(pk);
            if (item && item.commitSha === commitSha) {
                chosen.push(item);
                chosenSet.add(item.key);
            }
        }
    }

    const anchorIdx = orderedItems.findIndex((it) => it.key === anchor.key);
    if (anchorIdx >= 0 && chosen.length < limit) {
        for (let i = anchorIdx + 1; i < orderedItems.length && chosen.length < limit; i++) {
            const cand = orderedItems[i];
            if (cand.commitSha !== commitSha) break;
            if (chosenSet.has(cand.key) || isLoaded(cand.key) || isBusy(cand.key)) continue;
            chosen.push(cand);
            chosenSet.add(cand.key);
        }
    }

    return { commitSha, items: chosen, isPriority };
}

/**
 * Pure helper computing which file paths should be auto-marked as Seen during
 * downward scrolling:
 *  1. Standard scroll-past: any hydrated file whose bottom scrolled past the
 *     top sticky reading threshold (ignoring upward scroll & large teleports).
 *  2. Bottom-of-diff trailing files: once the user scrolls down to the very
 *     bottom of a scrollable diff (`scrollTop + clientHeight >= scrollHeight - bottomThresholdPx`)
 *     AND every trailing visible file is hydrated (not a loading skeleton),
 *     marks all visible trailing files down to the end of the diff.
 *
 * Always skips files already present in `seenFiles` or `manuallyUnchecked`.
 *
 * @param {{
 *   items: Array<{key: string, path: string, blobSha?: string, top: number, height: number, stickyOffset?: number, isHydrated?: boolean}>,
 *   scrollTop: number,
 *   prevScrollTop: number,
 *   clientHeight: number,
 *   scrollHeight: number,
 *   seenFiles?: Record<string, any>,
 *   manuallyUnchecked?: Set<string>,
 *   cachedKeys?: Set<string>|Map<string, any>,
 *   bottomThresholdPx?: number,
 *   includeBottomTrailing?: boolean,
 * }} params
 * @returns {{ toMark: Array<{path: string, blobSha: string}>, atBottom: boolean }}
 */
export function collectAutoSeenItems({
    items,
    scrollTop,
    prevScrollTop,
    clientHeight,
    scrollHeight,
    seenFiles = {},
    manuallyUnchecked = new Set(),
    cachedKeys = new Set(),
    bottomThresholdPx = 32,
    includeBottomTrailing = false,
}) {
    if (!Array.isArray(items) || items.length === 0) {
        return { toMark: [], atBottom: false };
    }
    const curTop = Math.max(0, Number(scrollTop) || 0);
    const prevTop = Math.max(0, Number(prevScrollTop) || 0);
    const delta = curTop - prevTop;
    const viewH = Math.max(200, Number(clientHeight) || 800);
    const totalH = Math.max(0, Number(scrollHeight) || 0);
    const isScrollable = totalH > viewH + 8;
    const atBottom = isScrollable && (curTop + viewH >= totalH - Math.max(0, Number(bottomThresholdPx) || 32));

    const isCached = (k) => (cachedKeys && typeof cachedKeys.has === 'function' ? cachedKeys.has(k) : false);
    const seen = seenFiles || {};
    const unchecked = manuallyUnchecked || new Set();

    const markedPaths = new Set();
    const toMark = [];
    const addCandidate = (item) => {
        if (!item || !item.path || markedPaths.has(item.path)) return;
        if (seen[item.path] || unchecked.has(item.path)) return;
        markedPaths.add(item.path);
        toMark.push({ path: item.path, blobSha: item.blobSha || '' });
    };

    // 1. Standard scroll-past marking (only on smooth/normal downward scroll)
    if (delta > 0 && delta <= Math.max(300, viewH) * 2.5) {
        for (const item of items) {
            if (!item || !item.path || !isCached(item.key)) continue;
            if (item.isHydrated === false || item.height <= 20) continue;
            const stickyOffset = Number(item.stickyOffset) || 0;
            const seenThreshold = Math.max(48, stickyOffset + 8);
            if (item.top + item.height <= curTop + seenThreshold) {
                addCandidate(item);
            }
        }
    }

    // 2. End-of-diff trailing visible files once user reaches the bottom
    if (atBottom && (delta > 0 || includeBottomTrailing)) {
        const trailingVisible = [];
        let allTrailingHydrated = true;
        for (const item of items) {
            if (!item || !item.path) continue;
            const top = Number(item.top) || 0;
            const height = Number(item.height) || 0;
            const stickyOffset = Number(item.stickyOffset) || 0;
            const bottom = top + height;
            if (bottom > curTop + stickyOffset && top < curTop + viewH) {
                trailingVisible.push(item);
                if (!isCached(item.key) || item.isHydrated === false || height <= 20) {
                    allTrailingHydrated = false;
                }
            }
        }
        if (trailingVisible.length > 0 && allTrailingHydrated) {
            for (const item of trailingVisible) {
                addCandidate(item);
            }
        }
    }

    return { toMark, atBottom };
}
