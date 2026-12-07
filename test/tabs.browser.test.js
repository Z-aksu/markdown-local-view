const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/server');

// Use an existing Playwright installation; the application has no browser dependency.
const { chromium } = require('playwright');

test('open tab dropdown in a real browser', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'markdown-view-tabs-'));
    const paths = ['a.md', 'b.md', 'c.md', 'd.md', 'one/同名文档.md', 'two/同名文档.md',
        ...Array.from({ length: 14 }, (_, index) => `文档/第${index + 1}章-一个用于验证完整显示的较长文件名.md`)];
    const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    const server = createApp(root).listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    const url = `http://127.0.0.1:${server.address().port}`;
    t.after(async () => {
        await browser.close();
        await new Promise(resolve => server.close(resolve));
        await fs.rm(root, { recursive: true, force: true });
    });
    for (const file of paths) {
        await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await fs.writeFile(path.join(root, file), `# ${file}\n\n${'阅读内容。\n\n'.repeat(100)}`);
    }
    const errors = [];
    const makePage = async (opened = [], width = 390, mobile = true) => {
        const context = await browser.newContext({ viewport: { width, height: 844 }, isMobile: mobile, hasTouch: mobile });
        t.after(() => context.close());
        const page = await context.newPage();
        page.on('pageerror', error => errors.push(error.message));
        await page.addInitScript(({ opened }) => {
            localStorage.setItem('markdown-view.tabs.v1', JSON.stringify({
                tabs: opened.map(path => ({ path, scrollTop: 0 })), activePath: opened.at(-1) || null
            }));
        }, { opened });
        await page.goto(url);
        await page.waitForFunction(count => document.querySelectorAll('#tabs .tab').length === count, opened.length);
        if (opened.length) await page.locator('#markdown-content h1').waitFor();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        return page;
    };
    const checkActiveVisible = page => page.evaluate(() => {
        const container = document.getElementById('tabs').getBoundingClientRect();
        const active = document.querySelector('#tabs .tab.active').getBoundingClientRect();
        return active.left >= container.left - 1 && active.right <= container.right + 1;
    });

    const waitForOrder = (page, paths) => page.waitForFunction(paths =>
        JSON.stringify([...document.querySelectorAll('#tabs .tab')].map(tab => tab.dataset.path)) === JSON.stringify(paths), paths);
    const position = async (page, path) => {
        const bounds = await page.locator(`#tabs .tab[data-path="${path}"] .tab-title`).boundingBox();
        return { x: Math.round(bounds.x + bounds.width / 2), y: Math.round(bounds.y + bounds.height / 2) };
    };

    await t.test('dragging a document tab updates overflow and survives reload without navigating', async () => {
        const opened = paths.slice(0, 4);
        const page = await makePage(opened, 1150, false);
        const start = await position(page, 'a.md');
        const end = await position(page, 'c.md');
        const initialUrl = page.url();
        await page.locator('.content').evaluate(content => { content.scrollTop = 500; });
        await page.mouse.move(start.x, start.y);
        await page.mouse.down();
        await page.mouse.move(end.x, end.y, { steps: 12 });
        await page.mouse.up();
        const reordered = ['b.md', 'c.md', 'a.md', 'd.md'];
        await waitForOrder(page, reordered);
        assert.equal(await page.locator('#tabs .tab.active').getAttribute('data-path'), 'd.md');
        assert.equal(page.url(), initialUrl);
        assert.equal(await page.locator('.content').evaluate(content => content.scrollTop), 500);

        await page.setViewportSize({ width: 425, height: 844 });
        await page.locator('#tabs-overflow-toggle').click();
        assert.deepEqual(await page.locator('.tabs-overflow-item').evaluateAll(tabs => tabs.map(tab => tab.dataset.path)), reordered);
        await page.reload();
        await waitForOrder(page, reordered);
        assert.equal(await page.locator('#tabs .tab.active').getAttribute('data-path'), 'd.md');
    });

    await t.test('Escape cancels a drag without committing the preview order', async () => {
        const opened = paths.slice(0, 4);
        const page = await makePage(opened, 1150, false);
        const start = await position(page, 'c.md');
        const end = await position(page, 'a.md');
        await page.mouse.move(start.x, start.y);
        await page.mouse.down();
        await page.mouse.move(end.x, end.y, { steps: 12 });
        await page.waitForFunction(() => document.querySelector('#tabs .tab:not([aria-hidden])')?.dataset.path === 'c.md');
        await page.keyboard.press('Escape');
        await page.mouse.up();
        await waitForOrder(page, opened);
        await page.reload();
        await waitForOrder(page, opened);
    });

    await t.test('a long press reorders tabs on a touch screen', async () => {
        const page = await makePage(paths.slice(0, 2), 430);
        const start = await position(page, 'a.md');
        const end = await position(page, 'b.md');
        const cdp = await page.context().newCDPSession(page);
        const touch = (type, point) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [point] : [] });
        await touch('touchStart', start);
        await page.locator('#tabs .tab[data-dragging]:not([aria-hidden])').waitFor();
        for (let step = 1; step <= 8; step++) {
            await touch('touchMove', { x: start.x + (end.x - start.x) * step / 8, y: start.y });
        }
        await touch('touchEnd');
        await waitForOrder(page, ['b.md', 'a.md']);
        assert.equal(await page.locator('#tabs .tab.active').getAttribute('data-path'), 'b.md');
        await page.locator('#tabs .tab[data-path="a.md"] .tab-title').tap();
        assert.equal(await page.locator('#tabs .tab.active').getAttribute('data-path'), 'a.md');
    });

    await t.test('a quick touch swipe scrolls the strip rather than reordering it', async () => {
        const opened = paths.slice(0, 6);
        const page = await makePage(opened);
        await page.locator('#tabs').evaluate(tabs => { tabs.scrollLeft = 0; });
        const start = await position(page, 'b.md');
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
        for (const distance of [28, 50, 75, 100]) {
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: start.x - distance, y: start.y }] });
        }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await page.waitForFunction(() => document.getElementById('tabs').scrollLeft > 25);
        assert.deepEqual(await page.locator('#tabs .tab').evaluateAll(tabs => tabs.map(tab => tab.dataset.path)), opened);
        assert.equal(await page.locator('#tabs .tab.active').getAttribute('data-path'), opened.at(-1));
    });

    await t.test('keyboard sorting preserves focus and normal tab selection and close behavior', async () => {
        const page = await makePage(paths.slice(0, 4), 1150, false);
        await page.locator('#tabs .tab.active').focus();
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.press('Shift+ArrowLeft');
        await waitForOrder(page, ['a.md', 'c.md', 'b.md', 'd.md']);
        assert.equal(await page.locator(':focus').getAttribute('data-path'), 'c.md');
        assert.equal(await page.locator('#tabs .tab.active').getAttribute('data-path'), 'd.md');
        await page.keyboard.press('Space');
        assert.equal(await page.locator('#tabs .tab.active').getAttribute('data-path'), 'c.md');
        await page.locator('#tabs .tab[data-path="b.md"] .tab-close').click();
        await waitForOrder(page, ['a.md', 'c.md', 'd.md']);
        assert.equal(await page.locator('#tabs .tab.active').getAttribute('data-path'), 'c.md');
    });

    await t.test('closing left or right uses the reordered strip and the right-clicked tab', async () => {
        const page = await makePage(paths.slice(0, 4), 1150, false);
        const clicked = page.locator('#tabs .tab[data-path="a.md"]');
        const tabMenu = page.getByRole('menu', { name: 'Actions for a.md' });
        await clicked.focus();
        await page.keyboard.press('Shift+ArrowRight');
        await page.keyboard.press('Shift+ArrowRight');
        await waitForOrder(page, ['b.md', 'c.md', 'a.md', 'd.md']);
        await page.locator('.content').evaluate(content => { content.scrollTop = 500; });

        await clicked.click({ button: 'right' });
        await tabMenu.waitFor();
        assert.equal(await page.locator('#tabs .tab.active').getAttribute('data-path'), 'd.md');
        await tabMenu.getByRole('menuitem', { name: 'Close tabs to the left' }).click();
        await tabMenu.waitFor({ state: 'hidden' });
        await waitForOrder(page, ['a.md', 'd.md']);
        assert.equal(await page.locator('#tabs .tab.active').getAttribute('data-path'), 'd.md');
        assert.equal(await page.locator('.content').evaluate(content => content.scrollTop), 500);
        assert.equal(new URL(page.url()).hash, '#file/d.md');

        await clicked.click({ button: 'right' });
        assert.equal(await tabMenu.getByRole('menuitem', { name: 'Close tabs to the left' }).isDisabled(), true);
        await tabMenu.getByRole('menuitem', { name: 'Close tabs to the right' }).click();
        await waitForOrder(page, ['a.md']);
        await page.getByRole('heading', { name: 'a.md', exact: true }).waitFor();
        assert.equal(await clicked.getAttribute('aria-selected'), 'true');
        assert.equal(await clicked.evaluate(element => element === document.activeElement), true);
        await page.reload();
        await page.getByRole('heading', { name: 'a.md', exact: true }).waitFor();
        await waitForOrder(page, ['a.md']);
    });

    await t.test('the context menu fits the viewport, supports the keyboard and closes hidden tabs too', async () => {
        const page = await makePage(paths, 840, false);
        const active = page.locator('#tabs .tab.active');
        const tabMenu = page.getByRole('menu');
        const left = tabMenu.getByRole('menuitem', { name: 'Close tabs to the left' });
        const right = tabMenu.getByRole('menuitem', { name: 'Close tabs to the right' });
        const other = tabMenu.getByRole('menuitem', { name: 'Close other tabs' });
        await page.locator('#tabs-overflow-toggle').waitFor();
        await active.locator('.tab-title').click({ button: 'right' });
        const menuBox = await tabMenu.boundingBox();
        assert.ok(menuBox.x >= 0 && menuBox.x + menuBox.width <= 840);
        assert.equal(await right.isDisabled(), true);
        await page.locator('#markdown-content h1').click();
        await tabMenu.waitFor({ state: 'hidden' });

        await active.focus();
        await page.keyboard.press('Shift+F10');
        await tabMenu.waitFor();
        const share = tabMenu.getByRole('menuitem', { name: 'Share document' });
        assert.equal(await share.evaluate(item => item === document.activeElement), true);
        await page.keyboard.press('ArrowDown');
        assert.equal(await left.evaluate(item => item === document.activeElement), true);
        await page.keyboard.press('ArrowDown');
        assert.equal(await other.evaluate(item => item === document.activeElement), true);
        await page.keyboard.press('Escape');
        await tabMenu.waitFor({ state: 'hidden' });
        assert.equal(await active.evaluate(tab => tab === document.activeElement), true);

        const clicked = page.locator('#tabs .tab[data-path="b.md"]');
        await clicked.click({ button: 'right' });
        await other.click();
        await waitForOrder(page, ['b.md']);
        await page.locator('#tabs-overflow-toggle').waitFor({ state: 'hidden' });
        await page.getByRole('heading', { name: 'b.md', exact: true }).waitFor();
        await clicked.click({ button: 'right' });
        assert.equal(await left.isDisabled(), true);
        assert.equal(await right.isDisabled(), true);
        assert.equal(await other.isDisabled(), true);
        await page.keyboard.press('End');
        await page.keyboard.press('Enter');
        await page.locator('#markdown-content .empty-state').waitFor();
        assert.equal(await page.locator('#tabs .tab').count(), 0);
        assert.equal(await page.locator('#file-sidebar-toggle').evaluate(button => button === document.activeElement), true);
        assert.equal(new URL(page.url()).hash, '');
        await page.reload();
        await page.locator('#markdown-content .empty-state').waitFor();
        assert.equal(await page.locator('#tabs .tab').count(), 0);
    });

    await t.test('empty and short tab strips do not display the control', async () => {
        for (const opened of [[], paths.slice(0, 1), paths.slice(0, 2)]) {
            const page = await makePage(opened);
            assert.equal(await page.locator('#tabs-overflow-toggle').isVisible(), false);
        }
    });

    await t.test('many mobile tabs show every title and path, then switch to a hidden tab', async () => {
        const page = await makePage(paths);
        assert.equal(await page.locator('#tabs-overflow-toggle').isVisible(), true);
        assert.equal(await checkActiveVisible(page), true);
        await page.locator('#tabs-overflow-toggle').tap();
        assert.equal(await page.locator('.tabs-overflow-item').count(), paths.length);
        assert.equal(await page.locator('#tabs-overflow-count').textContent(), String(paths.length));
        assert.deepEqual(await page.locator('.tabs-overflow-title').allTextContents(), paths.map(file => file.split('/').at(-1)));
        assert.equal(await page.locator('.tabs-overflow-item[aria-current=page]').getAttribute('data-path'), paths.at(-1));
        assert.equal(await page.locator('.tabs-overflow-path').filter({ hasText: 'one/同名文档.md' }).count(), 1);
        assert.equal(await page.locator('.tabs-overflow-path').filter({ hasText: 'two/同名文档.md' }).count(), 1);
        const lastItem = page.locator('.tabs-overflow-item').last();
        const lastTitle = lastItem.locator('.tabs-overflow-title');
        const lastPath = lastItem.locator('.tabs-overflow-path');
        assert.equal(await lastTitle.getAttribute('title'), paths.at(-1).split('/').at(-1));
        assert.equal(await lastItem.getAttribute('title'), paths.at(-1));
        for (const label of [lastTitle, lastPath]) {
            assert.ok(await label.evaluate(element => {
                const style = getComputedStyle(element);
                return style.whiteSpace === 'nowrap' && style.overflowX === 'hidden' &&
                    style.textOverflow === 'ellipsis' && element.scrollWidth > element.clientWidth;
            }), 'long labels stay on one line and show an ellipsis');
        }
        const bounds = await page.locator('#tabs-overflow-panel').boundingBox();
        assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 390);
        assert.equal(await page.locator('.tabs-overflow-list').evaluate(list => list.scrollHeight > list.clientHeight), true);
        if (process.env.MARKDOWN_VIEW_SCREENSHOTS) {
            await fs.mkdir(process.env.MARKDOWN_VIEW_SCREENSHOTS, { recursive: true });
            await page.screenshot({ path: path.join(process.env.MARKDOWN_VIEW_SCREENSHOTS, 'mobile-tabs-dropdown.png') });
        }
        const actions = page.getByRole('button', { name: 'Actions for a.md', exact: true });
        await actions.scrollIntoViewIfNeeded();
        const actionsBox = await actions.boundingBox();
        assert.ok(actionsBox.width >= 44 && actionsBox.height >= 44);
        await actions.tap();
        const contextMenu = page.getByRole('menu', { name: 'Actions for a.md' });
        await contextMenu.getByRole('menuitem', { name: 'Share document' }).waitFor();
        assert.equal(await page.locator('#tabs .tab.active').getAttribute('data-path'), paths.at(-1));
        await page.keyboard.press('Escape');
        await contextMenu.waitFor({ state: 'hidden' });
        await page.locator('#tabs-overflow-toggle').tap();
        await page.locator('.tabs-overflow-item').first().tap();
        await page.waitForFunction(() => document.querySelector('#tabs .tab.active')?.dataset.path === 'a.md');
        await page.waitForFunction(() => {
            const container = document.getElementById('tabs').getBoundingClientRect();
            const active = document.querySelector('#tabs .tab.active').getBoundingClientRect();
            return active.left >= container.left - 1 && active.right <= container.right + 1;
        });
        assert.equal(await page.locator('#tabs-overflow-panel').isVisible(), false);
        assert.equal(await page.locator('#tabs-overflow-toggle').getAttribute('aria-expanded'), 'false');
        assert.equal(await checkActiveVisible(page), true);
        await page.locator('#tabs-overflow-toggle').tap();
        assert.equal(await page.locator('.tabs-overflow-item[aria-current=page]').getAttribute('data-path'), paths[0]);
        if (process.env.MARKDOWN_VIEW_SCREENSHOTS) {
            await page.screenshot({ path: path.join(process.env.MARKDOWN_VIEW_SCREENSHOTS, 'mobile-tabs-dropdown-first.png') });
        }
    });

    await t.test('toggle, outside tap, Escape and keyboard navigation close or switch correctly', async () => {
        const page = await makePage(paths);
        const toggle = page.locator('#tabs-overflow-toggle');
        const panel = page.locator('#tabs-overflow-panel');
        await toggle.tap();
        await toggle.tap();
        assert.equal(await panel.isVisible(), false);
        await toggle.tap();
        await page.touchscreen.tap(10, 600);
        assert.equal(await panel.isVisible(), false);
        await toggle.focus();
        await page.keyboard.press('ArrowDown');
        assert.equal(await panel.isVisible(), true);
        await page.keyboard.press('Home');
        assert.equal(await page.locator('.tabs-overflow-item').first().evaluate(button => button === document.activeElement), true);
        await page.keyboard.press('ArrowUp');
        assert.equal(await page.locator('.tabs-overflow-item').last().evaluate(button => button === document.activeElement), true);
        await page.keyboard.press('Home');
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.querySelector('#tabs .tab.active')?.dataset.path === 'b.md');
        assert.equal(await panel.isVisible(), false);
        await toggle.tap();
        await page.keyboard.press('Escape');
        assert.equal(await panel.isVisible(), false);
        assert.equal(await toggle.evaluate(button => button === document.activeElement), true);
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Tab');
        // Tabbing within the list keeps it open; leaving the last item closes it.
        assert.equal(await panel.isVisible(), true);
        await page.keyboard.press('End');
        await page.keyboard.press('Tab');
        const lastActions = page.locator('.tabs-overflow-row-menu').last();
        assert.equal(await lastActions.evaluate(button => button === document.activeElement), true);
        await page.keyboard.press('Tab');
        const lastClose = page.locator('.tabs-overflow-row-close').last();
        assert.equal(await lastClose.evaluate(button => button === document.activeElement), true);
        await page.keyboard.press('Tab');
        assert.equal(await panel.isVisible(), false);
    });

    await t.test('close all works with older viewer messages and stays empty after refresh', async () => {
        const page = await makePage(paths);
        await page.route(`${url}/`, async route => {
            const response = await route.fetch();
            const body = (await response.text()).replace(/(<script id="viewer-messages" type="application\/json">)([^<]+)(<\/script>)/,
                (_, start, json, end) => {
                    const messages = JSON.parse(json);
                    delete messages.closeAllTabs;
                    return start + JSON.stringify(messages) + end;
                });
            await route.fulfill({ response, body });
        });
        await page.reload();
        assert.equal(await page.locator('#viewer-messages').evaluate(node => Object.hasOwn(JSON.parse(node.textContent), 'closeAllTabs')), false);
        const toggle = page.locator('#tabs-overflow-toggle');
        const closeAll = page.getByRole('button', { name: 'Close all tabs' });
        const tooltip = page.locator('.tabs-close-all-tooltip');
        await toggle.focus();
        await page.keyboard.press('Enter');
        await page.keyboard.press('Shift+Tab');
        assert.equal(await closeAll.evaluate(button => button === document.activeElement), true);
        assert.equal(await tooltip.isVisible(), true);
        assert.equal(await tooltip.textContent(), 'Close all tabs');
        await page.keyboard.press('Enter');
        await page.locator('#markdown-content .empty-state').waitFor();
        assert.equal(await page.locator('#tabs .tab').count(), 0);
        assert.equal(await toggle.isVisible(), false);
        assert.equal(await page.locator('#file-sidebar-toggle').evaluate(button => button === document.activeElement), true);
        assert.equal(new URL(page.url()).hash, '');
        await page.reload();
        await page.locator('#markdown-content .empty-state').waitFor();
        await page.locator('#file-sidebar-toggle').tap();
        await page.getByRole('link', { name: 'a.md', exact: true }).tap();
        await page.getByRole('heading', { name: 'a.md', exact: true }).waitFor();
        assert.deepEqual(await page.locator('#tabs .tab-title').allTextContents(), ['a.md']);
    });

    await t.test('hover reveals the close controls and closing a row preserves the open list', async () => {
        const page = await makePage(paths, 1200, false);
        await page.locator('#tabs-overflow-toggle').click();
        const closeAll = page.getByRole('button', { name: 'Close all tabs' });
        const tooltip = page.locator('.tabs-close-all-tooltip');
        assert.equal(await tooltip.isVisible(), false);
        await closeAll.hover();
        assert.equal(await tooltip.isVisible(), true);
        const row = page.locator('.tabs-overflow-row').first();
        const closeFirst = row.locator('.tabs-overflow-row-close');
        assert.equal(await closeFirst.isVisible(), false);
        await row.hover();
        assert.equal(await tooltip.isVisible(), false);
        assert.equal(await closeFirst.isVisible(), true);
        await row.getByRole('button', { name: 'Close document a.md' }).click();
        assert.equal(await page.locator('#tabs-overflow-panel').isVisible(), true);
        assert.equal(await page.locator('#tabs-overflow-count').textContent(), String(paths.length - 1));
        assert.equal(await page.locator('#tabs .tab[data-path="a.md"]').count(), 0);
        assert.equal(await page.locator('#tabs .tab.active').getAttribute('data-path'), paths.at(-1));
        assert.equal(await page.locator('.tabs-overflow-item').first().evaluate(button => button === document.activeElement), true);
    });

    await t.test('the control disappears as soon as tabs fit, including its own reserved width', async () => {
        const page = await makePage(paths.slice(0, 3));
        const [files, landscape] = await Promise.all(['#file-sidebar-toggle', '#landscape-toggle'].map(selector => page.locator(selector).boundingBox()));
        const reservedWidth = Math.ceil(files.width + landscape.width);
        await page.locator('#tabs-overflow-toggle').tap();
        await page.setViewportSize({ width: 480 + reservedWidth, height: 844 });
        await page.locator('#tabs-overflow').waitFor({ state: 'hidden' });
        assert.equal(await page.locator('#tabs-overflow-panel').isVisible(), false);
        await page.setViewportSize({ width: 320, height: 844 });
        await page.locator('#tabs-overflow-toggle').waitFor({ state: 'visible' });
        const toolbar = await page.locator('.content-toolbar').boundingBox();
        const toggle = await page.locator('#tabs-overflow-toggle').boundingBox();
        assert.ok(toggle.x + toggle.width <= toolbar.x + toolbar.width + 1);
        const closeActive = page.locator('#tabs .tab.active .tab-close');
        const closeBox = await closeActive.boundingBox();
        assert.ok(closeBox.width >= 44 && closeBox.height >= 44, 'the active tab has a full touch target');
        await closeActive.tap();
        await page.waitForFunction(() => document.querySelectorAll('#tabs .tab').length === 2);
        await page.setViewportSize({ width: 390 + reservedWidth, height: 844 });
        await page.locator('#tabs-overflow').waitFor({ state: 'hidden' });
        await page.locator('#tabs .tab.active .tab-close').tap();
        await page.locator('#tabs .tab.active .tab-close').tap();
        await page.waitForFunction(() => document.querySelectorAll('#tabs .tab').length === 0);
        assert.equal(await page.locator('#tabs-overflow-toggle').isVisible(), false);
    });

    await t.test('the document toolbar keeps its width when the sidebar changes', async () => {
        const page = await makePage(paths.slice(0, 4), 990, false);
        assert.equal(await page.locator('#tabs-overflow-toggle').isVisible(), false);
        await page.locator('#drag-resizer').hover();
        await page.mouse.down();
        await page.mouse.move(450, 300);
        await page.mouse.up();
        assert.equal(await page.locator('#tabs-overflow-toggle').isVisible(), false);
        await page.locator('#file-sidebar-toggle').click();
        await page.locator('#tabs-overflow').waitFor({ state: 'hidden' });
    });

    await t.test('manual horizontal scrolling still works and opening the list preserves reading position', async () => {
        const page = await makePage(paths);
        await page.locator('#tabs').evaluate(tabs => { tabs.scrollLeft = 0; });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await page.locator('#tabs').evaluate(tabs => tabs.scrollLeft), 0);
        await page.locator('.content').evaluate(content => { content.scrollTop = 500; });
        await page.waitForFunction(() => document.querySelector('.content').scrollTop === 500);
        await page.locator('#tabs-overflow-toggle').tap();
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('.content').evaluate(content => content.scrollTop), 500);
    });

    await t.test('titles are rendered as text, not markup', async () => {
        const page = await makePage(paths);
        const literal = '<b>literal.md';
        await page.route('**/api/tree', async route => {
            const response = await route.fetch();
            await route.fulfill({ response, json: [...await response.json(), { path: literal, name: literal, type: 'file' }] });
        });
        await page.route('**/api/content?path=%3Cb%3Eliteral.md', route => route.fulfill({ json: { html: '<h1>Literal filename</h1>' } }));
        await page.reload();
        await page.locator('#file-sidebar-toggle').tap();
        await page.getByRole('link', { name: literal }).tap();
        await page.getByRole('heading', { name: 'Literal filename' }).waitFor();
        await page.locator('#tabs-overflow-toggle').tap();
        assert.equal(await page.locator('.tabs-overflow-title').last().textContent(), literal);
        assert.equal(await page.locator('#tabs-overflow-list b').count(), 0);
    });

    assert.deepEqual(errors, [], 'no uncaught browser errors');
});
