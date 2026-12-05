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

test('writing assistant in Chromium: draggable companion, document history, live progress and edits', { timeout: 70_000 }, async t => {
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
    await fs.writeFile(path.join(root, 'other.md'), '# Other draft\n' + '\nA paragraph in the other document.\n'.repeat(100));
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

    const launcher = page.locator('.mda-launcher');
    const panel = page.locator('#mda-panel');
    const maximize = panel.getByRole('button', { name: 'Maximize writing assistant' });
    const restore = panel.getByRole('button', { name: 'Restore writing assistant' });
    const close = panel.getByRole('button', { name: 'Close writing assistant' });
    const text = panel.getByRole('textbox');
    const select = name => page.getByRole('link', { name, exact: true }).click();
    const selectWithAssistant = async name => {
        await select(name);
        await panel.waitFor({ state: 'hidden' });
        await launcher.click();
        await panel.getByTitle(name, { exact: true }).waitFor();
    };
    const waitForMaximized = () => panel.locator('xpath=self::*[@data-single]').waitFor();
    const waitForBubble = () => panel.locator('xpath=self::*[not(@data-single)]').waitFor();
    const drag = async (handle, dx, dy) => {
        const box = await handle.boundingBox();
        const x = box.x + Math.min(40, box.width / 2);
        const y = box.y + box.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + dx, y + dy, { steps: 6 });
        await page.mouse.up();
    };
    const assertAnchored = async (side = 'above') => {
        const pet = await launcher.boundingBox();
        const bubble = await panel.boundingBox();
        assert.equal(await page.locator('.mda-overlay').getAttribute('data-bubble'), side);
        const gap = { above: pet.y - bubble.y - bubble.height, below: bubble.y - pet.y - pet.height,
            left: pet.x - bubble.x - bubble.width, right: bubble.x - pet.x - pet.width };
        assert.ok(Math.abs(gap[side] - 8) <= 1);
        assert.ok(bubble.x >= 12 && bubble.y >= 12);
        assert.ok(bubble.x + bubble.width <= 1268 && bubble.y + bubble.height <= 788);
    };
    assert.equal((await page.request.post(base + '/api/auth/login', { headers: { Origin: base }, data: account })).status(), 204);
    await page.goto(base);
    await launcher.waitFor();
    const initial = await launcher.boundingBox();
    assert.ok(initial.x > 1100 && initial.y > 600);
    const canvas = launcher.locator('canvas');
    await canvas.waitFor();
    const pixelFrame = () => canvas.evaluate(el => el.toDataURL());
    const frame = await pixelFrame();
    const painted = await canvas.evaluate(el => {
        const data = el.getContext('2d').getImageData(0, 0, el.width, el.height).data;
        return data.some((channel, index) => index % 4 === 3 && channel > 0);
    });
    assert.ok(painted, 'the animated character is painted');
    await canvas.evaluate((el, frame) => new Promise(resolve => {
        const next = () => el.toDataURL() === frame ? requestAnimationFrame(next) : resolve();
        next();
    }), frame);
    assert.equal(await launcher.locator('img').isVisible(), false);
    await drag(launcher, -170, -120);
    const moved = await launcher.boundingBox();
    assert.ok(initial.x - moved.x > 160 && initial.y - moved.y > 110);
    assert.equal(await panel.count(), 0, 'moving the character does not open its chat');
    await page.reload();
    await launcher.waitFor();
    assert.deepEqual(await launcher.boundingBox(), moved);
    await launcher.click();
    await panel.getByText('Open a Markdown file to start a conversation.').waitFor();
    await assertAnchored();
    await drag(panel.locator('.mda-header'), -90, 25);
    const saved = await launcher.boundingBox();
    assert.ok(moved.x - saved.x > 80);
    await assertAnchored();
    await page.reload();
    await launcher.waitFor();
    assert.deepEqual(await launcher.boundingBox(), saved);
    await page.setViewportSize({ width: 320, height: 250 });
    await page.waitForFunction(() => {
        const { left, top } = document.querySelector('.mda-launcher').getBoundingClientRect();
        return left === 12 && top === 12;
    });
    await page.reload();
    await launcher.waitFor();
    assert.deepEqual(await launcher.boundingBox(), { ...saved, x: 12, y: 12 });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForFunction(({ x, y }) => {
        const bounds = document.querySelector('.mda-launcher').getBoundingClientRect();
        return bounds.x === x && bounds.y === y;
    }, saved);
    await launcher.click();
    await panel.waitFor();
    await assertAnchored();
    async function movePetTo(x, y) {
        const box = await launcher.boundingBox();
        await drag(launcher, x - box.x, y - box.y);
    }
    await movePetTo(1000, 12);
    assert.ok((await launcher.boundingBox()).y <= 13, 'the pet can reach the top edge');
    await assertAnchored('below');
    await movePetTo(1188, 355);
    await assertAnchored('left');
    await movePetTo(12, 355);
    await assertAnchored('right');
    await movePetTo(initial.x, initial.y);
    await assertAnchored();

    await selectWithAssistant('first.md');
    await page.getByRole('heading', { name: 'First draft', exact: true }).waitFor();
    await panel.getByRole('button', { name: 'Summarize this document' }).click();
    assert.equal(await text.inputValue(), 'Summarize this document');
    const contentWidth = await page.locator('.content').evaluate(node => node.clientWidth);
    const edit = page.getByRole('button', { name: 'Edit document', exact: true });
    const editBox = await edit.boundingBox();
    const petBox = await launcher.boundingBox();
    assert.equal(1280 - editBox.x - editBox.width, 24);
    assert.equal(800 - editBox.y - editBox.height, 20);
    assert.ok(petBox.y + petBox.height < editBox.y);
    assert.ok(editBox.x + editBox.width / 2 >= petBox.x && editBox.x + editBox.width / 2 <= petBox.x + petBox.width);
    await edit.click();
    await panel.waitFor({ state: 'hidden' });
    const back = page.getByRole('button', { name: 'Exit editing', exact: true });
    await back.waitFor();
    await launcher.click();
    await assertAnchored();
    assert.ok(await page.locator('.cm-content').isEditable());
    await back.click();
    await panel.waitFor({ state: 'hidden' });
    await page.getByRole('heading', { name: 'First draft', exact: true }).waitFor();
    assert.equal(await page.locator('.content').evaluate(node => node.clientWidth), contentWidth);
    await launcher.click();
    assert.equal(await text.inputValue(), 'Summarize this document');
    await text.fill('Insert the first figure');
    await panel.locator('input[type=file]').setInputFiles(['first.png', 'second.png'].map(name => ({ name, mimeType: 'image/png', buffer: pixels })));
    await maximize.click();
    await waitForMaximized();
    assert.deepEqual(await panel.boundingBox(), { x: 0, y: 0, width: 1280, height: 800 });
    assert.equal(await page.locator('.content-toolbar').getAttribute('inert'), '');
    assert.equal(await page.evaluate(() => document.elementFromPoint(8, 8).closest('#mda-panel')?.id), 'mda-panel');
    assert.equal(await text.inputValue(), 'Insert the first figure');
    await restore.click();
    await waitForBubble();
    assert.equal(await page.locator('.content-toolbar').getAttribute('inert'), null);
    await assertAnchored();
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
        await panel.getByText('Hi, I’m here!').waitFor();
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
    await panel.getByText('Hi, I’m here!').waitFor();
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
    await waitForBubble();
    assert.equal(await fs.readFile(path.join(root, 'first.md'), 'utf8'), '# First draft\n');
    await panel.getByRole('button', { name: 'Apply to document' }).click();
    await panel.getByText('Applied to the document').waitFor();
    await page.getByRole('heading', { name: 'Published draft', exact: true }).waitFor();
    assert.equal((await fs.readdir(path.join(root, 'images'))).length, 1);

    await selectWithAssistant('other.md');
    assert.equal(await text.inputValue(), 'Unsent draft for this file');
    await text.fill('Background job');
    await text.press('Enter');
    await panel.getByText('Background job', { exact: true }).waitFor();
    await selectWithAssistant('first.md');
    await replyHeading.waitFor();
    slowReply.resolve();
    await selectWithAssistant('other.md');
    await panel.getByText('Other: Background job', { exact: true }).waitFor();
    await page.reload();
    await launcher.click();
    await panel.getByText('Other: Background job', { exact: true }).waitFor();
    await selectWithAssistant('first.md');
    await replyHeading.waitFor();
    assert.equal(await panel.getByRole('button', { name: 'New chat' }).count(), 0);
    await panel.getByRole('button', { name: 'Clear current chat' }).click();
    const confirm = panel.getByRole('alertdialog');
    await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
    await replyHeading.waitFor();
    await panel.getByRole('button', { name: 'Clear current chat' }).click();
    await confirm.getByRole('button', { name: 'Clear chat', exact: true }).click();
    await panel.getByRole('button', { name: 'Summarize this document' }).waitFor();
    assert.equal(await replyHeading.count(), 0);
    assert.match(await fs.readFile(path.join(root, 'first.md'), 'utf8'), /^# Published draft/);
    assert.equal((await fs.readdir(path.join(root, 'images'))).length, 1);
    await page.reload();
    await launcher.click();
    await panel.getByRole('button', { name: 'Summarize this document' }).waitFor();
    await selectWithAssistant('other.md');
    await panel.getByText('Other: Background job', { exact: true }).waitFor();
    assert.deepEqual(errors, []);

    const mobile = await browser.newPage({ viewport: { width: 390, height: 720 }, hasTouch: true, isMobile: true, locale: 'en-US' });
    mobile.setDefaultTimeout(6000);
    assert.equal((await mobile.request.post(base + '/api/auth/login', { headers: { Origin: base }, data: account })).status(), 204);
    await mobile.goto(base);
    await mobile.locator('.mda-launcher').tap();
    const mobilePanel = mobile.locator('#mda-panel');
    await mobilePanel.getByText('Open a Markdown file to start a conversation.').waitFor();
    await mobile.getByRole('button', { name: 'Open document menu' }).tap();
    await mobile.getByRole('link', { name: 'other.md', exact: true }).tap();
    const mobileEdit = await mobile.getByRole('button', { name: 'Edit document', exact: true }).boundingBox();
    const mobilePet = await mobile.locator('.mda-launcher').boundingBox();
    assert.equal(390 - mobileEdit.x - mobileEdit.width, 24);
    assert.ok(mobilePet.y + mobilePet.height < mobileEdit.y);
    await mobile.locator('.mda-launcher').tap();
    await mobilePanel.getByText('Other: Background job', { exact: true }).waitFor();
    const box = await mobilePanel.boundingBox();
    assert.ok(box.x >= 12 && box.x + box.width <= 378 && box.y >= 38);
    await mobilePanel.getByRole('textbox').fill('Mobile draft');
    await mobile.locator('.mda-launcher').tap();
    await mobilePanel.waitFor({ state: 'hidden' });
    await mobile.locator('.mda-launcher').tap();
    assert.equal(await mobilePanel.getByRole('textbox').inputValue(), 'Mobile draft');
});
