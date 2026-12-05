const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { chromium } = require('playwright');
const { createApp, isMarkdownFile } = require('../src/server');
const { createAssistant } = require('../src/assistant/service');
const { DEFAULT_CONFIG } = require('../src/workspace-config');

const pixels = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAwAAAAMCAIAAADZF8uwAAAAE0lEQVR4nGNQLDxHEDGMKhqMigBeccYBhIhcewAAAABJRU5ErkJggg==', 'base64');

const inlineMath = [String.raw`\sqrt{3}`, 'BC', String.raw`\triangle DBC`, 'x_i < y_i'];
const fraction = String.raw`\frac{BC}{DC}=\sqrt{3}.`;
const logic = String.raw`\forall x\,(P(x) \land Q(x)) \Rightarrow R(x)`;
const longMath = Array.from({ length: 35 }, (_, i) => `x_{${i}}`).join(' + ');
const longInline = `\\text{${'longinline'.repeat(12)}}`;
const markdownReply = [
    '### Reviewed first draft', '',
    '- **Scope:** `first.md`',
    '- [Reference](https://example.test/docs)', '',
    '> Keep the same structure.', '',
    String.raw`The length is $\sqrt{3}$ along $BC$ in $\triangle DBC$, with \(x_i < y_i\).`, '',
    `$$${fraction}$$`, '',
    String.raw`\[`, logic, String.raw`\]`, '',
    `$$${longMath}$$`, '',
    `Inline wide: $${longInline}$.`, '',
    'Literal `$x_i$`; prices are $5 and $10.', '',
    String.raw`$\includegraphics{https://example.test/untrusted-formula.png}$`, '',
    '| Area | Status |',
    '| --- | --- |',
    '| Body | Ready |', '',
    '```md',
    '# Keep this as code',
    '$also_code$',
    'x'.repeat(120),
    '```', '',
    'Inline <em data-ai-raw>raw HTML</em> remains text.', '',
    '<div data-ai-raw>Raw HTML block remains text.</div>', '',
    '[Unsafe URL](data:text/plain,example)', '',
    '![Reference image](https://example.test/image.png)'
].join('\n');

