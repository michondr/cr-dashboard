// Fast, zero-dependency, strictly XSS-safe syntax highlighter styled after
// PhpStorm Darcula (with high-contrast Light-theme CSS variable overrides).
// Every raw source slice is HTML-escaped before wrapping in `<span class="tok-...">`.

const ESCAPE_MAP = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
};

export function escapeHtml(str) {
    return String(str ?? '').replace(/[&<>"']/g, (ch) => ESCAPE_MAP[ch]);
}

function span(cls, rawText) {
    return `<span class="tok-${cls}">${escapeHtml(rawText)}</span>`;
}

/**
 * Detects syntax language from a repo-relative file path or filename.
 */
export function detectLanguage(filePath) {
    const raw = String(filePath || '').trim();
    if (!raw) return 'plain';
    const base = raw.split('/').pop().toLowerCase();

    if (base === 'dockerfile' || base.startsWith('dockerfile.') || base.endsWith('.dockerfile')) {
        return 'dockerfile';
    }
    if (base === 'makefile' || base === 'gnumakefile' || base.endsWith('.mk')) {
        return 'makefile';
    }
    if (base === '.env' || base.startsWith('.env.')) {
        return 'shell';
    }

    const dotIdx = base.lastIndexOf('.');
    const ext = dotIdx > 0 ? base.slice(dotIdx + 1) : '';
    switch (ext) {
        case 'php':
        case 'phtml':
        case 'phpt':
            return 'php';
        case 'js':
        case 'mjs':
        case 'cjs':
        case 'jsx':
        case 'ts':
        case 'tsx':
        case 'mts':
        case 'cts':
            return 'js';
        case 'twig':
        case 'html':
        case 'htm':
        case 'xml':
        case 'svg':
        case 'xhtml':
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
        case 'yml':
        case 'yaml':
        case 'neon':
            return 'yaml';
        case 'sql':
            return 'sql';
        case 'sh':
        case 'bash':
        case 'zsh':
            return 'shell';
        case 'ini':
        case 'conf':
        case 'cfg':
        case 'toml':
            return 'ini';
        case 'md':
        case 'markdown':
            return 'markdown';
        default:
            return 'plain';
    }
}

const PHP_KEYWORDS = new Set([
    'abstract', 'and', 'array', 'as', 'bool', 'break', 'callable', 'case', 'catch',
    'class', 'clone', 'const', 'continue', 'declare', 'default', 'do', 'echo', 'else',
    'elseif', 'empty', 'enddeclare', 'endfor', 'endforeach', 'endif', 'endswitch',
    'endwhile', 'enum', 'eval', 'exit', 'extends', 'false', 'final', 'finally',
    'float', 'fn', 'for', 'foreach', 'function', 'global', 'goto', 'if', 'implements',
    'include', 'include_once', 'instanceof', 'insteadof', 'int', 'interface', 'isset',
    'iterable', 'list', 'match', 'mixed', 'namespace', 'never', 'new', 'null',
    'object', 'or', 'parent', 'print', 'private', 'protected', 'public', 'readonly',
    'require', 'require_once', 'return', 'self', 'static', 'string', 'switch',
    'throw', 'trait', 'true', 'try', 'unset', 'use', 'var', 'void', 'while', 'xor',
    'yield', 'from', 'strict_types',
]);

const JS_KEYWORDS = new Set([
    'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
    'debugger', 'default', 'delete', 'do', 'else', 'enum', 'export', 'extends',
    'false', 'finally', 'for', 'from', 'function', 'get', 'if', 'implements',
    'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null', 'of', 'package',
    'private', 'protected', 'public', 'readonly', 'return', 'set', 'static', 'super',
    'switch', 'this', 'throw', 'true', 'try', 'type', 'typeof', 'undefined', 'var',
    'void', 'while', 'with', 'yield',
]);

const SQL_KEYWORDS = new Set([
    'select', 'from', 'where', 'join', 'inner', 'left', 'right', 'outer', 'full',
    'cross', 'on', 'as', 'and', 'or', 'not', 'in', 'is', 'null', 'true', 'false',
    'insert', 'into', 'values', 'update', 'set', 'delete', 'create', 'table', 'alter',
    'drop', 'index', 'unique', 'primary', 'key', 'foreign', 'references', 'constraint',
    'group', 'by', 'order', 'asc', 'desc', 'having', 'limit', 'offset', 'distinct',
    'union', 'all', 'case', 'when', 'then', 'else', 'end', 'exists', 'between', 'like',
    'ilike', 'conflict', 'do', 'nothing', 'returning', 'begin', 'commit', 'rollback',
    'transaction', 'if', 'not', 'default', 'cascade', 'coalesce', 'count', 'sum',
    'avg', 'min', 'max', 'cast', 'varchar', 'integer', 'bigint', 'boolean', 'text',
    'timestamp', 'timestamptz', 'jsonb', 'json', 'serial', 'bigserial',
]);

const SHELL_KEYWORDS = new Set([
    'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'until',
    'case', 'esac', 'function', 'return', 'exit', 'export', 'local', 'readonly',
    'set', 'unset', 'shift', 'trap', 'source', 'true', 'false',
]);

const DOCKERFILE_KEYWORDS = new Set([
    'from', 'run', 'cmd', 'label', 'maintainer', 'expose', 'env', 'add', 'copy',
    'entrypoint', 'volume', 'user', 'workdir', 'arg', 'onbuild', 'stopsignal',
    'healthcheck', 'shell', 'as',
]);

function isWordStart(ch) {
    return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
}

function isWordChar(ch) {
    return isWordStart(ch) || (ch >= '0' && ch <= '9');
}

function isDigit(ch) {
    return ch >= '0' && ch <= '9';
}

function isHexDigit(ch) {
    return isDigit(ch) || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F');
}

function isUpperConstant(word) {
    return word.length >= 2 && /^[A-Z][A-Z0-9_]+$/.test(word);
}

function highlightDocContent(raw) {
    // Highlight @tags (e.g. @param, @return, @phpstan-return) and $vars inside PHPDoc / JSDoc
    let out = '';
    const re = /(@[a-zA-Z][a-zA-Z0-9_-]*)|(\$[a-zA-Z_][a-zA-Z0-9_]*)/g;
    let last = 0;
    let m;
    while ((m = re.exec(raw)) !== null) {
        if (m.index > last) {
            out += escapeHtml(raw.slice(last, m.index));
        }
        if (m[1]) {
            out += span('doc-tag', m[1]);
        } else if (m[2]) {
            out += span('variable', m[2]);
        }
        last = m.index + m[0].length;
    }
    if (last < raw.length) {
        out += escapeHtml(raw.slice(last));
    }
    return out;
}

function highlightQuotedString(text, quote, supportsInterpolation) {
    let out = '';
    let i = 0;
    const len = text.length;
    let buf = '';

    const flush = () => {
        if (buf) {
            out += span('string', buf);
            buf = '';
        }
    };

    while (i < len) {
        const ch = text[i];
        if (ch === '\\' && i + 1 < len) {
            flush();
            out += span('escape', text.slice(i, i + 2));
            i += 2;
            continue;
        }
        if (supportsInterpolation && quote === '"' && ch === '$' && i + 1 < len && isWordStart(text[i + 1])) {
            flush();
            let j = i + 2;
            while (j < len && isWordChar(text[j])) j++;
            out += span('variable', text.slice(i, j));
            i = j;
            continue;
        }
        if (supportsInterpolation && quote === '`' && ch === '$' && text[i + 1] === '{') {
            const closeIdx = text.indexOf('}', i + 2);
            if (closeIdx !== -1) {
                flush();
                out += span('escape', '${');
                out += span('variable', text.slice(i + 2, closeIdx));
                out += span('escape', '}');
                i = closeIdx + 1;
                continue;
            }
        }
        buf += ch;
        i++;
    }
    flush();
    return out;
}

function readStringLiteral(line, start, quote) {
    let i = start + 1;
    while (i < line.length) {
        if (line[i] === '\\' && i + 1 < line.length) {
            i += 2;
            continue;
        }
        if (line[i] === quote) {
            return i + 1;
        }
        i++;
    }
    return line.length;
}

function readNumberLiteral(line, start) {
    let i = start;
    if (line[i] === '0' && (line[i + 1] === 'x' || line[i + 1] === 'X')) {
        i += 2;
        while (i < line.length && (isHexDigit(line[i]) || line[i] === '_')) i++;
        return i;
    }
    while (i < line.length && (isDigit(line[i]) || line[i] === '_')) i++;
    if (line[i] === '.' && isDigit(line[i + 1])) {
        i++;
        while (i < line.length && (isDigit(line[i]) || line[i] === '_')) i++;
    }
    if ((line[i] === 'e' || line[i] === 'E') && (isDigit(line[i + 1]) || line[i + 1] === '+' || line[i + 1] === '-')) {
        i++;
        if (line[i] === '+' || line[i] === '-') i++;
        while (i < line.length && isDigit(line[i])) i++;
    }
    return i;
}

function nextNonSpaceChar(line, idx) {
    let i = idx;
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
    return i < line.length ? line[i] : '';
}

function highlightCodeLikeLine(line, lang, state) {
    const isPhp = lang === 'php';
    const isJs = lang === 'js';
    const keywords = isPhp ? PHP_KEYWORDS : JS_KEYWORDS;
    let out = '';
    let i = 0;
    const len = line.length;
    let inBlock = state.block || null; // null | 'comment' | 'doc'
    let prevToken = '';
    let prevOp = '';

    // Heuristic: if a diff hunk starts mid-PHPDoc / JSDoc (e.g. ` * @param ...` or ` */`),
    // render the line in docblock style cleanly.
    if (!inBlock && /^\s*\*(?:\s|$|\/)/.test(line)) {
        const endIdx = line.indexOf('*/');
        if (endIdx !== -1) {
            out += `<span class="tok-doc">${highlightDocContent(line.slice(0, endIdx + 2))}</span>`;
            i = endIdx + 2;
        } else {
            return {
                html: `<span class="tok-doc">${highlightDocContent(line)}</span>`,
                state: { block: null },
            };
        }
    }

    while (i < len) {
        if (inBlock) {
            const endIdx = line.indexOf('*/', i);
            if (endIdx === -1) {
                const rest = line.slice(i);
                out += inBlock === 'doc'
                    ? `<span class="tok-doc">${highlightDocContent(rest)}</span>`
                    : span('comment', rest);
                return { html: out, state: { block: inBlock } };
            }
            const chunk = line.slice(i, endIdx + 2);
            out += inBlock === 'doc'
                ? `<span class="tok-doc">${highlightDocContent(chunk)}</span>`
                : span('comment', chunk);
            i = endIdx + 2;
            inBlock = null;
            continue;
        }

        const ch = line[i];

        // PHP open / close tags
        if (isPhp && ch === '<' && (line.startsWith('<?php', i) || line.startsWith('<?=', i))) {
            const tag = line.startsWith('<?php', i) ? '<?php' : '<?=';
            out += span('keyword', tag);
            i += tag.length;
            prevToken = tag;
            prevOp = '';
            continue;
        }
        if (isPhp && ch === '?' && line[i + 1] === '>') {
            out += span('keyword', '?>');
            i += 2;
            prevToken = '?>';
            prevOp = '';
            continue;
        }

        // Line comments: `//` (PHP & JS) or `#` (PHP, when not `#[` attribute)
        if (ch === '/' && line[i + 1] === '/') {
            out += span('comment', line.slice(i));
            return { html: out, state: { block: null } };
        }
        if (isPhp && ch === '#' && line[i + 1] !== '[') {
            out += span('comment', line.slice(i));
            return { html: out, state: { block: null } };
        }

        // PHP 8 Attribute opener `#[AttrName`
        if (isPhp && ch === '#' && line[i + 1] === '[') {
            let j = i + 2;
            while (j < len && (isWordChar(line[j]) || line[j] === '\\')) j++;
            out += span('attr', line.slice(i, j));
            i = j;
            prevToken = '#[';
            prevOp = '';
            continue;
        }

        // JS / TS Decorator `@Decorator`
        if (isJs && ch === '@' && isWordStart(line[i + 1])) {
            let j = i + 2;
            while (j < len && isWordChar(line[j])) j++;
            out += span('attr', line.slice(i, j));
            i = j;
            prevToken = '@';
            prevOp = '';
            continue;
        }

        // Block comments `/* ... */` & Doc comments `/** ... */`
        if (ch === '/' && line[i + 1] === '*') {
            const isDoc = line[i + 2] === '*' && line[i + 3] !== '/';
            const endIdx = line.indexOf('*/', i + 2);
            if (endIdx === -1) {
                const rest = line.slice(i);
                out += isDoc
                    ? `<span class="tok-doc">${highlightDocContent(rest)}</span>`
                    : span('comment', rest);
                return { html: out, state: { block: isDoc ? 'doc' : 'comment' } };
            }
            const chunk = line.slice(i, endIdx + 2);
            out += isDoc
                ? `<span class="tok-doc">${highlightDocContent(chunk)}</span>`
                : span('comment', chunk);
            i = endIdx + 2;
            continue;
        }

        // Strings: single, double, JS template literal
        if (ch === "'" || ch === '"' || (isJs && ch === '`')) {
            const end = readStringLiteral(line, i, ch);
            const raw = line.slice(i, end);
            const interp = (isPhp && ch === '"') || (isJs && ch === '`');
            out += highlightQuotedString(raw, ch, interp);
            i = end;
            prevToken = 'str';
            prevOp = '';
            continue;
        }

        // PHP variables `$foo` / `$this`
        if (isPhp && ch === '$' && i + 1 < len && isWordStart(line[i + 1])) {
            let j = i + 2;
            while (j < len && isWordChar(line[j])) j++;
            const varName = line.slice(i, j);
            out += span('variable', varName);
            i = j;
            prevToken = varName;
            prevOp = '';
            continue;
        }

        // Numbers
        if (isDigit(ch) && (i === 0 || !isWordChar(line[i - 1]))) {
            const end = readNumberLiteral(line, i);
            out += span('number', line.slice(i, end));
            i = end;
            prevToken = 'num';
            prevOp = '';
            continue;
        }

        // Member access operators (`->`, `?->`, `::`, `.`)
        if (isPhp && (line.startsWith('?->', i) || line.startsWith('->', i) || line.startsWith('::', i))) {
            const op = line.startsWith('?->', i) ? '?->' : line.slice(i, i + 2);
            out += escapeHtml(op);
            i += op.length;
            prevOp = op;
            continue;
        }
        if (isJs && (line.startsWith('?.', i) || ch === '.')) {
            const op = line.startsWith('?.', i) ? '?.' : '.';
            out += escapeHtml(op);
            i += op.length;
            prevOp = op;
            continue;
        }

        // Identifiers, keywords, functions/methods, properties, constants
        if (isWordStart(ch)) {
            let j = i + 1;
            while (j < len && isWordChar(line[j])) j++;
            const word = line.slice(i, j);
            const lower = word.toLowerCase();
            const nextCh = nextNonSpaceChar(line, j);

            if (prevToken === 'function') {
                out += span('function', word);
            } else if (prevOp === '->' || prevOp === '?->' || prevOp === '.' || prevOp === '?.') {
                if (nextCh === '(') {
                    out += span('function', word);
                } else if (isPhp) {
                    out += span('variable', word);
                } else if (isUpperConstant(word)) {
                    out += span('variable', word);
                } else {
                    out += escapeHtml(word);
                }
            } else if (prevOp === '::') {
                if (nextCh === '(') {
                    out += span('function', word);
                } else if (lower === 'class') {
                    out += span('keyword', word);
                } else if (isUpperConstant(word)) {
                    out += span('variable', word);
                } else {
                    out += escapeHtml(word);
                }
            } else if ((isPhp && keywords.has(lower)) || (!isPhp && keywords.has(word))) {
                out += span('keyword', word);
            } else if (nextCh === '(') {
                out += span('function', word);
            } else if (isUpperConstant(word)) {
                out += span('variable', word);
            } else {
                out += escapeHtml(word);
            }

            prevToken = lower;
            prevOp = '';
            i = j;
            continue;
        }

        if (ch !== ' ' && ch !== '\t') {
            prevToken = ch;
            prevOp = '';
        }
        out += escapeHtml(ch);
        i++;
    }

    return { html: out, state: { block: inBlock } };
}

function highlightMarkupLine(line, state) {
    let out = '';
    let i = 0;
    const len = line.length;
    let inBlock = state.block || null; // 'html-comment' | 'twig-comment'

    while (i < len) {
        if (inBlock === 'html-comment') {
            const endIdx = line.indexOf('-->', i);
            if (endIdx === -1) {
                return { html: out + span('comment', line.slice(i)), state: { block: 'html-comment' } };
            }
            out += span('comment', line.slice(i, endIdx + 3));
            i = endIdx + 3;
            inBlock = null;
            continue;
        }
        if (inBlock === 'twig-comment') {
            const endIdx = line.indexOf('#}', i);
            if (endIdx === -1) {
                return { html: out + span('comment', line.slice(i)), state: { block: 'twig-comment' } };
            }
            out += span('comment', line.slice(i, endIdx + 2));
            i = endIdx + 2;
            inBlock = null;
            continue;
        }

        if (line.startsWith('<!--', i)) {
            const endIdx = line.indexOf('-->', i + 4);
            if (endIdx === -1) {
                return { html: out + span('comment', line.slice(i)), state: { block: 'html-comment' } };
            }
            out += span('comment', line.slice(i, endIdx + 3));
            i = endIdx + 3;
            continue;
        }

        if (line.startsWith('{#', i)) {
            const endIdx = line.indexOf('#}', i + 2);
            if (endIdx === -1) {
                return { html: out + span('comment', line.slice(i)), state: { block: 'twig-comment' } };
            }
            out += span('comment', line.slice(i, endIdx + 2));
            i = endIdx + 2;
            continue;
        }

        // Twig expressions `{{ ... }}` and blocks `{% ... %}`
        if (line.startsWith('{{', i) || line.startsWith('{%', i)) {
            const close = line.startsWith('{{', i) ? '}}' : '%}';
            const endIdx = line.indexOf(close, i + 2);
            const sliceEnd = endIdx === -1 ? len : endIdx + 2;
            const inner = line.slice(i + 2, endIdx === -1 ? len : endIdx);
            out += span('meta', line.slice(i, i + 2));
            out += highlightCodeLikeLine(inner, 'js', { block: null }).html;
            if (endIdx !== -1) out += span('meta', close);
            i = sliceEnd;
            continue;
        }

        // HTML / XML tags `<tag attr="val">`
        if (line[i] === '<' && (line[i + 1] === '/' || line[i + 1] === '!' || isWordStart(line[i + 1]))) {
            const endIdx = line.indexOf('>', i + 1);
            const sliceEnd = endIdx === -1 ? len : endIdx + 1;
            const rawTag = line.slice(i, sliceEnd);
            out += highlightTagChunk(rawTag);
            i = sliceEnd;
            continue;
        }

        out += escapeHtml(line[i]);
        i++;
    }

    return { html: out, state: { block: inBlock } };
}

function highlightTagChunk(rawTag) {
    // Parse `<[/!]tagName attr="val" ... [/]>`
    const m = /^(<\/?[!?]?[a-zA-Z0-9:_-]+)([\s\S]*?)(\/?>)?$/.exec(rawTag);
    if (!m) return span('tag', rawTag);
    const [, openPart, attrsPart, closePart] = m;
    let out = span('tag', openPart);
    if (attrsPart) {
        let j = 0;
        while (j < attrsPart.length) {
            const ch = attrsPart[j];
            if (ch === '"' || ch === "'") {
                const end = readStringLiteral(attrsPart, j, ch);
                out += span('string', attrsPart.slice(j, end));
                j = end;
                continue;
            }
            if (isWordStart(ch) || ch === ':' || ch === '@') {
                let k = j + 1;
                while (k < attrsPart.length && (isWordChar(attrsPart[k]) || attrsPart[k] === '-' || attrsPart[k] === ':')) k++;
                out += span('tag-attr', attrsPart.slice(j, k));
                j = k;
                continue;
            }
            out += escapeHtml(ch);
            j++;
        }
    }
    if (closePart) out += span('tag', closePart);
    return out;
}

function highlightCssLine(line, state) {
    let out = '';
    let i = 0;
    const len = line.length;
    let inBlock = state.block || null;

    while (i < len) {
        if (inBlock === 'comment') {
            const endIdx = line.indexOf('*/', i);
            if (endIdx === -1) {
                return { html: out + span('comment', line.slice(i)), state: { block: 'comment' } };
            }
            out += span('comment', line.slice(i, endIdx + 2));
            i = endIdx + 2;
            inBlock = null;
            continue;
        }
        const ch = line[i];
        if (ch === '/' && line[i + 1] === '*') {
            const endIdx = line.indexOf('*/', i + 2);
            if (endIdx === -1) {
                return { html: out + span('comment', line.slice(i)), state: { block: 'comment' } };
            }
            out += span('comment', line.slice(i, endIdx + 2));
            i = endIdx + 2;
            continue;
        }
        if (ch === '/' && line[i + 1] === '/') {
            return { html: out + span('comment', line.slice(i)), state: { block: null } };
        }
        if (ch === '"' || ch === "'") {
            const end = readStringLiteral(line, i, ch);
            out += span('string', line.slice(i, end));
            i = end;
            continue;
        }
        if (ch === '@' && isWordStart(line[i + 1])) {
            let j = i + 2;
            while (j < len && (isWordChar(line[j]) || line[j] === '-')) j++;
            out += span('keyword', line.slice(i, j));
            i = j;
            continue;
        }
        if (ch === '#' && isHexDigit(line[i + 1])) {
            let j = i + 1;
            while (j < len && isHexDigit(line[j])) j++;
            out += span('number', line.slice(i, j));
            i = j;
            continue;
        }
        if (isDigit(ch) && (i === 0 || !isWordChar(line[i - 1]))) {
            let j = readNumberLiteral(line, i);
            while (j < len && (isWordStart(line[j]) || line[j] === '%')) j++;
            out += span('number', line.slice(i, j));
            i = j;
            continue;
        }
        // CSS custom property `--foo-bar` or property before `:`
        if ((ch === '-' && line[i + 1] === '-') || isWordStart(ch)) {
            let j = i + 1;
            while (j < len && (isWordChar(line[j]) || line[j] === '-')) j++;
            const word = line.slice(i, j);
            const nextCh = nextNonSpaceChar(line, j);
            if (word.startsWith('--')) {
                out += span('variable', word);
            } else if (nextCh === ':' && !line.slice(j).trimStart().startsWith('::')) {
                out += span('css-prop', word);
            } else if (nextCh === '(') {
                out += span('function', word);
            } else if (i === 0 || line[i - 1] === '.' || line[i - 1] === '#') {
                out += span('css-sel', word);
            } else {
                out += escapeHtml(word);
            }
            i = j;
            continue;
        }
        out += escapeHtml(ch);
        i++;
    }
    return { html: out, state: { block: inBlock } };
}

function highlightJsonLine(line) {
    let out = '';
    let i = 0;
    const len = line.length;
    while (i < len) {
        const ch = line[i];
        if (ch === '"') {
            const end = readStringLiteral(line, i, '"');
            const raw = line.slice(i, end);
            const isKey = nextNonSpaceChar(line, end) === ':';
            out += isKey ? span('variable', raw) : highlightQuotedString(raw, '"', false);
            i = end;
            continue;
        }
        if (ch === '-' && isDigit(line[i + 1]) || isDigit(ch)) {
            const start = i;
            if (ch === '-') i++;
            const end = readNumberLiteral(line, i);
            out += span('number', line.slice(start, end));
            i = end;
            continue;
        }
        if (isWordStart(ch)) {
            let j = i + 1;
            while (j < len && isWordChar(line[j])) j++;
            const word = line.slice(i, j);
            if (word === 'true' || word === 'false' || word === 'null') {
                out += span('keyword', word);
            } else {
                out += escapeHtml(word);
            }
            i = j;
            continue;
        }
        out += escapeHtml(ch);
        i++;
    }
    return { html: out, state: { block: null } };
}

function highlightYamlLine(line) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith('#')) {
        return { html: span('comment', line), state: { block: null } };
    }
    const keyMatch = /^(\s*(?:-\s+)?)([a-zA-Z0-9_.-]+|"[^"]*"|'[^']*')(\s*:)([\s\S]*)$/.exec(line);
    if (!keyMatch) {
        return highlightYamlValue(line);
    }
    const [, indent, key, colon, rest] = keyMatch;
    const valHtml = rest ? highlightYamlValue(rest).html : '';
    return {
        html: `${escapeHtml(indent)}${span('variable', key)}${escapeHtml(colon)}${valHtml}`,
        state: { block: null },
    };
}

