// Theme presets, derived CSS token synthesis, and true Gaussian-CDF lightness sliders.

export const TOKEN_META = [
    { key: '--bg',     label: 'Canvas Background', desc: 'Main workspace backdrop' },
    { key: '--panel',  label: 'Panel Surface',     desc: 'Topbar, cards, sidebar & modals' },
    { key: '--text',   label: 'Primary Text',      desc: 'Headings, MR titles & body text' },
    { key: '--accent', label: 'Accent',            desc: 'Links, focus rings & active controls' },
    { key: '--ok',     label: 'Success / Covered', desc: 'Green pipeline, approvals & covered lines' },
    { key: '--fail',   label: 'Danger / Rejected', desc: 'Failed builds, deletions & rejections' },
    { key: '--warn',   label: 'Warning / Stale',   desc: 'Stale MRs, returned badges & notices' },
];

export const THEME_PRESETS = {
    darcula: {
        name: 'Darcula',
        subtitle: 'JetBrains-inspired dark slate (default)',
        tokens: {
            '--bg':     '#2b2b2b',
            '--panel':  '#3c3f41',
            '--text':   '#a9b7c6',
            '--accent': '#589df6',
            '--ok':     '#629755',
            '--fail':   '#cc666e',
            '--warn':   '#d19a66',
        },
    },
    midnight: {
        name: 'Midnight Slate',
        subtitle: 'High-contrast deep navy (v1 heritage)',
        tokens: {
            '--bg':     '#0f1420',
            '--panel':  '#171d2b',
            '--text':   '#dbe2f0',
            '--accent': '#5b9bd5',
            '--ok':     '#3fb950',
            '--fail':   '#f85149',
            '--warn':   '#d29922',
        },
    },
    nord: {
        name: 'Nord Dark',
        subtitle: 'Cool arctic blue-gray palette',
        tokens: {
            '--bg':     '#242933',
            '--panel':  '#2e3440',
            '--text':   '#d8dee9',
            '--accent': '#88c0d0',
            '--ok':     '#a3be8c',
            '--fail':   '#bf616a',
            '--warn':   '#ebcb8b',
        },
    },
    light: {
        name: 'Clean Light',
        subtitle: 'Daylight paper workspace for bright rooms',
        tokens: {
            '--bg':     '#f4f5f7',
            '--panel':  '#ffffff',
            '--text':   '#1f2328',
            '--accent': '#2563eb',
            '--ok':     '#1a7f37',
            '--fail':   '#cf222e',
            '--warn':   '#b45309',
        },
    },
};

const STORAGE_KEY = 'cr-v2-theme-v1';

// Gaussian curve standard deviation in slider space u ∈ [0, 1].
// Smaller sigma = even finer precision near black (u=0) and white (u=1), steeper slope in mid-tones.
export const GAUSSIAN_SIGMA = 0.19;

// Abramowitz & Stegun 7.1.26 erf approximation (max error < 1.5e-7).
function erf(x) {
    const sign = x < 0 ? -1 : 1;
    const ax = Math.abs(x);
    const t = 1 / (1 + 0.3275911 * ax);
    const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
    return sign * y;
}

/**
 * Instantaneous rate of change dL/du (Gaussian bell curve peaking at u = 0.5).
 * Returns normalized height in (0, 1] for curve visualization.
 */
export function gaussianPdfNormalized(u, sigma = GAUSSIAN_SIGMA) {
    const z = (u - 0.5) / sigma;
    return Math.exp(-0.5 * z * z);
}

/**
 * Forward non-linear mapping: slider position u ∈ [0, 1] -> lightness L ∈ [0, 1].
 * Integrating the Gaussian PDF gives finest resolution near L=0 (black) and L=1 (white)
 * and coarsest rate of change in the mid-tones around u=0.5.
 */
export function sliderToLightness(u, sigma = GAUSSIAN_SIGMA) {
    const clamped = Math.min(1, Math.max(0, u));
    const denom = Math.SQRT2 * sigma;
    const maxErf = erf(0.5 / denom);
    const val = erf((clamped - 0.5) / denom);
    return (val + maxErf) / (2 * maxErf);
}

/**
 * Inverse mapping: lightness L ∈ [0, 1] -> slider position u ∈ [0, 1].
 * Monotonic binary search (26 iterations -> precision < 1e-7).
 */
