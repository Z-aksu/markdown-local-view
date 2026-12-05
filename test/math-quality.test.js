const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { renderMarkdown } = require('../src/server');

const render = content => renderMarkdown(content, 'docs/指南.md');
const formulas = html => [...html.matchAll(/<(span|div) class="md-math" data-display="(true|false)">([\s\S]*?)<\/\1>/g)]
    .map(([, , display, tex]) => ({ display: display === 'true', tex }));

test('complex GFM keeps exact math boundaries and valid Markdown structure', () => {
    const source = fs.readFileSync(path.join(__dirname, 'math-quality.md'), 'utf8');
    const html = render(source.replace(/\r?\n/g, '\n'));
    assert.equal(render(source.replace(/\r?\n/g, '\r\n')), html);
    const math = formulas(html);
    assert.equal(math.length, 16);
    assert.equal(math.filter(item => item.display).length, 3);
    assert.ok(math.some(({ tex }) => tex.includes('A &amp;\\Leftrightarrow B \\\\')));
    assert.ok(math.some(({ tex }) => tex === '\\text{cost \\$5}'));
    assert.match(html, /<table>[\s\S]*<strong>有效<\/strong>[\s\S]*<del>待核对<\/del>/);
    assert.match(html, /<blockquote>[\s\S]*<div class="md-math"[\s\S]*<\/blockquote>/);
    assert.match(html, /<pre><code[^>]*>[^<]*\$this_is_code\$/);
    assert.match(html, /<pre><code[^>]*>[^<]*\$this_is_also_code\$/);
    assert.match(html, /<pre><code[^>]*>[^<]*\$this_is_indented_code\$/);
    assert.match(html, /<strong>强调中的公式 <span class="md-math"/);
});

test('math does not reinterpret Markdown escapes, code, currency, or link destinations', () => {
    const html = render(String.raw`A \$x\$, $5 and $10, $5–$10, $100. \(x_i\), $$x<y$$, $a$ and $b$.

[max $x$](./cash$5$.md "$title$") ![price $5$](./price%20%241%24.png)

A \` unmatched marker, then $survives$.

Before \\(plain\\) and &#36;entity&#36;; supports \\ and $\left\|x\right\|$.

$$

Unmatched display marker before a fresh paragraph with $ok$.`);
    const math = formulas(html);
    assert.deepEqual(math.map(item => item.tex), [
        'x_i', 'x&lt;y', 'a', 'b', 'x', 'survives', '\\left\\|x\\right\\|', 'ok'
    ]);
    assert.match(html, /href="#file\/docs%2Fcash%245%24.md" title="\$title\$"/);
    assert.match(html, /src="\/assets\/docs\/price%20%241%24.png" alt="price \$5\$"/);
    assert.match(html, /\$x\$, \$5 and \$10, \$5–\$10, \$100/);
});

test('headings keep format, unique Unicode slugs and document-local anchor links', () => {
    const html = render('# **量词** 与 `逻辑` $p_i$\n\n# 量词 与 逻辑\n\n[同页](#%E9%87%8F%E8%AF%8D-%E4%B8%8E-%E9%80%BB%E8%BE%91)\n\n[跨页](./另%20一页.md#%E7%9B%AE%E5%BD%95)');
    assert.match(html, /<h1 id="量词-与-逻辑"><strong>量词<\/strong> 与 <code>逻辑<\/code>/);
    assert.match(html, /<h1 id="量词-与-逻辑-1">/);
    assert.ok(html.includes(`#file/${encodeURIComponent('docs/指南.md')}#${encodeURIComponent('量词-与-逻辑')}`));
    assert.ok(html.includes(`#file/${encodeURIComponent('docs/另 一页.md')}#${encodeURIComponent('目录')}`));
});


test('emphasis and strikethrough do not close on operators inside math', () => {
    const html = render(String.raw`**$x^{**}$** and *the formula $x*y$* and **\(\text{a**b}\)** and ~~real $x~~y$ end~~`);
    assert.deepEqual(formulas(html).map(item => item.tex), ['x^{**}', 'x*y', '\\text{a**b}', 'x~~y']);
    assert.match(html, /<strong><span[^>]*>x\^\{\*\*\}<\/span><\/strong>/);
    assert.match(html, /<em>the formula <span[^>]*>x\*y<\/span><\/em>/);
    assert.match(html, /<del>real <span[^>]*>x~~y<\/span> end<\/del>/);
});

test('display blocks follow text and stay within their Markdown containers', () => {
    const html = render('Lead line\n$$\na+b\n$$\nFollowing\n\n- Item\n  $$\n  x^2\n  $$\n\n> \\[\n> x^3\n> \\]');
    assert.deepEqual(formulas(html), ['a+b', 'x^2', 'x^3'].map(tex => ({ tex, display: true })));
    assert.match(html, /<p>Lead line<\/p>\n<div[^>]*>a\+b<\/div>\n<p>Following<\/p>/);
    assert.match(html, /<li>Item<div[^>]*>x\^2<\/div>\n<\/li>/);
    assert.match(html, /<blockquote>\n<div[^>]*>x\^3<\/div>\n<\/blockquote>/);
});

test('empty and unmatched display delimiters preserve later code and math', () => {
    const html = render('$$\n```txt\n$$\n```\n\n$$\n\n$$\na+b\n$$\n\n\\[ \\]\n\nAfter with $x$.');
    assert.deepEqual(formulas(html), [{ tex: 'a+b', display: true }, { tex: 'x', display: false }]);
    assert.match(html, /<pre><code class="language-txt">\$\$\n<\/code><\/pre>/);
    assert.match(html, /<p>\$\$<\/p>/);
});
