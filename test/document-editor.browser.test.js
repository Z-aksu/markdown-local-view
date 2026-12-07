const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { randomBytes, randomUUID } = require('node:crypto');
const { chromium } = require('playwright');
const { createApp } = require('../src/server');
const { DEFAULT_CONFIG } = require('../src/workspace-config');

const credentials = { username: 'editor-test', password: 'fixture password' };
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jCZwAAAAASUVORK5CYII=', 'base64');
const article = 'notes/guide.md';

function changeDocumentLocation(page, url) {
    return page.evaluate(url => {
        history.pushState({ idx: (history.state?.idx ?? 0) + 1 }, '', url);
        window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    }, url);
}

async function setup(t, source, relative = article) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'md-view-editor-'));
    const file = path.join(root, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, source);
    await fs.writeFile(path.join(root, 'other.md'), '# Other');
    const app = createApp(root, { config: { ...DEFAULT_CONFIG, ...credentials }, signingKey: randomBytes(32) });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        app.locals.closeLivePreview();
        await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
        const real = await fs.realpath(root);
        const temp = await fs.realpath(os.tmpdir());
        if (path.dirname(real) === temp && path.basename(real).startsWith('md-view-editor-')) {
            await fs.rm(real, { recursive: true, force: true });
        }
    });
    const origin = 'http://127.0.0.1:' + server.address().port;
    const api = origin + '/api/editor/document';
    const url = api + '?' + new URLSearchParams({ path: relative });
    return { root, file, origin, api, url };
}

test('editor writes only for authenticated local requests, preserves file bytes and rejects stale writes', async t => {
    const { root, file, origin, api, url } = await setup(t, '\ufeff# Test\r\n\r\nOne\nTwo\r\n');
    const login = await fetch(origin + '/api/auth/login', { method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) });
    assert.equal(login.status, 204);
    const Cookie = login.headers.getSetCookie()[0].split(';', 1)[0];
    const update = (revision, markdown, resources = [], headers = {}, relative = article) => fetch(api, {
        method: 'PUT', headers: { Origin: origin, Cookie, 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ path: relative, revision, markdown, resources })
    });
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { headers: { Cookie, 'X-Forwarded-For': '127.0.0.1' } })).status, 403);
    const original = await (await fetch(url, { headers: { Cookie } })).json();
    assert.equal(original.source, '# Test\r\n\r\nOne\nTwo\r\n');
    assert.equal((await update(original.revision, 'Disallowed', [], { Origin: 'http://localhost' })).status, 403);
    assert.equal((await update(original.revision, 'Disallowed', [], {}, '../outside.md')).status, 400);

    const images = path.join(root, 'notes', 'images');
    await fs.mkdir(images);
    await fs.writeFile(path.join(images, 'Report (1).png'), 'keep');
    const key = 'images/mdv-pending-' + randomUUID() + '.png';
    const upload = { key, name: 'Report (1).png', mime: 'image/png', data: image.toString('base64') };
    assert.equal((await update(original.revision, '```md\n![Example](' + key + ')\n```', [upload])).status, 400);
    const nonImage = { ...upload, name: 'Report.pdf', mime: 'application/pdf' };
    assert.equal((await update(original.revision, '![Example](' + key + ')', [nonImage])).status, 400);
    assert.deepEqual(await fs.readdir(images), ['Report (1).png']);
    const updated = await update(original.revision, '# Test\n\nOne edited\nTwo\n\n![Report](' + key + ')\n', [upload]);
    assert.equal(updated.status, 200, await updated.clone().text());
    const saved = await updated.json();
    assert.equal(saved.replacements[key], 'images/Report%20%281%29-2.png');
    assert.equal(await fs.readFile(file, 'utf8'), '\ufeff# Test\r\n\r\nOne edited\nTwo\r\n\r\n![Report](images/Report%20%281%29-2.png)\r\n');
    assert.equal(await fs.readFile(path.join(images, 'Report (1).png'), 'utf8'), 'keep');
    assert.deepEqual(await fs.readFile(path.join(images, 'Report (1)-2.png')), image);
    const conflict = await update(original.revision, '![Report](' + key + ')', [upload]);
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).error, 'conflict');
    assert.equal((await fs.readdir(images)).length, 2);
    const disk = await (await fetch(url, { headers: { Cookie } })).json();
    assert.equal(disk.revision, saved.revision);

    const before = await fs.readFile(file);
    const noOp = await update(disk.revision, disk.source.replaceAll('\r\n', '\n'));
    assert.equal(noOp.status, 200);
    assert.equal((await noOp.json()).revision, saved.revision);
    assert.deepEqual(await fs.readFile(file), before);
    const removed = await update(disk.revision, '# Test\n\nOne edited\nTwo');
    assert.equal(removed.status, 200);
    assert.deepEqual((await removed.json()).removedResources, ['images/Report%20%281%29-2.png']);
    assert.deepEqual(await fs.readdir(images), ['Report (1).png']);
});

test('headings stay formatted while editing and retain their exact Markdown in source mode', { timeout: 25_000 }, async t => {
    const original = '# Guide\n\n### Details ###\n\nBody text.';
    const { file, origin } = await setup(t, original);
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1320, height: 860 } });
    page.setDefaultTimeout(5000);
    const login = await page.request.post(origin + '/api/auth/login', { data: credentials, headers: { Origin: origin } });
    assert.equal(login.status(), 204);
    await page.goto(origin + '/#file/' + encodeURIComponent(article));
    await page.getByRole('button', { name: 'Enter editing', exact: true }).click();
    const editor = page.getByRole('textbox', { name: 'Markdown editor', exact: true });
    const heading = editor.locator('.md-edit-heading-3');
    const before = await heading.boundingBox();
    await heading.getByText('Details', { exact: true }).click();
    assert.equal(await heading.textContent(), 'Details');
    assert.equal((await heading.boundingBox()).height, before.height);
    const preceding = editor.locator('.cm-line').nth(1);
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await preceding.evaluate(line => line.contains(document.getSelection().anchorNode)), true);
    await page.keyboard.press('ArrowRight');
    assert.equal(await heading.evaluate(line => line.contains(document.getSelection().anchorNode)), true);
    await page.keyboard.insertText('Edit ');
    await page.keyboard.press('End');
    await page.keyboard.insertText(' now');
    assert.equal(await heading.textContent(), 'Edit Details now');
    await page.keyboard.press('Home');
    await page.keyboard.press('Backspace');
    assert.equal(await heading.count(), 0);
    await page.keyboard.press('Control+z');
    assert.equal(await heading.textContent(), 'Edit Details now');
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    assert.equal(await heading.textContent(), 'Edit Details now');
    await page.keyboard.press('Control+z');

    await page.keyboard.press('Control+End');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await page.keyboard.insertText('##');
    assert.match(await editor.textContent(), /##/);
    await page.keyboard.insertText(' New section');
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: '中文', selectionStart: 2, selectionEnd: 2 });
    await cdp.send('Input.insertText', { text: '中文' });
    await page.keyboard.press('Enter');
    await page.keyboard.insertText('Next paragraph');
    const newHeading = editor.locator('.md-edit-heading-2');
    await newHeading.getByText('New section中文', { exact: true }).click();
    assert.equal(await newHeading.textContent(), 'New section中文');
    assert.equal(await editor.getByText('Next paragraph', { exact: true }).count(), 1);
    await page.getByRole('button', { name: 'Source', exact: true }).click();
    assert.match(await editor.textContent(), /### Edit Details now ###/);
    assert.match(await editor.textContent(), /## New section中文/);
    const saving = page.waitForResponse(response => response.url().endsWith('/api/editor/document') && response.request().method() === 'PUT');
    await editor.press('Control+s');
    assert.equal((await saving).status(), 200);
    assert.equal(await fs.readFile(file, 'utf8'), '# Guide\n\n### Edit Details now ###\n\nBody text.\n\n## New section中文\nNext paragraph');
});