export function lightnessToSlider(L, sigma = GAUSSIAN_SIGMA) {
    const target = Math.min(1, Math.max(0, L));
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 26; i++) {
        const mid = (lo + hi) * 0.5;
        if (sliderToLightness(mid, sigma) < target) {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    return (lo + hi) * 0.5;
}

// --- Color conversion helpers (Hex <-> HSL) ---

export function hexToRgb(hex) {
    const clean = hex.replace('#', '').trim();
    const full = clean.length === 3
        ? clean.split('').map((c) => c + c).join('')
        : clean.padEnd(6, '0').slice(0, 6);
    const n = parseInt(full, 16);
    return {
        r: (n >> 16) & 255,
        g: (n >> 8) & 255,
        b: n & 255,
    };
}

export function rgbToHex(r, g, b) {
    const toHex = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function hexToHsl(hex) {
    const { r: r255, g: g255, b: b255 } = hexToRgb(hex);
    const r = r255 / 255;
    const g = g255 / 255;
    const b = b255 / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    let h = 0;
    let s = 0;
    if (max !== min) {
        const d = max - min;
        s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
        switch (max) {
            case r: h = ((g - b) / d + (g < b ? 6 : 0)) / 6; break;
            case g: h = ((b - r) / d + 2) / 6; break;
            case b: h = ((r - g) / d + 4) / 6; break;
        }
    }
    return { h: h * 360, s, l };
}

export function hslToHex(h, s, l) {
    const hn = ((h % 360) + 360) % 360 / 360;
    const sc = Math.max(0, Math.min(1, s));
    const lc = Math.max(0, Math.min(1, l));
    if (sc === 0) {
        const v = lc * 255;
        return rgbToHex(v, v, v);
    }
    const q = lc < 0.5 ? lc * (1 + sc) : lc + sc - lc * sc;
    const p = 2 * lc - q;
    const hue2rgb = (t) => {
        let tt = t;
        if (tt < 0) tt += 1;
        if (tt > 1) tt -= 1;
        if (tt < 1 / 6) return p + (q - p) * 6 * tt;
        if (tt < 1 / 2) return q;
        if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
        return p;
    };
    return rgbToHex(
        hue2rgb(hn + 1 / 3) * 255,
        hue2rgb(hn) * 255,
        hue2rgb(hn - 1 / 3) * 255,
    );
}

function relativeLuminance(hex) {
    const { r, g, b } = hexToRgb(hex);
    const lin = [r, g, b].map((c) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function mixHex(hexA, hexB, weightB) {
    const a = hexToRgb(hexA);
    const b = hexToRgb(hexB);
    const w = Math.max(0, Math.min(1, weightB));
    return rgbToHex(
        a.r + (b.r - a.r) * w,
        a.g + (b.g - a.g) * w,
        a.b + (b.b - a.b) * w,
    );
}

// --- Persistence & Application ---

export function loadThemeState() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && parsed.tokens && parsed.tokens['--bg']) {
                return {
                    preset: parsed.preset || 'darcula',
                    tokens: { ...THEME_PRESETS.darcula.tokens, ...parsed.tokens },
                    baseHsl: parsed.baseHsl || buildBaseHsl({ ...THEME_PRESETS.darcula.tokens, ...parsed.tokens }),
                };
            }
        }
    } catch {
        // Ignore storage issues
    }
    const defaults = { ...THEME_PRESETS.darcula.tokens };
    return {
        preset: 'darcula',
        tokens: defaults,
        baseHsl: buildBaseHsl(defaults),
    };
}

export function buildBaseHsl(tokens) {
    const out = {};
    for (const { key } of TOKEN_META) {
        out[key] = hexToHsl(tokens[key]);
    }
    return out;
}

export function saveThemeState(themeState) {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(themeState));
    } catch {
        // Ignore storage issues
    }
}

