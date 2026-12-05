const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { randomBytes } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { chromium } = require('playwright');
const { createApp } = require('../src/server');
const { DEFAULT_CONFIG } = require('../src/workspace-config');

test('the workspace follows external file and folder changes without reloading the reader', { timeout: 45_000 }, async t => {
    const temp = await fs.realpath(os.tmpdir());
    const root = await fs.mkdtemp(path.join(temp, 'markdown-view-tree-'));
    let browser, app, server;
    t.after(async () => {
        await browser?.close();
        app?.locals.closeLivePreview();
        if (server) await new Promise(resolve => server.close(resolve));
        const resolved = await fs.realpath(root);
        assert.equal(path.dirname(resolved), temp);
        assert.ok(path.basename(resolved).startsWith('markdown-view-tree-'));
        await fs.rm(resolved, { recursive: true, force: true });
    });
    const library = path.join(root, '商检');
    await fs.mkdir(library);
    await fs.writeFile(path.join(library, 'guide.md'), '# Reading position\n\n' + 'A paragraph for scrolling.\n\n'.repeat(100));
    const credentials = { username: 'tree-test', password: 'fixture password' };
    app = createApp(root, { config: { ...DEFAULT_CONFIG, ...credentials }, signingKey: randomBytes(32) });
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(8000);
    const tree = page.locator('#file-tree');
    const folder = name => tree.getByRole('button', { name, exact: true });
    const disclosure = name => tree.getByRole('button', { name: `Collapse ${name}`, exact: true });
    const file = name => tree.getByRole('link', { name, exact: true });
    const tab = (name, selected) => page.getByRole('tab', { selected }).filter({ has: page.getByText(name, { exact: true }) });
    const content = page.locator('.content');
    const search = page.locator('#search-input');
    const base = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await page.request.post(`${base}/api/auth/login`, { data: credentials, headers: { Origin: base } })).status(), 204);
    await page.goto(base);
    await folder('商检').click();
    await file('guide.md').click();
    await page.getByRole('heading', { name: 'Reading position' }).waitFor();
    await content.evaluate(node => { node.scrollTop = 640; });

    // These edits bypass the app entirely, just like changes from VS Code.
    const directory = path.join(library, '智慧商检开发');
    await fs.mkdir(directory);
    await folder('智慧商检开发').waitFor(); // Empty directories are visible to local managers.
    assert.equal(await disclosure('商检').getAttribute('aria-expanded'), 'true');
    await folder('智慧商检开发').click();
    await search.fill('规范');
    const original = path.join(directory, '前端代码规范.md');
    const renamed = path.join(directory, '新代码规范.md');
    await fs.writeFile(original, '# New file');
    await file('前端代码规范.md').waitFor();
    await fs.rename(original, renamed);
    await file('新代码规范.md').waitFor();
    assert.equal(await file('前端代码规范.md').count(), 0);
    await file('新代码规范.md').click();
    await page.getByRole('heading', { name: 'New file' }).waitFor();

    const failedCheck = page.waitForResponse(response => response.url().endsWith('/api/tree') && response.status() === 503);
    const unavailable = route => route.fulfill({ status: 503, body: 'temporary error' });
    await page.route('**/api/tree', unavailable);
    await fs.unlink(renamed);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await failedCheck;
    assert.equal(await file('新代码规范.md').count(), 1, 'a failed check keeps the last good tree');
    assert.equal(await tab('新代码规范.md').getAttribute('aria-selected'), 'true', 'a failed check does not close tabs');
    await page.unroute('**/api/tree', unavailable);
    await file('新代码规范.md').waitFor({ state: 'detached' });
    await tab('新代码规范.md').waitFor({ state: 'detached' });
    await tab('guide.md', true).waitFor();
    await page.waitForFunction(() => document.querySelector('.content').scrollTop === 640);
    assert.equal(await search.inputValue(), '规范');

    await search.fill('');
    assert.equal(await disclosure('智慧商检开发').getAttribute('aria-expanded'), 'true');
    await fs.writeFile(path.join(directory, 'one.md'), '# One');
    await fs.writeFile(path.join(directory, 'two.md'), '# Two');
    await file('one.md').click();
    await file('two.md').click();
    await page.getByRole('heading', { name: 'Two' }).waitFor();
    await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, value: true });
        document.dispatchEvent(new Event('visibilitychange'));
    });
    await fs.unlink(path.join(directory, 'one.md'));
    await fs.unlink(path.join(directory, 'two.md'));
    await fs.rmdir(directory);
    assert.equal(await folder('智慧商检开发').count(), 1, 'the hidden page has not checked again');
    const resumed = page.waitForResponse(response => response.url().endsWith('/api/tree') && response.status() === 200, { timeout: 2000 });
    await page.evaluate(() => {
        delete document.hidden;
        document.dispatchEvent(new Event('visibilitychange'));
    });
    await resumed;
    await folder('智慧商检开发').waitFor({ state: 'detached' });
    await tab('one.md').waitFor({ state: 'detached' });
    await tab('two.md').waitFor({ state: 'detached' });
    assert.equal(await disclosure('商检').getAttribute('aria-expanded'), 'true');
    assert.equal(await tab('guide.md').getAttribute('aria-selected'), 'true');
    await page.waitForFunction(() => document.querySelector('.content').scrollTop === 640);

    await fs.unlink(path.join(library, 'guide.md'));
    await page.locator('#markdown-content .empty-state').waitFor();
    assert.equal(await page.getByRole('tab').count(), 0);
    assert.equal(new URL(page.url()).hash, '');
    await page.reload();
    await page.locator('#markdown-content .empty-state').waitFor();
    assert.equal(await page.getByRole('tab').count(), 0, 'deleted tabs are not restored after reloading');
});