test('live editing and reading agree on common formatting and keep newly typed line breaks', { timeout: 25_000 }, async t => {
    const original = [
        '# 格式检查', '', '核验日期。', '第一行', '第二行', '', '- 列表项', '', '5. 起始项', '7. 后续项', '',
        '> 引用内容', '', '---', '', '```js', 'const value = 1;', '```', '',
        '内联 `code` 和 **粗体** 以及 $x^2$。', '', '| 名称 |', '| --- |', '| 测试 |', '',
        '![图示](images/sample.png)', '', '[附件](attachments/sample.pdf)', '', '新增内容。'
    ].join('\n');
    const { file, origin } = await setup(t, original);
    for (const [relative, bytes] of [['images/sample.png', image], ['attachments/sample.pdf', 'plain bytes']]) {
        const resource = path.join(path.dirname(file), relative);
        await fs.mkdir(path.dirname(resource), { recursive: true });
        await fs.writeFile(resource, bytes);
    }
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 1450 } });
    page.setDefaultTimeout(5000);
    assert.equal((await page.request.post(origin + '/api/auth/login', { data: credentials, headers: { Origin: origin } })).status(), 204);
    await page.goto(origin + '/#file/' + encodeURIComponent(article));
    const reader = page.locator('.markdown-document');
    const readTitle = reader.getByRole('heading', { name: '格式检查' });
    await readTitle.waitFor();
    const typography = element => {
        const { fontSize, lineHeight, fontWeight } = getComputedStyle(element);
        return { fontSize, lineHeight, fontWeight };
    };
    const readTypography = await readTitle.evaluate(typography);
    const readImageSource = await reader.locator('img[alt="图示"]').getAttribute('src');
    assert.equal(await reader.locator('p').first().innerText(), '核验日期。\n第一行\n第二行');
    assert.equal(await reader.locator('ol').getAttribute('start'), '5');
    assert.deepEqual(await reader.locator('ol li').allTextContents(), ['起始项', '后续项']);
    await reader.locator('.katex').waitFor();
    assert.equal(await reader.locator('blockquote, hr, pre, table, .katex, strong, img, a[download]').count(), 8);

    await page.getByRole('button', { name: 'Enter editing', exact: true }).click();
    const editor = page.getByRole('textbox', { name: 'Markdown editor', exact: true });
    const editTitle = editor.locator('.md-edit-heading-1');
    assert.deepEqual(await editTitle.evaluate(typography), readTypography);
    assert.deepEqual(await editor.locator('.md-edit-list-marker').allTextContents(), ['•', '5.', '6.']);
    assert.equal(await editor.locator('.md-edit-quote').textContent(), '引用内容');
    assert.equal(await editor.locator('.md-edit-rule').textContent(), '');
    assert.equal(await editor.locator('.md-edit-code-line').allTextContents().then(lines => lines.join('').trim()), 'const value = 1;');
    assert.equal(await editor.locator('.md-edit-inline-code').textContent(), 'code');
    assert.equal(await editor.locator('.md-edit-strong').textContent(), '粗体');
    await editor.locator('.md-edit-math .katex').waitFor();
    await editor.locator('.md-edit-table-block table').waitFor();
    assert.equal(await editor.locator('img[alt="图示"]').getAttribute('src'), readImageSource);
    assert.equal(await editor.getByRole('button', { name: 'Edit attachment: 附件' }).textContent(), '附件');
    await editor.press('Control+End');
    await page.keyboard.press('Enter');
    await page.keyboard.insertText('同段新行。');
    const saving = page.waitForResponse(response => response.url().endsWith('/api/editor/document') && response.request().method() === 'PUT');
    await editor.press('Control+s');
    assert.equal((await saving).status(), 200);
    const back = page.getByRole('button', { name: 'Exit editing' });
    await back.click();
    const newLine = reader.locator('p').filter({ hasText: '同段新行。' });
    await newLine.waitFor();
    assert.equal(await newLine.innerText(), '新增内容。\n同段新行。');
    assert.equal(await fs.readFile(file, 'utf8'), original + '\n同段新行。');
    await page.reload();
    await newLine.waitFor();
    assert.equal(await newLine.innerText(), '新增内容。\n同段新行。');
});

test('each additional Enter before an image adds one visible line in editing, preview and reading', { timeout: 25_000 }, async t => {
    const intro = 'See the diagram below.';
    const imageLine = '![Diagram](diagram.png)';
    const original = `${intro}\n${imageLine}`;
    const { file, origin } = await setup(t, original);
    await fs.writeFile(path.join(path.dirname(file), 'diagram.png'), image);
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1320, height: 860 } });
    page.setDefaultTimeout(5000);
    assert.equal((await page.request.post(origin + '/api/auth/login', { data: credentials, headers: { Origin: origin } })).status(), 204);
    await page.goto(origin + '/#file/' + encodeURIComponent(article));
    const reader = page.locator('.markdown-document');
    const editor = page.getByRole('textbox', { name: 'Markdown editor', exact: true });
    const gap = root => root.evaluate(element => {
        const image = element.querySelector('img[alt="Diagram"]');
        const line = element.querySelector('p, .cm-line');
        const text = document.createRange();
        text.selectNode(line.firstChild);
        return image.getBoundingClientRect().top - text.getBoundingClientRect().bottom;
    });
    await reader.locator('img[alt="Diagram"]').evaluate(element => element.decode());
    const beforeReading = await gap(reader);
    await page.getByRole('button', { name: 'Enter editing', exact: true }).click();
    await page.getByRole('button', { name: 'Split view', exact: true }).click();
    await editor.locator('img[alt="Diagram"]').evaluate(element => element.decode());
    await reader.waitFor();
    const beforeEditing = await gap(editor);
    const lineHeight = await editor.evaluate(element => parseFloat(getComputedStyle(element).lineHeight));

    await editor.getByText(intro, { exact: true }).click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await reader.locator('p + p > img').evaluate(element => element.decode());
    const editingGap = await gap(editor);
    const readingGap = await gap(reader);
    assert.ok(editingGap > beforeEditing && readingGap > beforeReading);
    const readingImage = await reader.locator('img[alt="Diagram"]').elementHandle();

    const space = reader.locator('.md-blank-lines');
    for (let lines = 1; lines <= 3; lines++) {
        await page.keyboard.press('Enter');
        assert.ok(Math.abs(await gap(editor) - editingGap - lines * lineHeight) < 1);
        await reader.locator(`.md-blank-lines[style="--md-blank-lines:${lines}"]`).waitFor();
        assert.ok(Math.abs(await gap(reader) - readingGap - lines * lineHeight) < 1);
    }
    assert.equal(await readingImage.evaluate(element => element.isConnected), true);

    const saving = page.waitForResponse(response => response.url().endsWith('/api/editor/document') && response.request().method() === 'PUT');
    await editor.press('Control+s');
    assert.equal((await saving).status(), 200);
    await page.getByRole('button', { name: 'Exit editing', exact: true }).click();
    await space.waitFor();
    assert.ok(Math.abs(await gap(reader) - readingGap - 3 * lineHeight) < 1);
    assert.equal(await fs.readFile(file, 'utf8'), `${intro}\n\n\n\n\n${imageLine}`);
    await page.reload();
    await space.waitFor();
    assert.ok(Math.abs(await gap(reader) - readingGap - 3 * lineHeight) < 1);
});

test('saving an undone image drop cleans its copy and redo restores its bytes', { timeout: 30_000 }, async t => {
    const original = '# Guide\n\nDrop here.';
    const { file, root, origin } = await setup(t, original);
    const other = path.join(root, 'other.md');
    const preview = path.join(root, 'notes', 'images', 'diagram.png');
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1320, height: 860 } });
    page.setDefaultTimeout(5000);
    assert.equal((await page.request.post(origin + '/api/auth/login', { data: credentials, headers: { Origin: origin } })).status(), 204);
    await page.goto(origin + '/#file/' + encodeURIComponent(article));
    await page.getByRole('button', { name: 'Enter editing', exact: true }).click();
    const editor = page.getByRole('textbox', { name: 'Markdown editor', exact: true });
    const save = async (status = 200) => {
        const response = page.waitForResponse(response => response.url().endsWith('/api/editor/document') && response.request().method() === 'PUT');
        await editor.press('Control+s');
        const result = await response;
        assert.equal(result.status(), status, await result.text());
        if (status === 200) await page.getByRole('status').filter({ hasText: /^Saved$/ }).waitFor();
    };
    await editor.evaluate((element, png) => {
        const dataTransfer = new DataTransfer();
        dataTransfer.items.add(new File([new Uint8Array(png)], 'diagram.png', { type: 'image/png' }));
        dataTransfer.items.add(new File([new Uint8Array(png)], 'report.png', { type: 'image/png' }));
        const bounds = element.getBoundingClientRect();
        element.dispatchEvent(new DragEvent('drop', { dataTransfer, clientX: bounds.left + 230, clientY: bounds.top + 70, bubbles: true }));
    }, [...image]);
    const report = path.join(root, 'notes', 'images', 'report.png');
    const reportPreview = editor.getByRole('button', { name: 'Edit image: report.png', exact: true });
    await reportPreview.waitFor();
    await save();
    const saved = await fs.readFile(file, 'utf8');
    assert.match(saved, /images\/report\.png/);
    assert.deepEqual(await fs.readFile(preview), image);
    assert.deepEqual(await fs.readFile(report), image);

    await editor.press('Control+z');
    await reportPreview.waitFor({ state: 'detached' });
    assert.equal(await fs.readFile(file, 'utf8'), saved);
    assert.deepEqual(await fs.readFile(report), image);
    await save();
    assert.equal(await fs.readFile(file, 'utf8'), original);
    for (const asset of [preview, report]) await assert.rejects(fs.stat(asset), { code: 'ENOENT' });

    await editor.press('Control+y');
    await reportPreview.waitFor();
    await editor.locator('img[alt="diagram.png"]').evaluate(element => element.decode());
    await fs.writeFile(report, 'Externally occupied name');
    await save(409);
    assert.equal(await fs.readFile(file, 'utf8'), original);
    assert.equal(await fs.readFile(report, 'utf8'), 'Externally occupied name');
    await assert.rejects(fs.stat(preview), { code: 'ENOENT' });
    await fs.unlink(report);
    await save();
    assert.equal(await fs.readFile(file, 'utf8'), saved);
    assert.deepEqual(await fs.readFile(preview), image);
    assert.deepEqual(await fs.readFile(report), image);

    await fs.writeFile(other, '[Shared report](notes/images/report.png)');
    await fs.writeFile(preview, 'External replacement');
    await editor.press('Control+z');
    await reportPreview.waitFor({ state: 'detached' });
    await save();
    assert.equal(await fs.readFile(preview, 'utf8'), 'External replacement');
    assert.deepEqual(await fs.readFile(report), image);
});

