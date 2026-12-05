const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const { createServer } = require('node:net');
const http = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/server');
const { loadWorkspaceConfig, DEFAULT_CONFIG } = require('../src/workspace-config');
const { resolveEditor, launchEditor } = require('../src/external-editor');

const credentials = { username: 'management-test', password: 'fixture password' };

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'md-view-management-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    return root;
}

async function serve(t, root, { config = DEFAULT_CONFIG, authenticated = true, ...options } = {}) {
    const server = createApp(root, authenticated
        ? { ...options, config: { ...config, ...credentials }, signingKey: randomBytes(32) }
        : { ...options, config }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    const url = `http://127.0.0.1:${server.address().port}`;
    let session = {};
    if (authenticated) {
        const login = await fetch(`${url}/api/auth/login`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: JSON.stringify(credentials)
        });
        assert.equal(login.status, 204);
        session = { Cookie: login.headers.getSetCookie()[0].split(';', 1)[0] };
    }
    return {
        url, session,
        get: (route, { headers, ...options } = {}) => fetch(url + route, { ...options, headers: { ...session, ...headers } }),
        post: (action, body, headers = {}) => fetch(`${url}/api/manage/${action}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url, ...session, ...headers }, body: JSON.stringify(body)
        })
    };
}

test('workspace config defaults to English without a mode and leaves complete configurations untouched', async t => {
    const root = await fixture(t);
    const file = path.join(root, '.md', 'config.json');
    assert.deepEqual(await loadWorkspaceConfig(root), DEFAULT_CONFIG);
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), DEFAULT_CONFIG);

    const complete = { ...DEFAULT_CONFIG, language: 'zh-CN', ignoreFolders: ['images', 'node_modules'], editor: { app: 'custom' } };
    const edited = '\uFEFF' + JSON.stringify(complete);
    await fs.writeFile(file, edited);
    assert.deepEqual(await loadWorkspaceConfig(root), complete);
    assert.equal(await fs.readFile(file, 'utf8'), edited);
});

test('startup drops obsolete settings and fills defaults without replacing existing credentials', async t => {
    const root = await fixture(t);
    const dir = path.join(root, '.md');
    const file = path.join(dir, 'config.json');
    await fs.mkdir(dir);
    const legacy = { fileManagement: { create: true, rename: true, delete: true }, editor: { app: 'custom', enabled: true } };
    const custom = { ...DEFAULT_CONFIG, editor: { app: 'custom' } };
    const existing = { ...credentials, language: 'zh-CN', ignoreFolders: ['images', '资料目录'], editor: { app: 'vscode' } };
    for (const [stored, expected] of [
        [legacy, { ...custom, ...credentials }],
        [{ ...legacy, fileManagement: { create: true, rename: true } }, { ...custom, ...credentials }],
        [{ ...legacy, mode: 'view' }, { ...custom, ...credentials }],
        [{ editor: { enabled: false } }, { ...DEFAULT_CONFIG, ...credentials }],
        [{ ignoreFolders: [] }, { ...DEFAULT_CONFIG, ignoreFolders: [], ...credentials }],
        [{ mode: 'view', ...existing }, { ...DEFAULT_CONFIG, ...existing }],
        [{ mode: 'edit', ...existing }, { ...DEFAULT_CONFIG, ...existing }],
        [{}, { ...DEFAULT_CONFIG, ...credentials }]
    ]) {
        const warnings = [];
        const loginRequired = { requireLogin: true };
        await fs.writeFile(file, '\uFEFF' + JSON.stringify({ ...credentials, ...stored }));
        assert.deepEqual(await loadWorkspaceConfig(root, warning => warnings.push(warning), loginRequired), expected);
        assert.deepEqual(warnings, []);
        assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), expected);
        assert.deepEqual(await fs.readdir(dir), ['config.json']);
        const timestamp = new Date('2020-01-01T00:00:00Z');
        await fs.utimes(file, timestamp, timestamp);
        assert.deepEqual(await loadWorkspaceConfig(root, console.warn, loginRequired), expected);
        assert.equal((await fs.stat(file)).mtimeMs, timestamp.getTime());
    }
});

test('invalid workspace configuration fails closed without updating the file', async t => {
    const root = await fixture(t);
    const dir = path.join(root, '.md');
    const file = path.join(dir, 'config.json');
    await fs.mkdir(dir);
    for (const invalid of [
        '{', '{"editor":{"enabled":"true"}}', '{"fileManagement":null}', '{"fileManagement":{"delete":"true"}}',
        '{"editor":{"executable":"cmd.exe"}}', '{"editor":{"path":"relative.exe"}}',
        '{"editor":null}', '{"editor":{"app":"unknown"}}',
        JSON.stringify({ editor: { app: process.execPath } }),
        '{"mode":"admin"}', '{"mode":null}', '{"language":"fr"}',
        ...['images', null, [42], [' '], ['.'], ['..'], ['a/b'], ['a\\b']].map(ignoreFolders => JSON.stringify({ ignoreFolders }))
    ]) {
        const warnings = [];
        await fs.writeFile(file, invalid);
        assert.deepEqual(await loadWorkspaceConfig(root, value => warnings.push(value)), DEFAULT_CONFIG);
        assert.equal(warnings.length, 1);
        assert.equal(await fs.readFile(file, 'utf8'), invalid);
        assert.deepEqual(await fs.readdir(dir), ['config.json']);
    }
});

test('tree scanning prunes configured directory names at every depth, without touching assets', async t => {
    const root = await fixture(t);
    for (const dir of ['Images/deep', 'topics/images', 'topics/images-guide', 'only-with-ignored/images', 'topics/start.md', 'empty']) {
        await fs.mkdir(path.join(root, dir), { recursive: true });
    }
    for (const file of ['Images/deep/ignored.md', 'topics/images/ignored.md', 'only-with-ignored/images/ignored.md', 'topics/start.md/ignored.md', 'topics/images-guide/guide.md']) {
        await fs.writeFile(path.join(root, file), '# Fixture');
    }
    await fs.writeFile(path.join(root, 'start.md'), '# Visible Markdown');
    await fs.writeFile(path.join(root, 'Images', 'diagram.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    const rootPath = await fs.realpath(root);
    const scandir = fs.readdir;
    const reads = t.mock.method(fs, 'readdir', (...args) => scandir(...args));
    const ignoredDirectory = new Set(['images', 'start.md']);
    const flatten = items => items.flatMap(item => [item.path, ...flatten(item.children || [])]);
    const service = await serve(t, root, { config: { ...DEFAULT_CONFIG, ignoreFolders: [...ignoredDirectory] } });
    for (const local of [false, true]) {
        const headers = local ? {} : { Forwarded: 'for=192.0.2.5' };
        const listed = await (await service.get('/api/tree', { headers })).json();
        assert.deepEqual(flatten(listed).sort(), [
            'start.md', 'topics', 'topics/images-guide', 'topics/images-guide/guide.md',
            ...(local ? ['empty', 'only-with-ignored'] : [])
        ].sort());
        const asset = await service.get('/assets/Images/diagram.svg', { headers });
        assert.equal(asset.status, 200);
        assert.match(await asset.text(), /<svg/);
        assert.equal((await service.get('/api/content?path=Images/deep/ignored.md', { headers })).status, 200, 'an ignore list is not an access restriction');
    }
    assert.ok(reads.mock.calls.length > 0);
    for (const call of reads.mock.calls) {
        assert.ok(!path.relative(rootPath, call.arguments[0]).split(path.sep).some(part => ignoredDirectory.has(part.toLowerCase())), `unexpected scan of ${call.arguments[0]}`);
    }
});

test('failed config migration preserves the file and uses the validated settings in memory', async t => {
    const root = await fixture(t);
    const dir = path.join(root, '.md');
    const file = path.join(dir, 'config.json');
    const legacy = '{"mode":"edit"}';
    await fs.mkdir(dir);
    await fs.writeFile(file, legacy);
    const rename = t.mock.method(fs, 'rename', async () => { throw new Error('replacement denied'); });
    const warnings = [];
    assert.deepEqual(await loadWorkspaceConfig(root, value => warnings.push(value)), DEFAULT_CONFIG);
    assert.equal(rename.mock.callCount(), 1);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /replacement denied/);
    await assert.rejects(loadWorkspaceConfig(root, console.warn, { requireLogin: true }), /Could not load or update/);
    assert.equal(await fs.readFile(file, 'utf8'), legacy);
    assert.deepEqual(await fs.readdir(dir), ['config.json']);
});

test('configuration uses a startup snapshot and refuses to provision a linked metadata directory', async t => {
    const root = await fixture(t);
    const config = await loadWorkspaceConfig(root);
    await fs.mkdir(path.join(root, 'images'));
    await fs.writeFile(path.join(root, 'images', 'example.md'), '# Existing document');
    const current = await serve(t, root, { config });
    const configFile = path.join(root, '.md', 'config.json');
    await fs.writeFile(configFile, JSON.stringify({ language: 'zh-CN', ignoreFolders: [] }));
    assert.deepEqual(await (await current.get('/api/tree')).json(), []);
    const previous = await (await current.get('/api/capabilities')).json();
    assert.equal(previous.create, true);
    assert.equal(previous.delete, true);
    const oldPage = await current.get('/');
    assert.equal(oldPage.headers.get('content-language'), 'en');
    await assertViewerLocale(oldPage, 'en', 'Select a file to view');
    async function assertViewerLocale(response, language, title) {
        const html = await response.text();
        assert.ok(html.includes(`<html lang="${language}">`));
        const embedded = html.match(/<script id="viewer-messages" type="application\/json">([^<]+)<\/script>/);
        assert.ok(embedded, 'the React bootstrap receives the server locale');
        assert.equal(JSON.parse(embedded[1]).selectFileTitle, title);
    }
    const restarted = await serve(t, root, { config: await loadWorkspaceConfig(root) });
    const tree = await (await restarted.get('/api/tree')).json();
    assert.deepEqual(tree.map(entry => entry.path), ['images']);
    assert.deepEqual(tree[0].children.map(entry => entry.path), ['images/example.md']);
    const capabilities = await (await restarted.get('/api/capabilities')).json();
    assert.equal(capabilities.create, true);
    assert.equal(capabilities.delete, true);
    for (const route of ['/', '/index.html']) {
        const page = await restarted.get(route, { headers: { 'Accept-Language': 'en-US' } });
        assert.equal(page.status, 200);
        assert.equal(page.headers.get('content-language'), 'zh-CN');
        assert.equal(page.headers.get('cache-control'), 'no-store');
        await assertViewerLocale(page, 'zh-CN', '选择文件阅读');
        const dev = await (await restarted.get('/api/viewer-config')).json();
        assert.equal(dev.language, 'zh-CN');
        assert.equal(dev.messages.selectFileTitle, '选择文件阅读');
    }

    const linked = await fixture(t);
    const elsewhere = await fixture(t);
    await fs.symlink(elsewhere, path.join(linked, '.md'), 'junction');
    const warnings = [];
    assert.deepEqual(await loadWorkspaceConfig(linked, message => warnings.push(message)), DEFAULT_CONFIG);
    assert.equal(warnings.length, 1);
    assert.deepEqual(await fs.readdir(elsewhere), []);
});

test('viewer capabilities do not expose the library path to local or remote clients', async t => {
    const root = await fixture(t);
    const service = await serve(t, root);
    const port = new URL(service.url).port;
    const local = await service.get('/api/capabilities', { headers: { 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal(local.headers.get('cache-control'), 'no-store');
    const capabilities = await local.json();
    assert.equal(capabilities.libraryName, path.basename(root));
    assert.equal('copyPathBase' in capabilities, false);
    assert.equal(capabilities.copyPath, true);
    assert.equal(capabilities.create, true);
    for (const headers of [{ Host: `docs.example.test:${port}` }, { Forwarded: 'for=192.0.2.5' }]) {
        // Use raw HTTP so the supplied Host header reaches the server unchanged.
        const request = http.get(`${service.url}/api/capabilities`, { headers: { ...service.session, ...headers } });
        const [response] = await once(request, 'response');
        let body = '';
        for await (const chunk of response.setEncoding('utf8')) body += chunk;
        assert.equal(response.statusCode, 200);
        const remote = JSON.parse(body);
        assert.equal(remote.libraryName, path.basename(root));
        assert.deepEqual([remote.create, remote.rename, remote.move, remote.delete, remote.edit, remote.copyPath], [false, false, false, false, false, false]);
        assert.equal('copyPathBase' in remote, false, JSON.stringify(headers));
    }
});

test('local management validates origin, paths, types, names, conflicts and native-editor target', async t => {
    const root = await fixture(t);
    const outside = await fixture(t);
    const calls = [];
    await loadWorkspaceConfig(root);
    await fs.writeFile(path.join(root, '.md', 'hidden.md'), '# internal');
    await fs.writeFile(path.join(root, 'read-only.markdown'), '# legacy');
    await fs.writeFile(path.join(root, 'notes.txt'), 'not Markdown');
    await fs.writeFile(path.join(root, 'asset.html'), '<p>Plain asset</p>');
    await fs.writeFile(path.join(outside, 'external.md'), '# external');
    await fs.symlink(outside, path.join(root, 'link'), 'junction');
    await fs.symlink(path.join(root, '.md'), path.join(root, 'metadata-alias'), 'junction');
    const service = await serve(t, root, { editorPath: process.execPath, launchEditor: (...args) => calls.push(args) });
    const create = (directory, type, name) => service.post('create', { directory, type, name });
    const rename = (path, name) => service.post('rename', { path, name });
    const edit = path => service.post('edit', { path });

    assert.deepEqual(await (await service.get('/api/capabilities')).json(), { create: true, rename: true, move: true, delete: true, edit: true, copyPath: true, editorLabel: 'External editor', libraryName: path.basename(root) });
    assert.deepEqual(await (await service.get('/api/capabilities', { headers: { 'X-Forwarded-For': '127.0.0.1' } })).json(),
        { create: false, rename: false, move: false, delete: false, edit: false, copyPath: false, editorLabel: 'External editor', libraryName: path.basename(root) });
    for (const headers of [{ Origin: 'http://elsewhere.test' }, { Origin: '' }, { 'Sec-Fetch-Site': 'cross-site' }, { Forwarded: 'for=127.0.0.1' }]) {
        assert.equal((await service.post('create', { directory: '', type: 'file', name: 'forbidden' }, headers)).status, 403);
    }
    const port = new URL(service.url).port;
    assert.equal((await service.post('create', { directory: '', type: 'file', name: 'forbidden' }, {
        Host: `example.test:${port}`, Origin: `http://example.test:${port}`
    })).status, 403);
    assert.equal((await service.post('create', {}, { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await service.post('create', { name: 'x'.repeat(9000) })).status, 413);
    assert.equal((await service.get('/assets/.md/config.json')).status, 403);
    assert.equal((await service.get('/assets/metadata-alias/config.json')).status, 403);
    assert.equal((await service.get('/api/content?path=metadata-alias%2Fhidden.md')).status, 403);
    assert.equal((await service.get('/assets/asset.html')).headers.get('content-security-policy'), 'sandbox');
    assert.equal((await service.get('/api/content?path=read-only.markdown')).status, 200);
    assert.equal((await edit('read-only.markdown')).status, 400);
    assert.equal((await rename('notes.txt', 'not-allowed')).status, 400);
    const copy = (path, headers) => service.post('document-path', { path }, headers);
    const validPath = await copy('read-only.markdown');
    assert.equal(validPath.status, 200);
    assert.equal(validPath.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await validPath.json(), {
        absolutePath: await fs.realpath(path.join(root, 'read-only.markdown')),
        workspaceRoot: await fs.realpath(root)
    });
    for (const headers of [{ Origin: 'http://elsewhere.test' }, { Forwarded: 'for=127.0.0.1' }]) {
        assert.equal((await copy('read-only.markdown', headers)).status, 403);
    }
    assert.equal((await copy('read-only.markdown', { Cookie: '' })).status, 401);
    for (const invalid of ['../external.md', '.md/hidden.md', 'notes.txt']) {
        assert.equal((await copy(invalid)).status, 400);
    }
    assert.equal((await copy('link/external.md')).status, 403);

    for (const name of ['..', '.md', 'a/b', 'a\\b', 'x.md:stream', 'CON.md', 'LPT¹.md', 'notes.txt', 'bad.', ' trim']) {
        assert.equal((await create('', 'file', name)).status, 400, name);
    }
    assert.equal((await create('', 'upload', 'test.md')).status, 400);
    assert.equal((await create('../outside', 'directory', 'test')).status, 400);
    assert.equal((await create('.md', 'file', 'hidden')).status, 400);
    assert.equal((await create('link', 'file', 'external')).status, 403);
    assert.equal((await edit('link/external.md')).status, 403);
    assert.equal((await edit('missing.md')).status, 404);
    assert.equal((await rename('metadata-alias', 'config-folder')).status, 403);
    assert.equal((await fs.readdir(outside)).length, 1);

    assert.equal((await create('', 'directory', '逻辑笔记')).status, 201);
    const localTree = await (await service.get('/api/tree')).json();
    assert.ok(localTree.some(item => item.name === '逻辑笔记' && item.children.length === 0));
    const sharedTree = await (await service.get('/api/tree', { headers: { 'X-Forwarded-For': '192.0.2.5' } })).json();
    assert.ok(!sharedTree.some(item => item.name === '逻辑笔记' || item.name === '.md'));
    assert.equal((await create('', 'directory', '逻辑笔记')).status, 409);
    const created = await create('逻辑笔记', 'file', '命题演算');
    assert.equal(created.status, 201);
    assert.deepEqual(await created.json(), { path: '逻辑笔记/命题演算.md', type: 'file' });
    await fs.writeFile(path.join(root, '逻辑笔记', '命题演算.md'), '# 命题演算');
    assert.equal((await create('逻辑笔记', 'file', '已有.md')).status, 201);
    assert.equal((await rename('逻辑笔记/命题演算.md', '已有.md')).status, 409);
    assert.equal(await fs.readFile(path.join(root, '逻辑笔记', '已有.md'), 'utf8'), '');
    assert.equal((await rename('逻辑笔记/命题演算.md', '真值表')).status, 200);
    assert.equal((await rename('逻辑笔记', '数学 & 逻辑')).status, 200);
    assert.equal(await fs.readFile(path.join(root, '数学 & 逻辑', '真值表.md'), 'utf8'), '# 命题演算');
    assert.equal((await edit('数学 & 逻辑/真值表.md')).status, 200);
    assert.deepEqual(calls, [[process.execPath, path.join(await fs.realpath(root), '数学 & 逻辑', '真值表.md')]]);
    const concurrent = await Promise.all([create('', 'file', 'same'), create('', 'file', 'same.md')]);
    assert.deepEqual(concurrent.map(response => response.status).sort(), [201, 409]);
    assert.equal((await rename('same.md', 'Same.MD')).status, 200);
    assert.ok((await fs.readdir(root)).includes('Same.MD'));
});