function highlightYamlValue(chunk) {
    let out = '';
    let i = 0;
    const len = chunk.length;
    while (i < len) {
        const ch = chunk[i];
        if (ch === '#' && (i === 0 || chunk[i - 1] === ' ' || chunk[i - 1] === '\t')) {
            out += span('comment', chunk.slice(i));
            break;
        }
        if (ch === '"' || ch === "'") {
            const end = readStringLiteral(chunk, i, ch);
            out += span('string', chunk.slice(i, end));
            i = end;
            continue;
        }
        if (isDigit(ch) && (i === 0 || !isWordChar(chunk[i - 1]))) {
            const end = readNumberLiteral(chunk, i);
            out += span('number', chunk.slice(i, end));
            i = end;
            continue;
        }
        if (isWordStart(ch)) {
            let j = i + 1;
            while (j < len && (isWordChar(chunk[j]) || chunk[j] === '-')) j++;
            const word = chunk.slice(i, j);
            const lower = word.toLowerCase();
            if (lower === 'true' || lower === 'false' || lower === 'null' || lower === 'yes' || lower === 'no') {
                out += span('keyword', word);
            } else {
                out += escapeHtml(word);
            }
            i = j;
            continue;
        }
        out += escapeHtml(ch);
        i++;
    }
    return { html: out, state: { block: null } };
}