test('file transfers reject non-images while hand-written file links remain editable', { timeout: 25_000 }, async t => {
    const localPath = `D:/project/${'long-source-folder/'.repeat(10)}SourceFile.vue:15`;
    const original = `# Guide\n\nFiles here. [源码位置](${localPath})`;
    const { root, file, origin } = await setup(t, original);
    const reference = path.join(root, 'reference', '报价单.xlsx');
    await fs.mkdir(path.dirname(reference));
    await fs.writeFile(reference, 'original file');
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1320, height: 860 } });
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    page.setDefaultTimeout(5000);
    assert.equal((await page.request.post(origin + '/api/auth/login', { data: credentials, headers: { Origin: origin } })).status(), 204);
    await page.goto(origin + '/#file/' + encodeURIComponent(article));
    const reading = page.locator('#document-preview');
    const localReference = reading.getByText('源码位置', { exact: true });
    const tooltip = page.getByRole('tooltip');
    const heading = reading.getByRole('heading', { name: 'Guide', exact: true });
    await heading.waitFor();
    const initialHeading = await heading.boundingBox();
    await localReference.hover();
    await tooltip.waitFor();
    assert.equal(await tooltip.innerText(), localPath);
    assert.ok((await tooltip.boundingBox()).height > 40, 'long paths wrap within the tooltip');
    assert.deepEqual(await heading.boundingBox(), initialHeading, 'showing the path does not reflow the document');
    assert.equal(await localReference.evaluate(node => getComputedStyle(node).cursor), 'pointer');
    await localReference.click();
    await page.getByText('Path copied to clipboard.', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), localPath);
    await heading.hover();
    await tooltip.waitFor({ state: 'hidden' });
    await page.keyboard.press('Tab');
    await localReference.focus();
    await tooltip.waitFor();
    assert.equal(await tooltip.innerText(), localPath);
    await page.keyboard.press('Escape');
    await tooltip.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Enter editing', exact: true }).click();
    const editor = page.getByRole('textbox', { name: 'Markdown editor', exact: true });
    const layout = page.getByRole('button', { name: 'Split view', exact: true });
    await layout.click();
    assert.equal(await localReference.getAttribute('role'), null);
    await page.evaluate(() => navigator.clipboard.writeText('unchanged'));
    await localReference.click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'unchanged');
    const warning = page.getByRole('alert').filter({ hasText: 'Only image files can be inserted.' });
    const originalText = await editor.innerText();
    assert.equal(await page.getByRole('button', { name: 'Insert file link', exact: true }).count(), 0);
    const insertImage = page.getByRole('button', { name: 'Insert image', exact: true });
    const insertBox = await insertImage.boundingBox();
    const modeBox = await page.getByRole('button', { name: 'Live editing', exact: true }).boundingBox();
    const exitBox = await page.getByRole('button', { name: 'Exit editing', exact: true }).boundingBox();
    assert.ok(modeBox.x < insertBox.x && modeBox.y >= insertBox.y + insertBox.height && insertBox.x < exitBox.x);
    const transferFile = (eventType, target = editor) => target.evaluate((element, eventType) => {
        const dataTransfer = new DataTransfer();
        const uri = 'file:///D:/project/vite.config.js';
        dataTransfer.items.add(new File(['local file'], 'vite.config.js', { type: 'text/javascript' }));
        dataTransfer.setData('text/uri-list', uri);
        dataTransfer.setData('text/plain', uri);
        const event = eventType === 'drop'
            ? new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true })
            : new ClipboardEvent('paste', { clipboardData: dataTransfer, bubbles: true, cancelable: true });
        return element.dispatchEvent(event);
    }, eventType);
    assert.equal(await transferFile('drop'), false);
    await warning.waitFor();
    assert.equal(await editor.innerText(), originalText);
    assert.equal(await transferFile('drop', page.locator('.md-editor-toolbar')), false);
    await page.getByRole('button', { name: 'Source', exact: true }).click();
    assert.equal(await transferFile('paste'), false);
    await warning.waitFor();
    assert.equal((await editor.locator('.cm-line').allTextContents()).join('\n'), original);
    const [picker] = await Promise.all([page.waitForEvent('filechooser'), insertImage.click()]);
    await picker.setFiles(reference);
    await warning.waitFor();
    await page.getByRole('status').filter({ hasText: /^Saved$/ }).waitFor();

    const link = '[报价单.xlsx](../reference/' + encodeURIComponent('报价单.xlsx') + ')';
    await editor.press('Control+End');
    await page.keyboard.insertText('\n\n' + link);
    await warning.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Live editing', exact: true }).click();
    const attachment = editor.getByRole('button', { name: 'Edit attachment: 报价单.xlsx' });
    const previewAttachment = reading.getByRole('link', { name: '报价单.xlsx', exact: true });
    await previewAttachment.hover();
    await tooltip.waitFor();
    assert.equal(await tooltip.innerText(), '../reference/报价单.xlsx');
    await attachment.hover();
    await tooltip.waitFor({ state: 'hidden' });
    assert.ok(!(await attachment.getAttribute('title')), 'the editor does not show a native path tooltip');
    await attachment.click();
    assert.match(await attachment.getAttribute('class'), /md-attachment--sheet/);
    assert.equal(await editor.getByLabel('Path', { exact: true }).inputValue(), '../reference/报价单.xlsx');
    const saved = page.waitForResponse(response => response.url().endsWith('/api/editor/document') && response.request().method() === 'PUT');
    await editor.getByLabel('Path', { exact: true }).press('Control+s');
    const response = await saved;
    assert.equal(response.status(), 200);
    assert.deepEqual(response.request().postDataJSON().resources, []);
    await page.getByRole('status').filter({ hasText: /^Saved$/ }).waitFor();
    assert.equal(await fs.readFile(file, 'utf8'), original + '\n\n' + link);
    assert.deepEqual(await fs.readdir(path.dirname(file)), ['guide.md']);
    await page.getByRole('button', { name: 'Exit editing' }).click();
    await previewAttachment.hover();
    await tooltip.waitFor();
    assert.equal(await tooltip.innerText(), '../reference/报价单.xlsx');
    const download = page.waitForEvent('download');
    await page.getByRole('link', { name: '报价单.xlsx', exact: true }).click();
    assert.equal((await download).suggestedFilename(), '报价单.xlsx');
    assert.equal(await fs.readFile(reference, 'utf8'), 'original file');
});

test('entering live editing and opening resources keep the document visible', { timeout: 25_000 }, async t => {
    const intro = Array.from({ length: 65 }, (_, index) => `Section paragraph ${index + 1}.`).join('\n\n');
    const { root, origin, url } = await setup(t, `# Start\n\n${intro}\n\n## Reference\n\n![Diagram](images/diagram.svg)\n\n[Report](attachments/report.pdf)\n\nAfter the resources.\n\n${intro}`);
    await fs.mkdir(path.join(root, 'notes', 'images'));
    await fs.writeFile(path.join(root, 'notes', 'images', 'diagram.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="660" height="360"><rect width="660" height="360" fill="#2a4265"/></svg>');
    await fs.mkdir(path.join(root, 'notes', 'attachments'));
    await fs.writeFile(path.join(root, 'notes', 'attachments', 'report.pdf'), 'report');
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1320, height: 860 } });
    page.setDefaultTimeout(5000);
    const login = await page.request.post(origin + '/api/auth/login', { data: credentials, headers: { Origin: origin } });
    assert.equal(login.status(), 204);
    const release = Promise.withResolvers();
    await page.route(url, async route => {
        await release.promise;
        await route.continue();
    });
    await page.goto(origin + '/#file/' + encodeURIComponent(article));
    const readingHeading = page.getByRole('heading', { name: 'Reference', exact: true });
    await readingHeading.evaluate(element => element.scrollIntoView({ block: 'start' }));
    const readerBox = await page.locator('main.content').boundingBox();
    const readerHeadingBox = await readingHeading.boundingBox();
    const visibleFrames = await page.evaluateHandle(() => {
        const samples = [];
        const record = () => {
            samples.push([...document.querySelectorAll('.markdown-document, .cm-content')]
                .some(element => element.getClientRects().length && getComputedStyle(element).visibility === 'visible'));
            requestAnimationFrame(record);
        };
        requestAnimationFrame(record);
        return samples;
    });
    const request = page.waitForRequest(url);
    await page.getByRole('button', { name: 'Enter editing', exact: true }).click();
    await request;
    try {
        assert.equal(await readingHeading.isVisible(), true);
        assert.equal(await readingHeading.evaluate(element => element === document.elementFromPoint(
            element.getBoundingClientRect().left + 5, element.getBoundingClientRect().top + 5)), true);
    } finally { release.resolve(); }

    const editor = page.getByRole('textbox', { name: 'Markdown editor', exact: true });
    const diagram = editor.locator('img[alt="Diagram"]');
    await diagram.waitFor();
    await page.waitForFunction(() => document.querySelector('.cm-content img[alt="Diagram"]')?.naturalWidth > 0);
    const heading = await editor.locator('.md-edit-heading-2').filter({ hasText: 'Reference' }).boundingBox();
    const viewport = await page.locator('.md-editor .cm-scroller').boundingBox();
    assert.equal(viewport.y, readerBox.y);
    assert.equal(viewport.height, readerBox.height);
    assert.equal(await page.getByRole('main', { name: 'Preview' }).count(), 0);
    assert.equal(viewport.x + viewport.width, readerBox.x + readerBox.width, 'the editor fills the workspace');
    assert.ok(viewport.x < readerBox.x, 'the editor uses the width released by the file sidebar');
    assert.ok(Math.abs(heading.y - readerHeadingBox.y) < 8, `the heading should stay at the same screen position (${heading.y - readerHeadingBox.y}px)`);
    const frames = await visibleFrames.jsonValue();
    assert.ok(frames.length > 1 && frames.every(Boolean), 'the handoff should have no blank frames');
    const imageFrames = await diagram.evaluateHandle(element => {
        const samples = [];
        const initialHeight = element.getBoundingClientRect().height;
        const record = () => {
            samples.push(element.isConnected && element.getBoundingClientRect().height === initialHeight);
            requestAnimationFrame(record);
        };
        requestAnimationFrame(record);
        return samples;
    });
    const scroll = () => page.locator('.md-editor .cm-scroller').evaluate(element => element.scrollTop);
    const originalScroll = await scroll();
    await diagram.click();
    await editor.getByRole('textbox', { name: 'Path', exact: true }).waitFor();
    assert.ok(Math.abs(await scroll() - originalScroll) < 2);
    await editor.getByRole('button', { name: 'Edit attachment: Report', exact: true }).click();
    assert.equal(await editor.getByRole('textbox', { name: 'Path', exact: true }).inputValue(), 'attachments/report.pdf');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.ok(Math.abs(await scroll() - originalScroll) < 2, 'a visible editing row should not trigger scrolling');
    await editor.getByText('After the resources.', { exact: true }).click();
    await editor.getByRole('textbox', { name: 'Path', exact: true }).waitFor({ state: 'detached' });
    const transitions = await imageFrames.jsonValue();
    assert.ok(transitions.length > 1 && transitions.every(Boolean), 'opening and closing resources should keep the same image and height');
});