test('moves Markdown and whole folders within the library without merging or overwriting', async t => {
    const root = await fixture(t);
    await fs.mkdir(path.join(root, '原目录', '子目录'), { recursive: true });
    await fs.mkdir(path.join(root, '原目录', 'images'));
    await fs.mkdir(path.join(root, '归档', '原目录'), { recursive: true });
    await fs.mkdir(path.join(root, 'images'));
    await fs.writeFile(path.join(root, '原目录', '讲义.markdown'), 'source');
    await fs.writeFile(path.join(root, '归档', '讲义.markdown'), 'existing');
    await fs.writeFile(path.join(root, '原目录', 'images', 'asset.txt'), 'attachment');
    await fs.writeFile(path.join(root, 'file.txt'), 'plain');
    const service = await serve(t, root);
    const move = (path, directory, headers) => service.post('move', { path, directory }, headers);
    assert.equal((await move('原目录', '归档', { Forwarded: 'for=127.0.0.1' })).status, 403);
    for (const [source, destination, status] of [
        ['原目录', '', 409], ['原目录', '原目录', 409], ['原目录', '原目录/子目录', 409],
        ['原目录', '归档', 409], ['原目录/讲义.markdown', '归档', 409],
        ['原目录', '../outside', 400], ['原目录', 'images', 400],
        ['原目录', 'file.txt', 400], ['原目录', 'missing', 404], ['file.txt', '归档', 400]
    ]) {
        assert.equal((await move(source, destination)).status, status, `${source} → ${destination}`);
    }
    assert.equal(await fs.readFile(path.join(root, '归档', '讲义.markdown'), 'utf8'), 'existing');
    assert.equal(await fs.readFile(path.join(root, '原目录', '讲义.markdown'), 'utf8'), 'source');
    const movedFile = await move('原目录/讲义.markdown', '');
    assert.equal(movedFile.status, 200);
    assert.deepEqual(await movedFile.json(), { path: '讲义.markdown', previousPath: '原目录/讲义.markdown', type: 'file' });
    await assert.rejects(fs.stat(path.join(root, '原目录', '讲义.markdown')), { code: 'ENOENT' });
    await fs.rmdir(path.join(root, '归档', '原目录'));
    const movedFolder = await move('原目录', '归档');
    assert.equal(movedFolder.status, 200);
    assert.deepEqual(await movedFolder.json(), { path: '归档/原目录', previousPath: '原目录', type: 'directory' });
    assert.equal(await fs.readFile(path.join(root, '归档', '原目录', 'images', 'asset.txt'), 'utf8'), 'attachment');
    await assert.rejects(fs.stat(path.join(root, '原目录')), { code: 'ENOENT' });
});

