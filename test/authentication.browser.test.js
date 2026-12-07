const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const { createApp } = require('../src/server');
const { loadSigningKey, loadWorkspaceConfig } = require('../src/workspace-config');

const title = (page, name) => page.getByRole('heading', { name, exact: true });
const button = (page, name) => page.getByRole('button', { name, exact: true });
const libraryScripts = page => page.evaluate(() => performance.getEntriesByType('resource')
    .filter(({ name }) => /\/_viewer\/App-[^/]+\.js$/.test(name)).length);

async function startLibrary(t, root) {
    const config = await loadWorkspaceConfig(root, console.warn, { requireLogin: true });
    const app = createApp(root, { config, signingKey: await loadSigningKey(root) });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
        app.locals.closeLivePreview();
        return new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    });
    return { config, url: `http://127.0.0.1:${server.address().port}` };
}

test('browser sign-in on mobile; remembered login and single-article sharing with a signed image and live refresh', { timeout: 50000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'md-view-auth-browser-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const file = '分享 #示例.md';
    const other = '另一份.md';
    const tall = '用于测试分享页滚动位置的正文。\n\n'.repeat(100);
    const article = `# 本次分享\n\n![共享图片](图片%20示例.png)\n\n[另一份文档](${encodeURIComponent(other)})\n\n${tall}`;
    await fs.writeFile(path.join(root, file), article);
    await fs.writeFile(path.join(root, other), '# 未共享的正文');
    await fs.copyFile(path.join(__dirname, '../test_docs/subdir/pic.png'), path.join(root, '图片 示例.png'));
    const configPath = path.join(root, '.md', 'config.json');
    await fs.mkdir(path.dirname(configPath));
    await fs.writeFile(configPath, JSON.stringify({ language: 'zh-CN' }));
    const { config, url } = await startLibrary(t, root);
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 375, height: 700 }, isMobile: true, hasTouch: true });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`${url}/#file/${encodeURIComponent(file)}`);
    await title(page, '登录文档库').waitFor();
    assert.equal(await page.locator('#sidebar').count(), 0);
    assert.equal(await libraryScripts(page), 0);
    assert.ok(await page.locator('.login-card').evaluate(card => card.getBoundingClientRect().right <= innerWidth));
    const username = page.getByRole('textbox', { name: '账号' });
    const password = page.locator('input[name="password"]');
    const remember = page.getByRole('checkbox', { name: '记住密码' });
    await username.fill(config.username);
    await password.fill('incorrect');
    await button(page, '登录').click();
    await page.getByRole('alert').getByText('账号或密码不正确。').waitFor();
    await password.fill(config.password);
    await remember.check();
    await button(page, '登录').click();
    await title(page, '本次分享').waitFor();
    assert.equal(await libraryScripts(page), 1);
    assert.ok(await page.evaluate(password => !Object.values(localStorage).some(value => value.includes(password)), config.password));
    assert.doesNotMatch(await page.evaluate(() => document.cookie), /mdv_(?:session|remember)/);

    await button(page, '打开文档菜单').tap();
    await button(page, `操作：${file}`).tap();
    const share = page.getByRole('menuitem', { name: '分享文档', exact: true });
    const [newTab] = await Promise.all([context.waitForEvent('page'), share.tap()]);
    await title(newTab, '本次分享').waitFor();
    const shareUrl = new URL(newTab.url());
    assert.equal(shareUrl.pathname, '/share');
    assert.equal(shareUrl.searchParams.get('path'), file);
    assert.ok(shareUrl.searchParams.has('token'));
    await newTab.close();

    const guest = await browser.newContext();
    const read = await guest.newPage();
    read.on('pageerror', error => errors.push(error.message));
    await read.goto(shareUrl.href);
    await title(read, '本次分享').waitFor();
    await read.waitForFunction(() => document.querySelector('.markdown-document img')?.naturalWidth > 0);
    assert.equal(await read.locator('#sidebar, .content-toolbar, .login-screen').count(), 0);
    assert.equal(await libraryScripts(read), 0);
    assert.equal(await read.getByRole('link', { name: '另一份文档' }).count(), 0);
    assert.equal((await guest.request.get(`${url}/api/content?path=${encodeURIComponent(other)}`)).status(), 401);
    assert.equal((await guest.request.get(`${url}/api/tree`)).status(), 401);

    const position = await read.locator('.shared-reader .content').evaluate(main => (main.scrollTop = 1550, main.scrollTop));
    assert.equal(position, 1550);
    await read.reload();
    await read.waitForFunction(top => Math.abs(document.querySelector('.shared-reader .content')?.scrollTop - top) <= 2, position);
    await fs.writeFile(path.join(root, file), article.replace('本次分享', '分享内容已更新'));
    await title(read, '分享内容已更新').waitFor({ timeout: 13000 });
    await read.waitForFunction(top => Math.abs(document.querySelector('.shared-reader .content')?.scrollTop - top) <= 2, position);

    const signOut = async () => {
        const files = page.locator('#file-sidebar-toggle');
        if (await files.getAttribute('aria-expanded') === 'false') await files.tap();
        assert.equal(await button(page, '退出登录').count(), 0);
        await button(page, '设置').tap();
        await button(page, '退出登录').waitFor();
        await button(page, '回收站').waitFor();
        await button(page, '退出登录').tap();
    };
    await signOut();
    await title(page, '登录文档库').waitFor();
    await page.reload();
    await title(page, '登录文档库').waitFor();
    assert.equal(await username.inputValue(), config.username);
    assert.equal(await password.inputValue(), '');
    assert.ok(await password.getAttribute('placeholder'));
    assert.ok(await remember.isChecked());
    await button(page, '登录').click();
    await title(page, '分享内容已更新').waitFor();
    await signOut();
    await button(page, '清除记住的登录').click();
    await page.reload();
    await title(page, '登录文档库').waitFor();
    assert.equal(await username.inputValue(), '');
    assert.ok(!(await remember.isChecked()));
    assert.deepEqual(errors, []);
});