test('switching tall images keeps the clicked area in the viewport', { timeout: 25_000 }, async t => {
    const paragraphs = 'Some text to scroll through.\n\n'.repeat(50);
    const { root, origin } = await setup(t, `# Images\n\n${paragraphs}![First](images/first.svg)\n\n![Second](images/second.svg)\n\n${paragraphs}`);
    const images = path.join(root, 'notes', 'images');
    await fs.mkdir(images);
    for (const name of ['first', 'second']) {
        await fs.writeFile(path.join(images, name + '.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="1080"><rect width="480" height="1080" fill="#2a4265"/></svg>');
    }
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1320, height: 860 } });
    page.setDefaultTimeout(5000);
    const login = await page.request.post(origin + '/api/auth/login', { data: credentials, headers: { Origin: origin } });
    assert.equal(login.status(), 204);
    await page.goto(origin + '/#file/' + encodeURIComponent(article));
    const secondReadingImage = page.locator('.markdown-document img[alt="Second"]');
    await secondReadingImage.evaluate(element => element.scrollIntoView({ block: 'start' }));
    await page.getByRole('button', { name: 'Enter editing', exact: true }).click();
    const editor = page.getByRole('textbox', { name: 'Markdown editor', exact: true });
    const first = editor.locator('img[alt="First"]');
    const second = editor.locator('img[alt="Second"]');
    const scroller = page.locator('.md-editor .cm-scroller');
    const pathField = editor.getByRole('textbox', { name: 'Path', exact: true });
    await first.evaluate(element => element.decode());
    await first.evaluate(element => element.scrollIntoView({ block: 'start' }));
    await first.click({ position: { x: 80, y: 80 } });
    assert.equal(await pathField.inputValue(), 'images/first.svg');
    await editor.getByRole('textbox', { name: 'Alt text', exact: true }).fill('Updated first image');
    await second.evaluate(async element => {
        await element.decode();
        const scroll = element.closest('.cm-scroller');
        scroll.scrollTop += element.getBoundingClientRect().top - scroll.getBoundingClientRect().top + 420;
    });
    await page.waitForFunction(() => {
        const element = document.querySelector('.cm-content img[alt="Second"]');
        return element?.getBoundingClientRect().top - element?.closest('.cm-scroller').getBoundingClientRect().top < -350;
    });
    const frames = await scroller.evaluateHandle(element => {
        const sample = () => [element.scrollTop, element.querySelector('img[alt="Second"]')?.getBoundingClientRect().top, element.querySelector('.md-resource-inline-host')?.getBoundingClientRect().height];
        const samples = [sample()];
        const record = () => {
            if (samples.length >= 90) return;
            samples.push(sample());
            requestAnimationFrame(record);
        };
        requestAnimationFrame(record);
        return samples;
    });
    const box = await second.boundingBox();
    await page.mouse.click(box.x + 80, box.y + 550);
    assert.equal(await pathField.inputValue(), 'images/second.svg');
    await page.waitForFunction(samples => samples.length >= 36, frames);
    const samples = await frames.jsonValue();
    assert.ok(samples.every(value => Math.abs(value[0] - samples[0][0]) < 50), `opening the path should not scroll to it (${JSON.stringify(samples.slice(0, 12))})`);
    const layouts = await scroller.evaluate(element => ({ scrollTop: element.scrollTop,
        images: [...element.querySelectorAll('img')].map(image => [image.alt, image.getBoundingClientRect().top]),
        active: document.activeElement.outerHTML.slice(0, 220),
        text: element.querySelector('.cm-content').innerText.slice(0, 800) }));
    assert.ok(layouts.images.some(([alt, y]) => alt === 'Second' && Math.abs(y - box.y) < 50), JSON.stringify(layouts));
    await page.getByRole('button', { name: 'Source', exact: true }).click();
    assert.match(await editor.textContent(), /!\[Updated first image\]\(images\/first\.svg\)/);
    await editor.press('Control+z');
    assert.match(await editor.textContent(), /!\[First\]\(images\/first\.svg\)/);
});

test('split editing hides document tabs and restores them and the reading position on exit', { timeout: 25_000 }, async t => {
    const sections = Array.from({ length: 70 }, (_, index) => `## Section ${index + 1}\n\n` +
        `A paragraph in section ${index + 1}.\n\n- First item of section ${index + 1}\n- Second item of section ${index + 1}`);
    const intro = '# Guide\n\n验证日期为 2026 年 11 月 26 日。\n\n\n\n## 实现内容\n\n![Screenshot](images/screenshot.svg)';
    const { root, origin } = await setup(t, intro + '\n\n' + sections.join('\n\n'));
    await fs.mkdir(path.join(root, 'notes', 'images'));
    await fs.writeFile(path.join(root, 'notes', 'images', 'screenshot.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="350"><rect width="1200" height="350" fill="#dce7f7"/></svg>');
    const tabs = [{ path: article, scrollTop: 0 }];
    for (let index = 0; index < 12; index++) {
        const name = `another open document ${index}.md`;
        await fs.writeFile(path.join(root, name), '# Another document');
        tabs.push({ path: name, scrollTop: 0 });
    }
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, ignoreDefaultArgs: ['--hide-scrollbars'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1320, height: 860 } });
    page.setDefaultTimeout(5000);
    await page.addInitScript(({ article, tabs }) => {
        sessionStorage.setItem('markdown-view.tabs.v1', JSON.stringify({ activePath: article, tabs }));
    }, { article, tabs });
    assert.equal((await page.request.post(origin + '/api/auth/login', { data: credentials, headers: { Origin: origin } })).status(), 204);
    await page.goto(origin + '/#file/' + encodeURIComponent(article));
    const edit = page.getByRole('button', { name: 'Enter editing', exact: true });
    const back = page.getByRole('button', { name: 'Exit editing', exact: true });
    const reader = page.locator('main.content');
    const strip = page.locator('#tabs');
    const overflow = page.locator('#tabs-overflow');
    const readItem = number => reader.getByText(`Second item of section ${number}`, { exact: true });
    await edit.waitFor();
    await page.waitForFunction(() => !document.getElementById('tabs-overflow').hidden);
    const layout = () => page.evaluate(() => {
        const tabs = document.getElementById('tabs');
        return [tabs.clientWidth, tabs.scrollLeft, tabs.querySelector('.tab.active').getBoundingClientRect().x,
            document.querySelector('.document-viewport').getBoundingClientRect().toJSON()];
    });
    const start = await layout();
    const y = async locator => (await locator.boundingBox()).y;
    const scrollTop = locator => locator.evaluate(element => element.scrollTop);
    const sample = async root => {
        const texts = ['Guide', '验证日期为 2026 年 11 月 26 日。', '实现内容'];
        const boxes = await Promise.all(texts.map(text => root.getByText(text, { exact: true }).boundingBox()));
        const image = root.locator('img[alt="Screenshot"]');
        await image.evaluate(element => element.decode());
        boxes.push(await image.boundingBox());
        return boxes;
    };
    const readingBoxes = await sample(reader);
    await edit.click();
    await back.waitFor();
    const splitControl = page.getByRole('button', { name: 'Split view', exact: true });
    assert.equal(await reader.isVisible(), false);
    assert.equal(await splitControl.getAttribute('aria-expanded'), 'false');
    await splitControl.click();
    const splitBoxes = await sample(reader);
    assert.equal(splitBoxes[0].y, readingBoxes[0].y);
    assert.ok(splitBoxes[3].width < readingBoxes[3].width);
    await back.click();
    await edit.waitFor();
    assert.deepEqual(await sample(reader), readingBoxes);

    await readItem(36).evaluate(element => element.scrollIntoView({ block: 'start' }));
    const originalScroll = await scrollTop(reader);
    const originalY = await y(readItem(36));
    assert.ok(originalScroll > 1000);
    const editBox = await edit.boundingBox();
    const readingToolbar = await page.locator('.document-actions').boundingBox();
    assert.equal(editBox.y, readingToolbar.y);
    assert.ok(readingToolbar.x + readingToolbar.width - editBox.x - editBox.width <= 12);
    for (let repeat = 0; repeat < 2; repeat++) {
        await edit.click();
        await back.waitFor();
        const exit = await back.boundingBox();
        const titleBar = await page.locator('.content-toolbar').boundingBox();
        assert.equal(exit.x + exit.width, titleBar.x + titleBar.width);
        assert.equal(exit.y, titleBar.y);
        assert.equal(await page.locator('.document-edit-button').count(), 0);
        assert.equal(await page.locator('.document-actions').getByRole('button', { name: 'Save', exact: true }).count(), 0);
        assert.equal(await strip.isVisible(), false);
        assert.equal(await overflow.isVisible(), false);
        assert.equal(await page.locator('.editing-document-name').innerText(), 'guide.md');
        const split = await layout();
        assert.equal(split[3].top, start[3].top);
        assert.equal(split[3].height, start[3].height);
        assert.ok(split[3].width > start[3].width);
        assert.equal(await reader.isVisible(), false);
        assert.equal(await page.getByRole('separator', { name: 'Resize preview' }).count(), 0);
        await page.waitForFunction(original => {
            const line = [...document.querySelectorAll('.md-editor .cm-line')].find(element =>
                element.textContent.endsWith('Second item of section 36'));
            return line && Math.abs(line.getBoundingClientRect().y - original) < 6;
        }, originalY);
        await back.click();
        await edit.waitFor();
        const actual = await scrollTop(reader);
        assert.ok(Math.abs(actual - originalScroll) <= 1, `round trip ${repeat}: reading scroll ${originalScroll} → ${actual}, reading block ${originalY} → ${await y(readItem(36))}`);
        assert.ok(Math.abs(await y(readItem(36)) - originalY) <= 1, 'the reading block returns to the same position');
        assert.deepEqual(await layout(), start);
    }
    await edit.click();
    await back.waitFor();
    await page.locator('.cm-content .cm-line').filter({ hasText: /Second item of section 38$/ }).click();
    await splitControl.click();
    await page.waitForFunction(() => {
        const editor = document.querySelector('.md-editor .cm-scroller').getBoundingClientRect();
        const preview = document.getElementById('document-preview');
        const renderedLine = [...preview.querySelectorAll('li')].find(node => node.textContent === 'Second item of section 38');
        const editorLine = [...document.querySelectorAll('.cm-line')].find(node => node.textContent.endsWith('Second item of section 38'));
        if (!editorLine || !renderedLine) return false;
        return Math.abs((editorLine.getBoundingClientRect().top - editor.top) -
            (renderedLine.getBoundingClientRect().top - preview.getBoundingClientRect().top)) < 30;
    });
    await readItem(42).evaluate(element => element.scrollIntoView({ block: 'start' }));
    const changedY = await y(readItem(42));
    await back.click();
    await edit.waitFor();
    const restoredY = await y(readItem(42));
    assert.ok(Math.abs(restoredY - changedY) < 6, `reading follows the new position: ${changedY} → ${restoredY}`);
    assert.deepEqual(await layout(), start);
});