test('the Recycle bin requires a local session, persists, and distinguishes recovery from permanent deletion', async t => {
    const root = await fixture(t);
    const outside = await fixture(t);
    await loadWorkspaceConfig(root);
    await fs.mkdir(path.join(root, 'empty'));
    await fs.mkdir(path.join(root, 'attachments'));
    await fs.writeFile(path.join(root, 'attachments', 'notes.txt'), 'keep');
    await fs.writeFile(path.join(root, 'legacy.markdown'), '# Keep');
    await fs.writeFile(path.join(root, '可删除 & 文件.MD'), '# Recover');
    await fs.writeFile(path.join(outside, 'untouched.md'), '# Outside');
    await fs.symlink(outside, path.join(root, 'linked'), 'junction');
    await fs.symlink(outside, path.join(root, 'attachments', 'nested-link'), 'junction');
    const config = DEFAULT_CONFIG;
    const readOnly = await serve(t, root, { authenticated: false });
    const service = await serve(t, root, { config });
    const forward = { Forwarded: 'for=192.0.2.1' };
    const move = (path, type, headers) => service.post('delete', { path, type }, headers);
    const capabilities = await (await service.get('/api/capabilities')).json();
    assert.equal(capabilities.delete, true);
    assert.equal(capabilities.create, true);
    assert.equal(capabilities.rename, true);
    assert.equal((await (await service.get('/api/capabilities', { headers: forward })).json()).delete, false);
    assert.equal((await readOnly.get('/api/trash')).status, 403);
    assert.equal((await service.get('/api/trash', { headers: forward })).status, 403);
    assert.equal((await readOnly.post('delete', { path: 'empty', type: 'directory' })).status, 403);
    assert.equal((await (await service.get('/api/tree')).json()).some(item => item.path === 'empty'), true);
    assert.equal((await (await readOnly.get('/api/tree')).json()).some(item => item.path === 'empty'), false);
    assert.deepEqual(await (await service.get('/api/trash')).json(), []);
    for (const headers of [forward, { Origin: 'http://elsewhere.test' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
        assert.equal((await move('empty', 'directory', headers)).status, 403);
    }
    for (const [entry, type, status] of [
        ['', 'directory', 400], ['../outside.md', 'file', 400], ['.md', 'directory', 400],
        ['.md/config.json', 'file', 400], ['linked', 'directory', 403], ['linked/untouched.md', 'file', 403],
        ['legacy.markdown', 'file', 400], ['attachments/notes.txt', 'file', 400], ['empty', 'file', 400],
        ['可删除 & 文件.MD', 'directory', 400]
    ]) assert.equal((await move(entry, type)).status, status, entry);

    const trash = path.join(root, '.md', 'trash');
    const moved = async (entry, type) => {
        const response = await move(entry, type);
        assert.equal(response.status, 200);
        const record = await response.json();
        assert.equal(record.path, entry);
        assert.equal(record.type, type);
        await assert.rejects(fs.stat(path.join(root, entry)), { code: 'ENOENT' });
        assert.equal((await move(entry, type)).status, 404);
        return record;
    };
    const file = await moved('可删除 & 文件.MD', 'file');
    const folder = await moved('attachments', 'directory');
    const empty = await moved('empty', 'directory');
    assert.equal(await fs.readFile(path.join(trash, file.id, 'item'), 'utf8'), '# Recover');
    assert.equal(await fs.readFile(path.join(trash, folder.id, 'item', 'notes.txt'), 'utf8'), 'keep');
    assert.equal((await service.get(`/assets/.md/trash/${folder.id}/item/notes.txt`)).status, 403);
    const restarted = await serve(t, root, { config });
    const listed = await restarted.get('/api/trash');
    assert.equal(listed.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await listed.json(), [empty, folder, file]);
    for (const action of ['restore', 'destroy']) {
        assert.equal((await readOnly.post(action, { id: file.id })).status, 403);
        assert.equal((await restarted.post(action, { id: file.id }, forward)).status, 403);
        assert.equal((await restarted.post(action, { id: '../config.json' })).status, 404);
    }
    const target = path.join(root, file.path);
    await fs.writeFile(target, '# New file');
    assert.equal((await restarted.post('restore', { id: file.id })).status, 409);
    assert.equal(await fs.readFile(target, 'utf8'), '# New file');
    await fs.unlink(target);
    assert.equal((await restarted.post('restore', { id: file.id })).status, 200);
    assert.equal(await fs.readFile(target, 'utf8'), '# Recover');
    await assert.rejects(fs.stat(path.join(trash, file.id)), { code: 'ENOENT' });
    assert.equal((await restarted.post('restore', { id: empty.id })).status, 200);
    assert.equal((await fs.stat(path.join(root, 'empty'))).isDirectory(), true);
    assert.equal((await restarted.post('destroy', { id: folder.id })).status, 200);
    assert.equal((await restarted.post('restore', { id: folder.id })).status, 404);
    await assert.rejects(fs.stat(path.join(trash, folder.id)), { code: 'ENOENT' });
    assert.equal(await fs.readFile(path.join(outside, 'untouched.md'), 'utf8'), '# Outside');
    assert.deepEqual(await (await restarted.get('/api/trash')).json(), []);
});

test('restore requires the original parent, and a linked Recycle bin is rejected', async t => {
    const root = await fixture(t);
    const outside = await fixture(t);
    await loadWorkspaceConfig(root);
    await fs.mkdir(path.join(root, 'parent'));
    const note = path.join(root, 'parent', 'note.md');
    await fs.writeFile(note, '# Note');
    const config = DEFAULT_CONFIG;
    const service = await serve(t, root, { config });
    const trash = path.join(root, '.md', 'trash');
    await fs.symlink(outside, trash, 'junction');
    const moveNote = () => service.post('delete', { path: 'parent/note.md', type: 'file' });
    assert.equal((await moveNote()).status, 403);
    assert.equal((await service.get('/api/trash')).status, 403);
    assert.equal(await fs.readFile(note, 'utf8'), '# Note');
    assert.deepEqual(await fs.readdir(outside), []);
    await fs.unlink(trash);
    const moved = await moveNote();
    assert.equal(moved.status, 200);
    const file = await moved.json();
    const folder = await (await service.post('delete', { path: 'parent', type: 'directory' })).json();
    const missing = await service.post('restore', { id: file.id });
    assert.equal(missing.status, 409);
    assert.match((await missing.json()).error, /original folder is missing/);
    assert.equal((await service.post('restore', { id: folder.id })).status, 200);
    assert.equal((await service.post('restore', { id: file.id })).status, 200);
    assert.equal(await fs.readFile(note, 'utf8'), '# Note');
});

test('images follow the Recycle bin while referenced files stay in place', async t => {
    const root = await fixture(t);
    const file = relative => path.join(root, relative);
    const note = 'notes/guide.md';
    const picture = 'notes/images/交付图 (2).png';
    const attachment = 'notes/reference/spec/report.pdf';
    const shared = 'notes/images/shared.png';
    const unowned = 'notes/images/unreferenced.png';
    const linked = 'notes/images/linked';
    const source = '# Guide\n\n![Screenshot][photo]\n\n[Report](reference/spec/report.pdf?v=1#page=2)\n\n' +
        '![Shared](images/shared.png)\n\n![Missing](images/already-deleted.png)\n\n' +
        '![Linked file](images/linked/outside.png)\n\n`![Example](images/unreferenced.png)`\n\n[External](https://example.com/images/outside.png)\n\n' +
        '[photo]: <./images/%E4%BA%A4%E4%BB%98%E5%9B%BE%20%282%29.png>\n';
    for (const [target, content] of [[note, source], [picture, 'image'], [attachment, 'report'], [shared, 'shared'],
        [unowned, 'unreferenced'], ['outside/outside.png', 'outside'], ['other.md', '![Used here too](/notes/images/shared.png)']]) {
        await fs.mkdir(path.dirname(file(target)), { recursive: true });
        await fs.writeFile(file(target), content);
    }
    await fs.symlink(file('outside'), file(linked), 'junction');
    const service = await serve(t, root);
    async function remove(path) {
        const response = await service.post('delete', { path, type: 'file' });
        assert.equal(response.status, 200, await response.clone().text());
        return (await response.json()).id;
    }
    const id = await remove(note);
    for (const relative of [note, picture]) await assert.rejects(fs.stat(file(relative)), { code: 'ENOENT' });
    assert.equal(await fs.readFile(file(attachment), 'utf8'), 'report');
    assert.equal(await fs.readFile(file(shared), 'utf8'), 'shared');
    assert.equal(await fs.readFile(file(unowned), 'utf8'), 'unreferenced');
    assert.equal(await fs.readFile(file('outside/outside.png'), 'utf8'), 'outside');
    const restarted = await serve(t, root);
    await fs.writeFile(file(picture), 'different file');
    const conflict = await restarted.post('restore', { id });
    assert.equal(conflict.status, 409);
    assert.match((await conflict.json()).error, /different picture/);
    assert.equal(await fs.readFile(file(picture), 'utf8'), 'different file');
    await assert.rejects(fs.stat(file(note)), { code: 'ENOENT' });
    await fs.unlink(file(picture));
    assert.equal((await restarted.post('restore', { id })).status, 200);
    assert.equal(await fs.readFile(file(note), 'utf8'), source);
    assert.equal(await fs.readFile(file(picture), 'utf8'), 'image');
    assert.equal(await fs.readFile(file(attachment), 'utf8'), 'report');

    // Both files own the same sibling resource now. Either trashed document can be restored first.
    await fs.writeFile(file('notes/other.md'), '![Used here too](images/shared.png)');
    await fs.unlink(file('other.md'));
    const first = await remove(note);
    const second = await remove('notes/other.md');
    await assert.rejects(fs.stat(file(shared)), { code: 'ENOENT' });
    assert.equal((await restarted.post('restore', { id: first })).status, 200);
    assert.equal((await restarted.post('restore', { id: second })).status, 200);
    assert.equal(await fs.readFile(file(shared), 'utf8'), 'shared');

    const purge = await remove(note);
    const entry = file(`.md/trash/${purge}`);
    const staged = path.join(entry, 'resources');
    const stagedFiles = await fs.readdir(staged);
    assert.equal(stagedFiles.length, 2);
    await fs.unlink(path.join(staged, stagedFiles[0]));
    await fs.writeFile(file(picture), 'new file at the original path');
    assert.equal((await restarted.post('destroy', { id: purge })).status, 200);
    await assert.rejects(fs.stat(entry), { code: 'ENOENT' });
    assert.equal(await fs.readFile(file(attachment), 'utf8'), 'report');
    assert.equal(await fs.readFile(file(picture), 'utf8'), 'new file at the original path');
    assert.equal(await fs.readFile(file(shared), 'utf8'), 'shared');
    assert.deepEqual(await (await restarted.get('/api/trash')).json(), []);
});

test('editor choices require a path for custom and do not fall back from an invalid override', async t => {
    const root = await fixture(t);
    await fs.writeFile(path.join(root, 'doc.md'), '# Note');
    const missing = path.join(root, 'missing.exe');
    const service = await serve(t, root, { editorPath: missing });
    const response = await service.post('edit', { path: 'doc.md' });
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /--editor-path/);
    const config = { ...DEFAULT_CONFIG, editor: { app: 'custom' } };
    const custom = await serve(t, root, { config, launchEditor: () => assert.fail('custom must not fall back to Typora') });
    assert.equal((await (await custom.get('/api/capabilities')).json()).editorLabel, 'External editor');
    const unconfigured = await custom.post('edit', { path: 'doc.md' });
    assert.equal(unconfigured.status, 503);
    assert.match((await unconfigured.json()).error, /custom editor.*--editor-path/);
    const launches = [];
    const configured = await serve(t, root, { config, editorPath: process.execPath, launchEditor: (...args) => launches.push(args) });
    assert.equal((await configured.post('edit', { path: 'doc.md' })).status, 200);
    assert.deepEqual(launches, [[process.execPath, path.join(await fs.realpath(root), 'doc.md')]]);
    const failing = await serve(t, root, { config, editorPath: process.execPath, launchEditor: async () => {
        throw new Error('Native editor could not start');
    } });
    const launchFailure = await failing.post('edit', { path: 'doc.md' });
    assert.equal(launchFailure.status, 503);
    assert.match((await launchFailure.json()).error, /Could not launch the external editor/);
    assert.equal(await resolveEditor(process.execPath), process.execPath);
    await assert.rejects(resolveEditor('Typora.exe'), /absolute path/);
    await assert.rejects(resolveEditor(missing), /was not found/);
});

test('VS Code can be selected in the workspace config without an editor path flag', async t => {
    const root = await fixture(t);
    const install = await fixture(t);
    const bin = path.join(install, 'bin');
    await fs.mkdir(bin);
    const windows = process.platform === 'win32';
    const executable = windows ? path.join(install, 'Code.exe') : path.join(bin, 'code');
    await fs.writeFile(executable, '', { mode: 0o700 });
    if (windows) await fs.writeFile(path.join(bin, 'code.cmd'), '');

    const libraryBin = path.join(root, 'bin');
    await fs.mkdir(libraryBin);
    const libraryExecutable = windows ? path.join(root, 'Code.exe') : path.join(libraryBin, 'code');
    await fs.writeFile(libraryExecutable, '', { mode: 0o700 });
    if (windows) await fs.writeFile(path.join(libraryBin, 'code.cmd'), '');

    const originalPath = process.env.PATH;
    process.env.PATH = [`"${libraryBin}"`, `"${bin}"`].join(path.delimiter);
    t.after(() => {
        if (originalPath === undefined) delete process.env.PATH;
        else process.env.PATH = originalPath;
    });
    // Do not depend on what is installed on the test runner.
    const stat = fs.stat;
    t.mock.method(fs, 'stat', (file, ...args) => {
        if (['code.exe', 'code'].includes(path.basename(file).toLowerCase()) && ![executable, libraryExecutable].includes(file)) {
            return Promise.reject(Object.assign(new Error('Other VS Code installs excluded'), { code: 'ENOENT' }));
        }
        return stat(file, ...args);
    });

    const configPath = path.join(root, '.md', 'config.json');
    const stored = { language: 'zh-CN', editor: { app: 'vscode' } };
    await loadWorkspaceConfig(root);
    await fs.writeFile(configPath, JSON.stringify(stored));
    const config = await loadWorkspaceConfig(root);
    assert.deepEqual(config, { ...DEFAULT_CONFIG, ...stored });
    assert.deepEqual(JSON.parse(await fs.readFile(configPath, 'utf8')), config);
    const doc = '研发 & 笔记.md';
    await fs.writeFile(path.join(root, doc), '# Notes');
    const calls = [];
    const service = await serve(t, root, { config, launchEditor: (...args) => calls.push(args) });
    assert.equal((await (await service.get('/api/capabilities')).json()).editorLabel, 'VS Code');
    assert.equal((await service.post('edit', { path: doc })).status, 200);
    assert.deepEqual(calls, [[executable, path.join(await fs.realpath(root), doc)]]);
    assert.equal(await resolveEditor(process.execPath, 'vscode'), process.execPath);

    await fs.unlink(executable);
    const missing = await serve(t, root, { config, launchEditor: () => assert.fail('VS Code must not fall back to Typora') });
    const response = await missing.post('edit', { path: doc });
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /找不到 VS Code/);
});

