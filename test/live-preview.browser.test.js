const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const { chromium } = require('playwright');
const { createApp } = require('../src/server');

async function until(predicate) {
    const deadline = Date.now() + 8000;
    while (!predicate()) {
        assert.ok(Date.now() < deadline, 'timed out waiting for the preview stream');
        await wait(25);
    }
}

// Saving through the filesystem exercises the same source of changes as VS Code.
test('live preview follows external saves across documents and browser instances', { timeout: 65_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'markdown-view-live-'));
    const longDocument = title => `# ${title}\n\n## Anchor\n\n${'A paragraph for scrolling.\n\n'.repeat(120)}`;
    const write = (file, content) => fs.writeFile(path.join(root, file), content);
    const writeGuide = title => write('guide.md', longDocument(title));
    await writeGuide('Original guide');
    await write('other.md', '# Original other');
    const unrelated = Array.from({ length: 220 }, (_, index) => `unrelated-${index}.md`);
    await Promise.all(unrelated.map(name => write(name, '# Background document')));
    const app = createApp(root);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    let browser;
    let secondBrowser;
    t.after(async () => {
        await Promise.all([browser?.close(), secondBrowser?.close()]);
        app.locals.closeLivePreview();
        await new Promise(resolve => server.close(resolve));
        const temp = await fs.realpath(os.tmpdir());
        const resolved = await fs.realpath(root);
        if (path.dirname(resolved) === temp && path.basename(resolved).startsWith('markdown-view-live-')) {
            await fs.rm(resolved, { recursive: true, force: true });
        }
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const streams = new Set();
    let contentRequests = 0;
    let treeDownloads = 0;
    let unchangedTrees = 0;
    server.on('request', (req, res) => {
        const url = new URL(req.url, base);
        if (url.pathname === '/api/content') contentRequests++;
        if (url.pathname === '/api/tree') res.once('finish', () => {
            if (res.statusCode === 200) treeDownloads++;
            if (res.statusCode === 304) unchangedTrees++;
        });
        if (url.pathname !== '/api/content/events') return;
        streams.add(res);
        res.once('close', () => streams.delete(res));
    });
    browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const hasHeading = name => page.getByRole('heading', { level: 1, name, exact: true }).waitFor();
    const connected = () => page.waitForResponse(response => response.url().includes('/api/content/events?') && response.status() === 200);
    const initialConnection = connected();
    await page.goto(base + '/#file/guide.md#anchor');
    await initialConnection;
    await hasHeading('Original guide');
    await page.getByRole('link', { name: 'other.md' }).waitFor();
    const guideLink = page.getByRole('link', { name: 'guide.md' });
    const otherLink = page.getByRole('link', { name: 'other.md' });
    const scroll = page.locator('.content');
    await scroll.evaluate(element => { element.scrollTop = 640; });
    await page.evaluate(() => { window.originalDocument = document.querySelector('.markdown-document'); });

    const unchanged = page.waitForResponse(response => response.url().endsWith('/api/content?path=guide.md') && response.status() === 304);
    await guideLink.click();
    await unchanged;
    await until(() => streams.size === 1);
    await wait(1100);
    const beforeIrrelevant = contentRequests;
    await Promise.all(unrelated.map(name => write(name, '# Background edit')));
    // An in-place write can briefly truncate the document before restoring the same bytes.
    await fs.truncate(path.join(root, 'guide.md'));
    await wait(500);
    await writeGuide('Original guide');
    await wait(1250);
    assert.equal(contentRequests, beforeIrrelevant);
    assert.equal(await page.evaluate(() => window.originalDocument === document.querySelector('.markdown-document')), true);

    await write('guide.swap', longDocument('Atomic save'));
    await fs.rename(path.join(root, 'guide.swap'), path.join(root, 'guide.md'));
    await hasHeading('Atomic save');
    assert.equal(await scroll.evaluate(element => element.scrollTop), 640);
    assert.equal(new URL(page.url()).hash, '#file/guide.md#anchor');
    assert.equal(treeDownloads, 1);

    await write('guide.md', '');
    await page.locator('.blank-document').waitFor();
    await writeGuide('Restored from a blank file');
    await hasHeading('Restored from a blank file');

    const beforeBurst = contentRequests;
    for (let index = 0; index < 18; index++) {
        await writeGuide(`Continuous save ${index}`);
        await wait(105);
    }
    await hasHeading('Continuous save 17');
    assert.ok(contentRequests - beforeBurst <= 3, 'continuous writes are coalesced');

    const reconnect = connected();
    for (const stream of streams) stream.end();
    await writeGuide('Saved while disconnected');
    await reconnect;
    await hasHeading('Saved while disconnected');

    await otherLink.click();
    await hasHeading('Original other');
    await until(() => streams.size === 1 && [...streams][0].req.url.endsWith('path=other.md'));
    await writeGuide('Saved in inactive tab');
    await page.getByRole('tab', { name: /guide\.md/ }).click();
    await hasHeading('Saved in inactive tab');
    await until(() => streams.size === 1 && [...streams][0].req.url.endsWith('path=guide.md'));

    // Mimic returning to a previously hidden page with live notifications unavailable.
    await page.route('**/api/content/events?*', route => route.fulfill({ status: 204 }));
    await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, value: true });
        document.dispatchEvent(new Event('visibilitychange'));
    });
    await until(() => streams.size === 0);
    await writeGuide('Saved while hidden');
    await page.evaluate(() => {
        delete document.hidden;
        document.dispatchEvent(new Event('visibilitychange'));
    });
    await hasHeading('Saved while hidden');
    await writeGuide('Saved with live notifications disabled');
    await guideLink.click();
    await hasHeading('Saved with live notifications disabled');
    await page.close();
    await until(() => streams.size === 0);
    assert.equal(treeDownloads, 1, 'body-only changes do not redownload the tree');
    assert.ok(unchangedTrees > 0, 'background checks reuse the last tree');
    assert.deepEqual(errors, []);

    await t.test('independent browsers can follow the same or different documents', async () => {
        const channel = process.env.MARKDOWN_VIEW_TEST_SECOND_BROWSER;
        secondBrowser = await chromium.launch({ ...(channel ? { channel } : {
            executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
        }), args: ['--no-proxy-server'] });
        const profile = await browser.newContext();
        // Simulate several windows in the same profile with visible documents.
        await profile.addInitScript(() => Object.defineProperty(document, 'hidden', { value: false }));
        const pages = [];
        for (let index = 0; index < 5; index++) {
            const instance = await profile.newPage();
            instance.setDefaultTimeout(8000);
            await instance.goto(base + '/#file/guide.md');
            await instance.getByRole('heading', { name: 'Saved with live notifications disabled' }).waitFor();
            pages.push(instance);
            await until(() => streams.size === Math.min(index + 1, 4));
        }
        const independent = await secondBrowser.newPage();
        independent.setDefaultTimeout(8000);
        await independent.goto(base + '/#file/other.md', { waitUntil: 'domcontentloaded', timeout: 20000 });
        await independent.getByRole('heading', { name: 'Original other' }).waitFor();
        await until(() => streams.size === 5);

        await writeGuide('Shared preview update');
        await write('other.md', '# Independent preview update');
        await independent.getByRole('heading', { name: 'Independent preview update' }).waitFor();
        await Promise.all(pages.slice(0, 4).map(instance => instance.getByRole('heading', { name: 'Shared preview update' }).waitFor()));
        assert.equal(await pages[4].getByRole('heading', { name: 'Saved with live notifications disabled' }).count(), 1);

        await pages[4].getByRole('link', { name: 'guide.md' }).click();
        await pages[4].getByRole('heading', { name: 'Shared preview update' }).waitFor();
        await pages[0].close();
        await until(() => streams.size === 5);
        await writeGuide('Update after a slot frees up');
        await pages[4].getByRole('heading', { name: 'Update after a slot frees up' }).waitFor();

        await independent.getByRole('link', { name: 'guide.md' }).click();
        await independent.getByRole('heading', { name: 'Update after a slot frees up' }).waitFor();
        await until(() => streams.size === 5 && [...streams].every(stream => stream.req.url.endsWith('path=guide.md')));
        await writeGuide('Shared across independent browsers');
        await Promise.all([pages[4], independent].map(instance =>
            instance.getByRole('heading', { name: 'Shared across independent browsers' }).waitFor()));
        await Promise.all([profile.close(), independent.close()]);
        await until(() => streams.size === 0);
    });
});