test('split preview uses the reading view and shows the unsaved draft and images', { timeout: 30_000 }, async t => {
    const original = '# Guide\n\nBefore.\n\n' + '\n \t\n'.repeat(6) + 'After.\n\n```text\nfirst\n\n\nlast\n```';
    const { file, origin } = await setup(t, original);
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1320, height: 860 } });
    page.setDefaultTimeout(7000);
    assert.equal((await page.request.post(origin + '/api/auth/login', { data: credentials, headers: { Origin: origin } })).status(), 204);
    await page.goto(origin + '/#file/' + encodeURIComponent(article));
    const reading = page.locator('#document-preview');
    const edit = page.getByRole('button', { name: 'Enter editing', exact: true });
    const back = page.getByRole('button', { name: 'Exit editing', exact: true });
    const splitControl = page.getByRole('button', { name: 'Split view', exact: true });
    const readingMode = page.getByText('Reading mode', { exact: true });
    const heading = await reading.getByRole('heading', { name: 'Guide', exact: true }).elementHandle();
    const files = page.locator('#file-sidebar-toggle');
    const sidebar = page.locator('#sidebar');
    const filePreference = () => page.evaluate(() => localStorage.getItem('markdown-view.sidebar-collapsed.v1'));
    const initialPreference = await filePreference();
    assert.equal(await files.getAttribute('aria-expanded'), 'true');
    await readingMode.waitFor();
    await edit.click();
    const divider = page.getByRole('separator', { name: 'Resize preview', exact: true });
    await splitControl.click();
    await divider.waitFor();
    assert.equal(await page.getByText('Preview', { exact: true }).count(), 0);
    assert.equal(await readingMode.count(), 0);
    assert.equal(await reading.getAttribute('aria-label'), 'Preview');
    await sidebar.waitFor({ state: 'hidden' });
    assert.equal(await files.count(), 0);
    assert.equal(await filePreference(), initialPreference);
    const left = Number(await divider.getAttribute('aria-valuenow'));
    const box = await divider.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + 30);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 60, box.y + 30, { steps: 3 });
    await page.mouse.up();
    assert.equal(Number(await divider.getAttribute('aria-valuenow')), left + 60);
    await divider.press('ArrowLeft');
    assert.equal(Number(await divider.getAttribute('aria-valuenow')), left + 44);
    const lastWidth = await divider.getAttribute('aria-valuenow');
    const resizedBox = await divider.boundingBox();
    await page.mouse.move(resizedBox.x + resizedBox.width / 2, resizedBox.y + 30);
    await page.mouse.down();
    await page.mouse.move(resizedBox.x + 280, resizedBox.y + 30, { steps: 5 });
    assert.equal(await page.locator('.document-preview-divider').getAttribute('data-collapse-pending'), 'true');
    await page.mouse.up();
    const expand = page.getByRole('button', { name: 'Expand right pane' });
    await expand.waitFor();
    assert.equal(await reading.isVisible(), false);
    await expand.click();
    await divider.waitFor();
    assert.equal(await divider.getAttribute('aria-valuenow'), lastWidth);
    await page.getByRole('button', { name: 'Source', exact: true }).click();
    const editor = page.getByRole('textbox', { name: 'Markdown editor', exact: true });
    const gap = await editor.locator('.cm-line').filter({ hasText: /^Before\.$/ }).evaluate(line => {
        const after = [...line.parentElement.children].find(element => element.textContent === 'After.');
        const lineHeight = line.getBoundingClientRect().height;
        return (after.getBoundingClientRect().top - line.getBoundingClientRect().bottom) / lineHeight;
    });
    assert.ok(Math.abs(gap - 13) < .1, `source paragraph gap was ${gap} lines`);
    assert.equal((await editor.locator('.cm-line').allTextContents()).join('\n'), original);
    assert.equal(await reading.locator('pre').textContent(), 'first\n\n\nlast\n');

    await editor.press('Control+End');
    await page.keyboard.insertText('\n\n**Draft preview**');
    await reading.locator('strong').getByText('Draft preview', { exact: true }).waitFor();
    await editor.evaluate((element, png) => {
        const data = new DataTransfer();
        data.items.add(new File([new Uint8Array(png)], 'draft.png', { type: 'image/png' }));
        element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, [...image]);
    const previewImage = reading.locator('img[alt="draft.png"]');
    await previewImage.waitFor();
    assert.match(await previewImage.getAttribute('src'), /^blob:/);
    await previewImage.evaluate(element => element.decode());
    assert.equal(await fs.readFile(file, 'utf8'), original);
    assert.equal(await heading.evaluate(element => element.isConnected), true);
    await page.getByRole('status').filter({ hasText: /^Unsaved$/ }).waitFor();

    await back.click();
    await page.getByRole('button', { name: 'Keep editing', exact: true }).click();
    await splitControl.waitFor();
    await divider.waitFor();
    assert.equal(await files.count(), 0);
    await editor.waitFor();
    await page.setViewportSize({ width: 390, height: 790 });
    await divider.waitFor({ state: 'detached' });
    const backToEditor = page.getByRole('button', { name: 'Back to edit', exact: true });
    await backToEditor.waitFor();
    await reading.locator('strong').getByText('Draft preview', { exact: true }).waitFor();
    assert.equal(await editor.isVisible(), false);
    const preview = await reading.boundingBox();
    assert.equal(preview.width, 390);
    await backToEditor.click();
    await editor.waitFor();
    assert.equal(await reading.isVisible(), false);
    assert.equal(await page.getByRole('tablist').count(), 0);
    assert.ok(await page.locator('.md-editor-toolbar').evaluate(node => node.scrollWidth <= node.clientWidth));
    const insertBox = await page.getByRole('button', { name: 'Insert image', exact: true }).boundingBox();
    const modeBox = await page.getByRole('button', { name: 'Live editing', exact: true }).boundingBox();
    assert.ok(modeBox.x < insertBox.x && modeBox.y >= insertBox.y + insertBox.height);
    await back.click();
    await page.getByRole('button', { name: 'Save and leave', exact: true }).click();
    await edit.waitFor();
    await readingMode.waitFor();
    assert.equal(await editor.count(), 0);
    assert.equal(await reading.getAttribute('aria-label'), null);
    assert.equal(await heading.evaluate(element => element.isConnected), true);
    assert.match(await previewImage.getAttribute('src'), /^\/assets\//);
    assert.ok((await fs.readFile(file, 'utf8')).startsWith(original));
    await page.setViewportSize({ width: 1320, height: 860 });
    await edit.click();
    await splitControl.click();
    await divider.waitFor();
    await editor.waitFor();
    await reading.locator('strong').getByText('Draft preview', { exact: true }).waitFor();
    assert.equal(await files.count(), 0);

    await page.reload();
    await splitControl.waitFor();
    assert.equal(await splitControl.getAttribute('aria-expanded'), 'false');
    await splitControl.click();
    await divider.waitFor();
    assert.equal(await divider.getAttribute('aria-valuenow'), lastWidth);
    await editor.waitFor();
    assert.equal(await page.getByRole('tablist').count(), 0);
    assert.equal(await files.count(), 0);
    await reading.locator('strong').getByText('Draft preview', { exact: true }).waitFor();
    await back.click();
    await page.reload();
    await readingMode.waitFor();
    await edit.waitFor();
    assert.equal(await editor.count(), 0);
    assert.equal(await page.getByRole('tablist').isVisible(), true);
    assert.equal(await files.getAttribute('aria-expanded'), 'true');
    assert.equal(await filePreference(), initialPreference);
});