test('writing assistant in Chromium: conversation history, live progress, resizable panels and edits', { timeout: 50_000 }, async t => {
    const temp = await fs.realpath(os.tmpdir());
    const root = await fs.mkdtemp(path.join(temp, 'md-ai-browser-'));
    let server, app, assistant, browser;
    const analysis = Promise.withResolvers();
    const finishReply = Promise.withResolvers();
    const slowReply = Promise.withResolvers();
    t.after(async () => {
        analysis.resolve(); finishReply.resolve(); slowReply.resolve();
        await browser?.close();
        app?.locals.closeLivePreview();
        if (server?.listening) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
        await assistant?.close();
        const resolved = await fs.realpath(root);
        if (path.dirname(resolved) === temp && path.basename(resolved).startsWith('md-ai-browser-')) await fs.rm(resolved, { recursive: true, force: true });
    });
    await fs.writeFile(path.join(root, 'first.md'), '# First draft\n');
    await fs.writeFile(path.join(root, 'other.md'), '# Other draft\n');
    assistant = await createAssistant(root, { isMarkdown: isMarkdownFile, runner: async ({ document, images, prompt, onProgress, onSummary, signal }) => {
        if (document === 'other.md') {
            if (prompt === 'Background job') await slowReply.promise;
            return { reply: `Other: ${prompt}`, markdown: null, threadId: randomUUID() };
        }
        assert.equal(images.length, 2);
        await analysis.promise;
        signal.throwIfAborted();
        onProgress('reasoning');
        onSummary('test-summary', 'Checked <b>the first draft</b>.');
        await finishReply.promise;
        signal.throwIfAborted();
        onProgress('responding');
        onSummary('test-summary', 'Checked the draft and attachment placement.');
        return { reply: markdownReply, markdown: `# Published draft\n\n![Figure](images/${images[0].file})\n`, threadId: randomUUID() };
    } });
    const account = { username: 'ui-test', password: 'fixture password' };
    app = createApp(root, { config: { ...DEFAULT_CONFIG, ...account, language: 'en-US' }, signingKey: randomBytes(32), assistant });
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, ignoreDefaultArgs: ['--hide-scrollbars'] });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const launcher = page.getByRole('button', { name: 'Open writing assistant' });
    const panel = page.locator('#mda-panel');
    const maximize = panel.getByRole('button', { name: 'Maximize writing assistant' });
    const restore = panel.getByRole('button', { name: 'Restore writing assistant' });
    const close = panel.getByRole('button', { name: 'Close writing assistant' });
    const select = name => page.getByRole('link', { name, exact: true }).click();
    assert.equal((await page.request.post(`${base}/api/auth/login`, { headers: { Origin: base }, data: account })).status(), 204);
    await page.goto(base);
    await launcher.waitFor();
    const start = await launcher.boundingBox();
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
    await page.mouse.down();
    await page.mouse.move(start.x - 116, start.y - 110, { steps: 7 });
    await page.mouse.up();
    assert.ok((await launcher.boundingBox()).x < start.x - 60);
    assert.equal(await panel.count(), 0, 'dragging does not open the drawer');
    await launcher.click();
    await panel.waitFor();
    await panel.getByText('Open a Markdown file to start a conversation.').waitFor();
    await select('first.md');
    await page.getByRole('heading', { name: 'First draft', exact: true }).waitFor();
    await panel.getByText('first.md', { exact: true }).waitFor();
    const history = panel.getByRole('button', { name: 'Chat history', exact: true });
    const historyPage = panel.getByRole('region', { name: 'Chat history' });
    const backToChat = historyPage.getByRole('button', { name: 'Back to chat' });
    const row = title => historyPage.locator('.mda-history-list li').filter({ has: page.getByText(title, { exact: true }) });
    const choose = title => row(title).locator('.mda-history-item').click();
    const remove = title => row(title).getByRole('button', { name: 'Delete conversation: ' + title, exact: true });
    const rename = title => row(title).getByRole('button', { name: 'Rename conversation: ' + title, exact: true });
    const confirmation = panel.getByRole('alertdialog', { name: 'Permanently delete this conversation?' });
    await page.route('**/api/assistant/sessions?*', route => route.fulfill({ status: 503, json: { error: 'unavailable' } }), { times: 1 });
    await history.click();
    await historyPage.getByRole('alert').waitFor();
    await historyPage.getByRole('button', { name: 'Retry', exact: true }).click();
    await historyPage.getByText('No conversations yet', { exact: true }).waitFor();
    assert.equal(await backToChat.evaluate(el => el === document.activeElement), true);
    await page.keyboard.press('Escape');
    assert.equal(await history.evaluate(el => el === document.activeElement), true);
    const left = page.locator('#drag-resizer');
    const right = page.locator('#assistant-resizer');
    const content = page.locator('.content');
    const sidebar = page.locator('#sidebar');
    const toolbar = page.locator('.content-toolbar');
    const reopenSidebar = page.locator('#content-sidebar-toggle');
    const text = panel.getByRole('textbox');
    const waitForWidth = (selector, width) => page.waitForFunction(([selector, width]) =>
        Math.abs((document.querySelector(selector)?.getBoundingClientRect().width ?? -1) - width) < .5, [selector, width]);
    const waitForDock = (width = 420) => page.waitForFunction(width => {
        const panel = document.querySelector('#mda-panel[data-docked]');
        const reader = document.querySelector('.content').getBoundingClientRect();
        const divider = document.querySelector('#assistant-resizer')?.getBoundingClientRect();
        const box = panel?.getBoundingClientRect();
        return box && divider && box.width === width && box.right === document.documentElement.clientWidth &&
            reader.width >= 360 && reader.right === divider.left && divider.right === box.left;
    }, width);
    const waitForFloating = () => page.waitForFunction(() => {
        const panel = document.querySelector('#mda-panel:not([data-docked]):not([data-maximized])');
        const box = panel?.getBoundingClientRect();
        return box && getComputedStyle(panel).position === 'fixed' && box.left >= 0 && box.right <= innerWidth;
    });
    const waitForMaximized = () => page.waitForFunction(() => {
        const panel = document.querySelector('#mda-panel');
        const box = panel?.getBoundingClientRect();
        return box && box.x === 0 && box.y === 0 && box.width === document.documentElement.clientWidth &&
            box.height === innerHeight && panel.matches(':modal') && !document.fullscreenElement;
    });
    const startDrag = async handle => {
        const box = await handle.boundingBox();
        const x = box.x + box.width / 2, y = box.y + box.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        return dx => page.mouse.move(x + dx, y);
    };
    const hint = handle => handle.getByText('Release to collapse', { exact: true });
    const waitForFocus = async selector => page.waitForFunction(selector => document.querySelector(selector) === document.activeElement, selector);
    const selectWithAssistant = async name => {
        await close.click();
        await toolbar.waitFor({ state: 'visible' });
        await select(name);
        await launcher.click();
        await panel.getByTitle(name, { exact: true }).waitFor();
        await toolbar.waitFor({ state: 'hidden' });
    };
    await waitForDock();
    await toolbar.waitFor({ state: 'hidden' });
    assert.equal(await left.isVisible(), false);
    assert.equal(await sidebar.getAttribute('inert'), '');
    assert.equal((await content.boundingBox()).width, 1280 - 420 - 8);
    let move = await startDrag(right);
    await move(-400);
    await waitForDock(640);
    assert.equal((await content.boundingBox()).width, 1280 - 640 - 8, 'the panel and document resize together');
    await move(100);
    await waitForDock(320);
    assert.equal(await hint(right).count(), 0, 'exactly the minimum does not arm collapse');
    await move(125);
    await hint(right).waitFor();
    await move(30);
    await hint(right).waitFor({ state: 'hidden' });
    await waitForDock(390);
    await page.mouse.up();
    await right.press('ArrowLeft');
    await waitForDock(406);
    await right.press('Home');
    await right.press('ArrowRight');
    await waitForDock(320);
    await right.press('End');
    await waitForDock(640);
    await right.press('Home');
    for (let n = 0; n < 6; n++) await right.press('ArrowLeft');
    await waitForDock(416);
    await close.click();
    await toolbar.waitFor({ state: 'visible' });
    await waitForWidth('#sidebar', 292);
    assert.equal(await page.locator('#tabs .tab.active').count(), 1, 'the active document tab is restored');

    move = await startDrag(left);
    await move(400);
    await waitForWidth('#sidebar', 500);
    assert.equal((await content.boundingBox()).width, 1280 - 500 - 8);
    await move(-112);
    await waitForWidth('#sidebar', 180);
    assert.equal(await hint(left).count(), 0);
    await move(-132);
    await hint(left).waitFor();
    await move(-32);
    await hint(left).waitFor({ state: 'hidden' });
    await waitForWidth('#sidebar', 260);
    await page.mouse.up();
    await left.press('ArrowRight');
    await waitForWidth('#sidebar', 276);

    await left.evaluate(el => el.addEventListener('pointerdown', event => { el.dataset.activePointer = event.pointerId; }, { once: true }));
    move = await startDrag(left);
    await move(-125);
    await hint(left).waitFor();
    await left.dispatchEvent('pointercancel', { pointerId: Number(await left.getAttribute('data-active-pointer')), pointerType: 'mouse' });
    await hint(left).waitFor({ state: 'hidden' });
    await page.mouse.up();
    await waitForWidth('#sidebar', 276);
    move = await startDrag(left);
    await move(-125);
    await hint(left).waitFor();
    await page.mouse.up();
    await waitForFocus('#content-sidebar-toggle');
    await waitForWidth('#sidebar', 0);

    await launcher.click();
    await waitForDock(416);
    await close.click();
    await toolbar.waitFor({ state: 'visible' });
    assert.equal(await reopenSidebar.isVisible(), true, 'closing the AI does not expand a previously collapsed sidebar');
    assert.equal(await page.evaluate(() => localStorage.getItem('markdown-view.sidebar-collapsed.v1')), 'true');
    await reopenSidebar.click();
    await waitForWidth('#sidebar', 276);
    await launcher.click();
    await waitForDock(416);
    assert.equal(await page.evaluate(() => localStorage.getItem('markdown-view.sidebar-collapsed.v1')), 'false');
    await right.evaluate(el => el.addEventListener('pointerdown', event => { el.dataset.activePointer = event.pointerId; }, { once: true }));
    move = await startDrag(right);
    await move(130);
    await hint(right).waitFor();
    await right.evaluate((el, id) => el.releasePointerCapture(id), Number(await right.getAttribute('data-active-pointer')));
    await move(131); // Chromium dispatches lostpointercapture before the next pointer event.
    await hint(right).waitFor({ state: 'hidden' });
    await page.mouse.up();
    await waitForDock(416);
    move = await startDrag(right);
    await move(130);
    await hint(right).waitFor();
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await waitForDock(416);
    await text.fill('Keep this when reopening');
    await panel.locator('input[type=file]').setInputFiles(['first.png', 'second.png'].map(name => ({ name, mimeType: 'image/png', buffer: pixels })));
    move = await startDrag(right);
    await move(130);
    await hint(right).waitFor();
    await waitForDock(320);
    await page.mouse.up();
    await panel.waitFor({ state: 'hidden' });
    await waitForFocus('.mda-launcher');
    await toolbar.waitFor({ state: 'visible' });
    await waitForWidth('#sidebar', 276);
    await waitForWidth('.content', 1280 - 276 - 8);
    await launcher.click();
    await waitForDock(416);
    assert.equal(await text.inputValue(), 'Keep this when reopening');
    assert.equal(await panel.locator('.mda-staged img').count(), 2);
    await text.evaluate(el => { el.dataset.beforeResize = 'true'; });
    await page.setViewportSize({ width: 800, height: 800 });
    await waitForDock(416);
    move = await startDrag(right);
    await move(-100);
    await waitForDock(432);
    assert.equal((await content.boundingBox()).width, 360, 'the AI leaves space for the document even at its responsive maximum');
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await waitForDock(416);
    await page.setViewportSize({ width: 390, height: 720 });
    await waitForFloating();
    assert.equal(await left.isVisible(), false);
    await maximize.click();
    await waitForMaximized();
    await restore.click();
    await waitForFloating();
    await page.setViewportSize({ width: 1280, height: 800 });
    await waitForDock(416);
    assert.equal(await text.getAttribute('data-before-resize'), 'true', 'responsive modes keep the conversation mounted');
    assert.equal(await text.inputValue(), 'Keep this when reopening');
    await maximize.press('Enter');
    await waitForMaximized();
    assert.equal(await restore.evaluate(el => el === document.activeElement), true);
    assert.equal(await panel.getByText('first.md', { exact: true }).count(), 1);
    assert.equal(await content.evaluate(el => {
        el.tabIndex = -1; el.focus(); return el === document.activeElement;
    }), false, 'the reader cannot take keyboard focus while the assistant is maximized');
    await page.keyboard.press('Escape');
    await waitForDock(416);
    assert.equal(await maximize.evaluate(el => el === document.activeElement), true);
    assert.equal(await panel.evaluate(el => el.matches(':modal')), false);
    await close.click();
    await panel.waitFor({ state: 'hidden' });
    await launcher.click();
    await waitForDock(416);
    await text.fill('Insert the first figure');
    await text.evaluate(el => { el.dataset.originalComposer = 'true'; });
    await maximize.click();
    await waitForMaximized();
    assert.equal(await text.inputValue(), 'Insert the first figure');
    assert.equal(await panel.locator('.mda-staged img').count(), 2);
    await restore.click();
    await waitForDock(416);
    assert.equal(await text.getAttribute('data-original-composer'), 'true', 'the conversation stays mounted');
    let releaseUpload;
    let markUploadIntercepted;
    const blocked = new Promise(resolve => { releaseUpload = resolve; });
    const started = new Promise(resolve => { markUploadIntercepted = resolve; });
    await page.route('**/api/assistant/turns', async route => {
        markUploadIntercepted();
        await blocked;
        await route.continue();
    }, { times: 1 });
    try {
        await text.press('End');
        await text.press('Shift+Enter');
        assert.equal(await text.inputValue(), 'Insert the first figure\n', 'Shift+Enter inserts a newline without sending');
        for (const key of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
            await text.dispatchEvent('keydown', { key: 'Enter', ...key });
            assert.equal(await text.isEnabled(), true, 'an IME confirmation or held Enter must not submit');
        }
        await text.press('Backspace');
        await text.press('Enter');
        await started;
        await selectWithAssistant('other.md');
        await panel.getByText('What would you like to change?').waitFor();
        await selectWithAssistant('first.md');
        await panel.getByText('Loading…', { exact: true }).waitFor();
    } finally { releaseUpload(); }
    const reply = panel.locator('.mda-answer');
    const replyHeading = reply.getByRole('heading', { name: 'Reviewed first draft', exact: true });
    const activity = reply.locator('.mda-activity');
    const activitySummary = activity.locator('summary');
    const singleTurnPoll = page.waitForResponse(response => new URL(response.url()).searchParams.has('turn') &&
        new URL(response.url()).pathname === '/api/assistant/history');
    try {
        await activity.locator('[role=status]').getByText('Working').waitFor();
        assert.equal(await activity.evaluate(el => el.open), false);
        await activitySummary.press('Enter');
        await activity.getByText('Waiting for the model').waitFor();
        assert.equal(await activity.getByRole('region', { name: 'Model reasoning summary' }).count(), 0);
        assert.equal(await replyHeading.count(), 0, 'final reply is not rendered early');
        const payload = await (await singleTurnPoll).json();
        assert.deepEqual(Object.keys(payload), ['turn'], 'polling does not download historical replies and session titles');
        analysis.resolve();
        const summary = activity.getByRole('region', { name: 'Model reasoning summary' });
        await summary.getByText('Checked <b>the first draft</b>.', { exact: true }).waitFor();
        assert.equal(await summary.locator('b').count(), 0, 'the summary renders as plain text');
        assert.equal(await activity.evaluate(el => el.open), true);
        await page.waitForFunction(() => /[1-9]\d*s/.test(document.querySelector('.mda-activity-time')?.textContent || ''));
        assert.equal(await replyHeading.count(), 0);
        await history.click();
        await row('Insert the first figure').waitFor();
        await backToChat.click();
        assert.equal(await activity.evaluate(el => el.open), true, 'leaving history does not remount the conversation');
        assert.equal(await replyHeading.count(), 0);
    } finally { analysis.resolve(); finishReply.resolve(); }
    await replyHeading.waitFor();
    assert.equal(await activity.evaluate(el => el.open), true, 'finishing does not close the progress details');
    await activity.getByText('Completed', { exact: true }).waitFor();
    assert.deepEqual(await activity.locator('.mda-activity-summaries p').allTextContents(), ['Checked the draft and attachment placement.']);
    const fixedElapsed = await activity.locator('.mda-activity-time').textContent();
    await close.click();
    await launcher.click();
    await replyHeading.waitFor();
    assert.equal(await activity.evaluate(el => el.open), false);
    assert.equal(await activity.locator('.mda-activity-time').textContent(), fixedElapsed);
    assert.equal(await reply.locator('.mda-markdown').getByRole('listitem').count(), 2);
    assert.equal(await reply.locator('li strong').textContent(), 'Scope:');
    assert.equal(await reply.locator('li code').textContent(), 'first.md');
    assert.equal(await reply.locator('blockquote').textContent().then(value => value.trim()), 'Keep the same structure.');
    assert.equal(await reply.getByRole('cell', { name: 'Ready' }).count(), 1);
    const reference = reply.getByRole('link', { name: 'Reference', exact: true });
    assert.equal(await reference.getAttribute('href'), 'https://example.test/docs');
    assert.equal(await reference.getAttribute('rel'), 'noopener noreferrer');
    const formula = (display, child) => reply.locator(`.md-math[data-display="${display}"] ${child}`);
    const inline = formula(false, 'annotation');
    const displays = formula(true, 'annotation');
    await displays.nth(2).waitFor({ state: 'attached' });
    // Force visible classic scrollbars (as on Windows) so a 1px overflow is observable.
    await page.addStyleTag({ content: '.md-math::-webkit-scrollbar { width: 14px; height: 14px; }' });
    const inlineOverflow = await reply.locator('.md-math[data-display="false"]').evaluateAll(async tokens => {
        await document.fonts.ready;
        return tokens.filter(node => node.querySelector('annotation')).map(node => ({
            tex: node.querySelector('annotation').textContent,
            x: node.scrollWidth - node.clientWidth,
            y: node.scrollHeight - node.clientHeight,
            bars: node.offsetHeight - node.clientHeight + node.offsetWidth - node.clientWidth
        }));
    });
    assert.deepEqual(inlineOverflow.filter(({ tex }) => inlineMath.includes(tex)), inlineMath.map(tex => ({ tex, x: 0, y: 0, bars: 0 })));
    assert.ok(inlineOverflow.some(({ tex, x, y }) => tex === longInline && x > 20 && y === 0));
    assert.deepEqual((await inline.allTextContents()).slice(0, inlineMath.length), inlineMath);
    assert.deepEqual(await displays.allTextContents(), [fraction, logic, longMath]);
    assert.ok(await formula(true, '.katex-html').first().isVisible());
    assert.ok(await formula(true, '.katex-display').last().evaluate(node =>
        node.scrollWidth > node.clientWidth && getComputedStyle(node).overflowX === 'auto'));
    assert.equal(await reply.getByText('$x_i$', { exact: true }).count(), 1);
    assert.equal(await reply.getByText('Literal', { exact: false }).first().textContent(), 'Literal $x_i$; prices are $5 and $10.');
    const block = reply.locator('pre');
    assert.match(await block.locator('code').textContent(), /^# Keep this as code\n\$also_code\$/m);
    assert.equal(await block.locator('.md-math').count(), 0);
    assert.ok(await block.evaluate(node => node.scrollWidth > node.clientWidth && getComputedStyle(node).overflowX === 'auto'));
    assert.equal(await reply.locator('[data-ai-raw]').count(), 0, 'model-generated HTML stays inert');
    assert.match(await reply.textContent(), /<em data-ai-raw>raw HTML<\/em>/);
    assert.match(await reply.textContent(), /<div data-ai-raw>Raw HTML block remains text\.<\/div>/);
    assert.equal(await reply.getByRole('link', { name: 'Unsafe URL' }).count(), 0);
    assert.equal(await reply.getByRole('img').count(), 0, 'model-generated images do not load automatically');
    assert.equal(await reply.getByText('Reference image', { exact: true }).count(), 1);
    assert.equal(await text.inputValue(), '');
    assert.equal(await panel.locator('.mda-user img').count(), 2);
    const image = panel.getByRole('img', { name: 'first.png' });
    await image.waitFor();
    await image.evaluate(el => el.decode());
    const popup = page.waitForEvent('popup');
    await image.click();
    const zoom = await popup;
    await zoom.waitForLoadState();
    assert.equal(await zoom.locator('img').evaluate(el => el.naturalWidth), 12);
    await zoom.close();
    await selectWithAssistant('other.md');
    await panel.getByText('other.md', { exact: true }).waitFor();
    await panel.getByText('What would you like to change?').waitFor();
    assert.equal(await panel.getByText('Reviewed first draft').count(), 0);
    await text.fill('Unsent draft for this file');
    await selectWithAssistant('first.md');
    await replyHeading.waitFor();
    assert.equal(await text.inputValue(), '');
    await panel.getByRole('button', { name: 'Review changes' }).click();
    await panel.getByText('Edit preview', { exact: true }).waitFor();
    await maximize.click();
    await waitForMaximized();
    assert.equal(await panel.getByText('Edit preview', { exact: true }).isVisible(), true);
    await restore.click();
    await waitForDock(416);
    assert.equal(await fs.readFile(path.join(root, 'first.md'), 'utf8'), '# First draft\n');
    await panel.getByRole('button', { name: 'Apply to document' }).click();
    await panel.getByText('Applied to the document').waitFor();
    await page.getByRole('heading', { name: 'Published draft', exact: true }).waitFor();
    assert.equal((await fs.readdir(path.join(root, 'images'))).length, 1);
    await panel.getByRole('button', { name: 'New chat' }).click();
    await panel.getByText('What would you like to change?', { exact: true }).waitFor();
    await text.press('Enter');
    assert.equal(await text.inputValue(), '', 'Enter in an empty composer is a no-op');
    await panel.locator('input[type=file]').setInputFiles({ name: 'unsent.png', mimeType: 'image/png', buffer: pixels });
    await text.fill('Retained while browsing');
    const requestsDuringHistory = [];
    const recordHistory = request => {
        const url = new URL(request.url());
        if (url.pathname.startsWith('/api/assistant/')) requestsDuringHistory.push(url.pathname);
    };
    page.on('request', recordHistory);
    await history.click();
    await row('Insert the first figure').waitFor();
    assert.deepEqual(requestsDuringHistory, ['/api/assistant/sessions'], 'the history page does not fetch any transcript');
    page.off('request', recordHistory);
    assert.equal(await row('New conversation').locator('[aria-current=true]').count(), 1);
    assert.equal(await text.isVisible(), false);
    await backToChat.click();
    assert.equal(await text.inputValue(), 'Retained while browsing');
    assert.equal(await panel.locator('.mda-staged img').count(), 1);
    await history.click();
    await choose('Insert the first figure');
    await replyHeading.waitFor();
    assert.equal(await text.inputValue(), 'Retained while browsing', 'draft belongs to the current document');
    await activity.locator('summary').click();
    const chatScroll = panel.locator('.mda-timeline');
    await chatScroll.evaluate(el => { el.scrollTop = 74; });
    const originalScroll = await chatScroll.evaluate(el => el.scrollTop);
    await history.click();
    await backToChat.click();
    assert.equal(await chatScroll.evaluate(el => el.scrollTop), originalScroll);
    assert.equal(await activity.evaluate(el => el.open), true);
    await activity.locator('summary').click();

    await maximize.click();
    await waitForMaximized();
    await history.click();
    await rename('Insert the first figure').click();
    const titleBox = historyPage.getByRole('textbox', { name: 'Conversation title' });
    assert.equal(await titleBox.inputValue(), 'Insert the first figure');
    await titleBox.fill('   ');
    await titleBox.press('Enter');
    await historyPage.getByRole('alert').getByText('Enter a title of up to 80 characters.').waitFor();
    await titleBox.press('Escape');
    await row('Insert the first figure').waitFor();
    await waitForMaximized();
    await rename('Insert the first figure').click();
    const renamed = 'Figure placement and edits';
    await titleBox.fill('  ' + renamed + '  ');
    await page.route('**/api/assistant/sessions/rename', route => route.fulfill({ status: 500, json: { error: 'storageFailed' } }), { times: 1 });
    await titleBox.press('Enter');
    await historyPage.getByRole('alert').waitFor();
    assert.equal(await titleBox.inputValue(), '  ' + renamed + '  ', 'a failure keeps the draft title for retry');
    await historyPage.getByRole('button', { name: 'Save', exact: true }).click();
    await row(renamed).waitFor();
    await page.waitForFunction(() => document.activeElement?.matches('.mda-history-item'));
    await remove('New conversation').click();
    await confirmation.getByText('New conversation', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await confirmation.waitFor({ state: 'hidden' });
    await remove('New conversation').click();
    await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
    await confirmation.waitFor({ state: 'hidden' });
    await remove('New conversation').click();
    await confirmation.getByRole('button', { name: 'Delete permanently' }).click();
    await row('New conversation').waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.activeElement?.matches('.mda-history-item'));
    await backToChat.click();
    await waitForMaximized();
    await replyHeading.waitFor();
    assert.equal(await text.inputValue(), 'Retained while browsing', 'deleting another session cannot clear the draft');
    assert.equal(await panel.locator('.mda-session-title').textContent(), renamed);
    await panel.getByRole('button', { name: 'New chat' }).click();
    await panel.getByText('What would you like to change?', { exact: true }).waitFor();
    await history.click();
    await choose(renamed);
    await replyHeading.waitFor();
    await history.click();
    await remove(renamed).click();
    await confirmation.getByText(renamed, { exact: true }).waitFor();
    await confirmation.getByRole('button', { name: 'Delete permanently' }).click();
    await panel.getByText('What would you like to change?', { exact: true }).waitFor();
    assert.equal(await panel.locator('.mda-staged img').count(), 0);
    assert.equal(await text.inputValue(), '');
    assert.equal(await fs.readdir(path.join(root, 'images')).then(items => items.length), 1);
    await close.click();
    await launcher.click();
    await waitForDock(416);
    await panel.getByText('What would you like to change?', { exact: true }).waitFor();
    await history.click();
    await row('New conversation').waitFor();
    assert.equal(await historyPage.locator('[aria-current=true]').count(), 0, 'an intentionally blank session does not jump to a remaining record');
    await backToChat.click();
    await selectWithAssistant('other.md');
    await panel.getByText('What would you like to change?').waitFor();
    assert.equal(await text.inputValue(), 'Unsent draft for this file');
    await maximize.click();
    await waitForMaximized();
    await close.click();
    await panel.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.activeElement?.matches('.mda-launcher'));
    await launcher.click();
    await waitForDock(416);
    assert.equal(await text.inputValue(), 'Unsent draft for this file');
    const otherRecords = await Promise.all(Array.from({ length: 31 }, () =>
        page.request.post(`${base}/api/assistant/sessions`, { headers: { Origin: base }, data: { path: 'other.md' } })));
    assert.ok(otherRecords.every(response => response.status() === 201));
    await text.fill('Background job');
    await text.press('Enter');
    await panel.getByRole('button', { name: 'Stop generation' }).waitFor();
    const listsRequested = [];
    const recordLists = request => {
        const url = new URL(request.url());
        if (request.method() === 'GET' && url.pathname === '/api/assistant/sessions') listsRequested.push(url.searchParams.get('cursor'));
    };
    page.on('request', recordLists);
    await history.click();
    await row('Background job').waitFor();
    assert.equal(await historyPage.locator('li').count(), 30);
    assert.equal(await historyPage.locator('li').first().locator('[aria-current=true]').count(), 1);
    await historyPage.getByRole('button', { name: 'Load more conversations' }).click();
    await page.waitForFunction(() => document.querySelectorAll('.mda-history-list li').length === 32);
    assert.equal(listsRequested.length, 2);
    assert.equal(listsRequested[0], null);
    assert.ok(listsRequested[1]);
    page.off('request', recordLists);
    await row('New conversation').first().locator('.mda-history-item').click();
    await panel.getByText('What would you like to change?', { exact: true }).waitFor();
    slowReply.resolve();
    await history.click();
    await choose('Background job');
    await panel.getByText('Other: Background job', { exact: true }).waitFor();
    assert.deepEqual(errors, []);

    const mobile = await browser.newPage({ viewport: { width: 390, height: 720 }, hasTouch: true, isMobile: true, locale: 'en-US' });
    mobile.setDefaultTimeout(6000);
    assert.equal((await mobile.request.post(`${base}/api/auth/login`, { headers: { Origin: base }, data: account })).status(), 204);
    await mobile.goto(base);
    await mobile.getByRole('button', { name: 'Open writing assistant' }).tap();
    const mobilePanel = mobile.locator('#mda-panel');
    await mobilePanel.getByText('Open a Markdown file to start a conversation.').waitFor();
    await mobile.getByRole('button', { name: 'Open document menu' }).tap();
    await mobile.getByRole('link', { name: 'first.md', exact: true }).tap();
    await mobilePanel.getByTitle('first.md', { exact: true }).waitFor();
    await mobile.locator('.content-toolbar').waitFor({ state: 'hidden' });
    await mobilePanel.getByRole('button', { name: 'Chat history', exact: true }).tap();
    const mobileHistory = mobilePanel.getByRole('region', { name: 'Chat history' });
    const mobileRow = mobileHistory.locator('.mda-history-list li').first();
    await mobileRow.waitFor();
    const mobileAction = mobileRow.getByRole('button', { name: /^Rename conversation:/ });
    assert.ok((await mobileAction.boundingBox()).height >= 44);
    await mobileAction.tap();
    const mobileTitle = mobileHistory.getByRole('textbox', { name: 'Conversation title' });
    await mobileTitle.fill('A long title to show ellipsis while still leaving the action buttons reachable');
    await mobileHistory.getByRole('button', { name: 'Save', exact: true }).tap();
    await mobileRow.getByText('A long title to show ellipsis while still leaving the action buttons reachable', { exact: true }).waitFor();
    assert.equal(await mobileHistory.locator('.mda-history-scroll').evaluate(el => el.scrollWidth > el.clientWidth), false);
    await mobileHistory.getByRole('button', { name: 'Back to chat' }).tap();
    await mobilePanel.getByRole('button', { name: 'Close writing assistant' }).tap();
    await mobile.getByRole('button', { name: 'Open document menu' }).waitFor();
});
