import assert from 'node:assert/strict';
import test from 'node:test';

import { renderMarkdown, stripMarkdownToPlainPreview } from '../../public/markdown.js';

test('returns an empty string for empty input', () => {
    assert.equal(renderMarkdown(''), '');
    assert.equal(renderMarkdown(null), '');
});

test('escapes HTML so stored GitLab content can never become markup', () => {
    const html = renderMarkdown('<script>alert(1)</script> & <b>x</b>');
    assert.equal(html, '<p>&lt;script&gt;alert(1)&lt;/script&gt; &amp; &lt;b&gt;x&lt;/b&gt;</p>');
});

test('renders headings, paragraphs and GitLab-style line breaks', () => {
    const html = renderMarkdown('## Title\n\nfirst line\nsecond line');
    assert.ok(html.includes('<h2>Title</h2>'));
    assert.ok(html.includes('<p>first line<br>second line</p>'));
});

test('renders bold, italic and strikethrough', () => {
    const html = renderMarkdown('**bold**, *italic*, _alt italic_, ~~gone~~');
    assert.ok(html.includes('<strong>bold</strong>'));
    assert.ok(html.includes('<em>italic</em>'));
    assert.ok(html.includes('<em>alt italic</em>'));
    assert.ok(html.includes('<del>gone</del>'));
});

test('leaves snake_case untouched', () => {
    const html = renderMarkdown('use snake_case_here');
    assert.ok(!html.includes('<em>'));
});

test('renders links and images as safe anchors with re-escaped hrefs', () => {
    const html = renderMarkdown('[site](https://example.test/a?b=1&c=2) ![pic](https://example.test/p.png)');
    assert.ok(html.includes('<a href="https://example.test/a?b=1&amp;c=2">site</a>'));
    assert.ok(html.includes('<a href="https://example.test/p.png">pic</a>'));
});

test('refuses javascript: and data: links', () => {
    const js = renderMarkdown('[x](javascript:alert(1))');
    const data = renderMarkdown('[x](data:text/html,hi)');
    assert.ok(!js.includes('<a '));
    assert.ok(!data.includes('<a '));
});

test('renders fenced code blocks with escaped content', () => {
    const html = renderMarkdown('```php\n$foo = "<bar>";\n```');
    assert.ok(html.includes('<pre><code>$foo = &quot;&lt;bar&gt;&quot;;</code></pre>'));
});

test('renders inline code', () => {
    const html = renderMarkdown('use `state` param');
    assert.ok(html.includes('<code>state</code>'));
});

test('renders unordered lists and task lists', () => {
    const html = renderMarkdown('- a\n- [ ] todo\n- [x] done');
    assert.ok(html.startsWith('<ul>'));
    assert.ok(html.includes('<li>a</li>'));
    assert.ok(html.includes('<input type="checkbox" disabled>'));
    assert.ok(html.includes('<input type="checkbox" disabled checked>'));
});

test('renders ordered lists', () => {
    const html = renderMarkdown('1. one\n2. two');
    assert.ok(html.includes('<ol><li>one</li><li>two</li></ol>'));
});

test('renders blockquotes and horizontal rules', () => {
    const html = renderMarkdown('> quoted text\n\n---');
    assert.ok(html.includes('<blockquote>quoted text</blockquote>'));
    assert.ok(html.includes('<hr>'));
});

test('externalLinks option adds target=_blank rel=noopener noreferrer and safely auto-links bare URLs without touching code or XSS', () => {
    const md = [
        '## MR Notes',
        '',
        'See [Design doc](https://docs.example.test/spec?a=1&b=2) or https://gitlab.example.test/issues/42.',
        'Keep `https://code.example.test/ignored` literal and block [bad](javascript:alert(1)).',
        '',
        '- [x] Verified `<script>alert("xss")</script>` is escaped',
        '- [ ] Follow-up check',
    ].join('\n');

    const html = renderMarkdown(md, { externalLinks: true });
    assert.ok(html.includes('<h2>MR Notes</h2>'));
    assert.ok(html.includes('<a href="https://docs.example.test/spec?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">Design doc</a>'));
    assert.ok(html.includes('<a href="https://gitlab.example.test/issues/42" target="_blank" rel="noopener noreferrer">https://gitlab.example.test/issues/42</a>.'));
    assert.ok(html.includes('<code>https://code.example.test/ignored</code>'));
    assert.ok(!html.includes('href="javascript:'));
    assert.ok(!html.includes('<script>'));
    assert.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));
    assert.ok(html.includes('<input type="checkbox" disabled checked>'));
    assert.ok(html.includes('<input type="checkbox" disabled>'));
});