test('the editor pathname loads directly on refresh and respects edit permissions', { timeout: 25_000 }, async t => {
    const relative = '商检 项目/接口 联调/危包证管理开发.md';
    const { origin, url } = await setup(t, '# Guide\n\nSaved content.', relative);
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1320, height: 860 } });
    page.setDefaultTimeout(5000);
    await page.addInitScript(() => Object.defineProperty(window, 'sessionStorage', {
        get() { throw new DOMException('Storage disabled', 'SecurityError'); }
    }));
    assert.equal((await page.request.post(origin + '/api/auth/login', { data: credentials, headers: { Origin: origin } })).status(), 204);
    const baseHash = '#file/' + encodeURIComponent(relative);
    const readingUrl = '/' + baseHash + '#guide';
    const editingUrl = '/edit/' + relative.split('/').map(encodeURIComponent).join('/') + '#guide';
    const edit = page.getByRole('button', { name: 'Enter editing', exact: true });
    const exit = page.getByRole('button', { name: 'Exit editing', exact: true });
    const editor = page.getByRole('textbox', { name: 'Markdown editor', exact: true });
    const pageRoute = () => {
        const { pathname, hash } = new URL(page.url());
        return pathname + hash;
    };

    await page.goto(origin + '/#file/other.md');
    await page.getByRole('heading', { name: 'Other', exact: true }).waitFor();
    await changeDocumentLocation(page, readingUrl);
    await edit.click();
    await editor.waitFor();
    assert.equal(pageRoute(), editingUrl);
    const release = Promise.withResolvers();
    await page.route(url, async route => {
        await release.promise;
        await route.continue();
    });
    const sourceRequest = page.waitForRequest(url);
    try {
        assert.equal((await page.reload({ waitUntil: 'domcontentloaded' })).status(), 200);
        await sourceRequest;
        await page.locator('.editor-opening').getByText('Opening editor…', { exact: true }).waitFor();
        assert.equal(await page.locator('.markdown-document').isVisible(), false);
        assert.equal(await page.getByRole('button', { name: 'Enter editing', exact: true }).isVisible(), false);
    } finally { release.resolve(); }
    await editor.getByText('Saved content.', { exact: true }).waitFor();
    await page.unroute(url);
    assert.equal(pageRoute(), editingUrl);
    await exit.click();
    await edit.waitFor();
    assert.equal(pageRoute(), readingUrl);
    await page.goBack();
    await page.getByRole('heading', { name: 'Other', exact: true }).waitFor();

    await changeDocumentLocation(page, '/' + baseHash + '?mode=edit#guide');
    await editor.waitFor();
    assert.equal(pageRoute(), editingUrl);
    await editor.press('Control+End');
    await page.keyboard.insertText(' Draft.');
    await changeDocumentLocation(page, readingUrl);
    const leave = page.getByRole('dialog', { name: 'Unsaved changes', exact: true });
    await leave.getByRole('button', { name: 'Keep editing', exact: true }).click();
    assert.equal(pageRoute(), editingUrl);
    assert.match(await editor.innerText(), /Saved content\. Draft\./);
    await changeDocumentLocation(page, readingUrl);
    await leave.getByRole('button', { name: 'Discard and leave', exact: true }).click();
    await edit.waitFor();
    assert.equal(pageRoute(), readingUrl);

    await page.route('**/api/capabilities', route => route.fulfill({ json: { edit: false } }));
    await page.goto(origin + editingUrl.replace('#', '?access=readonly#'));
    await page.waitForURL(url => url.pathname + url.hash === readingUrl);
    await page.getByRole('heading', { name: 'Guide', exact: true }).waitFor();
    assert.equal(await editor.count(), 0);
});

test('leaving an edited document protects unsaved changes and returns in reading mode', { timeout: 35_000 }, async t => {
    const original = '# Guide\n\nDraft fixture.';
    const { file, origin } = await setup(t, original);
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1320, height: 860 } });
    page.setDefaultTimeout(5000);
    assert.equal((await page.request.post(origin + '/api/auth/login', { data: credentials, headers: { Origin: origin } })).status(), 204);
    await page.goto(origin + '/#file/' + encodeURIComponent(article));
    const guide = page.getByRole('tab', { name: 'guide.md', exact: false });
    const edit = page.getByRole('button', { name: 'Enter editing', exact: true });
    const editor = page.getByRole('textbox', { name: 'Markdown editor', exact: true });
    const prompt = page.getByRole('dialog', { name: 'Unsaved changes', exact: true });
    const save = prompt.getByRole('button', { name: 'Save and leave', exact: true });
    const discard = prompt.getByRole('button', { name: 'Discard and leave', exact: true });
    const openEditor = async () => { await edit.click(); await editor.waitFor(); };
    const navigateToOther = () => changeDocumentLocation(page, '/#file/other.md');
    const append = async text => { await editor.press('Control+End'); await page.keyboard.insertText(text); };
    await page.getByRole('link', { name: 'other.md', exact: true }).click();
    await page.getByRole('heading', { name: 'Other', exact: true }).waitFor();
    await guide.click();

    await openEditor();
    await navigateToOther();
    await page.getByRole('heading', { name: 'Other', exact: true }).waitFor();
    assert.equal(await prompt.count(), 0);
    await page.reload();
    await page.getByRole('heading', { name: 'Other', exact: true }).waitFor();
    await edit.waitFor();
    assert.equal(await editor.count(), 0);
    await guide.click();
    await edit.waitFor();

    await openEditor();
    await append(' Keep this.');
    const status = page.locator('.document-actions').getByRole('status');
    await status.getByText('Typing…', { exact: true }).waitFor();
    await status.getByText('Unsaved', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Exit editing', exact: true }).click();
    await prompt.getByRole('button', { name: 'Keep editing', exact: true }).click();
    await prompt.waitFor({ state: 'hidden' });
    assert.match(await editor.innerText(), /Keep this/);
    await navigateToOther();
    await prompt.waitFor();
    await page.keyboard.press('Escape');
    await prompt.waitFor({ state: 'hidden' });
    assert.match(await editor.innerText(), /Keep this/);
    await navigateToOther();
    await save.click();
    await page.getByRole('heading', { name: 'Other', exact: true }).waitFor();
    assert.equal(await fs.readFile(file, 'utf8'), original + ' Keep this.');
    await guide.click();
    await edit.waitFor();
    await page.getByText('Draft fixture. Keep this.', { exact: true }).waitFor();

    await openEditor();
    await append(' Discard this.');
    await page.getByRole('button', { name: 'Exit editing', exact: true }).click();
    await discard.click();
    await edit.waitFor();
    assert.equal(await fs.readFile(file, 'utf8'), original + ' Keep this.');

    await openEditor();
    await append(' Local draft.');
    await fs.writeFile(file, '# External update');
    await page.evaluate(() => history.back());
    await save.click();
    await prompt.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Compare versions', exact: true }).waitFor();
    assert.match(await editor.innerText(), /Local draft/);
    assert.match(page.url(), /\/edit\/notes\/guide\.md$/);
    assert.equal(await fs.readFile(file, 'utf8'), '# External update');
});

test('editor margins mark the editing boundary and the blank page accepts a caret', { timeout: 25_000 }, async t => {
    const { origin } = await setup(t, '# Guide\n\nLast line.');
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1584, height: 817 } });
    page.setDefaultTimeout(5000);
    assert.equal((await page.request.post(origin + '/api/auth/login', { data: credentials, headers: { Origin: origin } })).status(), 204);
    await page.goto(origin + '/#file/' + encodeURIComponent(article));
    await page.getByRole('button', { name: 'Enter editing', exact: true }).click();
    const editor = page.getByRole('textbox', { name: 'Markdown editor', exact: true });
    const scroller = page.locator('.md-editor .cm-scroller');
    const split = page.getByRole('button', { name: 'Split view', exact: true });
    const reader = page.locator('main.content');
    const background = locator => locator.evaluate(element => getComputedStyle(element).backgroundColor);
    const focused = () => editor.evaluate(element => document.activeElement === element);

    for (const mode of ['Live editing', 'Source']) {
        await page.getByRole('button', { name: mode, exact: true }).click();
        await page.keyboard.press('Control+Home');
        const paper = await editor.boundingBox();
        const workspace = await scroller.boundingBox();
        const pageColor = await background(editor);
        assert.equal(pageColor, await background(reader));
        assert.notEqual(await background(scroller), pageColor);
        assert.ok(paper.x > workspace.x + 40);
        assert.ok(paper.x + paper.width < workspace.x + workspace.width - 40);
        assert.ok(paper.y + paper.height >= workspace.y + workspace.height - 1);

        const y = workspace.y + workspace.height - 35;
        for (const x of [workspace.x + 30, workspace.x + workspace.width - 30]) {
            await split.focus();
            await page.mouse.move(x, y);
            assert.equal(await scroller.evaluate(element => element.matches(':hover') && getComputedStyle(element).cursor), 'default');
            await page.mouse.click(x, y);
            assert.equal(await focused(), false);
        }
        const inactiveEdge = await editor.evaluate(element => getComputedStyle(element).boxShadow);
        await page.mouse.move(paper.x + 12, y);
        assert.equal(await editor.evaluate(element => element.matches(':hover') && getComputedStyle(element).cursor), 'text');
        await page.mouse.click(paper.x + 12, y);
        assert.equal(await focused(), true);
        assert.notEqual(await editor.evaluate(element => getComputedStyle(element).boxShadow), inactiveEdge);
        assert.deepEqual(await editor.evaluate(() => {
            const selection = document.getSelection();
            return [selection.isCollapsed, selection.anchorNode.textContent, selection.anchorOffset];
        }), [true, 'Last line.', 10]);

        const line = await editor.getByText('Last line.', { exact: true }).boundingBox();
        await page.mouse.move(line.x, line.y + line.height / 2);
        await page.mouse.down();
        await page.mouse.move(paper.x + paper.width - 12, line.y + line.height / 2, { steps: 4 });
        await page.mouse.up();
        assert.equal(await editor.evaluate(() => document.getSelection().toString()), 'Last line.');
    }

    await split.click();
    await reader.waitFor();
    assert.equal(await background(reader), await background(editor));
    await page.setViewportSize({ width: 390, height: 790 });
    await page.getByRole('button', { name: 'Back to edit', exact: true }).click();
    await editor.waitFor();
    assert.ok((await editor.boundingBox()).width >= (await scroller.boundingBox()).width - 20);
});

