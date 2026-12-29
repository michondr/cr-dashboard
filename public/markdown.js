// Minimal, self-contained Markdown → HTML renderer for MR descriptions & discussion notes.
//
// Safety contract: the source text is HTML-escaped before any transform runs,
// so the returned markup only ever contains tags generated below (plus the
// user's own text as escaped content). Callers may assign the result via
// innerHTML without re-escaping; nothing from the source can become markup.

import { highlightLine } from './syntax.js';

const ESCAPE = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
};

function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (ch) => ESCAPE[ch]);
}

function unescapeHtml(text) {
    return text
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, '&');
}

// Only http(s), mailto, and relative/fragment URLs may become anchors; anything
// else (javascript:, data:, ...) is left as literal text.
function safeHref(url) {
    const decoded = unescapeHtml(url.trim());
    if (/^(https?:|mailto:)/i.test(decoded) || decoded.startsWith('/') || decoded.startsWith('#')) {
        return decoded;
    }

    return null;
}

function anchorAttrs(href, externalLinks) {
    const escaped = escapeHtml(href);
    if (externalLinks && /^https?:/i.test(href)) {
        return `href="${escaped}" target="_blank" rel="noopener noreferrer"`;
    }

    return `href="${escaped}"`;
}

function resolveFenceLanguage(infoString) {
    const raw = String(infoString || '').trim().split(/[\s:{]/)[0].toLowerCase();
    if (!raw) return null;
    switch (raw) {
        case 'php':
        case 'phtml':
            return 'php';
        case 'js':
        case 'javascript':
        case 'mjs':
        case 'cjs':
        case 'jsx':
        case 'ts':
        case 'typescript':
        case 'tsx':
            return 'js';
        case 'html':
        case 'htm':
        case 'xml':
        case 'svg':
        case 'twig':
        case 'vue':
        case 'latte':
            return 'markup';
        case 'css':
        case 'scss':
        case 'sass':
        case 'less':
            return 'css';
        case 'json':
        case 'jsonc':
            return 'json';
        case 'yaml':
        case 'yml':
        case 'neon':
            return 'yaml';
        case 'sql':
        case 'pgsql':
        case 'postgres':
        case 'postgresql':
        case 'mysql':
            return 'sql';
        case 'sh':
        case 'bash':
        case 'zsh':
        case 'shell':
            return 'shell';
        case 'dockerfile':
        case 'docker':
            return 'dockerfile';
        case 'makefile':
        case 'make':
            return 'makefile';
        case 'ini':
        case 'toml':
        case 'conf':
        case 'cfg':
            return 'ini';
        case 'md':
        case 'markdown':
            return 'markdown';
        default:
            return null;
    }
}

// Scans an already HTML-escaped string for CommonMark inline code spans
// (`code`, ``a ` b``, ```a `` b```) without crossing newlines.
function replaceInlineCodeSpans(escaped, protect) {
    let result = '';
    let i = 0;
    const len = escaped.length;

    while (i < len) {
        if (escaped[i] !== '`') {
            result += escaped[i];
            i++;
            continue;
        }

        // Count opening backtick run length
        let tickEnd = i;
        while (tickEnd < len && escaped[tickEnd] === '`') {
            tickEnd++;
        }
        const tickLen = tickEnd - i;

        // Find matching closing run of EXACT length `tickLen` on the same line
        let search = tickEnd;
        let closeStart = -1;
        while (search < len && escaped[search] !== '\n') {
            if (escaped[search] === '`') {
                let runEnd = search;
                while (runEnd < len && escaped[runEnd] === '`') {
                    runEnd++;
                }
                if (runEnd - search === tickLen) {
                    closeStart = search;
                    break;
                }
                search = runEnd;
                continue;
            }
            search++;
        }

        if (closeStart === -1 || closeStart === tickEnd) {
            result += escaped.slice(i, tickEnd);
            i = tickEnd;
            continue;
        }

        let content = escaped.slice(tickEnd, closeStart);
        // CommonMark rule: strip one leading & one trailing space if both exist and content isn't all spaces
        if (
            content.length >= 2
            && content.startsWith(' ')
            && content.endsWith(' ')
            && content.trim() !== ''
        ) {
            content = content.slice(1, -1);
        }
        result += protect(`<code>${content}</code>`);
        i = closeStart + tickLen;
    }

    return result;
}

// Inline transforms over a single (raw, unescaped) line. Order matters: code
// spans and links are protected first so emphasis never touches them.
function inline(raw, { externalLinks = false } = {}) {
    let out = escapeHtml(raw);
    const protectedTokens = [];
    const protect = (markup) => {
        const idx = protectedTokens.push(markup) - 1;
        return `\u0000TOK${idx}\u0000`;
    };

    // Inline code first (single & multi-backtick); content is already escaped and never re-parsed.
    out = replaceInlineCodeSpans(out, protect);

    // Images become links (tooltips/panels must not embed remote images), links
    // are validated so only safe schemes survive.
    out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, url) => {
        const href = safeHref(url);
        if (!href) {
            return `![${alt}](${url})`;
        }

        return protect(`<a ${anchorAttrs(href, externalLinks)}>${escapeHtml(alt) || escapeHtml(href)}</a>`);
    });
    out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
        const href = safeHref(url);
        if (!href) {
            return `[${label}](${url})`;
        }

        return protect(`<a ${anchorAttrs(href, externalLinks)}>${label}</a>`);
    });

    if (externalLinks) {
        // Auto-link bare http(s):// URLs outside code and existing anchors.
        out = out.replace(/(^|[\s(])(https?:\/\/[^\s<>"')]+)/g, (_, lead, rawUrl) => {
            let trimmed = rawUrl;
            let trailing = '';
            while (/[.,;:!?]$/.test(trimmed)) {
                trailing = trimmed.slice(-1) + trailing;
                trimmed = trimmed.slice(0, -1);
            }
            const href = safeHref(trimmed);
            if (!href) {
                return `${lead}${rawUrl}`;
            }

            return `${lead}${protect(`<a ${anchorAttrs(href, true)}>${escapeHtml(href)}</a>`)}${trailing}`;
        });
    }

    // Bold, then italic, then strikethrough. Underscores only count as emphasis
    // when they sit on a word boundary, so `snake_case` is left alone.
    out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/(^|[\s([{`>])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
    out = out.replace(/(^|[\s([{`>])_([^_\n]+)_/g, '$1<em>$2</em>');
    out = out.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');

    return out.replace(/\u0000TOK(\d+)\u0000/g, (_, idx) => protectedTokens[Number(idx)] ?? '');
}

// A run of consecutive (already split) lines rendered as a paragraph; a single
// newline becomes a line break, matching GitLab's description rendering.
function paragraph(lines, opts) {
    return inline(lines.join('\n'), opts).replace(/\n/g, '<br>');
}

// Splits a GFM pipe-table row into trimmed cell strings while honoring escaped
// pipes (`\|`) as literal `|` characters inside a cell.
function splitTableRow(line) {
    let trimmed = line.trim();
    if (!trimmed.includes('|')) {
        return null;
    }

    if (trimmed.startsWith('|')) {
        trimmed = trimmed.slice(1);
    }
    // Strip trailing unescaped pipe
    let backslashes = 0;
    for (let k = trimmed.length - 2; k >= 0 && trimmed[k] === '\\'; k--) {
        backslashes++;
    }
    if (trimmed.endsWith('|') && backslashes % 2 === 0) {
        trimmed = trimmed.slice(0, -1);
    }

    const cells = [];
    let current = '';
    for (let i = 0; i < trimmed.length; i++) {
        const ch = trimmed[i];
        if (ch === '\\' && trimmed[i + 1] === '|') {
            current += '|';
            i++;
            continue;
        }
        if (ch === '|') {
            cells.push(current.trim());
            current = '';
            continue;
        }
        current += ch;
    }
    cells.push(current.trim());

    return cells;
}

// Validates a GFM table alignment separator row (`| --- | :---: | ---: |`) and
// returns per-column alignment tokens (`'left' | 'center' | 'right' | null`).
function parseTableDelimiter(line, expectedCols) {
    const cells = splitTableRow(line);
    if (!cells || cells.length !== expectedCols || cells.length === 0) {
        return null;
    }

    const minDashes = expectedCols === 1 ? 3 : 1;
    const pattern = new RegExp(`^:?-{${minDashes},}:?$`);
    const aligns = [];
    for (const cell of cells) {
        if (!pattern.test(cell)) {
            return null;
        }
        const left = cell.startsWith(':');
        const right = cell.endsWith(':');
        if (left && right) {
            aligns.push('center');
        } else if (right) {
            aligns.push('right');
        } else if (left) {
            aligns.push('left');
        } else {
            aligns.push(null);
        }
    }

    return aligns;
}

function parseTableHeader(headerLine, delimiterLine) {
    const headerCells = splitTableRow(headerLine);
    if (!headerCells || headerCells.length === 0) {
        return null;
    }
    const aligns = parseTableDelimiter(delimiterLine, headerCells.length);
    if (!aligns) {
        return null;
    }

    return { headerCells, aligns };
}

function isNonParagraphBlockStart(lines, idx) {
    const line = lines[idx];
    if (/^\s*(`{3,}|~{3,})/.test(line)) return true;
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) return true;
    if (/^(#{1,6})\s+/.test(line)) return true;
    if (/^>\s?/.test(line)) return true;
    if (/^\s*[-*+]\s+/.test(line)) return true;
    if (/^\s*\d+[.)]\s+/.test(line)) return true;
    if (idx + 1 < lines.length && parseTableHeader(line, lines[idx + 1]) !== null) return true;
    return false;
}

function alignAttr(align) {
    if (align === 'left' || align === 'center' || align === 'right') {
        return ` style="text-align:${align}"`;
    }

    return '';
}

function renderBlocks(lines, opts) {
    const html = [];
    let i = 0;

    while (i < lines.length) {
        const line = lines[i];

        if (line.trim() === '') {
            i++;
            continue;
        }

        // Fenced code block (``` or ~~~ with optional language tag).
        const fenceOpen = /^\s*(`{3,}|~{3,})\s*([^\s`]*).*$/.exec(line);
        if (fenceOpen) {
            const fenceChar = fenceOpen[1][0];
            const fenceLen = fenceOpen[1].length;
            const rawInfo = fenceOpen[2] || '';
            const closeRe = new RegExp(`^\\s*${fenceChar === '`' ? '`' : '~'}{${fenceLen},}\\s*$`);
            const buffer = [];
            i++;
            while (i < lines.length && !closeRe.test(lines[i])) {
                buffer.push(lines[i]);
                i++;
            }
            if (i < lines.length) {
                i++; // skip the closing fence
            }

            const lang = opts.highlightCode ? resolveFenceLanguage(rawInfo) : null;
            if (lang) {
                let state = { block: null };
                const highlighted = buffer.map((codeLine) => {
                    const res = highlightLine(codeLine, lang, state);
                    state = res.state;
                    return res.html;
                });
                const safeLangAttr = escapeHtml(rawInfo.trim().split(/[\s:{]/)[0].toLowerCase());
                html.push(`<pre class="cr-md-code" data-lang="${safeLangAttr}"><code class="lang-${safeLangAttr}">${highlighted.join('\n')}</code></pre>`);
            } else {
                html.push(`<pre><code>${escapeHtml(buffer.join('\n'))}</code></pre>`);
            }
            continue;
        }

        // Horizontal rule: a line of only dashes/asterisks/underscores.
        if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
            html.push('<hr>');
            i++;
            continue;
        }

        // Heading: `#`..`###### `.
        const heading = /^(#{1,6})\s+(.*)$/.exec(line);
        if (heading) {
            const level = heading[1].length;
            html.push(`<h${level}>${inline(heading[2], opts)}</h${level}>`);
            i++;
            continue;
        }

        // Blockquote: consecutive `>` lines, paragraph-joined inside.
        if (/^>\s?/.test(line)) {
            const buffer = [];
            while (i < lines.length && /^>\s?/.test(lines[i])) {
                buffer.push(lines[i].replace(/^>\s?/, ''));
                i++;
            }
            html.push(`<blockquote>${paragraph(buffer, opts)}</blockquote>`);
            continue;
        }

        // Unordered list, with GitLab task-list markers (`- [ ]`, `- [x]`).
        if (/^\s*[-*+]\s+/.test(line)) {
            const buffer = [];
            while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
                buffer.push(lines[i].replace(/^\s*[-*+]\s+/, ''));
                i++;
            }
            const items = buffer.map((item) => {
                const task = /^\[([ xX])\]\s+/.exec(item);
                if (task) {
                    const checked = task[1].toLowerCase() === 'x';
                    const rest = item.replace(/^\[[ xX]\]\s+/, '');
                    const box = `<input type="checkbox" disabled${checked ? ' checked' : ''}>`;

                    return `<li class="md-task-item">${box}<span>${inline(rest, opts)}</span></li>`;
                }

                return `<li>${inline(item, opts)}</li>`;
            }).join('');
            html.push(`<ul>${items}</ul>`);
            continue;
        }

        // Ordered list: `1.`, `1)` etc.
        if (/^\s*\d+[.)]\s+/.test(line)) {
            const buffer = [];
            while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
                buffer.push(lines[i].replace(/^\s*\d+[.)]\s+/, ''));
                i++;
            }
            const items = buffer.map((item) => `<li>${inline(item, opts)}</li>`).join('');
            html.push(`<ol>${items}</ol>`);
            continue;
        }

        // GFM pipe table: header row + alignment separator row + body rows.
        if (i + 1 < lines.length) {
            const table = parseTableHeader(line, lines[i + 1]);
            if (table) {
                i += 2;
                const { headerCells, aligns } = table;
                const colCount = headerCells.length;
                const bodyRows = [];

                while (i < lines.length && lines[i].trim() !== '') {
                    const rowLine = lines[i];
                    if (/^```/.test(rowLine) || /^(#{1,6})\s+/.test(rowLine) || /^>\s?/.test(rowLine)) {
                        break;
                    }
                    const cells = splitTableRow(rowLine);
                    if (!cells) {
                        break;
                    }
                    const normalized = [];
                    for (let c = 0; c < colCount; c++) {
                        normalized.push(cells[c] ?? '');
                    }
                    bodyRows.push(normalized);
                    i++;
                }

                const ths = headerCells
                    .map((cell, idx) => `<th${alignAttr(aligns[idx])}>${inline(cell, opts)}</th>`)
                    .join('');
                const thead = `<thead><tr>${ths}</tr></thead>`;
                let tbody = '';
                if (bodyRows.length > 0) {
                    const trs = bodyRows.map((cells) => {
                        const tds = cells
                            .map((cell, idx) => `<td${alignAttr(aligns[idx])}>${inline(cell, opts)}</td>`)
                            .join('');

                        return `<tr>${tds}</tr>`;
                    }).join('');
                    tbody = `<tbody>${trs}</tbody>`;
                }

                html.push(`<div class="cr-md-table-wrap"><table class="cr-md-table">${thead}${tbody}</table></div>`);
                continue;
            }
        }

        // Paragraph: everything until the next blank line or other block starter.
        const buffer = [];
        while (i < lines.length && lines[i].trim() !== '') {
            if (buffer.length > 0 && isNonParagraphBlockStart(lines, i)) {
                break;
            }
            buffer.push(lines[i]);
            i++;
        }
        while (i < lines.length && lines[i].trim() === '') {
            i++;
        }
        html.push(`<p>${paragraph(buffer, opts)}</p>`);
    }

    return html.join('\n');
}

export function renderMarkdown(source, opts = {}) {
    if (!source) {
        return '';
    }

    return renderBlocks(String(source).replace(/\r\n/g, '\n').split('\n'), opts);
}

/**
 * Strips Markdown formatting (fences, backticks, links, emphasis, headings)
 * into a clean single-line plain-text summary suitable for collapsed thread bars.
 */
export function stripMarkdownToPlainPreview(source) {
    if (!source) return '';
    return String(source)
        .replace(/\r\n/g, '\n')
        .replace(/^\s*(?:`{3,}|~{3,})[^\n]*$/gm, ' ')
        .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/`+/g, '')
        .replace(/^\s{0,3}#{1,6}\s+/gm, '')
        .replace(/^\s*>\s?/gm, '')
        .replace(/\*\*([^*\n]+)\*\*/g, '$1')
        .replace(/~~([^~\n]+)~~/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();
}