function highlightSqlLine(line, state) {
    let out = '';
    let i = 0;
    const len = line.length;
    let inBlock = state.block || null;

    while (i < len) {
        if (inBlock === 'comment') {
            const endIdx = line.indexOf('*/', i);
            if (endIdx === -1) {
                return { html: out + span('comment', line.slice(i)), state: { block: 'comment' } };
            }
            out += span('comment', line.slice(i, endIdx + 2));
            i = endIdx + 2;
            inBlock = null;
            continue;
        }
        const ch = line[i];
        if (ch === '-' && line[i + 1] === '-') {
            return { html: out + span('comment', line.slice(i)), state: { block: null } };
        }
        if (ch === '/' && line[i + 1] === '*') {
            const endIdx = line.indexOf('*/', i + 2);
            if (endIdx === -1) {
                return { html: out + span('comment', line.slice(i)), state: { block: 'comment' } };
            }
            out += span('comment', line.slice(i, endIdx + 2));
            i = endIdx + 2;
            continue;
        }
        if (ch === "'" || ch === '"') {
            const end = readStringLiteral(line, i, ch);
            out += span('string', line.slice(i, end));
            i = end;
            continue;
        }
        if (isDigit(ch) && (i === 0 || !isWordChar(line[i - 1]))) {
            const end = readNumberLiteral(line, i);
            out += span('number', line.slice(i, end));
            i = end;
            continue;
        }
        if (isWordStart(ch)) {
            let j = i + 1;
            while (j < len && isWordChar(line[j])) j++;
            const word = line.slice(i, j);
            if (SQL_KEYWORDS.has(word.toLowerCase())) {
                out += span('keyword', word);
            } else if (nextNonSpaceChar(line, j) === '(') {
                out += span('function', word);
            } else {
                out += escapeHtml(word);
            }
            i = j;
            continue;
        }
        out += escapeHtml(ch);
        i++;
    }
    return { html: out, state: { block: inBlock } };
}

