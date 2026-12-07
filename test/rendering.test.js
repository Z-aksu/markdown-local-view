const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs').promises;
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createApp, renderMarkdown } = require('../src/server');

async function makeFixture() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'markdown-view-'));
    await fs.mkdir(path.join(root, 'docs'), { recursive: true });
    await fs.writeFile(path.join(root, 'README.md'), '# Intro\n\nWelcome.');
    await fs.writeFile(path.join(root, 'docs', 'complex.md'), [
        '# Complex',
        '',
        'Inline $E = mc^2$ and \\(x_i\\).',
        '',
        '$$',
        '\\begin{aligned}',
        'a &= b \\\\',
        'c &= d',
        '\\end{aligned}',
        '$$',
        '',
        '- [x] done',
        '- [ ] todo',
        '',
        '| A | B |',
        '| --- | --- |',
        '| 1 | 2 |',
        '',
        '![Local image](./image.png)',
        '',
        '[README](../README.md#intro)',
        '',
        '```js',
        "const value = '$not-math$';",
        '```'
    ].join('\n'));
    await fs.writeFile(path.join(root, 'docs', 'image.png'), 'fake-image');
    return root;
}

function request(server, requestPath) {
    const address = server.address();
    return new Promise((resolve, reject) => {
        const req = http.get({ hostname: '127.0.0.1', port: address.port, path: requestPath }, response => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', chunk => { body += chunk; });
            response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
        });
        req.on('error', reject);
    });
}

test('renderMarkdown supports GFM, math, safe links, and heading ids', () => {
    const html = renderMarkdown([
        '# Hello world',
        '',
        '- [x] done',
        '',
        '| A | B |',
        '| --- | --- |',
        '| 1 | 2 |',
        '',
        'Math $x_i$ and [unsafe](javascript:alert(1))'
    ].join('\n'), 'README.md');
    assert.match(html, /<h1 id="hello-world">/);
    assert.match(renderMarkdown('\uFEFF# BOM heading', 'README.md'), /<h1 id="bom-heading">/);
    assert.match(html, /type="checkbox"/);
    assert.match(html, /<table>/);
    assert.match(html, /x_i/);
    assert.doesNotMatch(html, /javascript:/i);
    assert.doesNotMatch(renderMarkdown('# <script>alert(1)</script>', 'README.md'), /<script>/i);
    assert.match(renderMarkdown('Price: $5 and $10', 'README.md'), /Price: \$5 and \$10/);
});

test('reading preserves single newlines without splitting paragraphs or code', () => {
    const source = ['第一行', '**第二行**', '第三行  ', '第四行', '', '下一段。', '',
        '多行', '标题', '------', '', '```txt', 'one', 'two', '```'].join('\n');
    const html = renderMarkdown(source, 'README.md');
    assert.match(html, /<p>第一行<br>\n<strong>第二行<\/strong><br>\n第三行<br>第四行<\/p>\n<p>下一段。<\/p>/);
    assert.match(html, /<h2 id="多行-标题">多行<br>\n标题<\/h2>/);
    assert.match(html, /<pre><code class="language-txt">one\ntwo\n<\/code><\/pre>/);
    assert.equal(renderMarkdown(source.replaceAll('\n', '\r\n'), 'README.md'), html);
});

test('reading preserves extra blank lines around blocks without counting code or math lines twice', () => {
    const source = ['', 'Intro.', '', ' \t', '', '![Diagram](./diagram.png)', '',
        '$$x$$', '', '', '```txt', 'one', '', '', 'two', '```', '', ''].join('\r\n');
    const html = renderMarkdown(source, 'README.md');
    const gap = lines => `<div class="md-blank-lines" aria-hidden="true" style="--md-blank-lines:${lines}"></div>\n`;
    assert.ok(html.startsWith(gap(1) + '<p>Intro.</p>\n' + gap(2)));
    assert.ok(html.includes('</p>\n<div class="md-math" data-display="true">x</div>\n' + gap(1) + '<pre>'));
    assert.ok(html.endsWith('<pre><code class="language-txt">one\n\n\ntwo\n</code></pre>\n' + gap(1)));
    const nested = renderMarkdown('> First\n>\n>\n> Second\n\n- One\n\n\n- Two', 'README.md');
    assert.ok(nested.includes('<blockquote>\n<p>First</p>\n' + gap(1) + '<p>Second</p>'));
    assert.ok(nested.includes('<li><p>One</p>\n' + gap(1) + '</li>'));
    assert.equal(renderMarkdown('\n \t\n', 'README.md'), '');
    assert.doesNotMatch(renderMarkdown('```\none\n\n\n', 'README.md'), /md-blank-lines/);
});