test('renders GFM pipe tables with alignment, inline formatting, escaped pipes, and strict XSS escaping', () => {
    const md = [
        '| Feature | Status | Count |',
        '| :--- | :---: | ---: |',
        '| `OAuth` **flow** | [Docs](https://docs.example.test/oauth) | 12 |',
        '| Escaped `a \\| b` pipe | *italic* <img src=x onerror=alert(1)> | 3 |',
    ].join('\n');

    const html = renderMarkdown(md, { externalLinks: true });
    assert.ok(html.includes('<div class="cr-md-table-wrap"><table class="cr-md-table">'));
    assert.ok(html.includes('<th style="text-align:left">Feature</th>'));
    assert.ok(html.includes('<th style="text-align:center">Status</th>'));
    assert.ok(html.includes('<th style="text-align:right">Count</th>'));
    assert.ok(html.includes('<td style="text-align:left"><code>OAuth</code> <strong>flow</strong></td>'));
    assert.ok(html.includes('<td style="text-align:center"><a href="https://docs.example.test/oauth" target="_blank" rel="noopener noreferrer">Docs</a></td>'));
    assert.ok(html.includes('<td style="text-align:right">12</td>'));
    assert.ok(html.includes('<td style="text-align:left">Escaped <code>a | b</code> pipe</td>'));
    assert.ok(html.includes('<em>italic</em> &lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(!html.includes('<img '));
});

test('supports outer-pipe-free GFM tables and leaves non-table pipe text intact', () => {
    const tableNoOuter = [
        'Col A | Col B',
        '--- | ---:',
        'foo | 42',
    ].join('\n');
    const html = renderMarkdown(tableNoOuter);
    assert.ok(html.includes('<thead><tr><th>Col A</th><th style="text-align:right">Col B</th></tr></thead>'));
    assert.ok(html.includes('<tbody><tr><td>foo</td><td style="text-align:right">42</td></tr></tbody>'));

    const notATable = 'Use `A | B` for union types\nnext line with | pipe';
    const plainHtml = renderMarkdown(notATable);
    assert.ok(!plainHtml.includes('<table'));
    assert.ok(plainHtml.includes('<code>A | B</code>'));
});

test('supports multi-backtick inline code spans and optional Darcula syntax highlighting on fenced blocks with strict XSS safety', () => {
    const multi = renderMarkdown('Use ``a ` b`` and `` `nested` `` plus `<img src=x onerror=alert(1)>` safely.');
    assert.ok(multi.includes('<code>a ` b</code>'));
    assert.ok(multi.includes('<code>`nested`</code>'));
    assert.ok(multi.includes('<code>&lt;img src=x onerror=alert(1)&gt;</code>'));
    assert.ok(!multi.includes('<img '));

    const phpBlock = renderMarkdown(
        'Check this:\n```php\npublic function run(string $x = "<script>"): int { return 1; }\n```',
        { externalLinks: true, highlightCode: true },
    );
    assert.ok(phpBlock.includes('<pre class="cr-md-code" data-lang="php"><code class="lang-php">'));
    assert.ok(phpBlock.includes('<span class="tok-keyword">public</span>'));
    assert.ok(phpBlock.includes('<span class="tok-variable">$x</span>'));
    assert.ok(phpBlock.includes('&lt;script&gt;'));
    assert.ok(!phpBlock.includes('<script>'));

    // Plain / suggestion fences without known syntax language still render clean escaped <pre><code>
    const suggestionBlock = renderMarkdown('```suggestion:-0+0\nconst x = "<bad>";\n```', { highlightCode: true });
    assert.ok(suggestionBlock.includes('<pre><code>const x = &quot;&lt;bad&gt;&quot;;</code></pre>'));

    // Collapsed 1-line preview strips backticks, fences, bold, and links into clean plain text
    const preview = stripMarkdownToPlainPreview(
        'Remove `.post` from **route** [docs](https://example.test/doc)\n```php\nreturn $a;\n```',
    );
    assert.equal(preview, 'Remove .post from route docs return $a;');
    assert.ok(!preview.includes('`'));
});

test('renders safe <details>/<summary> blocks, rewrites /uploads/ images & links via authenticated proxy, and blocks XSS', () => {
    const md = [
        'Intro text before screenshots.',
        '<details><summary>Screenshots</summary>',
        '',
        '![Cards closed](/uploads/882ca8f19fd7b9d5a396cdfe8c188db7/cards-closed-1440.jpg)',
        '<img src="/uploads/882ca8f19fd7b9d5a396cdfe8c188db7/modal.png" alt="Modal" width="420" onerror="alert(1)">',
        'Download [attachment](/uploads/882ca8f19fd7b9d5a396cdfe8c188db7/report.txt)',
        '</details>',
        '',
        '<details open>',
        '<summary>Open **notes**</summary>',
        '- item 1',
        '</details>',
        '',
        '<details onclick="alert(1)"><summary>Bad</summary>xss</details>',
        '<img src="javascript:alert(1)" alt="bad">',
        '<img src=x onerror=alert(1)>',
    ].join('\n');

    const html = renderMarkdown(md, { externalLinks: true, renderImages: true, projectId: 42 });

    // Valid <details>/<summary> rendered with nested Markdown & images
    assert.ok(html.includes('<details class="cr-md-details"><summary class="cr-md-summary">Screenshots</summary>'));
    assert.ok(html.includes('src="/api/projects/42/uploads/882ca8f19fd7b9d5a396cdfe8c188db7/cards-closed-1440.jpg"'));
    assert.ok(html.includes('alt="Cards closed"'));
    assert.ok(html.includes('src="/api/projects/42/uploads/882ca8f19fd7b9d5a396cdfe8c188db7/modal.png"'));
    assert.ok(html.includes('width="420"'));
    assert.ok(html.includes('href="/api/projects/42/uploads/882ca8f19fd7b9d5a396cdfe8c188db7/report.txt" target="_blank" rel="noopener noreferrer">attachment</a>'));
    assert.ok(html.includes('<details class="cr-md-details" open><summary class="cr-md-summary">Open <strong>notes</strong></summary>'));
    assert.ok(html.includes('<ul><li>item 1</li></ul>'));

    // XSS attempts strictly escaped / stripped (never live HTML attributes or javascript: URLs)
    assert.ok(!/<[^>]*\son(?:click|error|load)=/i.test(html));
    assert.ok(!/<[^>]*\b(?:href|src)="javascript:/i.test(html));
    assert.ok(html.includes('&lt;details onclick=&quot;alert(1)&quot;&gt;'));
    assert.ok(html.includes('&lt;img src=&quot;javascript:alert(1)&quot; alt=&quot;bad&quot;&gt;'));
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
});