function highlightShellOrDockerLine(line, lang) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith('#!')) {
        return { html: span('meta', line), state: { block: null } };
    }
    if (trimmed.startsWith('#')) {
        return { html: span('comment', line), state: { block: null } };
    }
    const kwSet = lang === 'dockerfile' ? DOCKERFILE_KEYWORDS : SHELL_KEYWORDS;
    let out = '';
    let i = 0;
    const len = line.length;
    while (i < len) {
        const ch = line[i];
        if (ch === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
            out += span('comment', line.slice(i));
            break;
        }
        if (ch === '"' || ch === "'") {
            const end = readStringLiteral(line, i, ch);
            out += highlightQuotedString(line.slice(i, end), ch, ch === '"');
            i = end;
            continue;
        }
        if (ch === '$') {
            if (line[i + 1] === '{') {
                const close = line.indexOf('}', i + 2);
                const end = close === -1 ? len : close + 1;
                out += span('variable', line.slice(i, end));
                i = end;
                continue;
            }
            if (isWordStart(line[i + 1])) {
                let j = i + 2;
                while (j < len && isWordChar(line[j])) j++;
                out += span('variable', line.slice(i, j));
                i = j;
                continue;
            }
        }
        if (isWordStart(ch)) {
            let j = i + 1;
            while (j < len && (isWordChar(line[j]) || line[j] === '-')) j++;
            const word = line.slice(i, j);
            if (line[j] === '=') {
                out += span('variable', word);
            } else if (kwSet.has(word.toLowerCase())) {
                out += span('keyword', word);
            } else {
                out += escapeHtml(word);
            }
            i = j;
            continue;
        }
        out += escapeHtml(ch);
        i++;
    }
    return { html: out, state: { block: null } };
}