test('the formatting toolbar preserves selections and inserts editable Markdown on desktop and mobile', { timeout: 45_000 }, async t => {
    const { origin, file } = await setup(t, 'Alpha beta\n\n' + 'Tail paragraph.\n\n'.repeat(42));
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1150, height: 810 }, hasTouch: true });
    page.setDefaultTimeout(6500);
    assert.equal((await page.request.post(origin + '/api/auth/login', { data: credentials, headers: { Origin: origin } })).status(), 204);
    await page.goto(origin + '/#file/' + encodeURIComponent(article));
    const button = name => page.getByRole('button', { name, exact: true });
    const editor = page.getByRole('textbox', { name: 'Markdown editor', exact: true });
    const modes = page.getByRole('group', { name: 'Editor format' });
    const firstLine = editor.locator('.cm-line').first();
    await button('Enter editing').click();
    await modes.waitFor();
    const rail = await modes.boundingBox();
    assert.equal((await button('Live editing').boundingBox()).x, (await button('Source').boundingBox()).x);
    assert.ok((await button('Source').boundingBox()).y > (await button('Live editing').boundingBox()).y);
    await editor.press('Control+End');
    assert.deepEqual(await modes.boundingBox(), rail);

    await editor.press('Control+Home');
    await page.keyboard.press('Control+Shift+ArrowRight');
    await button('Bold').click();
    assert.equal(await editor.evaluate(() => document.activeElement.classList.contains('cm-content')), true);
    assert.equal(await editor.evaluate(() => document.getSelection().toString()), 'Alpha');
    await button('Source').click();
    assert.equal(await firstLine.textContent(), '**Alpha** beta');
    await button('Bold').click();
    assert.equal(await firstLine.textContent(), 'Alpha beta');
    await button('Heading').click();
    await button('Heading 2').press('Enter');
    assert.equal(await firstLine.textContent(), '## Alpha beta');
    await button('Heading').click();
    await button('Heading 3').click();
    assert.equal(await firstLine.textContent(), '### Alpha beta');
    await editor.press('Control+z');
    assert.equal(await firstLine.textContent(), '## Alpha beta');

    await editor.press('Control+End');
    await button('Code block').click();
    await page.keyboard.insertText('const value = 42;');
    await button('Live editing').click();
    await editor.press('Control+End');
    await button('Table').click();
    await page.getByLabel('Columns', { exact: true }).selectOption('3');
    await page.getByLabel('Body rows', { exact: true }).selectOption('3');
    await button('Insert table').click();
    const table = editor.getByRole('table');
    await table.waitFor();
    assert.equal(await table.getByRole('row').count(), 4);
    assert.equal(await table.getByRole('columnheader').count(), 3);
    const tableFits = table => table.evaluate(element => {
        const wrapperWidth = element.parentElement.clientWidth;
        const rowWidth = element.tHead.rows[0].getBoundingClientRect().width;
        return Math.abs(rowWidth - wrapperWidth) <= 2;
    });
    assert.ok(await tableFits(table), 'the cell grid fills the editor text width');
    await table.getByRole('textbox', { name: 'Table row 2, column 1' }).fill('Editable cell');
    await button('Split view').click();
    const reader = page.locator('#document-preview');
    const previewTable = reader.getByRole('table');
    await previewTable.getByRole('cell', { name: 'Editable cell' }).waitFor();
    assert.ok(await tableFits(previewTable), 'the cell grid fills the preview text width');
    await button('Split view').click();

    await page.setViewportSize({ width: 320, height: 720 });
    const canScrollTable = table => table.evaluate(element => {
        const wrapper = element.parentElement;
        wrapper.scrollLeft = 60;
        const scrolled = wrapper.scrollLeft > 0;
        wrapper.scrollLeft = 0;
        return scrolled && document.documentElement.scrollWidth === innerWidth;
    });
    assert.ok(await canScrollTable(table), 'only the table scrolls horizontally in narrow editing mode');
    const toolbar = page.locator('.md-editor-toolbar');
    assert.ok(await toolbar.evaluate(node => node.scrollWidth <= node.clientWidth));
    const moreTools = button('More formatting tools');
    const resultButton = button('View result');
    const moreBounds = await moreTools.boundingBox();
    const resultBounds = await resultButton.boundingBox();
    assert.ok(moreBounds.x + moreBounds.width <= resultBounds.x, 'formatting tools and preview do not overlap');
    assert.ok(await moreTools.evaluate(node => {
        const bounds = node.getBoundingClientRect();
        return [bounds.left + 2, bounds.right - 2].every(x => node.contains(document.elementFromPoint(x, (bounds.top + bounds.bottom) / 2)));
    }), 'the complete formatting button is reachable');
    assert.ok(await button('Insert image').isVisible());
    await editor.press('Control+End');
    await button('More formatting tools').click();
    await button('Checklist').click();
    await page.keyboard.insertText('Follow-up');
    await button('View result').click();
    await reader.getByRole('heading', { level: 2, name: 'Alpha beta' }).waitFor();
    await reader.getByRole('cell', { name: 'Editable cell' }).waitFor();
    assert.ok(await canScrollTable(previewTable), 'only the table scrolls horizontally in narrow preview');
    await reader.getByText('Follow-up', { exact: true }).waitFor();
    assert.equal(await button('Bold').isEnabled(), false);
    await button('Back to edit').click();
    const saving = page.waitForResponse(response => response.url().endsWith('/api/editor/document') && response.request().method() === 'PUT');
    await editor.press('Control+s');
    assert.equal((await saving).status(), 200);
    const saved = await fs.readFile(file, 'utf8');
    assert.match(saved, /```\nconst value = 42;\n```/);
    assert.match(saved, /\| Editable cell \|/);
    assert.match(saved, /- \[ \] Follow-up/);

    await button('Source').click();
    await editor.fill('Alpha first\nBeta second\n\n- [ ] Third line');
    await editor.press('Control+a');
    await button('Bold').click();
    assert.deepEqual(await editor.locator('.cm-line').allTextContents(), ['**Alpha first**', '**Beta second**', '', '- [ ] **Third line**']);
    await button('Bold').click();
    assert.deepEqual(await editor.locator('.cm-line').allTextContents(), ['Alpha first', 'Beta second', '', '- [ ] Third line']);

    await page.setViewportSize({ width: 320, height: 250 });
    await moreTools.click();
    const panel = page.getByRole('group', { name: 'More formatting tools', exact: true });
    assert.ok(await panel.evaluate(node => node.getBoundingClientRect().bottom <= innerHeight && node.scrollHeight > node.clientHeight));
    await panel.getByRole('button', { name: 'Horizontal rule', exact: true }).focus();
    await page.keyboard.press('Escape');
    assert.ok(await moreTools.evaluate(node => node === document.activeElement));
});

test('wrapped lists and tables have the same layout in reading and live editing', { timeout: 25_000 }, async t => {
    const wrapping = '选择候选项后确认代码和名称仍来自同一份参数数据。'.repeat(4);
    const { origin } = await setup(t, '# Guide\n\n' +
        `- **前端仓库**：\`ciq-frt\`\n- ${wrapping}\n\n## 实施要求\n\n` +
        `5. ${wrapping}\n6. 确认参数后继续。\n\n## 验收步骤\n\n` +
        '| 操作 | 预期结果 |\n| --- | --- |\n| 选择义乌 | 代码 `330782` 与名称一致。 |\n| 重新打开 | 已保存的名称保持一致。 |');
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1200, height: 840 } });
    await page.addInitScript(() => localStorage.setItem('markdown-view.editor-split-width.v1', '0.5'));
    page.setDefaultTimeout(7000);
    assert.equal((await page.request.post(origin + '/api/auth/login', { data: credentials, headers: { Origin: origin } })).status(), 204);
    await page.goto(origin + '/#file/' + encodeURIComponent(article));
    const sample = root => root.evaluate(element => {
        const selectors = 'li, .md-edit-list-line, h2, .md-edit-heading-2, th, td';
        const pane = element.closest('.content, .md-editor-stage').getBoundingClientRect();
        return Array.from(element.querySelectorAll(selectors), block => {
            const bounds = block.getBoundingClientRect();
            const style = getComputedStyle(block);
            const textX = bounds.left - pane.left + parseFloat(style.paddingLeft);
            const inset = block.matches('.md-edit-list-line') ? parseFloat(style.paddingTop) : 0;
            return [textX, bounds.y - pane.top + inset, bounds.height - inset];
        });
    });
    const reader = page.locator('.markdown-document');
    const editor = page.locator('.cm-content');
    await reader.locator('table').waitFor();
    const before = await sample(reader);
    await page.getByRole('button', { name: 'Enter editing', exact: true }).click();
    const back = page.getByRole('button', { name: 'Exit editing', exact: true });
    await back.waitFor();
    await page.getByRole('button', { name: 'Split view', exact: true }).click();
    const preview = await sample(reader);
    const after = await sample(editor);
    assert.equal(after.length, preview.length);
    for (let row = 0; row < preview.length; row++) {
        for (let dimension = 0; dimension < preview[row].length; dimension++) {
            assert.ok(Math.abs(after[row][dimension] - preview[row][dimension]) <= 2,
                `block ${row}: ${preview[row]} → ${after[row]}`);
        }
    }
    const table = editor.locator('table');
    const size = await table.boundingBox();
    await editor.getByRole('textbox', { name: 'Table row 2, column 2' }).focus();
    assert.deepEqual(await table.boundingBox(), size, 'focusing an existing cell keeps its dimensions');
    await back.click();
    assert.deepEqual(await sample(reader), before);
});

