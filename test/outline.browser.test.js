const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { chromium } = require('playwright');
const { createApp } = require('../src/server');

test('document outline follows the rendered Markdown and its reading layout', { timeout: 60_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'markdown-view-outline-'));
    const guide = path.join(root, 'guide.md');
    const body = 'A paragraph for scrolling.\n\n'.repeat(40);
    await fs.writeFile(guide, [
        '# 指南', '![慢图](./slow.svg)', '![更慢的图](./slower.svg)', '~~~md\n# 围栏内的标题\n~~~',
        '## **同名** `代码`', body, '#### 同名 `代码`', body, '## 末尾'
    ].join('\n\n'));
    await fs.writeFile(path.join(root, 'slow.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="720"/>');
    await fs.copyFile(path.join(root, 'slow.svg'), path.join(root, 'slower.svg'));
    await fs.writeFile(path.join(root, 'other.md'), '# 另一篇\n\n## 另一节');
    await fs.writeFile(path.join(root, 'plain.md'), 'There are no headings here.');
    const app = createApp(root, { config: { language: 'zh-CN' } });
    const server = app.listen(0, '127.0.0.1');
    let browser;
    t.after(async () => {
        await browser?.close();
        app.locals.closeLivePreview();
        await new Promise(resolve => server.close(resolve));
        const temp = await fs.realpath(os.tmpdir());
        const resolved = await fs.realpath(root);
        if (path.dirname(resolved) === temp && path.basename(resolved).startsWith('markdown-view-outline-')) {
            await fs.rm(resolved, { recursive: true, force: true });
        }
    });
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(8_000);
    async function holdImage(file) {
        let release;
        const pending = new Promise(resolve => { release = resolve; });
        await page.route(`**/assets/${file}`, async route => {
            await pending;
            await route.continue();
        });
        return release;
    }
    const releaseImage = await holdImage('slow.svg');
    const releaseSlowerImage = await holdImage('slower.svg');

    const outline = page.getByRole('navigation', { name: '文档大纲' });
    const trigger = page.getByRole('button', { name: '文档大纲', exact: true });
    const scroll = page.locator('.content');
    const image = page.getByRole('button', { name: '慢图', exact: true });
    const section = page.locator('h4[id="同名-代码-1"]');
    const position = () => section.evaluate(node => node.getBoundingClientRect().top - node.closest('.content').getBoundingClientRect().top);
    await page.goto(base + '/#file/guide.md', { waitUntil: 'domcontentloaded' });
    await trigger.waitFor();

    await t.test('starts collapsed, stays at the edge and shows only real headings', async () => {
        assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
        assert.equal(await trigger.getAttribute('title'), '文档大纲');
        assert.equal(await outline.count(), 0);
        const button = await trigger.boundingBox();
        assert.equal(button.width, 26);
        assert.equal(button.height, 40);
        const initialBox = await scroll.boundingBox();
        await trigger.click();
        assert.deepEqual(await outline.locator('.outline-heading').allTextContents(), ['指南', '同名 代码', '同名 代码', '末尾']);
        assert.deepEqual(await outline.locator('li').evaluateAll(items =>
            items.map(item => item.style.getPropertyValue('--outline-depth'))), ['0', '1', '2', '1']);
        assert.deepEqual(await scroll.boundingBox(), initialBox);
        await trigger.click();
        assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
        await trigger.press('Enter');
        assert.equal(await outline.getByRole('button', { name: '指南', exact: true }).evaluate(el => el === document.activeElement), true);
        await page.keyboard.press('Escape');
        assert.equal(await trigger.evaluate(el => el === document.activeElement), true);
        await trigger.click();
        await page.getByRole('tab', { name: 'guide.md' }).click();
        assert.equal(await outline.count(), 0);
    });

    await t.test('a jump to a duplicate heading survives delayed images and keeps history intact', async () => {
        assert.equal(await image.evaluate(node => node.complete), false);
        const before = await page.evaluate(() => [location.href, history.length]);
        await trigger.click();
        await outline.getByRole('button', { name: '同名 代码', exact: true }).nth(1).click();
        assert.equal(await section.evaluate(node => node === document.activeElement), true);
        assert.ok(Math.abs(await position() - 32) < 2, 'initial jump leaves a gap below the toolbar');
        assert.equal(await outline.count(), 0);
        releaseImage();
        await page.waitForFunction(() => {
            const image = document.querySelector('.markdown-document img');
            const heading = document.getElementById('同名-代码-1');
            const top = heading.closest('.content').getBoundingClientRect().top;
            return image?.complete && Math.abs(heading.getBoundingClientRect().top - top - 32) < 2;
        });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.ok(Math.abs(await position() - 32) < 2, 'the saved position must not overwrite the jump');
        assert.deepEqual(await page.evaluate(() => [location.href, history.length]), before);
    });

    await t.test('manual scrolling takes over while a heading is being positioned', async () => {
        const slowerImage = page.getByRole('button', { name: '更慢的图', exact: true });
        assert.equal(await slowerImage.evaluate(node => node.complete), false);
        await page.keyboard.press('Home');
        await page.waitForFunction(() => document.querySelector('.content').scrollTop === 0);
        releaseSlowerImage();
        await page.waitForFunction(() => document.querySelector('img[alt="更慢的图"]')?.complete);
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await scroll.evaluate(node => node.scrollTop), 0);
    });

    await t.test('follows sidebar collapse, live updates, and active tabs', async () => {
        assert.ok((await trigger.boundingBox()).x > 150);
        await page.locator('#file-sidebar-toggle').click();
        await page.waitForFunction(() => document.querySelector('.outline-edge')?.getBoundingClientRect().left < 1);
        await trigger.click();
        await fs.writeFile(guide, '# 更新后的指南\n\n## 更新后的章节');
        await outline.getByRole('button', { name: '更新后的章节', exact: true }).waitFor();
        assert.equal(await outline.getByRole('button', { name: '同名 代码', exact: true }).count(), 0);
        await page.locator('#file-sidebar-toggle').click();
        await page.getByRole('link', { name: 'other.md', exact: true }).click();
        assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
        await trigger.click();
        assert.deepEqual(await outline.locator('.outline-heading').allTextContents(), ['另一篇', '另一节']);
        await page.getByRole('link', { name: 'plain.md', exact: true }).click();
        await page.getByText('There are no headings here.').waitFor();
        assert.equal(await trigger.count(), 0);
    });

    await t.test('fits a small mobile viewport and stays out of print and shared pages', async () => {
        const mobile = await browser.newPage({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true });
        await mobile.goto(base + '/#file/guide.md');
        const mobileOutline = mobile.getByRole('navigation', { name: '文档大纲' });
        const mobileTrigger = mobile.getByRole('button', { name: '文档大纲', exact: true });
        await mobileTrigger.click();
        const box = await mobileOutline.boundingBox();
        const button = await mobileTrigger.boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= 320);
        assert.ok(box.y > 44 && box.y + box.height < button.y);
        assert.ok(button.width >= 44 && button.height >= 44 && button.y + button.height <= 568);
        await mobile.getByRole('button', { name: '打开文档菜单' }).click();
        assert.equal(await mobileOutline.count(), 0);
        await mobile.keyboard.press('Escape');
        await mobileTrigger.click();
        await mobile.emulateMedia({ media: 'print' });
        assert.equal(await mobileOutline.count(), 0);
        await mobile.emulateMedia({ media: 'screen' });
        await mobileOutline.getByRole('button', { name: '更新后的章节', exact: true }).click();
        assert.equal(await mobile.getByRole('heading', { name: '更新后的章节', exact: true })
            .evaluate(node => node === document.activeElement), true);
        await mobile.goto(base + '/share?path=guide.md');
        await mobile.getByRole('heading', { name: '更新后的指南' }).waitFor();
        assert.equal(await mobile.getByRole('button', { name: '文档大纲', exact: true }).count(), 0);
        await mobile.close();
    });
});
