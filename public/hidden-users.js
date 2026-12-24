// Per-browser Hidden Users preference (stored in localStorage so it never
// affects other team members). Hidden users are excluded from open MRs
// (Table & Kanban), stacked graphs, 30-day leaderboard rankings, and the
// top-right user selector.

const STORAGE_KEY = 'cr-dashboard-hidden-users-v2';

function getLocalStorage() {
    return typeof window !== 'undefined' ? window.localStorage : null;
}

function normalizeList(items) {
    if (!Array.isArray(items)) {
        return [];
    }
    const seen = new Set();
    const out = [];
    for (const raw of items) {
        const val = String(raw ?? '').trim();
        if (!val) continue;
        const key = val.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(val);
    }
    return out;
}

export function loadHiddenUsers(storage = getLocalStorage()) {
    try {
        const raw = storage ? storage.getItem(STORAGE_KEY) : null;
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return normalizeList(parsed);
    } catch {
        return [];
    }
}

export function saveHiddenUsers(list, storage = getLocalStorage()) {
    const normalized = normalizeList(list);
    try {
        if (storage) {
            storage.setItem(STORAGE_KEY, JSON.stringify(normalized));
        }
    } catch {
        // Ignore storage errors
    }
    return normalized;
}

export function isUserHidden(user, hiddenList = []) {
    if (!user || !Array.isArray(hiddenList) || hiddenList.length === 0) {
        return false;
    }
    const idStr = user.id !== undefined && user.id !== null ? String(user.id).trim() : '';
    const username = String(user.username || '').trim().toLowerCase();
    for (const token of hiddenList) {
        const norm = String(token || '').trim().toLowerCase();
        if (!norm) continue;
        if (idStr !== '' && norm === idStr.toLowerCase()) {
            return true;
        }
        if (username !== '' && norm === username) {
            return true;
        }
    }
    return false;
}

export function toggleHiddenUser(hiddenList, user) {
    const list = normalizeList(hiddenList);
    const idStr = user && user.id !== undefined && user.id !== null ? String(user.id).trim() : String(user ?? '').trim();
    const username = user && user.username ? String(user.username).trim().toLowerCase() : '';
    if (!idStr && !username) {
        return list;
    }
    const alreadyHidden = isUserHidden(
        typeof user === 'object' && user !== null ? user : { id: idStr, username: idStr },
        list,
    );
    if (alreadyHidden) {
        return list.filter((token) => {
            const norm = token.toLowerCase();
            return norm !== idStr.toLowerCase() && (username === '' || norm !== username);
        });
    }
    return normalizeList([...list, idStr || username]);
}

export function formatExcludeUsersParam(hiddenList = []) {
    return normalizeList(hiddenList).join(',');
}

export function filterVisibleUsers(users, hiddenList = []) {
    if (!Array.isArray(users)) {
        return [];
    }
    if (!Array.isArray(hiddenList) || hiddenList.length === 0) {
        return users;
    }
    return users.filter((u) => !isUserHidden(u, hiddenList));
}