export function applyThemeTokens(tokens) {
    const root = document.documentElement;
    for (const [k, v] of Object.entries(tokens)) {
        root.style.setProperty(k, v);
    }
    const bgLum = relativeLuminance(tokens['--bg']);
    const isLight = bgLum > 0.45;
    root.dataset.themeMode = isLight ? 'light' : 'dark';

    // Derived tokens so panels, borders, hovers, and dimmed text stay harmonious
    // even as the user drags any core token slider.
    const panel2 = isLight
        ? mixHex(tokens['--panel'], '#000000', 0.045)
        : mixHex(tokens['--panel'], '#ffffff', 0.065);
    const panelHover = isLight
        ? mixHex(tokens['--panel'], '#000000', 0.075)
        : mixHex(tokens['--panel'], '#ffffff', 0.105);
    const border = isLight
        ? mixHex(tokens['--panel'], '#000000', 0.14)
        : mixHex(tokens['--panel'], '#ffffff', 0.13);
    const borderSubtle = isLight
        ? mixHex(tokens['--panel'], '#000000', 0.08)
        : mixHex(tokens['--panel'], '#ffffff', 0.07);
    const textDim = mixHex(tokens['--text'], tokens['--panel'], 0.36);
    const textMuted = mixHex(tokens['--text'], tokens['--panel'], 0.54);
    const accentText = relativeLuminance(tokens['--accent']) > 0.42 ? '#111418' : '#ffffff';
    const codeBg = isLight
        ? mixHex(tokens['--bg'], '#ffffff', 0.5)
        : mixHex(tokens['--bg'], '#000000', 0.16);

    root.style.setProperty('--panel-2', panel2);
    root.style.setProperty('--panel-hover', panelHover);
    root.style.setProperty('--border', border);
    root.style.setProperty('--border-subtle', borderSubtle);
    root.style.setProperty('--text-dim', textDim);
    root.style.setProperty('--text-muted', textMuted);
    root.style.setProperty('--accent-contrast', accentText);
    root.style.setProperty('--code-bg', codeBg);
}

// --- Gaussian Curve Canvas Renderer ---

/**
 * Draws the Gaussian rate-of-change bell curve above a lightness slider,
 * with a filled gradient under the curve, a glowing vertical marker at slider position `u`,
 * and sensitivity readout ticks.
 */
export function drawGaussianCurve(canvas, u, tokenHex, accentHex) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(180, Math.round(rect.width || 240));
    const height = Math.max(38, Math.round(rect.height || 44));

    if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
        canvas.width = width * dpr;
        canvas.height = height * dpr;
    }

    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const padX = 8;
    const padTop = 7;
    const padBot = 4;
    const plotW = width - padX * 2;
    const plotH = height - padTop - padBot;

    // Subtle baseline & midpoint guide
    ctx.strokeStyle = 'rgba(169, 183, 198, 0.18)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padX, height - padBot);
    ctx.lineTo(width - padX, height - padBot);
    ctx.stroke();

    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.moveTo(padX + plotW * 0.5, padTop);
    ctx.lineTo(padX + plotW * 0.5, height - padBot);
    ctx.stroke();
    ctx.setLineDash([]);

    // Area under Gaussian bell curve
    const grad = ctx.createLinearGradient(padX, 0, width - padX, 0);
    grad.addColorStop(0.0, 'rgba(88, 157, 246, 0.08)');
    grad.addColorStop(0.5, 'rgba(88, 157, 246, 0.34)');
    grad.addColorStop(1.0, 'rgba(88, 157, 246, 0.08)');

    ctx.beginPath();
    ctx.moveTo(padX, height - padBot);
    const steps = 80;
    for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const x = padX + t * plotW;
        const y = height - padBot - gaussianPdfNormalized(t) * plotH;
        ctx.lineTo(x, y);
    }
    ctx.lineTo(width - padX, height - padBot);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // Bell curve stroke
    ctx.beginPath();
    for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const x = padX + t * plotW;
        const y = height - padBot - gaussianPdfNormalized(t) * plotH;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = accentHex || '#589df6';
    ctx.lineWidth = 1.6;
    ctx.stroke();

    // Active position drop-line + marker dot on curve
    const clampedU = Math.max(0, Math.min(1, u));
    const mx = padX + clampedU * plotW;
    const pdf = gaussianPdfNormalized(clampedU);
    const my = height - padBot - pdf * plotH;

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(mx, my);
    ctx.lineTo(mx, height - padBot);
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(mx, my, 4, 0, Math.PI * 2);
    ctx.fillStyle = tokenHex;
    ctx.fill();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
}
