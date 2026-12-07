const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const { createApp } = require('../src/server');
const { DEFAULT_CONFIG } = require('../src/workspace-config');

test('standalone article sharing in a browser', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'markdown-view-share-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const article = '文档/分享 示例 #100%+.md';
    const other = '另一篇.md';
    const filler = '正文内容，用于验证锚点滚动。\n\n'.repeat(55);
    await fs.mkdir(path.join(root, '文档'));
    await fs.copyFile(path.resolve(__dirname, '../test_docs/subdir/pic.png'), path.join(root, '文档', '图片 示例.png'));
    await fs.writeFile(path.join(root, article), [
        '# 分享的文章', '', '[跳到章节](#阅读锚点)', '', '公式 $E=mc^2$。', '',
        '![测试图片](图片%20示例.png)', '', filler, '## 阅读锚点', '',
        '[下一篇](../另一篇.md#第二节)', '', filler
    ].join('\n'));
    await fs.writeFile(path.join(root, other), `# 另一篇\n\n${filler}## 第二节\n\n${filler}`);

    const app = createApp(root, { config: { ...DEFAULT_CONFIG, language: 'zh-CN' } });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    t.after(() => { app.locals.closeLivePreview(); return new Promise(resolve => server.close(resolve)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    t.after(() => browser.close());

    const stateKey = 'markdown-view.tabs.v1';
    const content = '#markdown-content';
    const libraryUi = '#sidebar, #tabs, .content-toolbar, .resizer, #new-root-file, #sidebar-backdrop';
    const urlFor = file => `${base}/share?${new URLSearchParams({ path: file })}`;
    const heading = (page, label) => page.getByRole('heading', { name: label, exact: true });
    const anchorAtTop = (page, id) => page.waitForFunction(id => {
        const y = document.getElementById(id)?.getBoundingClientRect().top;
        return y >= 0 && y < 60;
    }, id);

    await t.test('shares an inactive tab in a new tab without changing the original reader', async st => {
        const context = await browser.newContext({ viewport: { width: 1300, height: 850 } });
        st.after(() => context.close());
        const page = await context.newPage();
        await page.goto(base);
        await heading(page, '选择文件阅读').waitFor();
        for (const [file, label] of [[article, '分享的文章'], [other, '另一篇']]) {
            await page.evaluate(file => { location.hash = `#file/${encodeURIComponent(file)}`; }, file);
            await heading(page, label).waitFor();
        }
        assert.equal(await page.locator('#tabs .tab').count(), 2);
        assert.equal(await page.locator('.share-document').count(), 0);
        await page.waitForFunction(({ stateKey, other }) => JSON.parse(localStorage.getItem(stateKey))?.activePath === other, { stateKey, other });
        const originalUrl = page.url();
        const originalState = await page.evaluate(key => localStorage.getItem(key), stateKey);
        await page.getByRole('tab', { name: '分享 示例 #100%+.md' }).click({ button: 'right' });
        const [shared] = await Promise.all([context.waitForEvent('page'), page.getByRole('menuitem', { name: '分享文档', exact: true }).click()]);
        await heading(shared, '分享的文章').waitFor();
        assert.equal(shared.url(), urlFor(article));
        assert.equal(await shared.title(), '分享 示例 #100%+.md · Markdown 阅读器');
        assert.equal(await shared.evaluate(() => window.opener), null);
        assert.equal(await shared.locator(libraryUi).count(), 0);
        assert.equal(await shared.locator(`${content} h1`).count(), 1);
        assert.equal(await shared.evaluate(key => sessionStorage.getItem(key), stateKey), null);
        assert.equal(page.url(), originalUrl);
        assert.equal(await page.locator('#tabs .tab.active').getAttribute('data-path'), other);
        assert.equal(await page.evaluate(key => localStorage.getItem(key), stateKey), originalState);

        await shared.locator('.katex').waitFor();
        await shared.waitForFunction(() => document.querySelector('#markdown-content img')?.naturalWidth > 0);
        await shared.getByRole('button', { name: '测试图片' }).click();
        await shared.getByRole('dialog', { name: '图片预览' }).waitFor();
        await shared.keyboard.press('Escape');
        await shared.getByRole('dialog', { name: '图片预览' }).waitFor({ state: 'hidden' });
        await shared.getByRole('link', { name: '跳到章节' }).click();
        await anchorAtTop(shared, '阅读锚点');
        assert.equal(decodeURIComponent(new URL(shared.url()).hash), '#阅读锚点');
        await shared.getByRole('link', { name: '下一篇' }).click();
        await heading(shared, '另一篇').waitFor();
        await anchorAtTop(shared, '第二节');
        assert.equal(shared.url(), `${urlFor(other)}#${encodeURIComponent('第二节')}`);
        assert.equal(await shared.locator(libraryUi).count(), 0);
    });

    await t.test('a fresh mobile recipient only fetches the shared document and can reload it', async st => {
        const context = await browser.newContext({ viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true });
        st.after(() => context.close());
        const page = await context.newPage();
        const api = [];
        page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/')) api.push(request.url()); });
        await page.goto(urlFor(article));
        await heading(page, '分享的文章').waitFor();
        const beforeReload = api.length;
        await page.reload();
        await heading(page, '分享的文章').waitFor();
        const expected = `${base}/api/content?${new URLSearchParams({ path: article })}`;
        assert.ok(beforeReload >= 1 && api.length > beforeReload);
        assert.ok(api.every(url => url === expected));
        assert.equal(await page.locator(libraryUi).count(), 0);
        assert.equal(await page.evaluate(key => localStorage.getItem(key), stateKey), null);
        assert.equal(await page.locator('.shared-reader .content').evaluate(main => main.scrollWidth <= main.clientWidth), true);

        await page.goto(`${base}/#file/${encodeURIComponent(article)}`);
        await heading(page, '分享的文章').waitFor();
        assert.equal(await page.locator('.share-document').count(), 0);
        await page.getByRole('button', { name: '打开文档菜单' }).tap();
        const trigger = page.getByRole('button', { name: '操作：分享 示例 #100%+.md', exact: true });
        await trigger.tap();
        const share = page.getByRole('menuitem', { name: '分享文档', exact: true });
        assert.ok((await share.boundingBox()).height >= 44);
        const [shared] = await Promise.all([context.waitForEvent('page'), share.tap()]);
        await heading(shared, '分享的文章').waitFor();
        assert.equal(shared.url(), urlFor(article));
    });

    await t.test('remembers each article on reload and reopen without overriding a new heading link', async st => {
        const context = await browser.newContext({ viewport: { width: 1100, height: 740 } });
        st.after(() => context.close());
        let page = await context.newPage();
        const scroll = () => page.locator('.shared-reader .content');
        const at = top => page.waitForFunction(top => document.querySelector('.shared-reader .content').scrollTop === top, top, { timeout: 5000 });
        const setTop = top => scroll().evaluate((main, top) => { main.scrollTop = top; }, top);
        await page.goto(urlFor(article));
        await heading(page, '分享的文章').waitFor();
        await page.locator('.katex').waitFor();
        await page.waitForFunction(() => document.querySelector('#markdown-content img')?.naturalWidth > 0);
        await setTop(620);
        await page.reload();
        await at(620);
        await page.close();

        page = await context.newPage();
        await page.goto(urlFor(other));
        await heading(page, '另一篇').waitFor();
        await at(0);
        await setTop(420);
        await page.goto(urlFor(article));
        await at(620);
        const anchorUrl = `${urlFor(article)}#${encodeURIComponent('阅读锚点')}`;
        await page.goto(urlFor(other));
        await at(420);
        await page.goto(anchorUrl);
        await anchorAtTop(page, '阅读锚点');
        const afterAnchor = await scroll().evaluate(main => main.scrollTop + 240);
        await setTop(afterAnchor);
        await page.reload();
        await at(afterAnchor);

        const fresh = await browser.newPage();
        st.after(() => fresh.close());
        await fresh.goto(urlFor(article));
        await heading(fresh, '分享的文章').waitFor();
        assert.equal(await fresh.locator('.shared-reader .content').evaluate(main => main.scrollTop), 0);
    });

    await t.test('restores a saved offset once delayed images expand the article', async st => {
        const file = '带图文章.md';
        const page = await browser.newPage({ viewport: { width: 1100, height: 740 } });
        st.after(() => page.close());
        await fs.writeFile(path.join(root, file), '# 带图文章\n\n' + '![长图](tall.svg)\n\n'.repeat(4));
        await fs.writeFile(path.join(root, 'tall.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="500" height="700"/>');
        const scroll = page.locator('.shared-reader .content');
        const key = `markdown-view.share-scroll.v1:${file}`;
        await page.goto(urlFor(file));
        await page.waitForFunction(() => document.querySelector('#markdown-content img')?.naturalHeight === 700);
        await scroll.evaluate(main => { main.scrollTop = 1400; });
        await page.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.top === 1400, key);

        const { promise: imageGate, resolve: releaseImage } = Promise.withResolvers();
        try {
            await page.route('**/assets/tall.svg', async route => { await imageGate; await route.continue(); });
            await page.reload({ waitUntil: 'domcontentloaded' });
            await heading(page, '带图文章').waitFor();
            assert.ok(await scroll.evaluate(main => main.scrollTop < 1400));
            assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).top, key), 1400);
        } finally {
            releaseImage();
        }
        await page.waitForFunction(() => document.querySelector('.shared-reader .content').scrollTop === 1400);
    });

    await t.test('conditionally syncs a visible recipient, preserving the document and scroll when appropriate', async st => {
        const page = await browser.newPage({ extraHTTPHeaders: { Forwarded: 'for=192.0.2.5' } });
        st.after(() => page.close());
        await page.clock.install();
        const file = '同步文章.md';
        const write = title => fs.writeFile(path.join(root, file), `# ${title}\n\n${filler}`);
        await write('首次打开');
        const requests = [];
        page.on('request', request => {
            if (new URL(request.url()).pathname.startsWith('/api/')) requests.push(request.url());
        });
        const endpoint = `${base}/api/content?${new URLSearchParams({ path: file })}`;
        const response = status => page.waitForResponse(response => response.url() === endpoint && response.status() === status, { timeout: 3500 });
        const initial = response(200);
        await page.goto(urlFor(file));
        const etag = (await initial).headers().etag;
        assert.ok(etag);
        await heading(page, '首次打开').waitFor();
        await page.locator('.shared-reader .content').evaluate(main => { main.scrollTop = 580; });
        await page.evaluate(() => { window.originalDocument = document.querySelector('.markdown-document'); });
        const sameDocument = () => page.evaluate(() => window.originalDocument === document.querySelector('.markdown-document'));

        const unchanged = response(304);
        await page.clock.fastForward(5000);
        assert.equal((await (await unchanged).request().allHeaders())['if-none-match'], etag);
        assert.equal(await sameDocument(), true);

        await page.route('**/api/content?*', route => route.fulfill({ status: 503 }), { times: 1 });
        const error = response(503);
        await page.clock.fastForward(5000);
        await error;
        assert.equal(await sameDocument(), true);
        assert.equal(await page.getByRole('alert').count(), 0);

        await write('保存后的正文');
        const updated = response(200);
        await page.clock.fastForward(5000);
        await updated;
        await heading(page, '保存后的正文').waitFor();
        assert.equal(await page.locator('.shared-reader .content').evaluate(main => main.scrollTop), 580);

        await page.evaluate(() => {
            Object.defineProperty(document, 'hidden', { configurable: true, value: true });
            document.dispatchEvent(new Event('visibilitychange'));
        });
        const requestCount = requests.length;
        await write('后台时的保存');
        await page.clock.fastForward(20000);
        assert.equal(requests.length, requestCount);
        const foreground = response(200);
        await page.evaluate(() => {
            delete document.hidden;
            document.dispatchEvent(new Event('visibilitychange'));
        });
        await foreground;
        await heading(page, '后台时的保存').waitFor();
        assert.equal(await page.locator('.shared-reader .content').evaluate(main => main.scrollTop), 580);
        assert.deepEqual(requests, Array(5).fill(endpoint));
        assert.equal(await page.locator(libraryUi).count(), 0);
    });

    await t.test('invalid share URLs show an article error instead of opening the library', async st => {
        const page = await browser.newPage();
        st.after(() => page.close());
        for (const url of [`${base}/share`, `${base}/share/`, urlFor('不存在.md')]) {
            await page.goto(url);
            const alert = page.getByRole('alert');
            await alert.waitFor();
            assert.equal(await alert.innerText(), '这篇文章已不存在或无法访问。');
            assert.equal(await page.locator(libraryUi).count(), 0);
        }
    });

    await t.test('a temporary request failure can be retried without leaving the share page', async st => {
        const page = await browser.newPage();
        st.after(() => page.close());
        await page.route('**/api/content?*', route => route.fulfill({ status: 503 }), { times: 1 });
        await page.goto(urlFor(article));
        await page.getByRole('alert').waitFor();
        await page.getByRole('button', { name: '重试' }).click();
        await heading(page, '分享的文章').waitFor();
        assert.equal(page.url(), urlFor(article));
        assert.equal(await page.locator(libraryUi).count(), 0);
    });
});