test('file links show the written path and keep navigation and download targets', () => {
    const markdown = [
        '[Another document](./guide.mkd)', '[Source file](../example.json)',
        '[Outside file](../../example.json)', '[Local file](D:/project/Example%20file.vue:15)',
        '[External file](https://example.com/files/report.pdf?a=1&b=2#page=3 "Report notes")',
        '[Escaped path](file:///D:/a%22%3Cb%3E.json)', '[Website](https://example.com)'
    ].join('\n\n');
    const html = renderMarkdown(markdown, 'notes/README.md');
    assert.match(html, /<a href="#file\/notes%2Fguide.mkd">Another document<\/a>/);
    assert.match(html, /<a href="\/assets\/example\.json" [^>]*data-resource-path="\.\.\/example\.json" [^>]* download>Source file<\/a>/);
    assert.match(html, /<span class="md-attachment md-attachment--code" tabindex="0" data-resource-path="\.\.\/\.\.\/example\.json" [^>]*>Outside file<\/span>/);
    assert.match(html, /<span class="md-attachment md-attachment--file" tabindex="0" data-resource-path="D:\/project\/Example file\.vue:15" [^>]*>Local file<\/span>/);
    const external = 'https://example.com/files/report.pdf?a=1&amp;b=2#page=3';
    assert.ok(html.includes(`href="${external}" class="md-attachment md-attachment--pdf" data-resource-path="${external}"`));
    assert.match(html, /title="Report notes">External file<\/a>/);
    assert.match(html, /data-resource-path="file:\/\/\/D:\/a&quot;&lt;b&gt;\.json"/);
    assert.match(html, /<a href="https:\/\/example.com">Website<\/a>/);
    const shared = renderMarkdown(markdown, 'notes/README.md', () => null, { showUnavailablePaths: false });
    assert.doesNotMatch(shared, /D:\/project|file:\/\/\/|\.\.\/\.\.\/example/);
});

test('HTTP app serves tree/content/assets and rejects traversal', async t => {
    const root = await makeFixture();
    const app = createApp(root);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        await fs.rm(root, { recursive: true, force: true });
    });

    const tree = await request(server, '/api/tree');
    assert.equal(tree.status, 200);
    assert.match(tree.body, /complex\.md/);

    const content = await request(server, '/api/content?path=docs%2Fcomplex.md');
    assert.equal(content.status, 200);
    const parsed = JSON.parse(content.body);
    assert.match(parsed.html, /E = mc/);
    assert.match(parsed.html, /type="checkbox"/);
    assert.match(parsed.html, /<table>/);
    assert.match(parsed.html, /src="\/assets\/docs\/image.png"/);
    assert.match(parsed.html, /#file\/README.md/);
    assert.match(parsed.html, /not-math/);

    const image = await request(server, '/assets/docs/image.png');
    assert.equal(image.status, 200);
    assert.equal(image.body, 'fake-image');

    const traversal = await request(server, '/api/content?path=..%2Foutside.md');
    assert.equal(traversal.status, 403);

    const assetTraversal = await request(server, '/assets/..%2Foutside.txt');
    assert.equal(assetTraversal.status, 403);
});

test('viewer navigation reads the current build entry without restarting the server', async t => {
    const indexPath = path.resolve(__dirname, '../dist/index.html');
    let template = '<html lang="en" data-viewer-language><title>Markdown Viewer</title><script src="/_viewer/index-first.js"></script></html>';
    const readFile = fs.readFile;
    t.mock.method(fs, 'readFile', (file, ...args) => file === indexPath ? Promise.resolve(template) : readFile(file, ...args));
    const server = createApp(undefined, { config: { language: 'zh-CN' } }).listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    t.after(() => new Promise(resolve => server.close(resolve)));

    const oldBuild = await request(server, '/');
    assert.equal(oldBuild.status, 200);
    assert.equal(oldBuild.headers['cache-control'], 'no-store');
    assert.match(oldBuild.body, /index-first\.js/);
    assert.match(oldBuild.body, /lang="zh-CN"/);
    template = template.replace('index-first.js', 'index-second.js');
    const newBuild = await request(server, '/index.html');
    assert.equal(newBuild.status, 200);
    assert.match(newBuild.body, /index-second\.js/);
    assert.doesNotMatch(newBuild.body, /index-first\.js/);
});
