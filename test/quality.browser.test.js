const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const { createApp } = require('../src/server');

const scrollTop = page => page.locator('.content').evaluate(element => element.scrollTop);
const article = page => page.locator('#markdown-content');

async function screenshot(page, file) {
    const output = process.env.MARKDOWN_VIEW_SCREENSHOTS;
    if (!output) return;
    await fs.mkdir(output, { recursive: true });
    await page.screenshot({ path: path.join(output, file), animations: 'disabled' });
}

test('reader quality in a real browser', { timeout: 90_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'markdown-view-quality-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const guide = 'file/100% #中文.md';
    const next = '另一页.md';
    await fs.mkdir(path.join(root, 'file'));
    await fs.copyFile(path.join(__dirname, '../test_docs/subdir/pic.png'), path.join(root, 'file', 'has space.png'));
    const fixture = await fs.readFile(path.join(__dirname, 'math-quality.md'), 'utf8');
    const filler = '阅读位置测试段落。'.repeat(18) + '\n\n';
    await fs.writeFile(path.join(root, guide), [
        '# **数学与逻辑**', '', '[同页锚点](#%E9%94%9A%E7%82%B9)', '',
        '[跨页锚点](../%E5%8F%A6%E4%B8%80%E9%A1%B5.md#%E7%AC%AC%E4%BA%8C%E8%8A%82)', '',
        '[![链接图片](has%20space.png)](../%E5%8F%A6%E4%B8%80%E9%A1%B5.md)', '',
        '![图片 $不渲染$](has%20space.png "图片放大")', '', fixture,
        '## 宽内容', '', '| 甲 | 乙 | 丙 | 丁 | 戊 | 己 |', '| - | - | - | - | - | - |', '| 1 | 2 | 3 | 4 | 5 | 6 |', '',
        '```txt', 'long-code-'.repeat(30), '```', '',
        `$$${'a_i+'.repeat(45)}0$$`, '',
        String.raw`Inline radical: $\sqrt{3}$.`, '',
        `行内：$\\text{${'longinline'.repeat(12)}}$。`, '',
        '坏公式 $\\frac{7$，继续 $3+4=7$。', '',
        filler.repeat(20), '## 锚点', '', '[回到顶部](#)', '', filler.repeat(20)
    ].join('\n'));
    await fs.writeFile(path.join(root, next), `# 另一页\n\n${filler.repeat(18)}## 第二节\n\n${filler.repeat(18)}`);
    await fs.writeFile(path.join(root, 'retry.md'), '# 请求恢复');
    const server = createApp(root).listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, ignoreDefaultArgs: ['--hide-scrollbars'] });
    t.after(() => browser.close());
    const open = async (subtest, options = {}, initial = '') => {
        const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce', ...options });
        page.setDefaultTimeout(15_000);
        subtest.after(() => page.close());
        const pageErrors = [];
        page.on('pageerror', error => pageErrors.push(error.message));
        subtest.after(() => assert.deepEqual(pageErrors, []));
        await page.goto(base + initial);
        return page;
    };
    const guideHash = `/#file/${encodeURIComponent(guide)}`;

    await t.test('KaTeX renders exact math tokens, keeps source fallback, and loads fonts locally', async subtest => {
        const page = await open(subtest, {}, guideHash);
        await page.getByRole('link', { name: 'retry.md' }).waitFor();
        assert.equal(await page.locator('#file-tree .tree-status').count(), 0);
        await article(page).locator('.katex annotation').first().waitFor({ state: 'attached' });
        await page.addStyleTag({ content: '.md-math::-webkit-scrollbar { width: 14px; height: 14px; }' });
        const results = await article(page).evaluate(async element => {
            await document.fonts.ready;
            return {
                count: element.querySelectorAll('.md-math').length,
                exact: [...element.querySelectorAll('.katex annotation')].map(annotation => annotation.textContent),
                displays: element.querySelectorAll('.katex-display').length,
                shortInline: [...element.querySelectorAll('.md-math[data-display="false"]')].flatMap(node => {
                    const tex = node.querySelector('annotation')?.textContent;
                    if (!tex || !/\\(?:sqrt|frac|int)/.test(tex)) return [];
                    return [{ tex, x: node.scrollWidth - node.clientWidth, y: node.scrollHeight - node.clientHeight,
                        bars: node.offsetHeight - node.clientHeight + node.offsetWidth - node.clientWidth }];
                }),
                hasMathInCode: Boolean(element.querySelector('pre .katex, code .katex')),
                malformed: element.querySelector('.katex-error')?.textContent,
                fonts: performance.getEntriesByType('resource').filter(entry => /\.woff2?$/.test(entry.name)).map(entry => entry.name)
            };
        });
        assert.equal(results.count, 21);
        assert.ok(results.shortInline.some(({ tex }) => tex === String.raw`\sqrt{3}`));
        assert.deepEqual(results.shortInline.filter(({ x, y, bars }) => x || y || bars), []);
        assert.equal(results.displays, 4);
        assert.ok(results.exact.includes('\\forall x,\\;P(x)\\implies\\neg Q(x)'));
        assert.ok(results.exact.some(tex => tex.includes('\\begin{array}{c|c|c}')));
        assert.ok(results.exact.includes('\\text{cost \\$5}'));
        assert.ok(results.exact.includes('3+4=7'));
        assert.equal(results.hasMathInCode, false);
        assert.equal(results.malformed, '\\frac{7');
        assert.ok(results.fonts.length > 0 && results.fonts.every(url => url.startsWith(base + '/_viewer/KaTeX_')));
        await screenshot(page, 'quality-desktop.png');
    });

    await t.test('plain Markdown defers KaTeX and switching back reuses the rendered document', async subtest => {
        const page = await open(subtest, {}, '/#retry.md');
        await article(page).getByRole('heading', { name: '请求恢复' }).waitFor();
        const mathChunks = () => page.evaluate(() => performance.getEntriesByType('resource').filter(({ name }) => /\/_viewer\/math-[^/]+\.(js|css)$/.test(name)).length);
        assert.equal(await mathChunks(), 0);
        await page.getByRole('button', { name: 'file', exact: true }).click();
        await page.getByRole('link', { name: guide.split('/').at(-1), exact: true }).click();
        const formula = article(page).locator('.katex').first();
        await formula.waitFor();
        assert.ok(await mathChunks() > 0);
        const rendered = await formula.elementHandle();
        await page.getByRole('tab', { name: /retry\.md/ }).click();
        await article(page).getByRole('heading', { name: '请求恢复' }).waitFor();
        assert.equal(await rendered.evaluate(element => element.isConnected), false);
        await page.getByRole('tab', { name: /100% #中文\.md/ }).click();
        await formula.waitFor();
        assert.equal(await formula.evaluate((element, previous) => element === previous, rendered), true);
    });

    await t.test('narrow widths keep content in its own scroll containers and print hides reader chrome', async subtest => {
        for (const width of [320, 390, 768]) {
            const page = await open(subtest, { viewport: { width, height: 780 }, isMobile: true, hasTouch: true }, guideHash);
            const heading = article(page).getByRole('heading', { name: '宽内容' });
            await heading.waitFor();
            await article(page).locator('.katex-display').last().waitFor();
            const geometry = await article(page).evaluate(element => {
                const wide = [element.querySelectorAll('.md-table-scroll')[1], [...element.querySelectorAll('pre')].at(-1),
                    [...element.querySelectorAll('.katex-display')].at(-1), [...element.querySelectorAll('p > .md-math[data-display="false"]')].find(node => node.textContent.includes('longinlinelonginline'))];
                return {
                    viewport: document.documentElement.clientWidth,
                    outerWidth: document.documentElement.scrollWidth,
                    contentWidth: element.parentElement.clientWidth,
                    contentScrollWidth: element.parentElement.scrollWidth,
                    blocks: wide.map(node => {
                        const before = node.scrollLeft;
                        node.scrollLeft = node.scrollWidth;
                        const after = node.scrollLeft;
                        node.scrollLeft = before;
                        const formula = node.matches('.katex-display') ? node.firstElementChild.getBoundingClientRect().left - node.getBoundingClientRect().left : 0;
                        return { after, formula };
                    })
                };
            });
            assert.equal(geometry.viewport, width);
            assert.equal(geometry.outerWidth, width);
            assert.ok(geometry.contentScrollWidth <= geometry.contentWidth + 1, JSON.stringify(geometry));
            if (width <= 390) assert.ok(geometry.blocks.every(({ after }) => after > 20), JSON.stringify(geometry));
            assert.ok(geometry.blocks[2].formula >= -1, 'the left side of a wide formula is reachable');
            if (width === 390) {
                await heading.evaluate(node => node.scrollIntoView());
                await screenshot(page, 'quality-mobile-wide.png');
                await page.emulateMedia({ media: 'print' });
                assert.ok(!(await page.locator('.content-toolbar').isVisible()));
                assert.ok(!(await page.locator('#sidebar').isVisible()));
                assert.equal(await page.locator('.container').evaluate(node => getComputedStyle(node).overflow), 'visible');
            }
        }
    });

    await t.test('an empty or unavailable directory shows the right status instead of stale files', async subtest => {
        const page = await open(subtest);
        const status = page.locator('#file-tree .tree-status');
        await page.getByRole('link', { name: 'retry.md' }).waitFor();
        let unavailable = false;
        await page.route('**/api/tree', route => unavailable
            ? route.fulfill({ status: 503, body: 'temporary error' })
            : route.fulfill({ json: [] }));
        await page.reload();
        await page.getByText('No Markdown files found', { exact: true }).waitFor();
        assert.equal(await page.locator('#file-tree a').count(), 0);
        assert.equal(await status.count(), 1);
        unavailable = true;
        await page.reload();
        await page.getByText('Could not load the document tree.', { exact: false }).waitFor();
        assert.equal(await status.count(), 1);
        assert.equal(await page.locator('#file-tree a').count(), 0);
    });

    await t.test('search, reserved filenames, same-page and cross-page anchors, back and reload', async subtest => {
        const page = await open(subtest);
        await page.locator('.empty-state').waitFor();
        await page.locator('#search-input').fill('100% #中文');
        await page.getByRole('link', { name: /100% #中文/ }).press('Enter');
        await article(page).getByRole('heading', { name: '数学与逻辑' }).waitFor();
        assert.equal(new URL(page.url()).hash, `#file/${encodeURIComponent(guide)}`);
        await article(page).getByRole('link', { name: '同页锚点' }).click();
        await page.waitForFunction(() => document.querySelector('.content').scrollTop > 800);
        assert.equal(await page.getByRole('tab').count(), 1, 'same-page anchor does not open an extra tab');
        await article(page).getByRole('link', { name: '回到顶部' }).click();
        await page.waitForFunction(() => document.querySelector('.content').scrollTop === 0);
        await article(page).getByRole('link', { name: '跨页锚点' }).click();
        await article(page).getByRole('heading', { name: '第二节' }).waitFor();
        await page.waitForFunction(() => document.querySelector('.content').scrollTop > 300);
        const expected = `#file/${encodeURIComponent(next)}#${encodeURIComponent('第二节')}`;
        assert.equal(new URL(page.url()).hash, expected);
        await page.reload();
        await page.waitForFunction(() => document.querySelector('.content')?.scrollTop > 300);
        await page.goBack();
        await article(page).getByRole('heading', { name: '数学与逻辑' }).waitFor();
        assert.equal(await scrollTop(page), 0);
    });

    await t.test('linked images follow the same destination with a pointer or the keyboard', async subtest => {
        const page = await open(subtest, {}, guideHash);
        const link = article(page).getByRole('link', { name: '链接图片', exact: true });
        await link.waitFor();
        assert.equal(await link.locator('img').getAttribute('tabindex'), null);
        assert.equal(await link.locator('img').getAttribute('role'), null);
        await link.press('Enter');
        await article(page).getByRole('heading', { name: '另一页', exact: true }).waitFor();
        assert.equal(await page.getByRole('dialog', { name: 'Image preview' }).count(), 0);
        await page.goBack();
        await link.click();
        await article(page).getByRole('heading', { name: '另一页', exact: true }).waitFor();
    });

    await t.test('mobile folder selection dismisses the drawer and keyboard image preview restores focus', async subtest => {
        const page = await open(subtest, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
        await page.getByRole('button', { name: 'Open document menu' }).click();
        await page.getByRole('button', { name: 'file', exact: true }).click();
        await page.getByRole('link', { name: /100% #中文/ }).click();
        assert.equal(await page.locator('#file-sidebar-toggle').getAttribute('aria-expanded'), 'false');
        assert.equal(await page.locator('#sidebar').evaluate(node => node.inert), true);
        const image = article(page).getByRole('button', { name: /^图片 \$不渲染\$/ });
        await image.waitFor();
        assert.equal(await image.evaluate(async node => {
            await node.decode();
            return node.naturalWidth;
        }), 180);
        await image.press('Enter');
        const modal = page.getByRole('dialog', { name: 'Image preview' });
        await modal.waitFor();
        assert.equal(await modal.locator('#caption').textContent(), '图片 $不渲染$');
        await page.keyboard.press('Tab');
        assert.equal(await modal.getByRole('button').evaluate(node => node === document.activeElement), true);
        await screenshot(page, 'quality-mobile-image.png');
        await page.keyboard.press('Escape');
        await modal.waitFor({ state: 'hidden' });
        assert.equal(await image.evaluate(node => node === document.activeElement), true);

        await page.setViewportSize({ width: 844, height: 390 });
        await image.evaluate(node => { node.alt = node.alt.repeat(80); });
        await image.press('Enter');
        const caption = modal.locator('#caption');
        const preview = modal.locator('.modal-content');
        await preview.evaluate(async node => { await node.decode(); });
        const layout = await modal.evaluate(node => {
            const caption = node.querySelector('#caption');
            return {
                imageBottom: node.querySelector('.modal-content').getBoundingClientRect().bottom,
                captionTop: caption.getBoundingClientRect().top,
                captionBottom: caption.getBoundingClientRect().bottom,
                overflow: caption.scrollHeight > caption.clientHeight,
                viewportBottom: window.innerHeight,
            };
        });
        assert.ok(layout.imageBottom <= layout.captionTop && layout.captionBottom <= layout.viewportBottom);
        assert.ok(layout.overflow, 'a long image caption has its own scroll area');
        await page.keyboard.press('Tab');
        assert.equal(await caption.evaluate(node => node === document.activeElement), true);
        await page.keyboard.press('Shift+Tab');
        assert.equal(await modal.getByRole('button').evaluate(node => node === document.activeElement), true);
        await page.keyboard.press('Escape');
        await modal.waitFor({ state: 'hidden' });
    });

    await t.test('content that failed in the background can be retried when its tab opens', async subtest => {
        const page = await open(subtest);
        let unblock;
        const response = new Promise(resolve => { unblock = resolve; });
        let hits = 0;
        await page.route('**/api/content?path=retry.md', async route => {
            if (++hits !== 1) return route.continue();
            await response;
            await route.fulfill({ status: 503, body: 'temporary error' });
        });
        await page.getByRole('link', { name: 'retry.md' }).click();
        await article(page).locator('.loading-state').waitFor();
        await page.getByRole('link', { name: '另一页.md' }).click();
        await article(page).getByRole('heading', { name: '另一页' }).waitFor();
        const failed = page.waitForResponse(result => result.url().includes('path=retry.md') && result.status() === 503);
        unblock();
        await failed;
        await page.getByRole('tab', { name: /retry.md/ }).click();
        const retry = article(page).getByRole('button', { name: 'Retry' });
        await retry.click();
        await article(page).getByRole('heading', { name: '请求恢复' }).waitFor();
        assert.equal(hits, 2);
    });

    await t.test('closing and reopening a loading tab ignores a late response to the old tab', async subtest => {
        const page = await open(subtest);
        let unblock;
        let seen;
        const pending = new Promise(resolve => { unblock = resolve; });
        const firstSeen = new Promise(resolve => { seen = resolve; });
        let hits = 0;
        await page.route('**/api/content?path=retry.md', async route => {
            if (++hits > 1) return route.continue();
            seen();
            await pending;
            await route.fulfill({ json: { html: '<h1>旧内容</h1>' } });
        });
        subtest.after(unblock);
        await page.getByRole('link', { name: 'retry.md' }).click();
        await firstSeen;
        await article(page).locator('.loading-state').waitFor();
        const canceled = page.waitForEvent('requestfailed', { predicate: request => request.url().includes('path=retry.md') });
        await page.locator('#tabs .tab.active .tab-close').click();
        await canceled;
        await page.locator('.empty-state').waitFor();
        await page.getByRole('link', { name: 'retry.md' }).click();
        await article(page).getByRole('heading', { name: '请求恢复' }).waitFor();
        unblock();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.deepEqual(await article(page).getByRole('heading').allTextContents(), ['请求恢复']);
        assert.equal(hits, 2);
    });
});
