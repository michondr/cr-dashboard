// Crontab.guru-style 5-field cron parser -> human-readable English + next run preview.

const MONTHS = [
    '', 'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
];

const DAYS = [
    'Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday',
];

function pad2(n) {
    return String(n).padStart(2, '0');
}

function parseField(raw, min, max) {
    const values = new Set();
    const parts = raw.split(',');
    for (const part of parts) {
        if (!part) return null;
        const [rangePart, stepStr] = part.split('/');
        if (part.split('/').length > 2) return null;
        const step = stepStr !== undefined ? Number(stepStr) : 1;
        if (!Number.isInteger(step) || step < 1) return null;

        let start = min;
        let end = max;
        if (rangePart === '*') {
            // full range
        } else if (rangePart.includes('-')) {
            const [sStr, eStr] = rangePart.split('-');
            if (rangePart.split('-').length !== 2) return null;
            start = Number(sStr);
            end = Number(eStr);
            if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
                return null;
            }
        } else {
            const val = Number(rangePart);
            if (!Number.isInteger(val) || val < min || val > max) return null;
            start = val;
            end = stepStr !== undefined ? max : val;
        }
        for (let v = start; v <= end; v += step) {
            values.add(v);
        }
    }
    return [...values].sort((a, b) => a - b);
}

function describeList(items, formatter = (x) => String(x)) {
    const formatted = items.map(formatter);
    if (formatted.length === 1) return formatted[0];
    if (formatted.length === 2) return `${formatted[0]} and ${formatted[1]}`;
    return `${formatted.slice(0, -1).join(', ')}, and ${formatted[formatted.length - 1]}`;
}

export function describeCron(expression) {
    const trimmed = (expression || '').trim();
    const fields = trimmed.split(/\s+/);
    if (fields.length !== 5) {
        return {
            valid: false,
            text: 'Expected 5 space-separated fields: minute hour day-of-month month day-of-week',
            nextRun: null,
        };
    }

    const [minF, hourF, domF, monF, dowF] = fields;
    const mins = parseField(minF, 0, 59);
    const hours = parseField(hourF, 0, 23);
    const doms = parseField(domF, 1, 31);
    const mons = parseField(monF, 1, 12);
    const dows = parseField(dowF, 0, 7);

    if (!mins || !hours || !doms || !mons || !dows) {
        return {
            valid: false,
            text: 'Invalid cron field syntax or out-of-range value.',
            nextRun: null,
        };
    }

    // Build crontab.guru-style phrase
    let timePart = '';
    if (minF === '*' && hourF === '*') {
        timePart = 'Every minute';
    } else if (minF.startsWith('*/') && hourF === '*') {
        timePart = `Every ${minF.slice(2)} minutes`;
    } else if (minF === '0' && hourF.startsWith('*/')) {
        timePart = `Every ${hourF.slice(2)} hours`;
    } else if (mins.length === 1 && hours.length === 1) {
        timePart = `At ${pad2(hours[0])}:${pad2(mins[0])}`;
    } else if (mins.length === 1 && hourF === '*') {
        timePart = `At minute ${mins[0]} past every hour`;
    } else if (mins.length === 1 && hourF.includes('-')) {
        const [hs, he] = hourF.split('-');
        timePart = `At minute ${mins[0]} past every hour from ${pad2(Number(hs))}:00 through ${pad2(Number(he))}:00`;
    } else if (minF.startsWith('*/') && hourF.includes('-')) {
        const [hs, he] = hourF.split('-');
        timePart = `Every ${minF.slice(2)} minutes from ${pad2(Number(hs))}:00 through ${pad2(Number(he))}:59`;
    } else {
        const mText = minF === '*' ? 'every minute' : `minute ${describeList(mins)}`;
        const hText = hourF === '*' ? 'every hour' : `hour ${describeList(hours, pad2)}`;
        timePart = `At ${mText} past ${hText}`;
    }

    const clauses = [timePart];

    if (domF !== '*') {
        if (domF.startsWith('*/')) {
            clauses.push(`every ${domF.slice(2)} days`);
        } else {
            clauses.push(`on day-of-month ${describeList(doms)}`);
        }
    }

    if (dowF !== '*') {
        if (dowF === '1-5') {
            clauses.push('Monday through Friday');
        } else if (dowF === '0,6' || dowF === '6,0' || dowF === '6,7') {
            clauses.push('on weekends');
        } else if (dowF.includes('-') && !dowF.includes(',')) {
            const [ds, de] = dowF.split('-').map(Number);
            clauses.push(`on ${DAYS[ds]} through ${DAYS[de]}`);
        } else {
            const unique = [...new Set(dows.map((d) => d % 7))];
            clauses.push(`on ${describeList(unique, (d) => DAYS[d])}`);
        }
    } else if (domF === '*' && monF === '*') {
        clauses.push('every day');
    }

    if (monF !== '*') {
        clauses.push(`in ${describeList(mons, (m) => MONTHS[m])}`);
    }

    const nextRun = computeNextRun(mins, hours, doms, mons, dows, domF !== '*', dowF !== '*');

    return {
        valid: true,
        text: `${clauses.join(', ')} (UTC)`,
        nextRun,
    };
}

function computeNextRun(mins, hours, doms, mons, dows, hasDom, hasDow) {
    const minSet = new Set(mins);
    const hourSet = new Set(hours);
    const domSet = new Set(doms);
    const monSet = new Set(mons);
    const dowSet = new Set(dows.map((d) => d % 7));

    const probe = new Date();
    probe.setUTCSeconds(0, 0);
    probe.setUTCMinutes(probe.getUTCMinutes() + 1);

    // Scan up to 14 days (20160 minutes) for a fast next-run estimate
    for (let i = 0; i < 20160; i++) {
        const m = probe.getUTCMonth() + 1;
        const dom = probe.getUTCDate();
        const dow = probe.getUTCDay();
        const h = probe.getUTCHours();
        const min = probe.getUTCMinutes();

        const dayOk = hasDom && hasDow
            ? (domSet.has(dom) || dowSet.has(dow))
            : hasDom
                ? domSet.has(dom)
                : hasDow
                    ? dowSet.has(dow)
                    : true;

        if (monSet.has(m) && dayOk && hourSet.has(h) && minSet.has(min)) {
            return `${probe.getUTCFullYear()}-${pad2(m)}-${pad2(dom)} ${pad2(h)}:${pad2(min)} UTC`;
        }
        probe.setUTCMinutes(probe.getUTCMinutes() + 1);
    }
    return 'More than 14 days away';
}