test('the real CLI manages workspace config and honors browser and editor options', { timeout: 40000 }, async t => {
    let child;
    t.after(async () => {
        if (!child || child.exitCode !== null || child.signalCode) return;
        const exited = once(child, 'exit');
        child.kill();
        await exited;
    });
    const root = await fixture(t);
    const preload = path.join(root, 'mock-browser.cjs');
    const browserUrlFile = path.join(root, 'opened-browser.txt');
    await fs.writeFile(preload, `
        const { writeFileSync } = require('node:fs');
        require.cache[${JSON.stringify(require.resolve('open'))}] = {
            exports: async url => writeFileSync(${JSON.stringify(browserUrlFile)}, url)
        };
    `);
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const { port } = probe.address();
    await new Promise(resolve => probe.close(resolve));
    const cli = path.join(__dirname, '../bin/doc-server.js');
    async function start(cwd, directoryArgs = [], initialAgentKey) {
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^MD_VIEW_AI_/i.test(key)));
        if (initialAgentKey) env.MD_VIEW_AI_SETUP_KEY = initialAgentKey;
        child = spawn(process.execPath, ['--require', preload, cli, ...directoryArgs, '--host', '127.0.0.1',
            '--port', String(port)], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
        return new Promise((resolve, reject) => {
            let output = '';
            const deadline = setTimeout(() => reject(new Error(`CLI did not start: ${output}`)), 15000);
            child.once('error', reject);
            child.once('exit', () => { clearTimeout(deadline); reject(new Error(`CLI exited: ${output}`)); });
            child.stderr.on('data', data => { output += data; });
            child.stdout.on('data', data => {
                output += data;
                const url = output.match(/Markdown Server running at (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
                if (url) { clearTimeout(deadline); resolve(url); }
            });
        });
    }
    async function login(url, credentials, remember = false) {
        return fetch(`${url}/api/auth/login`, {
            method: 'POST', body: JSON.stringify({ ...credentials, remember }),
            headers: { Origin: url, 'Content-Type': 'application/json' }
        });
    }
    function cookies(response) {
        assert.equal(response.status, 204);
        return response.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ');
    }
    const defaultUrl = await start(root);
    const file = path.join(root, '.md', 'config.json');
    const { username, password, ...initial } = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.deepEqual(initial, DEFAULT_CONFIG);
    assert.match(username, /^reader-[a-f0-9]{12}$/);
    assert.match(password, /^[\w-]{32}$/);
    assert.equal((await fetch(`${defaultUrl}/api/capabilities`)).status, 401);
    assert.equal(await fs.readFile(browserUrlFile, 'utf8'), defaultUrl);
    await fs.unlink(browserUrlFile);
    const originalCookie = cookies(await login(defaultUrl, { username, password }, true));
    const defaults = await (await fetch(`${defaultUrl}/api/capabilities`, { headers: { Cookie: originalCookie } })).json();
    assert.deepEqual([defaults.create, defaults.rename, defaults.delete, defaults.edit], [true, true, true, true]);
    const create = cookie => fetch(`${defaultUrl}/api/manage/create`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Origin: defaultUrl, ...(cookie ? { Cookie: cookie } : {}) },
        body: JSON.stringify({ directory: '', type: 'file', name: 'created without mode' })
    });
    assert.equal((await create()).status, 401);
    assert.equal((await create(originalCookie)).status, 201);
    assert.ok((await fs.stat(path.join(root, 'created without mode.md'))).isFile());
    assert.equal(defaults.editorLabel, 'Typora');
    assert.equal(defaults.libraryName, path.basename(root));
    const legacy = { mode: 'view', fileManagement: { create: true, rename: true, delete: true }, editor: { enabled: true, app: 'typora' } };
    await fs.writeFile(file, JSON.stringify({ ...legacy, username }));
    assert.equal((await login(defaultUrl, { username, password })).status, 204);
    const exited = once(child, 'exit');
    child.kill();
    await exited;
    await fs.writeFile(path.join(root, 'doc.md'), '# Example');
    const initialAgentKey = 'cli-fixture-only';
    const enabledUrl = await start(path.dirname(root), [
        '--dir', path.basename(root), '--editor-path', path.join(root, 'missing.exe'), '--no-open'
    ], initialAgentKey);
    const { username: keptUsername, password: changedPassword, ...upgraded } = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.equal(keptUsername, username);
    assert.match(changedPassword, /^[\w-]{32}$/);
    assert.notEqual(changedPassword, password);
    assert.deepEqual(upgraded, { ...DEFAULT_CONFIG, agent: { ...DEFAULT_CONFIG.agent, apiKey: initialAgentKey } });
    const status = await (await fetch(`${enabledUrl}/api/auth/status`, { headers: { Cookie: originalCookie } })).json();
    assert.deepEqual(status, { enabled: true, authenticated: false });
    await assert.rejects(fs.stat(browserUrlFile), { code: 'ENOENT' });
    assert.equal((await login(enabledUrl, { username, password })).status, 401);
    const active = cookies(await login(enabledUrl, { username, password: changedPassword }));
    assert.deepEqual(await (await fetch(`${enabledUrl}/api/assistant/status`, { headers: { Cookie: active } })).json(), { enabled: true });
    const selected = await (await fetch(`${enabledUrl}/api/capabilities`, { headers: { Cookie: active } })).json();
    assert.equal(selected.libraryName, path.basename(root));
    assert.equal(selected.create, true);
    assert.equal(selected.rename, true);
    assert.equal(selected.delete, true);
    assert.equal(selected.editorLabel, 'External editor');
    const response = await fetch(`${enabledUrl}/api/manage/edit`, {
        method: 'POST', body: '{"path":"doc.md"}', headers: { 'Content-Type': 'application/json', Origin: enabledUrl, Cookie: active }
    });
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /--editor-path executable was not found/);
    const shared = await fetch(`${enabledUrl}/api/share-link?path=doc.md`, { headers: { Cookie: active }, redirect: 'manual' });
    assert.equal(shared.status, 303);
    const publicQuery = new URL(shared.headers.get('Location'), enabledUrl).search;
    const secondExit = once(child, 'exit');
    child.kill();
    await secondExit;
    const updatedAgent = { enabled: false, baseUrl: 'https://example.test/v2', model: 'edited-model', apiKey: 'edited-cli-fixture-only' };
    await fs.writeFile(file, JSON.stringify({ ...upgraded, agent: updatedAgent, username: 'changed user', password: 'a manually changed password' }));
    const rotatedUrl = await start(root, [], initialAgentKey);
    assert.equal((await login(rotatedUrl, { username, password: changedPassword })).status, 401);
    const rotatedCookie = cookies(await login(rotatedUrl, { username: 'changed user', password: 'a manually changed password' }));
    assert.deepEqual(await (await fetch(`${rotatedUrl}/api/assistant/status`, { headers: { Cookie: rotatedCookie } })).json(), { enabled: false });
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).agent, updatedAgent);
    assert.equal((await fetch(`${rotatedUrl}/api/shared/content${publicQuery}`)).status, 200);
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).password, 'a manually changed password');
    const thirdExit = once(child, 'exit');
    child.kill();
    await thirdExit;
    await fs.writeFile(file, '{"username":"do not log this", "password": }');
    await assert.rejects(start(root), /CLI exited:.*Could not start Markdown Server/s);
    assert.match(await fs.readFile(file, 'utf8'), /^\{"username"/);
});

test('native launch passes a Unicode path containing spaces and shell characters as one argument', async t => {
    const root = await fixture(t);
    const received = path.join(root, 'received.json');
    const entry = path.join(root, '逻辑 & 文档.md');
    await fs.writeFile(entry, `require('node:fs').writeFileSync(${JSON.stringify(received)}, JSON.stringify(process.argv));`);
    await launchEditor(process.execPath, entry);
    for (let i = 0; i < 80; i++) {
        try {
            const args = JSON.parse(await fs.readFile(received, 'utf8'));
            assert.deepEqual(args, [process.execPath, entry]);
            return;
        } catch (error) {
            if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
        }
        await delay(25);
    }
    assert.fail('The native child never reported its argument.');
});
