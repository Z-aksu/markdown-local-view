const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { chromium } = require('playwright');
const { createApp } = require('../src/server');
const { DEFAULT_CONFIG, loadWorkspaceConfig } = require('../src/workspace-config');

const credentials = { username: 'browser-test', password: 'fixture password' };

async function serve(t, root, { config = DEFAULT_CONFIG, authenticated = true, ...options } = {}) {
    const server = createApp(root, authenticated
        ? { ...options, config: { ...config, ...credentials }, signingKey: randomBytes(32) }
        : { ...options, config }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        // A browser can leave a speculative socket open without sending a request.
        server.closeAllConnections();
    }));
    return `http://127.0.0.1:${server.address().port}`;
}

async function openLibrary(page, url) {
    const origin = new URL(url).origin;
    const response = await page.request.post(`${origin}/api/auth/login`, { data: credentials, headers: { Origin: origin } });
    assert.equal(response.status(), 204);
    await page.goto(url);
}

async function checkSidebarActions(page, libraryName, touch = false) {
    const heading = page.locator('.sidebar-heading');
    const toolbar = heading.getByRole('group', { name: 'Create in document library' });
    const search = page.getByRole('searchbox', { name: 'Search documents' });
    const tree = page.locator('#file-tree');
    await toolbar.waitFor();
    const [headerBox, searchBox, treeBox] = await Promise.all([heading.boundingBox(), search.boundingBox(), tree.boundingBox()]);
    assert.ok(searchBox.y >= headerBox.y + headerBox.height);
    assert.equal(await search.evaluate(el => getComputedStyle(el).fontSize), touch ? '16px' : '14px');
    assert.ok(treeBox.y - (searchBox.y + searchBox.height) <= 16, 'no second action row below search');
    const title = heading.getByRole('heading', { name: libraryName, exact: true });
    await title.waitFor({ timeout: 3000 });
    assert.equal(await title.getAttribute('title'), libraryName);
    const titleBox = await title.boundingBox();
    assert.ok(titleBox.width > 0, 'the title has room to display');
    const labels = touch ? ['New folder', 'New Markdown file', 'Collapse sidebar'] : ['New folder', 'New Markdown file'];
    for (const label of labels) {
        const button = heading.getByRole('button', { name: label, exact: true });
        // Read related rectangles in the same layout pass, even if a resize is settling.
        const { box, title, row } = await button.evaluate(el => {
            const row = el.closest('.sidebar-heading');
            return { box: el.getBoundingClientRect().toJSON(), title: row.querySelector('.title').getBoundingClientRect().toJSON(),
                row: row.getBoundingClientRect().toJSON() };
        });
        assert.ok(box.left >= title.right - .5 && box.right <= row.right + .5, 'the title and action buttons do not overlap');
        assert.ok(box.top >= row.top - .5 && box.bottom <= row.bottom + .5);
        if (label !== 'Collapse sidebar') assert.equal(await button.getAttribute('title'), label);
        if (touch) assert.ok(box.width >= 44 && box.height >= 44, 'touch target is at least 44 by 44 CSS pixels');
    }
    const folderButton = toolbar.getByRole('button', { name: 'New folder', exact: true });
    const fileButton = toolbar.getByRole('button', { name: 'New Markdown file', exact: true });
    const [folderBox, fileBox] = await Promise.all([folderButton.boundingBox(), fileButton.boundingBox()]);
    assert.ok(folderBox.x + folderBox.width <= fileBox.x, 'folder comes before file');

    const shapeStyle = shape => shape.evaluate(group => {
        const { width, height } = group.getBBox();
        const artwork = Array.from(group.children, element => {
            const { fill, stroke } = getComputedStyle(element);
            return { tag: element.tagName, path: element.getAttribute('d'), fill, stroke };
        });
        return { width, height, artwork };
    });
    const folderIcon = await shapeStyle(folderButton.locator('.document-icon-shape'));
    const fileIcon = await shapeStyle(fileButton.locator('.document-icon-shape'));
    assert.ok(folderIcon.width > folderIcon.height && fileIcon.width < fileIcon.height, 'folder and file have different silhouettes');
    assert.notEqual(folderIcon.artwork[0].fill, fileIcon.artwork[0].fill);
    assert.deepEqual(folderIcon, await shapeStyle(tree.locator('.directory:has(> .folder-disclosure[aria-expanded="false"]) > .item-name .document-icon-shape').first()), 'toolbar uses the same filled Windows-style folder as the tree');
    assert.deepEqual(fileIcon, await shapeStyle(tree.locator('.file .document-icon-shape').first()), 'toolbar uses the same Markdown paper icon as the tree');
    assert.equal(await fileButton.locator('.markdown-icon-mark').count(), 1);
    for (const button of [folderButton, fileButton]) {
        const icon = await button.locator('.document-icon').boundingBox();
        assert.deepEqual([icon.width, icon.height], [20, 20]);
        assert.equal(await button.locator('.document-icon-add circle').isVisible(), true);
        assert.equal(await button.locator('.document-icon-add path').isVisible(), true);
    }
}