test('a failed library bundle load offers a retry without losing the signed-in document', { timeout: 20000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'md-view-library-bundle-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.writeFile(path.join(root, 'guide.md'), '# Startup document');
    const { config, url } = await startLibrary(t, root);
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const bundle = '**/_viewer/App-*.js';
    await page.route(bundle, route => route.abort());
    await page.goto(`${url}/#file/guide.md`);
    await page.locator('input[name="username"]').fill(config.username);
    await page.locator('input[name="password"]').fill(config.password);
    await page.locator('.login-submit').click();
    await page.locator('.startup-error [role="alert"]').waitFor();
    await page.unroute(bundle);
    await page.locator('.startup-error .retry-button').click();
    await title(page, 'Startup document').waitFor();
    assert.equal(new URL(page.url()).hash, '#file/guide.md');
});

test('desktop Settings groups the Recycle bin and sign-out for signed-in editors', { timeout: 20000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'md-view-settings-browser-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.writeFile(path.join(root, '示例.md'), '# 本机文档库');
    await fs.mkdir(path.join(root, '.md'));
    await fs.writeFile(path.join(root, '.md', 'config.json'), JSON.stringify({ language: 'zh-CN' }));
    const { config, url } = await startLibrary(t, root);
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1100, height: 720 } });
    await page.goto(`${url}/#file/${encodeURIComponent('示例.md')}`);
    await page.getByRole('textbox', { name: '账号' }).fill(config.username);
    await page.locator('input[name="password"]').fill(config.password);
    await button(page, '登录').click();
    await title(page, '本机文档库').waitFor();
    const settings = button(page.locator('#sidebar'), '设置');
    await settings.click();
    const panel = page.locator('#sidebar-settings-panel');
    await button(panel, '回收站').waitFor();
    assert.deepEqual(await panel.getByRole('button').allTextContents(), ['回收站', '退出登录']);
    assert.equal(await button(page.locator('.content-toolbar'), '退出登录').count(), 0);
    if (process.env.MD_VIEW_UI_SETTINGS_SCREENSHOT) await page.screenshot({ path: process.env.MD_VIEW_UI_SETTINGS_SCREENSHOT });
    await button(panel, '退出登录').click();
    await title(page, '登录文档库').waitFor();
});