function highlightMakefileLine(line) {
    if (line.trimStart().startsWith('#')) {
        return { html: span('comment', line), state: { block: null } };
    }
    const targetMatch = /^([a-zA-Z0-9_./-]+)(\s*:)(.*)$/.exec(line);
    if (targetMatch && !line.startsWith('\t') && !line.startsWith(' ')) {
        const [, target, colon, rest] = targetMatch;
        return {
            html: `${span('function', target)}${escapeHtml(colon)}${highlightShellOrDockerLine(rest, 'shell').html}`,
            state: { block: null },
        };
    }
    return highlightShellOrDockerLine(line, 'shell');
}

function highlightIniLine(line) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith('#') || trimmed.startsWith(';')) {
        return { html: span('comment', line), state: { block: null } };
    }
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        return { html: span('meta', line), state: { block: null } };
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx > 0) {
        const left = line.slice(0, eqIdx);
        const right = line.slice(eqIdx + 1);
        return {
            html: `${span('variable', left)}=${highlightYamlValue(right).html}`,
            state: { block: null },
        };
    }
    return { html: escapeHtml(line), state: { block: null } };
}

function highlightMarkdownLine(line) {
    if (/^\s{0,3}#{1,6}\s/.test(line)) {
        return { html: span('keyword', line), state: { block: null } };
    }
    if (/^\s*```/.test(line)) {
        return { html: span('meta', line), state: { block: null } };
    }
    // Inline code `...`
    let out = '';
    const re = /(`[^`]+`)/g;
    let last = 0;
    let m;
    while ((m = re.exec(line)) !== null) {
        if (m.index > last) out += escapeHtml(line.slice(last, m.index));
        out += span('string', m[1]);
        last = m.index + m[0].length;
    }
    if (last < line.length) out += escapeHtml(line.slice(last));
    return { html: out, state: { block: null } };
}

/**
 * Highlights a single line of code for the given language and optional multiline state.
 * Always returns strictly HTML-escaped markup safe for `innerHTML`.
 */
export function highlightLine(line, lang, state = { block: null }) {
    const text = String(line ?? '');
    if (!text) return { html: '', state };

    switch (lang) {
        case 'php':
        case 'js':
            return highlightCodeLikeLine(text, lang, state);
        case 'markup':
            return highlightMarkupLine(text, state);
        case 'css':
            return highlightCssLine(text, state);
        case 'json':
            return highlightJsonLine(text);
        case 'yaml':
            return highlightYamlLine(text);
        case 'sql':
            return highlightSqlLine(text, state);
        case 'shell':
        case 'dockerfile':
            return highlightShellOrDockerLine(text, lang);
        case 'makefile':
            return highlightMakefileLine(text);
        case 'ini':
            return highlightIniLine(text);
        case 'markdown':
            return highlightMarkdownLine(text);
        default:
            return { html: escapeHtml(text), state: { block: null } };
    }
}

/**
 * Highlights all lines in a diff hunk while maintaining independent multiline
 * comment/PHPDoc state for the old-file (`del`/`context`) and new-file (`add`/`context`)
 * streams. Returns an array of safe HTML strings parallel to `hunkLines`.
 */
export function highlightHunkLines(hunkLines, filePath) {
    const lang = detectLanguage(filePath);
    const list = Array.isArray(hunkLines) ? hunkLines : [];
    if (lang === 'plain') {
        return list.map((line) => escapeHtml(line && line.text != null ? line.text : ''));
    }

    let oldState = { block: null };
    let newState = { block: null };
    const result = new Array(list.length);

    for (let idx = 0; idx < list.length; idx++) {
        const line = list[idx];
        const text = line && line.text != null ? String(line.text) : '';
        const type = line && line.type ? line.type : 'context';

        if (type === 'del') {
            const res = highlightLine(text, lang, oldState);
            oldState = res.state;
            result[idx] = res.html;
        } else if (type === 'add') {
            const res = highlightLine(text, lang, newState);
            newState = res.state;
            result[idx] = res.html;
        } else {
            // Context line belongs to both streams; use newState (syncing oldState)
            const res = highlightLine(text, lang, newState);
            newState = res.state;
            oldState = res.state;
            result[idx] = res.html;
        }
    }

    return result;
}