test('document management UI in Chromium: read-only, desktop workflows and mobile layout', async t => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'md-view-management-ui-'));
    t.after(() => fs.rm(workspace, { recursive: true, force: true }));
    const libraryName = '产品文档 & 研发协作手册（含架构、设计与发布说明）';
    const root = path.join(workspace, libraryName);
    await fs.mkdir(root);
    const nestedDir = 'Database notes';
    const nestedFile = '数据 & #1.markdown';
    await fs.mkdir(path.join(root, 'Android'));
    await fs.mkdir(path.join(root, nestedDir));
    await fs.writeFile(path.join(root, nestedDir, nestedFile), '# Nested document');
    const deepFolders = [nestedDir, 'UI fixture', 'Examples'];
    await fs.mkdir(path.join(root, ...deepFolders), { recursive: true });
    await fs.writeFile(path.join(root, ...deepFolders, 'layout.md'), '# Responsive layout');
    await fs.writeFile(path.join(root, 'start.md'), '# Starting document\n\nKeep project notes and reference material together in your document library.\n\n## Project notes\n\n- Design notes and sketches\n- A checklist for the next release\n- Reference material for the team');
    const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    t.after(() => browser.close());
    const errors = [];
    const newPage = async (fixture, options) => {
        const context = await browser.newContext(options);
        fixture.after(() => context.close());
        const page = await context.newPage();
        page.setDefaultTimeout(8000);
        page.on('pageerror', error => errors.push(error.message));
        return page;
    };
    const readOnlyUrl = await serve(t, root, { authenticated: false });
    const calls = [];
    const enabledUrl = await serve(t, root, {
        config: await loadWorkspaceConfig(root), editorPath: process.execPath, launchEditor: (...args) => calls.push(args)
    });

    await t.test('read-only folders just expand or collapse and the current document has no row highlight', async st => {
        const page = await newPage(st, { locale: 'zh-CN', viewport: { width: 1200, height: 800 }, reducedMotion: 'reduce' });
        const capability = page.waitForResponse('**/api/capabilities');
        await page.goto(`${readOnlyUrl}/#file/start.md`);
        assert.equal((await (await capability).json()).edit, false);
        assert.equal(await page.locator('html').getAttribute('lang'), 'en');
        await page.locator('.sidebar-heading').getByRole('heading', { name: libraryName, exact: true }).waitFor({ timeout: 3000 });
        await page.getByRole('heading', { name: 'Starting document' }).waitFor();
        assert.equal(await page.locator('#library-actions').isVisible(), false);
        assert.equal(await page.getByRole('button', { name: 'Settings', exact: true }).count(), 0);
        assert.equal(await page.getByRole('button', { name: 'Recycle bin' }).count(), 0);
        const folder = page.getByRole('button', { name: nestedDir, exact: true });
        await folder.click();
        assert.equal(await folder.getAttribute('aria-expanded'), 'true');
        assert.equal(await folder.getAttribute('aria-current'), null);
        await page.getByRole('link', { name: nestedFile, exact: true }).waitFor();
        await page.getByRole('button', { name: `Actions for ${nestedFile}`, exact: true }).click();
        const actions = page.getByRole('menu', { name: `Actions for ${nestedFile}` });
        assert.deepEqual(await actions.getByRole('menuitem').allTextContents(), ['Share document']);
        await page.keyboard.press('Escape');
        await folder.press('Enter');
        assert.equal(await folder.getAttribute('aria-expanded'), 'false');
        assert.equal(await folder.getAttribute('aria-current'), null);
        await folder.click();
        const reading = page.getByRole('link', { name: nestedFile, exact: true });
        await reading.click();
        await page.locator('#markdown-content').getByRole('heading', { name: 'Nested document', exact: true }).click();
        await page.getByRole('tab', { name: nestedFile }).hover();
        const appearance = row => row.evaluate(el => {
            const { boxShadow, backgroundColor, color } = getComputedStyle(el);
            return [boxShadow, backgroundColor, color];
        });
        assert.deepEqual((await appearance(folder)).slice(0, 2), ['none', 'rgba(0, 0, 0, 0)']);
        assert.deepEqual(await appearance(reading), ['none', 'rgba(0, 0, 0, 0)', 'rgb(37, 99, 235)']);
        assert.equal(await page.getByRole('tab', { name: nestedFile }).getAttribute('aria-selected'), 'true');
        if (process.env.MD_VIEW_UI_ZH_SCREENSHOTS) {
            await page.screenshot({ path: path.join(process.env.MD_VIEW_UI_ZH_SCREENSHOTS, 'read-only-tree.png') });
        }
    });

    await t.test('read-only mobile file rows keep separate touch targets for opening and sharing', async st => {
        const page = await newPage(st, { viewport: { width: 360, height: 730 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
        await page.goto(readOnlyUrl);
        await page.getByRole('button', { name: 'Open document menu' }).tap();
        await page.getByRole('button', { name: nestedDir, exact: true }).tap();
        const file = page.getByRole('link', { name: nestedFile, exact: true });
        await file.waitFor();
        const box = await file.boundingBox();
        assert.ok(box.width >= 44 && box.height >= 44);
        const actions = page.getByRole('button', { name: `Actions for ${nestedFile}`, exact: true });
        const actionsBox = await actions.boundingBox();
        assert.ok(actionsBox.width >= 44 && actionsBox.height >= 44);
        await file.tap();
        await page.locator('#markdown-content').getByRole('heading', { name: 'Nested document', exact: true }).waitFor();
    });

    await t.test('copies the exact path of the file or tab whose menu was opened', async st => {
        const page = await newPage(st, { viewport: { width: 1200, height: 800 }, reducedMotion: 'reduce' });
        await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
        await openLibrary(page, `${enabledUrl}/#file/start.md`);
        await page.locator('#new-root-file').waitFor();
        await page.getByRole('button', { name: nestedDir, exact: true }).click();
        const fileMenu = page.getByRole('button', { name: `Actions for ${nestedFile}`, exact: true });
        const expectedPath = await fs.realpath(path.join(root, nestedDir, nestedFile));
        const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
        const copy = page.getByRole('menuitem', { name: 'Copy absolute path', exact: true });
        const active = page.locator('#tabs .tab.active');

        await fileMenu.click();
        await copy.click();
        await page.locator('#library-status').getByText('Absolute path copied.', { exact: true }).waitFor();
        assert.equal(await clipboard(), expectedPath);
        assert.equal(await active.getAttribute('data-path'), 'start.md');
        assert.equal(await page.getByRole('tab', { name: nestedFile }).count(), 0);

        await fileMenu.click();
        const [shared] = await Promise.all([page.context().waitForEvent('page'),
            page.getByRole('menuitem', { name: 'Share document', exact: true }).click()]);
        await shared.getByRole('heading', { name: 'Nested document' }).waitFor();
        assert.equal(new URL(shared.url()).searchParams.get('path'), `${nestedDir}/${nestedFile}`);
        assert.equal(await active.getAttribute('data-path'), 'start.md');
        await shared.close();

        await page.getByRole('link', { name: nestedFile, exact: true }).click();
        await page.getByRole('tab', { name: 'start.md' }).click();
        await page.getByRole('button', { name: 'Collapse sidebar', exact: true }).click();
        await page.evaluate(() => navigator.clipboard.writeText('previous clipboard value'));
        await page.getByRole('tab', { name: nestedFile }).click({ button: 'right' });
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');
        await page.waitForFunction(async expected => await navigator.clipboard.readText() === expected, expectedPath);
        assert.equal(await active.getAttribute('data-path'), 'start.md');
        assert.equal(await page.getByRole('tab', { name: nestedFile }).evaluate(tab => tab === document.activeElement), true);
    });

    await t.test('opens Codex for the chosen file with the running document library as workspace', async st => {
        const page = await newPage(st, { viewport: { width: 1200, height: 800 } });
        await openLibrary(page, `${enabledUrl}/#file/start.md`);
        await page.locator('#new-root-file').waitFor();
        await page.getByRole('button', { name: nestedDir, exact: true }).click();
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Page.enable');
        const action = page.getByRole('menuitem', { name: 'Open in Codex', exact: true });
        const expectedRoot = await fs.realpath(root);
        const expectedPath = await fs.realpath(path.join(root, nestedDir, nestedFile));
        const checkLink = async () => {
            const [[{ url }]] = await Promise.all([
                once(cdp, 'Page.frameRequestedNavigation', { signal: AbortSignal.timeout(8000) }),
                action.click()
            ]);
            const link = new URL(url);
            assert.equal(link.protocol, 'codex:');
            assert.equal(link.host, 'threads');
            assert.equal(link.pathname, '/new');
            assert.equal(link.hash, '');
            assert.equal(link.searchParams.get('path'), expectedRoot);
            assert.equal(link.searchParams.get('prompt'), expectedPath);
            assert.equal(await page.locator('#tabs .tab.active').getAttribute('data-path'), 'start.md');
        };

        await page.getByRole('button', { name: `Actions for ${nestedFile}`, exact: true }).click();
        await checkLink();
        await page.getByRole('link', { name: nestedFile, exact: true }).click();
        const tab = page.getByRole('tab', { name: nestedFile });
        await page.getByRole('tab', { name: 'start.md' }).click();
        await tab.press('Shift+F10');
        await checkLink();
    });

    await t.test('sidebar keeps a readable fallback when metadata is unavailable', async st => {
        const page = await newPage(st, { viewport: { width: 1040, height: 720 } });
        await page.route('**/api/capabilities', route => route.fulfill({ status: 503 }));
        await page.goto(readOnlyUrl);
        await page.getByRole('link', { name: 'start.md', exact: true }).waitFor();
        await page.locator('.sidebar-heading').getByRole('heading', { name: 'Local Documents', exact: true }).waitFor();
    });

    await t.test('sidebar actions stay in the header; the anchored menu is nonmodal and keyboard operable', async st => {
        const page = await newPage(st, { viewport: { width: 1040, height: 720 }, reducedMotion: 'reduce' });
        await openLibrary(page, `${enabledUrl}/#file/start.md`);
        await page.getByRole('heading', { name: 'Starting document' }).waitFor();
        await checkSidebarActions(page, libraryName);
        if (process.env.MD_VIEW_UI_SIDEBAR_SCREENSHOT) {
            await page.locator('.sidebar-header').screenshot({ path: process.env.MD_VIEW_UI_SIDEBAR_SCREENSHOT });
        }
        const trigger = page.getByRole('button', { name: 'Actions for Android' });
        const menu = page.getByRole('menu', { name: 'Actions for Android' });
        const rename = menu.getByRole('menuitem', { name: 'Rename folder', exact: true });
        const trash = menu.getByRole('menuitem', { name: 'Move to Recycle bin' });
        const createHere = menu.getByRole('menuitem', { name: 'New Markdown file here' });
        await trigger.click();
        await menu.waitFor();
        assert.equal(await trigger.getAttribute('aria-haspopup'), 'menu');
        assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
        assert.deepEqual(await menu.getByRole('menuitem').allTextContents(), ['New Markdown file here', 'New folder here', 'Rename folder', 'Move to…', 'Share folder', 'Move to Recycle bin']);
        const [anchor, popup] = await Promise.all([trigger.boundingBox(), menu.boundingBox()]);
        assert.ok(popup.y >= anchor.y + anchor.height && popup.y - (anchor.y + anchor.height) <= 8);
        assert.ok(Math.abs(popup.x + popup.width - anchor.x - anchor.width) <= 1);
        assert.equal(await page.locator('dialog[open]').count(), 0);
        if (process.env.MD_VIEW_UI_DESKTOP_SCREENSHOT) {
            await page.mouse.move(0, 0);
            await page.screenshot({ path: process.env.MD_VIEW_UI_DESKTOP_SCREENSHOT });
        }
        await page.getByRole('heading', { name: 'Starting document' }).click();
        await menu.waitFor({ state: 'hidden' });
        assert.equal(await trigger.getAttribute('aria-expanded'), 'false');

        await trigger.press('Enter');
        await menu.waitFor();
        assert.equal(await createHere.evaluate(el => el === document.activeElement && el.matches(':focus-visible')), true);
        await page.keyboard.press('End');
        assert.equal(await trash.evaluate(el => el === document.activeElement), true);
        await page.keyboard.press('Home');
        assert.equal(await createHere.evaluate(el => el === document.activeElement), true);
        await page.keyboard.press('Escape');
        await menu.waitFor({ state: 'hidden' });
        assert.equal(await trigger.evaluate(el => el === document.activeElement), true);

        await trigger.press('ArrowUp');
        assert.equal(await trash.evaluate(el => el === document.activeElement), true);
        await page.keyboard.press('Tab');
        await menu.waitFor({ state: 'hidden' });
        assert.equal(await trigger.evaluate(el => el === document.activeElement), false);
        await trigger.press('ArrowDown');
        assert.equal(await createHere.evaluate(el => el === document.activeElement), true);
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('ArrowDown');
        assert.equal(await rename.evaluate(el => el === document.activeElement), true);
        await page.keyboard.press('ArrowDown');
        assert.equal(await menu.getByRole('menuitem', { name: 'Move to…', exact: true }).evaluate(el => el === document.activeElement), true);
        await page.keyboard.press('ArrowDown');
        assert.equal(await menu.getByRole('menuitem', { name: 'Share folder' }).evaluate(el => el === document.activeElement), true);
        await page.keyboard.press('ArrowDown');
        assert.equal(await trash.evaluate(el => el === document.activeElement), true);
        await page.keyboard.press('ArrowDown');
        assert.equal(await createHere.evaluate(el => el === document.activeElement), true);
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');
        const form = page.getByRole('dialog', { name: 'Rename folder', exact: true });
        assert.equal(await form.getByRole('textbox', { name: 'Name' }).evaluate(el => el === document.activeElement), true);
        assert.equal(await form.locator('#library-dialog-location').textContent(), 'Android');
        await page.keyboard.press('Escape');
        await form.waitFor({ state: 'hidden' });
        assert.equal(await trigger.evaluate(el => el === document.activeElement), true);

        const resizer = await page.getByRole('separator', { name: 'Resize sidebar' }).boundingBox();
        await page.mouse.move(resizer.x + resizer.width / 2, resizer.y + 30);
        await page.mouse.down();
        await page.mouse.move(180 + resizer.width / 2, resizer.y + 30);
        await page.mouse.up();
        await page.waitForFunction(() => document.querySelector('#sidebar').getBoundingClientRect().width === 180 &&
            getComputedStyle(document.querySelector('#library-title')).webkitLineClamp === '2');
        await checkSidebarActions(page, libraryName);
        assert.ok(await page.locator('.sidebar-heading h2').evaluate(element =>
            element.scrollHeight > element.clientHeight && getComputedStyle(element).webkitLineClamp === '2'
        ), 'long directory names are clamped to two lines in a narrow sidebar');
        for (const folder of deepFolders) {
            await page.getByRole('button', { name: folder, exact: true }).click();
        }
        const deepFileName = await page.getByRole('link', { name: 'layout.md', exact: true }).locator('.item-text').boundingBox();
        assert.ok(deepFileName.width >= 40, 'a deeply nested file retains usable space for its name');
    });

    await t.test('creation uses the selected folder, active document directory or explicit destination with an older server', async st => {
        await fs.mkdir(path.join(root, nestedDir, 'Predicate notes'));
        const page = await newPage(st, { viewport: { width: 1200, height: 800 }, reducedMotion: 'reduce' });
        await page.route(`${enabledUrl}/`, async route => {
            const response = await route.fetch();
            const body = (await response.text()).replace(/(<script id="viewer-messages" type="application\/json">)([^<]+)(<\/script>)/,
                (_, start, json, end) => {
                    const messages = JSON.parse(json);
                    for (const key of Object.keys(require('../src/creation-labels.json'))) delete messages[key];
                    messages.newFile = 'New file';
                    return start + JSON.stringify(messages) + end;
                });
            await route.fulfill({ response, body });
        });
        await openLibrary(page, enabledUrl);
        const article = page.locator('#markdown-content');
        const toolbar = page.getByRole('group', { name: 'Create in document library' });
        const newFolder = toolbar.getByRole('button', { name: 'New folder', exact: true });
        const newFile = toolbar.getByRole('button', { name: 'New Markdown file', exact: true });
        const modal = page.getByRole('dialog', { name: /New / });
        const location = modal.locator('#library-dialog-location');
        const destination = page.locator('#creation-destination strong');
        const rootLabel = 'Document library root';
        const pathLabel = directory => directory ? [libraryName, ...directory.split('/')].join(' / ') : rootLabel;
        const fillName = () => modal.getByRole('textbox', { name: 'Name' });
        const create = async (button, directory, name) => {
            await button.click();
            await location.waitFor();
            assert.equal(await location.textContent(), pathLabel(directory));
            const input = fillName();
            await input.fill(name);
            await input.press('Enter');
            await modal.waitFor({ state: 'hidden' });
        };
        const tree = page.locator('#file-tree');
        const current = tree.locator('.directory > [aria-current="location"]');
        const parent = tree.getByRole('button', { name: nestedDir, exact: true });
        const nested = tree.getByRole('button', { name: 'Predicate notes', exact: true });
        const opened = tree.getByRole('link', { name: 'start.md', exact: true });
        await destination.waitFor();
        assert.equal(await destination.textContent(), rootLabel);
        await newFile.click();
        assert.equal(await location.textContent(), rootLabel);
        await modal.getByRole('button', { name: 'Cancel' }).click();
        await opened.click();
        await article.getByRole('heading', { name: 'Starting document' }).waitFor();

        const closedFolder = await parent.locator('.document-folder-icon .document-icon-detail').getAttribute('d');
        await parent.click();
        assert.notEqual(await parent.locator('.document-folder-icon .document-icon-detail').getAttribute('d'), closedFolder, 'opening a folder changes its icon shape');
        assert.equal(await destination.textContent(), nestedDir);
        await nested.press('Enter');
        assert.equal(await nested.getAttribute('aria-current'), 'location');
        assert.equal(await current.count(), 1);
        assert.notEqual(await nested.evaluate(el => getComputedStyle(el).boxShadow), 'none');
        const startingTab = page.getByRole('tab', { name: /start\.md/ });
        assert.equal(await startingTab.getAttribute('aria-selected'), 'true');
        assert.equal(await opened.evaluate(el => getComputedStyle(el).boxShadow), 'none');
        const nestedPath = `${nestedDir}/Predicate notes`;
        assert.equal(await destination.textContent(), `${nestedDir} / Predicate notes`);
        if (process.env.MD_VIEW_UI_SELECTION_SCREENSHOT) {
            await page.locator('#sidebar').screenshot({ path: process.env.MD_VIEW_UI_SELECTION_SCREENSHOT });
        }
        await page.locator('main.content').click({ position: { x: 500, y: 650 } });
        const search = page.getByRole('searchbox', { name: 'Search documents' });
        await search.fill('start');
        await nested.waitFor({ state: 'detached' });
        assert.equal(await destination.textContent(), `${nestedDir} / Predicate notes`, 'the target survives clicking the article and filtering the tree');
        await search.fill('');
        await tree.getByRole('button', { name: 'Collapse Predicate notes' }).click();
        assert.equal(await nested.getAttribute('aria-current'), 'location', 'collapsing a folder preserves its selection');
        await tree.getByRole('button', { name: 'Expand Predicate notes' }).waitFor();

        await create(newFolder, nestedPath, 'Child folder');
        const child = tree.getByRole('button', { name: 'Child folder', exact: true });
        await child.waitFor();
        assert.equal(await child.getAttribute('aria-current'), 'location');
        assert.equal(await newFolder.evaluate(el => document.activeElement === el), true);
        assert.ok((await fs.stat(path.join(root, nestedPath, 'Child folder'))).isDirectory());
        assert.equal(await destination.textContent(), `${nestedDir} / Predicate notes / Child folder`);
        await create(newFile, `${nestedPath}/Child folder`, 'Nested toolbar note');
        const note = tree.getByRole('link', { name: 'Nested toolbar note.md', exact: true });
        await note.waitFor();
        await page.waitForURL(url => decodeURIComponent(url.hash) === `#file/${nestedPath}/Child folder/Nested toolbar note.md`);
        assert.ok((await fs.stat(path.join(root, nestedPath, 'Child folder', 'Nested toolbar note.md'))).isFile());
        await create(newFile, `${nestedPath}/Child folder`, 'Beside active note.md');
        assert.ok((await fs.stat(path.join(root, nestedPath, 'Child folder', 'Beside active note.md'))).isFile());

        await nested.click();
        await tree.getByRole('button', { name: 'Actions for Android' }).click();
        const otherMenu = page.getByRole('menu', { name: 'Actions for Android' });
        await create(otherMenu.getByRole('menuitem', { name: 'New Markdown file here' }), 'Android', 'Menu note');
        assert.ok((await fs.stat(path.join(root, 'Android', 'Menu note.md'))).isFile());
        await tree.getByRole('button', { name: 'Actions for Android' }).click();
        await create(otherMenu.getByRole('menuitem', { name: 'New folder here' }), 'Android', 'Menu folder');
        await tree.getByRole('button', { name: 'Menu folder', exact: true }).waitFor();
        assert.equal(await destination.textContent(), 'Android / Menu folder');
        assert.ok((await fs.stat(path.join(root, 'Android', 'Menu folder'))).isDirectory());

        await nested.click();
        await newFile.click();
        assert.equal(await location.textContent(), pathLabel(nestedPath));
        await fillName().fill('Root note');
        const changeLocation = modal.getByRole('button', { name: 'Change location' });
        const picker = modal.getByRole('textbox', { name: 'Search folders' });
        const folderPicker = modal.getByRole('tree', { name: 'Destination folder' });
        const pickFolder = name => folderPicker.getByText(name, { exact: true });
        await changeLocation.click();
        assert.equal(await picker.evaluate(el => document.activeElement === el), true);
        await pickFolder('Predicate notes').waitFor();
        assert.equal(await pickFolder('Child folder').count(), 0, 'the selected folder path is expanded without expanding its children');
        await folderPicker.getByRole('treeitem', { name: 'Predicate notes' }).locator('.ant-tree-switcher').click();
        await pickFolder('Child folder').waitFor();
        if (process.env.MD_VIEW_UI_TREE_SCREENSHOT) await page.screenshot({ path: process.env.MD_VIEW_UI_TREE_SCREENSHOT });
        await picker.press('Escape');
        await picker.waitFor({ state: 'detached' });
        assert.equal(await changeLocation.evaluate(el => document.activeElement === el), true);
        await changeLocation.click();
        await pickFolder(nestedDir).click();
        assert.equal(await location.textContent(), pathLabel(nestedDir));
        await changeLocation.click();
        await pickFolder(rootLabel).click();
        assert.equal(await location.textContent(), rootLabel);
        assert.equal(await fillName().inputValue(), 'Root note');
        await fillName().press('Enter');
        await modal.waitFor({ state: 'hidden' });
        assert.ok((await fs.stat(path.join(root, 'Root note.md'))).isFile());

        await parent.click();
        await newFolder.click();
        await fillName().fill('Recovered draft');
        const stale = path.join(root, nestedDir, 'Vanishing destination');
        await fs.mkdir(stale);
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await changeLocation.click();
        await picker.fill('Vanishing');
        await pickFolder('Vanishing destination').click();
        await fs.rmdir(stale);
        await fillName().press('Enter');
        await modal.getByRole('alert').getByText('The destination folder is no longer available. Choose another folder.').waitFor();
        assert.equal(await fillName().inputValue(), 'Recovered draft');
        await changeLocation.click();
        await pickFolder(nestedDir).click();
        await fillName().press('Enter');
        await modal.waitFor({ state: 'hidden' });
        assert.ok((await fs.stat(path.join(root, nestedDir, 'Recovered draft'))).isDirectory());

        await nested.click();
        await startingTab.locator('.tab-title').click();
        await article.getByRole('heading', { name: 'Starting document' }).waitFor();
        assert.equal(await current.count(), 0, 'switching tabs releases the folder');
        assert.equal(await startingTab.getAttribute('aria-selected'), 'true');
        assert.equal(await destination.textContent(), rootLabel);

        await nested.click();
        assert.equal(await nested.getAttribute('aria-current'), 'location');
        await nested.press('Escape');
        assert.equal(await current.count(), 0, 'keyboard users can clear the target without a mouse');
    });

    await t.test('moves a document and its enclosing folder, preserving open tabs and reading position', async st => {
        const moveRoot = path.join(workspace, 'Move library');
        await fs.mkdir(path.join(moveRoot, 'Notes', 'Subfolder'), { recursive: true });
        await fs.mkdir(path.join(moveRoot, 'Archive'));
        await fs.writeFile(path.join(moveRoot, 'Notes', 'Reading.md'), '# Reading\n\n' + 'Paragraph for scrolling.\n\n'.repeat(100));
        await fs.writeFile(path.join(moveRoot, 'Notes', 'Other.md'), '# Other');
        await fs.writeFile(path.join(moveRoot, 'Archive', 'Reading.md'), '# Existing copy');
        const url = await serve(st, moveRoot);
        const page = await newPage(st, { viewport: { width: 1040, height: 720 }, reducedMotion: 'reduce' });
        const tree = page.locator('#file-tree');
        const article = page.locator('main.content');
        const actions = name => tree.getByRole('button', { name: `Actions for ${name}`, exact: true });
        const dialog = page.getByRole('dialog', { name: 'Move to…' });
        const destination = dialog.getByRole('tree', { name: 'Destination folder' });
        const choose = name => destination.getByText(name, { exact: true }).click();
        const confirm = dialog.getByRole('button', { name: 'Move', exact: true });
        const openMove = async name => {
            await actions(name).click();
            await page.getByRole('menuitem', { name: 'Move to…', exact: true }).click();
            await dialog.waitFor();
            assert.equal(await confirm.isDisabled(), true);
        };
        const waitForPath = path => page.waitForURL(url => decodeURIComponent(url.hash) === `#file/${path}`);
        const tab = name => page.getByRole('tab').filter({ has: page.getByText(name, { exact: true }) });
        await openLibrary(page, `${url}/#file/Notes/Other.md`);
        await page.getByRole('heading', { name: 'Other', exact: true }).waitFor();
        await tree.getByRole('link', { name: 'Reading.md', exact: true }).click();
        await page.getByRole('heading', { name: 'Reading', exact: true }).waitFor();
        await article.evaluate(el => { el.scrollTop = 520; });

        await openMove('Reading.md');
        await choose('Archive');
        assert.equal(await dialog.locator('#library-dialog-location').textContent(), 'Move library / Archive / Reading.md');
        await confirm.click();
        await dialog.getByRole('alert').getByText('An item with that name already exists.').waitFor();
        assert.equal(await fs.readFile(path.join(moveRoot, 'Archive', 'Reading.md'), 'utf8'), '# Existing copy');
        await dialog.getByRole('textbox', { name: 'Search folders' }).fill('Subfolder');
        await choose('Subfolder');
        assert.equal(await dialog.locator('#library-dialog-location').textContent({ timeout: 1500 }), 'Move library / Notes / Subfolder / Reading.md');
        await confirm.click();
        await dialog.waitFor({ state: 'hidden' });
        await waitForPath('Notes/Subfolder/Reading.md');
        await tree.locator('[data-path="Notes/Subfolder/Reading.md"] > .item-name').waitFor();
        assert.equal(await tab('Other.md').count(), 1);
        await page.waitForFunction(() => document.querySelector('main.content').scrollTop === 520);

        await openMove('Notes');
        assert.equal(await destination.getByText('Subfolder', { exact: true }).count(), 0);
        await choose('Archive');
        if (process.env.MD_VIEW_UI_MOVE_SCREENSHOT) await dialog.screenshot({ path: process.env.MD_VIEW_UI_MOVE_SCREENSHOT });
        const folderResponse = page.waitForResponse(response => response.url().endsWith('/api/manage/move'));
        await confirm.click();
        const response = await folderResponse;
        assert.equal(response.status(), 200, await response.text());
        await dialog.waitFor({ state: 'hidden' });
        await waitForPath('Archive/Notes/Subfolder/Reading.md');
        await page.waitForFunction(() => document.querySelector('main.content').scrollTop === 520);
        const relocated = tree.locator('[data-path="Archive/Notes"] > .item-name');
        await relocated.waitFor();
        assert.equal(await relocated.getAttribute('aria-current'), 'location');
        await tab('Other.md').click();
        await waitForPath('Archive/Notes/Other.md');
        assert.equal(await fs.readFile(path.join(moveRoot, 'Archive', 'Notes', 'Other.md'), 'utf8'), '# Other');
        await assert.rejects(fs.stat(path.join(moveRoot, 'Notes')), { code: 'ENOENT' });
    });

    await t.test('images folders stay out of the sidebar and search by default while embedded images load', async st => {
        const ignoredRoot = path.join(workspace, 'Ignore test');
        await fs.mkdir(path.join(ignoredRoot, 'Guide', 'Images'), { recursive: true });
        await fs.mkdir(path.join(ignoredRoot, 'Empty folder'));
        await fs.writeFile(path.join(ignoredRoot, 'Guide', 'Images', 'Ignored note.md'), '# Should not be indexed');
        await fs.writeFile(path.join(ignoredRoot, 'Guide', 'Images', 'diagram.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"/>');
        await fs.writeFile(path.join(ignoredRoot, 'Guide', 'Readme.md'), '# Visible document\n\n![Reference diagram](Images/diagram.svg)');
        const url = await serve(st, ignoredRoot, { config: await loadWorkspaceConfig(ignoredRoot) });
        const page = await newPage(st, { viewport: { width: 1200, height: 800 } });
        await openLibrary(page, `${url}/#file/Guide/Readme.md`);
        const tree = page.locator('#file-tree');
        await tree.getByRole('link', { name: 'Readme.md', exact: true }).waitFor();
        assert.equal(await tree.getByRole('button', { name: 'Empty folder', exact: true }).count(), 1);
        assert.equal(await tree.locator('[data-path="Guide/Images"]').count(), 0);
        await tree.getByRole('button', { name: 'Actions for Readme.md', exact: true }).click();
        await page.getByRole('menuitem', { name: 'Copy absolute path', exact: true }).waitFor();
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => document.querySelector('#markdown-content img[alt="Reference diagram"]')?.naturalWidth === 20);
        await page.getByRole('searchbox', { name: 'Search documents' }).fill('Ignored note');
        assert.equal(await tree.getByRole('link', { name: 'Ignored note.md' }).count(), 0);
    });

    await t.test('desktop creates and edits a blank document, renames nested items, and retains open tabs', async st => {
        const page = await newPage(st, { locale: 'zh-CN', viewport: { width: 1200, height: 800 } });
        await openLibrary(page, `${enabledUrl}/#file/start.md`);
        await page.getByRole('heading', { name: 'Starting document' }).waitFor();
        const modal = page.getByRole('dialog', { name: /New |Rename / });
        const name = modal.getByRole('textbox', { name: 'Name' });
        const setName = async value => {
            await name.fill(value);
            await name.press('Enter');
        };
        await page.getByRole('button', { name: 'New folder', exact: true }).click();
        assert.equal(await name.evaluate(input => document.activeElement === input), true);
        await page.keyboard.press('Escape');
        await modal.waitFor({ state: 'hidden' });
        assert.equal(await page.getByRole('button', { name: 'New folder', exact: true }).evaluate(button => document.activeElement === button), true);
        await page.getByRole('group', { name: 'Create in document library' }).getByRole('button', { name: 'New Markdown file' }).click();
        await setName('start');
        await modal.getByRole('alert').getByText(/already exists/).waitFor();
        await modal.getByRole('button', { name: 'Cancel' }).click();
        await page.getByRole('button', { name: 'New folder', exact: true }).click();
        await setName('数学笔记');
        await modal.waitFor({ state: 'hidden' });
        await fs.writeFile(path.join(root, '数学笔记', '索引.md'), '# Notes index');
        await page.reload();
        await page.getByRole('button', { name: '数学笔记', exact: true }).click();
        await page.getByRole('link', { name: '索引.md', exact: true }).click();
        await page.getByRole('heading', { name: 'Notes index' }).waitFor();
        await page.getByRole('button', { name: 'New Markdown file', exact: true }).click();
        assert.equal(await modal.locator('#library-dialog-location').textContent(), `${libraryName} / 数学笔记`);
        await setName('逻辑 & 真值表');
        const docName = '逻辑 & 真值表.md';
        const docPath = path.join(root, '数学笔记', docName);
        await page.getByRole('link', { name: docName, exact: true }).waitFor();
        await page.waitForURL(url => decodeURIComponent(url.hash) === `#file/数学笔记/${docName}`);
        const preview = page.locator('#markdown-content');
        await preview.getByRole('heading', { name: 'Start writing this document', exact: true }).waitFor();
        assert.ok(!(await preview.innerText()).includes(docName));
        assert.equal(await fs.readFile(docPath, 'utf8'), '');
        const readOnly = await newPage(st, { viewport: { width: 1200, height: 800 } });
        await readOnly.goto(`${readOnlyUrl}/#file/${encodeURIComponent('数学笔记')}/${encodeURIComponent(docName)}`);
        await readOnly.getByRole('heading', { name: 'This document is empty', exact: true }).waitFor();
        assert.equal(await readOnly.getByRole('button', { name: 'Edit document', exact: true }).count(), 0);
        assert.equal(await readOnly.getByRole('button', { name: 'Enter editing', exact: true }).count(), 0);
        await readOnly.close();
        await page.getByRole('button', { name: 'Close document 索引.md', exact: true }).click();
        await preview.getByRole('button', { name: 'Edit document', exact: true }).press('Enter');
        await page.getByRole('textbox', { name: 'Markdown editor', exact: true }).waitFor();
        await page.getByRole('button', { name: 'Exit editing', exact: true }).click();
        await preview.getByRole('heading', { name: 'Start writing this document', exact: true }).waitFor();
        assert.deepEqual(calls, []);

        const startRow = page.locator('.tree-item[data-path="start.md"]');
        const startActions = startRow.getByRole('button', { name: 'Actions for start.md' });
        assert.equal(await startRow.locator('.tree-controls > button').count(), 1);
        await page.getByRole('button', { name: nestedDir, exact: true }).click();
        await page.getByRole('link', { name: nestedFile, exact: true }).waitFor();
        await page.getByRole('button', { name: `Actions for ${nestedFile}`, exact: true }).click();
        assert.equal(await page.getByRole('menuitem', { name: 'Open in external editor' }).count(), 0);
        await page.keyboard.press('Escape');
        await startActions.press('Enter');
        await page.getByRole('menuitem', { name: 'Copy absolute path', exact: true }).waitFor();
        await page.keyboard.press('Escape');
        assert.equal(decodeURIComponent(new URL(page.url()).hash), `#file/数学笔记/${docName}`);
        assert.equal(await page.locator('.tab[role="tab"][aria-selected="true"]').getAttribute('data-path'), `数学笔记/${docName}`);

        await fs.writeFile(docPath, '# Edited outside\n\n$\\forall x \\, (P(x) \\implies Q(x))$');
        await page.getByRole('heading', { name: 'Edited outside' }).waitFor();
        assert.equal(await preview.locator('.blank-document').count(), 0);
        await page.locator('#markdown-content .katex').waitFor();
        await page.getByRole('button', { name: `Actions for ${docName}` }).click();
        await page.getByRole('menuitem', { name: 'Rename file', exact: true }).click();
        await page.getByRole('dialog', { name: 'Rename file', exact: true }).waitFor();
        await setName('谓词逻辑');
        await page.waitForURL(url => decodeURIComponent(url.hash) === '#file/数学笔记/谓词逻辑.md');
        await page.getByRole('heading', { name: 'Edited outside' }).waitFor();
        await page.getByRole('button', { name: 'Actions for 数学笔记' }).click();
        await page.getByRole('menuitem', { name: 'Rename folder' }).click();
        await setName('数理逻辑');
        await page.waitForURL(url => decodeURIComponent(url.hash) === '#file/数理逻辑/谓词逻辑.md');
        await page.getByRole('link', { name: '谓词逻辑.md' }).waitFor();
        assert.equal(await page.getByRole('tab').count(), 2);
        await page.getByRole('heading', { name: 'Edited outside' }).waitFor();
        await page.reload();
        await page.getByRole('heading', { name: 'Edited outside' }).waitFor();
        assert.equal(await page.getByRole('tab', { name: /谓词逻辑.md/ }).getAttribute('aria-selected'), 'true');
        assert.ok((await fs.readFile(path.join(root, '数理逻辑', '谓词逻辑.md'), 'utf8')).includes('Edited outside'));
    });

    await t.test('mobile drawer exposes touch actions and fits the anchored menu on short screens', async st => {
        // Make both drawers scrollable without relying on documents created by other subtests.
        await Promise.all(Array.from({ length: 16 }, (_, i) => fs.writeFile(path.join(root, `Touch fixture ${i}.md`), '# Touch fixture')));
        const page = await newPage(st, { viewport: { width: 360, height: 730 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
        await openLibrary(page, `${enabledUrl}/#file/start.md`);
        await page.getByRole('button', { name: 'Open document menu' }).tap();
        await checkSidebarActions(page, libraryName, true);
        const actions = page.getByRole('button', { name: 'Actions for start.md', exact: true });
        const nameBox = await page.locator('[data-path="start.md"] .item-text').boundingBox();
        const actionsBox = await actions.boundingBox();
        assert.ok(actionsBox.width >= 44 && actionsBox.height >= 44);
        assert.ok(nameBox.width > 0 && nameBox.x + nameBox.width <= actionsBox.x, 'the file name does not overlap its menu button');
        assert.equal(await page.locator('[data-path="start.md"] .tree-controls > button').count(), 1);
        await actions.tap();
        const copyPath = page.getByRole('menuitem', { name: 'Copy absolute path', exact: true });
        await copyPath.waitFor();
        assert.ok((await copyPath.boundingBox()).height >= 44);
        await actions.tap();
        await copyPath.waitFor({ state: 'hidden' });
        assert.equal(await page.locator('#file-sidebar-toggle').getAttribute('aria-expanded'), 'true');
        await page.getByRole('button', { name: 'New folder', exact: true }).tap();
        const modal = page.getByRole('dialog', { name: 'New folder' });
        const box = await modal.boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= 360 && box.y >= 0 && box.y + box.height <= 730);
        await modal.getByRole('textbox').fill('Mobile folder');
        await modal.getByRole('button', { name: 'Create' }).tap();
        const trigger = page.getByRole('button', { name: 'Actions for Mobile folder' });
        const triggerBox = await trigger.boundingBox();
        assert.ok(triggerBox.width >= 44 && triggerBox.height >= 44);
        await trigger.tap();
        const menu = page.getByRole('menu', { name: 'Actions for Mobile folder' });
        await menu.waitFor();
        if (process.env.MD_VIEW_UI_SCREENSHOT) await page.screenshot({ path: process.env.MD_VIEW_UI_SCREENSHOT });
        await trigger.tap();
        await menu.waitFor({ state: 'hidden' });

        const mobileFolder = page.getByRole('button', { name: 'Mobile folder', exact: true });
        await mobileFolder.tap();
        assert.equal(await mobileFolder.getAttribute('aria-current'), 'location');
        const reading = page.getByRole('link', { name: 'start.md', exact: true });
        assert.equal(await reading.evaluate(el => getComputedStyle(el).boxShadow), 'none');
        assert.equal(await page.locator('#creation-destination strong').textContent(), 'Mobile folder');
        const newFile = page.getByRole('button', { name: 'New Markdown file', exact: true });
        await newFile.tap();
        const newFileDialog = page.getByRole('dialog', { name: 'New Markdown file' });
        await newFileDialog.waitFor();
        assert.equal(await newFileDialog.locator('#library-dialog-location').textContent(), `${libraryName} / Mobile folder`);
        await newFileDialog.getByRole('button', { name: 'Change location' }).tap();
        const mobileTree = newFileDialog.getByRole('tree', { name: 'Destination folder' });
        await mobileTree.waitFor();
        const pickerBox = await mobileTree.boundingBox();
        assert.ok(pickerBox.x >= 0 && pickerBox.x + pickerBox.width <= 360);
        await mobileTree.getByText('Document library root', { exact: true }).tap();
        assert.equal(await newFileDialog.locator('#library-dialog-location').textContent(), 'Document library root');
        await newFileDialog.getByRole('button', { name: 'Cancel' }).tap();
        await newFileDialog.waitFor({ state: 'hidden' });
        await page.locator('#sidebar-backdrop').tap({ position: { x: 350, y: 150 } });
        await page.getByRole('button', { name: 'Open document menu' }).tap();
        assert.equal(await mobileFolder.getAttribute('aria-current'), 'location', 'closing the sidebar preserves the target');
        await mobileFolder.press('Escape');
        assert.equal(await mobileFolder.getAttribute('aria-current'), null);
        assert.notEqual(await reading.evaluate(el => getComputedStyle(el).boxShadow), 'none');
        await newFile.tap();
        await newFileDialog.waitFor();
        assert.equal(await newFileDialog.locator('#library-dialog-location').textContent(), 'Document library root');
        await newFileDialog.getByRole('button', { name: 'Cancel' }).tap();
        await newFileDialog.waitFor({ state: 'hidden' });

        const shortPage = await newPage(st, { viewport: { width: 320, height: 230 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
        await openLibrary(shortPage, enabledUrl);
        await shortPage.getByRole('button', { name: 'Open document menu' }).tap();
        await checkSidebarActions(shortPage, libraryName, true);
        const shortTrigger = shortPage.getByRole('button', { name: 'Actions for Mobile folder' });
        const shortMenu = shortPage.getByRole('menu', { name: 'Actions for Mobile folder' });
        await shortTrigger.evaluate(el => {
            const tree = el.closest('.file-tree');
            tree.scrollTop += Math.ceil(el.getBoundingClientRect().bottom - tree.getBoundingClientRect().bottom) + 1;
        });
        await shortTrigger.tap();
        await shortMenu.waitFor();
        // Sample the anchor and menu together once Chromium lays out the fixed menu at its assigned position.
        const geometry = await shortPage.waitForFunction(() => {
            const menu = document.getElementById('library-menu');
            const anchor = document.querySelector('.tree-actions[aria-expanded="true"]');
            if (!menu?.style.top || !anchor) return null;
            const shortBox = menu.getBoundingClientRect().toJSON();
            if (Math.abs(shortBox.top - parseFloat(menu.style.top)) > 1 ||
                Math.abs(shortBox.left - parseFloat(menu.style.left)) > 1) return null;
            return { shortBox, shortAnchor: anchor.getBoundingClientRect().toJSON() };
        });
        const { shortBox, shortAnchor } = await geometry.jsonValue();
        assert.ok(shortBox.left >= 0 && shortBox.right <= 320 && shortBox.top >= 0 && shortBox.bottom <= 230, JSON.stringify(shortBox));
        assert.ok(Math.abs(shortBox.bottom - shortAnchor.top) <= 8, `opens above when space is tight: ${JSON.stringify({ shortBox, shortAnchor })}`);
        assert.ok(await shortMenu.evaluate(el => el.scrollWidth <= el.clientWidth), 'menu fits without clipping its width');
        assert.deepEqual(await shortMenu.getByRole('menuitem').allTextContents(), ['New Markdown file here', 'New folder here', 'Rename folder', 'Move to…', 'Share folder', 'Move to Recycle bin']);
        await shortMenu.getByRole('menuitem', { name: 'Rename folder' }).tap();
        const rename = shortPage.getByRole('dialog', { name: 'Rename folder' });
        await rename.getByRole('textbox').waitFor();
        await rename.getByRole('button', { name: 'Cancel' }).tap();
        await shortMenu.waitFor({ state: 'hidden' });

        await trigger.tap();
        await menu.waitFor();
        const scrollChanged = await page.locator('#file-tree').evaluate(el => {
            const before = el.scrollTop;
            el.scrollTop = before === 0 ? el.scrollHeight : 0;
            return el.scrollTop !== before;
        });
        assert.ok(scrollChanged, 'the fixture has enough rows to exercise menu dismissal on scroll');
        await menu.waitFor({ state: 'hidden' });

        await page.getByRole('link', { name: 'Touch fixture 0.md', exact: true }).tap();
        const edit = page.getByRole('button', { name: 'Enter editing', exact: true });
        await edit.waitFor();
        const editBox = await edit.boundingBox();
        assert.ok(editBox.width >= 44 && editBox.height >= 44 && editBox.y < 100);
        await edit.tap();
        const back = page.getByRole('button', { name: 'Exit editing', exact: true });
        await back.waitFor();
        const exit = await back.boundingBox();
        const toolbar = await page.locator('.content-toolbar').boundingBox();
        assert.equal(exit.x + exit.width, toolbar.x + toolbar.width);
        assert.ok(exit.y < editBox.y);
        assert.ok(exit.width >= 44 && exit.height >= 44);
        const editor = page.getByRole('textbox', { name: 'Markdown editor', exact: true });
        await editor.press('End');
        await page.keyboard.insertText(' saved by touch');
        await back.tap();
        await page.getByRole('button', { name: 'Save and leave', exact: true }).tap();
        await page.getByRole('heading', { name: 'Touch fixture saved by touch', exact: true }).waitFor();
        assert.equal(await fs.readFile(path.join(root, 'Touch fixture 0.md'), 'utf8'), '# Touch fixture saved by touch');
    });

    await t.test('moving to the Recycle bin needs no confirmation, but permanent deletion does', async st => {
        const root = path.join(workspace, 'Delete test');
        const folder = 'Contains attachment';
        const doc = '删除测试.md';
        await fs.mkdir(path.join(root, folder), { recursive: true });
        await fs.writeFile(path.join(root, folder, 'keep.txt'), 'Keep this attachment');
        await fs.writeFile(path.join(root, folder, 'child.md'), '# Nested document');
        await fs.writeFile(path.join(root, 'keep.md'), '# Keep document');
        await fs.writeFile(path.join(root, doc), '# Delete document');
        const url = await serve(st, root);
        const page = await newPage(st, { viewport: { width: 1040, height: 720 }, reducedMotion: 'reduce' });
        let nativeDialogs = 0;
        page.on('dialog', async dialog => { nativeDialogs++; await dialog.dismiss(); });
        await openLibrary(page, `${url}/#file/keep.md`);
        await page.getByRole('link', { name: doc }).click();
        await page.getByRole('heading', { name: 'Delete document' }).waitFor();
        const trigger = page.getByRole('button', { name: `Actions for ${doc}` });
        await trigger.press('Enter');
        const fileActions = page.getByRole('menu', { name: `Actions for ${doc}` });
        assert.deepEqual(await fileActions.getByRole('menuitem').allTextContents(),
            ['Open in Codex', 'Copy absolute path', 'Share document', 'Rename file', 'Move to…', 'Move to Recycle bin']);
        assert.equal(await fileActions.getByRole('menuitem', { name: 'Open in Codex', exact: true })
            .evaluate(el => el === document.activeElement), true);
        assert.equal(await fs.readFile(path.join(root, doc), 'utf8'), '# Delete document');
        await page.keyboard.press('End');
        await page.keyboard.press('Enter');
        await page.getByRole('status').getByText('Moved to Recycle bin.', { exact: true }).waitFor();
        assert.equal(await page.getByRole('dialog').count(), 0);
        assert.equal(await page.getByRole('tab', { name: doc }).count(), 0);
        assert.equal(await page.getByRole('link', { name: doc }).count(), 0);
        await page.getByRole('heading', { name: 'Keep document' }).waitFor();
        assert.equal(await page.evaluate(() => window.location.hash), '#file/keep.md');
        await assert.rejects(fs.stat(path.join(root, doc)), { code: 'ENOENT' });

        await page.getByRole('button', { name: folder, exact: true }).click();
        await page.getByRole('link', { name: 'child.md' }).click();
        await page.getByRole('heading', { name: 'Nested document' }).waitFor();
        await page.getByRole('button', { name: `Actions for ${folder}` }).click();
        const folderActions = page.getByRole('menu', { name: `Actions for ${folder}` });
        await folderActions.getByRole('menuitem', { name: 'Move to Recycle bin' }).click();
        await page.getByRole('button', { name: folder, exact: true }).waitFor({ state: 'hidden' });
        assert.equal(await page.getByRole('tab', { name: /child.md/ }).count(), 0);
        assert.equal(await page.getByRole('dialog').count(), 0);
        await assert.rejects(fs.stat(path.join(root, folder)), { code: 'ENOENT' });
        const trashPath = path.join(root, '.md', 'trash');
        const entries = await Promise.all((await fs.readdir(trashPath)).map(async id => {
            return JSON.parse(await fs.readFile(path.join(trashPath, id, 'metadata.json'), 'utf8'));
        }));
        const folderEntry = entries.find(entry => entry.path === folder);
        assert.equal(await fs.readFile(path.join(trashPath, folderEntry.id, 'item', 'keep.txt'), 'utf8'), 'Keep this attachment');

        await page.reload();
        await page.getByRole('heading', { name: 'Keep document' }).waitFor();
        const settings = page.getByRole('button', { name: 'Settings', exact: true });
        const openBin = page.getByRole('button', { name: 'Recycle bin', exact: true });
        await settings.waitFor();
        assert.equal(await settings.getAttribute('aria-expanded'), 'false');
        assert.equal(await openBin.count(), 0);
        await settings.click();
        await openBin.waitFor();
        const settingsBox = await settings.boundingBox();
        const openBinBox = await openBin.boundingBox();
        assert.ok(openBinBox.y + openBinBox.height < settingsBox.y, 'settings opens upward');
        await page.getByRole('heading', { name: 'Keep document' }).click();
        await openBin.waitFor({ state: 'hidden' });
        await settings.press('Enter');
        await page.keyboard.press('Tab');
        assert.ok(await openBin.evaluate(button => button === document.activeElement));
        await page.keyboard.press('Escape');
        await openBin.waitFor({ state: 'hidden' });
        assert.ok(await settings.evaluate(button => button === document.activeElement));
        await settings.press('Enter');
        await page.keyboard.press('Tab');
        await page.keyboard.press('Enter');
        const bin = page.getByRole('dialog', { name: 'Recycle bin' });
        await bin.getByRole('button', { name: `Restore: ${doc}`, exact: true }).click();
        await bin.getByRole('button', { name: `Restore: ${doc}`, exact: true }).waitFor({ state: 'hidden' });
        assert.equal(await fs.readFile(path.join(root, doc), 'utf8'), '# Delete document');
        await bin.getByRole('button', { name: 'Close', exact: true }).click();
        await bin.waitFor({ state: 'hidden' });
        assert.ok(await settings.evaluate(button => button === document.activeElement));
        await page.getByRole('link', { name: doc }).click();
        await page.getByRole('heading', { name: 'Delete document' }).waitFor();

        const mobile = await newPage(st, { viewport: { width: 320, height: 454 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
        await openLibrary(mobile, url);
        await mobile.getByRole('button', { name: 'Open document menu' }).tap();
        const mobileSettings = mobile.getByRole('button', { name: 'Settings', exact: true });
        await mobileSettings.tap();
        await mobile.keyboard.press('Escape');
        assert.equal(await mobileSettings.getAttribute('aria-expanded'), 'false');
        assert.equal(await mobile.locator('#file-sidebar-toggle').getAttribute('aria-expanded'), 'true');
        await mobileSettings.tap();
        await mobile.getByRole('button', { name: 'Recycle bin' }).tap();
        const mobileBin = mobile.getByRole('dialog', { name: 'Recycle bin' });
        const destroy = mobileBin.getByRole('button', { name: `Delete permanently: ${folder}`, exact: true });
        await destroy.waitFor();
        const box = await mobileBin.boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= 320 && box.y >= 0 && box.y + box.height <= 454);
        if (process.env.MD_VIEW_UI_TRASH_SCREENSHOT) await mobile.screenshot({ path: process.env.MD_VIEW_UI_TRASH_SCREENSHOT });
        const destroyRequests = [];
        mobile.on('request', request => {
            if (request.url() === `${url}/api/manage/destroy`) destroyRequests.push(request.postDataJSON());
        });
        await destroy.tap();
        const confirmation = mobile.getByRole('dialog', { name: 'Confirm permanent deletion' });
        await confirmation.getByText(folder, { exact: true }).waitFor();
        await confirmation.getByText('This folder and its contents cannot be recovered after deletion.', { exact: true }).waitFor();
        const confirmationBox = await confirmation.boundingBox();
        assert.ok(confirmationBox.x >= 0 && confirmationBox.x + confirmationBox.width <= 320 && confirmationBox.y >= 0 && confirmationBox.y + confirmationBox.height <= 454);
        const cancel = confirmation.getByRole('button', { name: 'Cancel', exact: true });
        assert.equal(await cancel.evaluate(el => el === document.activeElement), true, 'cancellation gets initial focus');
        assert.deepEqual(destroyRequests, [], 'opening the confirmation does not send a delete request');
        await mobile.keyboard.press('Enter');
        await confirmation.waitFor({ state: 'hidden' });
        await mobile.waitForFunction(() => document.activeElement?.classList.contains('trash-destroy'));
        await destroy.tap();
        await confirmation.waitFor();
        await mobile.keyboard.press('Escape');
        await confirmation.waitFor({ state: 'hidden' });
        await destroy.waitFor();
        assert.deepEqual(destroyRequests, [], 'canceling does not send a delete request');
        assert.equal(await fs.readFile(path.join(trashPath, folderEntry.id, 'item', 'keep.txt'), 'utf8'), 'Keep this attachment');

        await destroy.tap();
        await confirmation.getByRole('button', { name: 'Delete permanently', exact: true }).tap();
        await confirmation.waitFor({ state: 'hidden' });
        await mobileBin.getByRole('status').filter({ hasText: 'The Recycle bin is empty.' }).waitFor();
        assert.deepEqual(destroyRequests, [{ id: folderEntry.id }]);
        assert.deepEqual(await fs.readdir(trashPath), []);
        assert.equal(nativeDialogs, 0);
    });

    await t.test('Recycle bin keeps its header visible and clears only the confirmed items', async st => {
        const root = path.join(workspace, 'Empty recycle bin test');
        const files = Array.from({ length: 9 }, (_, index) => `Note ${index + 1}.md`);
        const folder = 'Attachments';
        await fs.mkdir(path.join(root, folder), { recursive: true });
        await fs.writeFile(path.join(root, folder, 'keep.txt'), 'Sample attachment');
        await fs.mkdir(path.join(root, 'images'));
        await fs.writeFile(path.join(root, 'images', 'report.png'), 'Image bytes');
        await fs.writeFile(path.join(root, folder, 'report.pdf'), 'Attachment bytes');
        for (const file of [...files, 'Later.md', 'Keep.md']) {
            await fs.writeFile(path.join(root, file), file === files[0]
                ? '# Test document\n\n![Report](images/report.png)\n\n[Report](Attachments/report.pdf)'
                : '# Test document');
        }
        const url = await serve(st, root);
        const page = await newPage(st, { viewport: { width: 320, height: 454 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
        await openLibrary(page, url);
        const moveToTrash = async (file, type = 'file') => {
            const response = await page.request.post(`${url}/api/manage/delete`, { data: { path: file, type }, headers: { Origin: url } });
            assert.equal(response.status(), 200);
            return (await response.json()).id;
        };
        const ids = [];
        for (const file of files) ids.push(await moveToTrash(file));
        await assert.rejects(fs.stat(path.join(root, 'images', 'report.png')), { code: 'ENOENT' });
        assert.equal(await fs.readFile(path.join(root, folder, 'report.pdf'), 'utf8'), 'Attachment bytes');
        ids.push(await moveToTrash(folder, 'directory'));
        await page.getByRole('button', { name: 'Open document menu' }).tap();
        await page.getByRole('button', { name: 'Settings', exact: true }).tap();
        await page.getByRole('button', { name: 'Recycle bin', exact: true }).tap();
        const bin = page.getByRole('dialog', { name: 'Recycle bin', exact: true });
        const clear = bin.getByRole('button', { name: 'Empty Recycle bin', exact: true });
        const title = bin.getByRole('heading', { name: 'Recycle bin', exact: true });
        const headerOffset = () => title.evaluate(el => el.getBoundingClientRect().top - el.closest('dialog').getBoundingClientRect().top);
        const body = bin.locator('.trash-scroll');
        await body.locator('.trash-item').last().waitFor();
        const before = await headerOffset();
        await body.evaluate(el => { el.scrollTop = el.scrollHeight; });
        assert.ok(await body.evaluate(el => el.scrollTop > 0));
        assert.equal(await headerOffset(), before);
        assert.ok(await clear.evaluate(el => {
            const { x, y, width, height } = el.getBoundingClientRect();
            return width >= 44 && height >= 44 && el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        }));

        const requested = [];
        let failOnce = true;
        await page.route('**/api/manage/destroy', route => {
            const { id } = route.request().postDataJSON();
            requested.push(id);
            if (id === ids[0] && failOnce) {
                failOnce = false;
                return route.fulfill({ status: 503, json: { error: 'Could not delete this item' } });
            }
            return route.continue();
        });
        const confirmation = page.getByRole('dialog', { name: 'Empty the Recycle bin?' });
        await clear.tap();
        await confirmation.getByText(/all listed items \(10\)/).waitFor();
        const cancel = confirmation.getByRole('button', { name: 'Cancel' });
        assert.equal(await cancel.evaluate(el => el === document.activeElement), true);
        await page.keyboard.press('Escape');
        await confirmation.waitFor({ state: 'hidden' });
        assert.deepEqual(requested, []);
        await page.waitForFunction(() => document.activeElement?.classList.contains('trash-clear'));

        await clear.tap();
        const laterId = await moveToTrash('Later.md');
        const confirm = confirmation.getByRole('button', { name: 'Empty Recycle bin', exact: true });
        await confirm.tap();
        await confirmation.waitFor({ state: 'hidden' });
        await bin.getByRole('alert').getByText('Permanent deletion failed for 1 of the items. You can retry.').waitFor();
        assert.deepEqual(new Set(requested), new Set(ids));
        assert.deepEqual((await fs.readdir(path.join(root, '.md', 'trash'))).sort(), [ids[0], laterId].sort());
        assert.equal(await bin.locator('.trash-item').count(), 2);
        const staged = path.join(root, '.md', 'trash', ids[0], 'resources');
        const assets = await fs.readdir(staged);
        assert.equal(assets.length, 1);
        await fs.unlink(path.join(staged, assets[0]));
        await clear.tap();
        await confirm.tap();
        await bin.getByRole('status').getByText('The Recycle bin was emptied.', { exact: true }).waitFor();
        assert.equal(await clear.isDisabled(), true);
        assert.deepEqual(await fs.readdir(path.join(root, '.md', 'trash')), []);
        assert.equal(await fs.readFile(path.join(root, 'Keep.md'), 'utf8'), '# Test document');
    });

    await t.test('sidebar and tab actions offer online editing through the document button', async st => {
        const config = { ...await loadWorkspaceConfig(root), language: 'zh-CN', editor: { app: 'vscode' } };
        const url = await serve(st, root, { config });
        const page = await newPage(st, { viewport: { width: 1120, height: 720 } });
        await page.route('**/api/manage/edit', route => route.fulfill({ json: { ok: true } }));
        const requests = [];
        page.on('request', request => {
            if (request.url().endsWith('/api/manage/edit')) requests.push(request.postDataJSON());
        });
        await openLibrary(page, url);
        const file = page.getByRole('link', { name: 'start.md', exact: true });
        await page.locator('#new-root-file').waitFor();
        assert.equal(await file.getAttribute('title'), 'start.md');
        await file.dblclick();
        await page.getByRole('heading', { name: 'Starting document' }).waitFor();
        assert.deepEqual(requests, []);
        const edit = page.getByRole('button', { name: '进入编辑', exact: true });
        await edit.click();
        await page.getByRole('textbox', { name: 'Markdown 编辑器', exact: true }).waitFor();
        await page.getByRole('button', { name: '退出编辑', exact: true }).click();
        await edit.waitFor();
        assert.equal(await page.evaluate(() => window.location.hash), '#file/start.md');
        await page.getByRole('button', { name: '操作：start.md', exact: true }).click();
        await page.getByRole('menuitem', { name: '复制绝对路径' }).waitFor();
        assert.equal(await page.getByRole('menuitem', { name: /编辑器|VS Code|Typora/ }).count(), 0);
        await page.keyboard.press('Escape');

        await page.getByRole('button', { name: nestedDir, exact: true }).click();
        await page.getByRole('link', { name: nestedFile, exact: true }).click();
        const currentTab = page.getByRole('tab', { name: nestedFile });
        await currentTab.waitFor();
        const startTab = page.getByRole('tab', { name: 'start.md' });
        await startTab.press('Shift+F10');
        await page.getByRole('menuitem', { name: '复制绝对路径' }).waitFor();
        assert.equal(await page.getByRole('menuitem', { name: /编辑器|VS Code|Typora/ }).count(), 0);
        await page.keyboard.press('Escape');
        assert.equal(await currentTab.getAttribute('aria-selected'), 'true');

        await page.setViewportSize({ width: 680, height: 720 });
        await page.getByRole('button', { name: '打开文档菜单' }).click();
        await file.click();
        assert.equal(await page.locator('#file-sidebar-toggle').getAttribute('aria-expanded'), 'false');
        assert.equal(await startTab.getAttribute('aria-selected'), 'true');
        assert.deepEqual(requests, []);
    });

    await t.test('Chinese desktop UI localizes document actions and errors without changing Markdown', async st => {
        const zhRoot = path.join(workspace, 'Research notes');
        await fs.mkdir(zhRoot);
        const folderName = '项目笔记';
        await fs.mkdir(path.join(zhRoot, folderName));
        const file = 'Research & notes.md';
        const markdown = '# Original heading\n\n$\\forall x\\; P(x)$';
        await fs.writeFile(path.join(zhRoot, file), markdown);
        await loadWorkspaceConfig(zhRoot);
        await fs.writeFile(path.join(zhRoot, '.md', 'config.json'), JSON.stringify({
            language: 'zh-CN', editor: { app: 'custom' }
        }));
        const url = await serve(st, zhRoot, { config: await loadWorkspaceConfig(zhRoot) });
        const page = await newPage(st, { locale: 'en-US', viewport: { width: 1120, height: 720 }, reducedMotion: 'reduce' });
        await openLibrary(page, url);
        assert.equal(await page.title(), 'Markdown 阅读器');
        assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN');
        const sidebar = page.getByRole('complementary', { name: '文档目录' });
        await sidebar.getByRole('heading', { name: 'Research notes', exact: true }).waitFor();
        assert.equal(await sidebar.getByRole('searchbox', { name: '搜索文档' }).getAttribute('placeholder'), '搜索文件…');
        await page.getByRole('heading', { name: '选择文件阅读' }).waitFor();
        await sidebar.getByRole('link', { name: file, exact: true }).click();
        await page.getByRole('heading', { name: 'Original heading' }).waitFor();
        await page.locator('#markdown-content .katex').waitFor();
        assert.equal(await page.getByRole('button', { name: `关闭文档：${file}`, exact: true }).count(), 1);
        await sidebar.getByRole('button', { name: `操作：${file}`, exact: true }).click();
        if (process.env.MD_VIEW_UI_ROW_EDIT_SCREENSHOT) await page.screenshot({ path: process.env.MD_VIEW_UI_ROW_EDIT_SCREENSHOT });
        await page.getByRole('menuitem', { name: '复制绝对路径', exact: true }).waitFor();
        await page.keyboard.press('Escape');
        const newFile = sidebar.getByRole('button', { name: '新建 Markdown', exact: true });
        assert.equal(await newFile.getAttribute('title'), '新建 Markdown');
        await newFile.click();
        const form = page.getByRole('dialog', { name: '新建 Markdown', exact: true });
        const name = form.getByRole('textbox', { name: '名称' });
        await form.getByText('文档库根目录').waitFor();
        assert.equal(await name.getAttribute('placeholder'), '示例');
        assert.equal(await form.locator('.library-file-extension').textContent(), '.md');
        const create = form.getByRole('button', { name: '创建' });
        await create.click();
        await form.getByRole('alert').getByText('请输入名称。', { exact: true }).waitFor();
        await name.fill(file);
        assert.equal(await form.locator('.library-file-extension').isVisible(), false);
        await create.click();
        await form.getByRole('alert').getByText('已存在同名项目。', { exact: true }).waitFor();
        if (process.env.MD_VIEW_UI_ZH_SCREENSHOTS) {
            await page.screenshot({ path: path.join(process.env.MD_VIEW_UI_ZH_SCREENSHOTS, 'zh-edit-dialog.png') });
        }
        await form.getByRole('button', { name: '取消' }).click();
        const folderActions = `操作：${folderName}`;
        await sidebar.getByRole('button', { name: folderActions, exact: true }).click();
        const folderMenu = page.getByRole('menu', { name: folderActions, exact: true });
        await folderMenu.waitFor();
        assert.deepEqual(await folderMenu.getByRole('menuitem').allTextContents(), ['在此新建 Markdown', '在此新建文件夹', '重命名文件夹', '移动到…', '分享文件夹', '移入回收站']);
        if (process.env.MD_VIEW_UI_ZH_SCREENSHOTS) {
            await folderMenu.screenshot({ path: path.join(process.env.MD_VIEW_UI_ZH_SCREENSHOTS, 'zh-folder-menu.png') });
        }
        await sidebar.getByRole('button', { name: folderActions, exact: true }).click();
        await folderMenu.waitFor({ state: 'hidden' });

        const trigger = sidebar.getByRole('button', { name: `操作：${file}`, exact: true });
        await trigger.click();
        const menu = page.getByRole('menu', { name: `操作：${file}`, exact: true });
        await menu.getByRole('menuitem', { name: '重命名文件', exact: true }).click();
        const renameForm = page.getByRole('dialog', { name: '重命名文件', exact: true });
        assert.equal(await renameForm.getByRole('textbox', { name: '名称' }).inputValue(), file);
        await renameForm.getByRole('button', { name: '取消' }).click();
        await trigger.click();
        await menu.getByRole('menuitem', { name: '移入回收站' }).click();
        await page.locator('#library-status').getByText('已移入回收站。', { exact: true }).waitFor();
        assert.equal(await page.getByRole('dialog').count(), 0);

        const mobile = await newPage(st, { viewport: { width: 320, height: 454 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
        await mobile.route(`${url}/`, async route => {
            const response = await route.fetch();
            const body = (await response.text()).replace(/(<script id="viewer-messages" type="application\/json">)([^<]+)(<\/script>)/,
                (_, start, json, end) => {
                    const messages = JSON.parse(json);
                    assert.equal(messages.confirmDestroy, '确认永久删除');
                    assert.equal(messages.settings, '设置');
                    assert.equal(messages.destroyFileWarning, '永久删除后，文档和随它移入回收站的图片均无法恢复。');
                    delete messages.settings;
                    delete messages.confirmDestroy;
                    delete messages.destroyFileWarning;
                    delete messages.destroyFolderWarning;
                    return start + JSON.stringify(messages) + end;
                });
            await route.fulfill({ response, body });
        });
        await openLibrary(mobile, url);
        await mobile.getByRole('button', { name: '打开文档菜单' }).tap();
        await mobile.getByRole('button', { name: '设置', exact: true }).tap();
        await mobile.getByRole('button', { name: '回收站' }).tap();
        const bin = mobile.getByRole('dialog', { name: '回收站' });
        const restore = bin.getByRole('button', { name: `还原：${file}`, exact: true });
        await restore.waitFor();
        const destroy = bin.getByRole('button', { name: `永久删除：${file}`, exact: true });
        await destroy.waitFor();
        const box = await bin.boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= 320 && box.y >= 0 && box.y + box.height <= 454);
        if (process.env.MD_VIEW_UI_ZH_SCREENSHOTS) {
            await mobile.screenshot({ path: path.join(process.env.MD_VIEW_UI_ZH_SCREENSHOTS, 'zh-recycle-bin-mobile.png') });
        }
        await destroy.tap();
        const confirmation = mobile.getByRole('dialog', { name: '确认永久删除' });
        await confirmation.getByText(file, { exact: true }).waitFor();
        await confirmation.getByText('永久删除后，文档和随它移入回收站的图片均无法恢复。', { exact: true }).waitFor();
        if (process.env.MD_VIEW_UI_ZH_SCREENSHOTS) {
            await mobile.screenshot({ path: path.join(process.env.MD_VIEW_UI_ZH_SCREENSHOTS, 'zh-trash-confirmation-mobile.png') });
        }
        await confirmation.getByRole('button', { name: '取消', exact: true }).tap();
        await confirmation.waitFor({ state: 'hidden' });
        await restore.tap();
        await bin.getByRole('status').getByText(/已还原到原位置。/).waitFor();
        assert.equal(await fs.readFile(path.join(zhRoot, file), 'utf8'), markdown);
    });

    assert.deepEqual(errors, []);
});