test('live editing keeps table navigation and renders pasted images and named attachments', { timeout: 35_000 }, async t => {
    const attachmentPath = 'file:///D:/references/' + encodeURIComponent('表格 (附件).xlsx').replace('(', '%28').replace(')', '%29');
    const original = '# Architecture\n\nMake **text** readable, with $x^2$.\n\n| Name | Value |\n| :--- | ---: |\n| Alpha | 1 |\n\n' +
        'Paragraph for checking that the resource editor follows the document.\n\n'.repeat(95) +
        `[表格 (附件).xlsx](${attachmentPath})\n\nEnd.`;
    const { root, file, origin } = await setup(t, original);
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1320, height: 860 } });
    page.setDefaultTimeout(7000);
    const errors = [];
    const dialogs = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', async dialog => { dialogs.push(dialog.message()); await dialog.dismiss(); });
    const login = await page.request.post(origin + '/api/auth/login', { data: credentials, headers: { Origin: origin } });
    assert.equal(login.status(), 204);
    await page.goto(origin + '/#file/' + encodeURIComponent(article));
    await page.getByRole('button', { name: 'Enter editing', exact: true }).click();
    const editor = page.getByRole('textbox', { name: 'Markdown editor', exact: true });
    await editor.waitFor();
    await page.locator('.md-edit-math .katex').waitFor();
    assert.equal(await page.locator('.md-edit-strong').textContent(), 'text');
    const cell = page.getByRole('textbox', { name: 'Table row 3, column 1', exact: true });
    await page.getByRole('textbox', { name: 'Table row 2, column 1', exact: true }).fill('研发 | 交付');
    const firstCell = page.getByRole('textbox', { name: 'Table row 2, column 1', exact: true });
    await firstCell.press('Control+z');
    assert.equal(await firstCell.inputValue(), 'Alpha');
    await firstCell.press('Control+Shift+z');
    assert.equal(await firstCell.inputValue(), '研发 \\| 交付');
    await firstCell.press('Tab');
    const next = page.getByRole('textbox', { name: 'Table row 2, column 2', exact: true });
    assert.equal(await next.evaluate(element => document.activeElement === element), true);
    assert.equal(await cell.count(), 0);
    await next.press('Escape');
    await page.getByRole('button', { name: 'Source', exact: true }).click();
    assert.match(await editor.textContent(), /研发 \\\| 交付/);
    await page.getByRole('button', { name: 'Live editing', exact: true }).click();
    await editor.press('Control+End');
    await editor.evaluate((element, png) => {
        const data = new DataTransfer();
        data.items.add(new File([new Uint8Array(png)], 'Screenshot.png', { type: 'image/png' }));
        data.items.add(new File(['file'], 'Rejected.pdf', { type: 'application/pdf' }));
        element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, [...image]);

    const imageButton = page.getByRole('button', { name: 'Edit image: Screenshot.png', exact: true });
    await imageButton.locator('img').waitFor();
    await page.getByRole('alert').filter({ hasText: 'Only image files can be inserted.' }).waitFor();
    assert.equal(await editor.getByRole('button', { name: 'Edit attachment: Rejected.pdf' }).count(), 0);
    await imageButton.click();
    const inline = editor.locator('.md-resource-inline-host');
    const pathField = inline.getByRole('textbox', { name: 'Path', exact: true });
    assert.equal(await pathField.inputValue(), 'images/Screenshot.png');
    assert.equal(await imageButton.locator('img').count(), 1);
    await pathField.fill('images/reference-shot.png');
    const scroller = page.locator('.md-editor .cm-scroller');
    const endScroll = await scroller.evaluate(element => element.scrollTop);
    assert.ok(endScroll > 1000);
    await scroller.evaluate(element => { element.scrollTop = 0; });
    await page.waitForFunction(() => document.querySelector('.md-editor .cm-scroller').scrollTop < 400);
    await scroller.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await pathField.waitFor();
    assert.equal(await pathField.inputValue(), 'images/reference-shot.png');
    assert.equal(await imageButton.locator('img').count(), 1);
    const end = editor.getByText('End.', { exact: true });
    await end.click();
    await inline.waitFor({ state: 'detached' });
    await editor.press('End');
    await page.keyboard.insertText('！');
    await editor.getByText('End.！', { exact: true }).waitFor();
    await editor.press('Control+z');
    await end.waitFor();
    await imageButton.click();
    assert.equal(await pathField.inputValue(), 'images/reference-shot.png');
    await pathField.press('Control+z');
    await inline.waitFor({ state: 'detached' });
    await imageButton.click();
    assert.equal(await pathField.inputValue(), 'images/Screenshot.png');
    await pathField.press('Control+y');
    await inline.waitFor({ state: 'detached' });
    await imageButton.click();
    assert.equal(await pathField.inputValue(), 'images/reference-shot.png');

    await page.getByRole('button', { name: 'Edit attachment: 表格 (附件).xlsx', exact: true }).click();
    assert.equal(await page.getByLabel('Path', { exact: true }).inputValue(), 'file:///D:/references/表格 (附件).xlsx');
    const attachmentName = inline.getByRole('textbox', { name: 'Display name', exact: true });
    await attachmentName.fill('写错了');
    await attachmentName.press('Control+z');
    await inline.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Edit attachment: 表格 (附件).xlsx', exact: true }).click();
    await attachmentName.fill('报价单');
    await scroller.evaluate(element => { element.scrollTop -= 30; });
    assert.equal(await attachmentName.inputValue(), '报价单');
    assert.equal(await fs.readFile(file, 'utf8'), original);
    await page.getByRole('button', { name: 'Exit editing', exact: true }).click();
    const unsaved = page.getByRole('dialog', { name: 'Unsaved changes', exact: true });
    await unsaved.getByRole('button', { name: 'Keep editing' }).click();
    await attachmentName.waitFor();
    assert.equal(await attachmentName.inputValue(), '报价单');
    const save = page.waitForResponse(response => response.url().endsWith('/api/editor/document') && response.request().method() === 'PUT');
    await attachmentName.press('Control+s');
    assert.equal((await save).status(), 200);
    await page.getByRole('status').filter({ hasText: /^Saved$/ }).waitFor();
    assert.ok((await fs.readFile(file, 'utf8')).includes(`[报价单](${attachmentPath})`));
    assert.deepEqual(await fs.readFile(path.join(root, 'notes', 'images', 'reference-shot.png')), image);
    await assert.rejects(fs.stat(path.join(root, 'notes', 'attachments')), { code: 'ENOENT' });

    const originalAttachment = page.getByRole('button', { name: 'Edit attachment: 表格 (附件).xlsx', exact: true });
    const renamedAttachment = page.getByRole('button', { name: 'Edit attachment: 报价单', exact: true });
    await page.getByRole('button', { name: 'Source', exact: true }).click();
    await editor.press('Control+z');
    assert.match(await editor.textContent(), /images\/reference-shot\.png/);
    assert.doesNotMatch(await editor.textContent(), /mdv-pending/);
    await page.getByRole('button', { name: 'Live editing', exact: true }).click();
    await originalAttachment.waitFor();
    await editor.press('Control+z');
    await imageButton.click();
    assert.equal(await pathField.inputValue(), 'images/Screenshot.png');
    await pathField.press('Control+z');
    await imageButton.waitFor({ state: 'detached' });
    await originalAttachment.waitFor();
    await editor.press('Control+y');
    await originalAttachment.waitFor();
    await editor.press('Control+Shift+z');
    await editor.press('Control+y');
    await renamedAttachment.waitFor();
    await imageButton.click();
    assert.equal(await pathField.inputValue(), 'images/reference-shot.png');
    await end.click();
    await inline.waitFor({ state: 'detached' });
    await page.getByRole('status').filter({ hasText: /^Saved$/ }).waitFor();
    await assert.rejects(fs.stat(path.join(root, 'notes', 'attachments')), { code: 'ENOENT' });

    await page.getByRole('button', { name: 'Exit editing', exact: true }).click();
    const attachment = page.locator('.markdown-document .md-attachment').filter({ hasText: /^报价单$/ });
    await attachment.waitFor();
    assert.equal(await attachment.getAttribute('href'), null);
    assert.match(await attachment.getAttribute('class'), /md-attachment--sheet/);

    await page.getByRole('button', { name: 'Enter editing', exact: true }).click();
    await editor.waitFor();
    await editor.press('Control+End');
    await editor.press('Enter');
    await editor.press('X');
    await fs.writeFile(file, '# External update');
    const stale = page.waitForResponse(response => response.url().endsWith('/api/editor/document') && response.request().method() === 'PUT');
    await editor.press('Control+s');
    assert.equal((await stale).status(), 409);
    await page.getByRole('button', { name: 'Compare versions', exact: true }).click();
    await page.getByRole('region', { name: 'Compare versions' }).getByText('# External update', { exact: true }).waitFor();
    assert.equal(await fs.readFile(file, 'utf8'), '# External update');
    assert.deepEqual(errors, []);
    assert.deepEqual(dialogs, []);
});

