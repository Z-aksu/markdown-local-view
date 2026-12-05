const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { createApp } = require('../src/server');
const { DEFAULT_CONFIG } = require('../src/workspace-config');

test('folder share tokens authorize exactly one visible Markdown subtree and its linked assets', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mdv-folder-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const folder = '团队/共享 #100%';
    const sibling = `${folder}-私有`;
    const start = `${folder}/README.md`;
    const detail = `${folder}/子目录/明细.markdown`;
    const write = async (relative, data) => {
        const file = path.join(root, relative);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, data);
    };
    const article = [
        '# Shared start', '', '[Inside](子目录/明细.markdown#section)', '',
        `[Sibling](../${encodeURIComponent('共享 #100%-私有')}/private.md)`, '',
        `[Workspace absolute](/${folder.split('/').map(encodeURIComponent).join('/')}/子目录/明细.markdown)`, '',
        `![Outside image](../${encodeURIComponent('共享 #100%-私有')}/private.svg)`, '',
        '![Inside image](images/示例%20%23%25.svg)', '', '![Raw Markdown](README.md)', '',
        '[Hidden](.hidden/hidden.md)', '', '[Ignored](images/ignored.md)', '',
        '![Alias](alias/private.svg)', ''
    ].join('\n');
    await write(start, article);
    await write(detail, '# Shared detail');
    await write(`${sibling}/private.md`, '# Private');
    await write(`${sibling}/private.svg`, '<svg xmlns="http://www.w3.org/2000/svg"><title>private</title></svg>');
    await write(`${folder}/.hidden/hidden.md`, '# Hidden');
    await write(`${folder}/images/ignored.md`, '# Ignored');
    await write(`${folder}/images/示例 #%.svg`, '<svg xmlns="http://www.w3.org/2000/svg"><title>shared</title></svg>');
    await write(`${folder}/images/unlinked.svg`, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    await fs.mkdir(path.join(root, 'empty'));
    await fs.symlink(path.join(root, sibling), path.join(root, folder, 'alias'), 'junction');
    await fs.symlink(path.join(root, folder, '子目录'), path.join(root, folder, 'internal-alias'), 'junction');

    const credentials = { username: 'folder-account', password: 'folder-password' };
    const app = createApp(root, { config: { ...DEFAULT_CONFIG, ...credentials }, signingKey: randomBytes(32) });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
        app.locals.closeLivePreview();
        return new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = (route, options) => fetch(new URL(route, base), options);
    const mint = (kind, file, session) => get(`/api/${kind}?${new URLSearchParams({ path: file })}`,
        { redirect: 'manual', headers: session ? { Cookie: session } : {} });
    const login = await get('/api/auth/login', {
        method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials)
    });
    assert.equal(login.status, 204);
    const session = login.headers.getSetCookie()[0].split(';')[0];
    assert.equal((await mint('share-folder-link', folder)).status, 401);
    for (const invalid of ['', '团队/..', '团队/共享 #100%/.hidden', `${folder}/images`, `${folder}/alias`, start]) {
        assert.equal((await mint('share-folder-link', invalid, session)).status, 404, invalid);
    }
    const readLink = async (kind, file) => {
        const response = await mint(kind, file, session);
        assert.equal(response.status, 303);
        const link = new URL(response.headers.get('Location'), base);
        assert.equal(link.pathname, '/share');
        return link;
    };
    const link = await readLink('share-folder-link', folder);
    const token = link.searchParams.get('token');
    assert.equal(link.searchParams.get('folder'), folder);
    assert.match(token, /^[\w-]{43}$/);
    assert.equal((await get(link)).headers.get('Referrer-Policy'), 'no-referrer');
    assert.equal((await get(`/api/trash${link.search}`)).status, 401);
    assert.equal((await get(`/api/manage/create${link.search}`, {
        method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' },
        body: JSON.stringify({ directory: folder, type: 'file', name: 'Not writable by share viewers' })
    })).status, 401);
    const api = (resource, params, options) => get(`/api/shared/folder/${resource}?${new URLSearchParams({ folder, token, ...params })}`, options);
    const treeResponse = await api('tree');
    assert.equal(treeResponse.status, 200);
    const tree = await treeResponse.json();
    assert.deepEqual(tree.map(item => item.path).toSorted(), [start, `${folder}/子目录`].toSorted());
    assert.deepEqual(tree.find(item => item.type === 'directory').children.map(item => item.path), [detail]);
    assert.equal((await api('tree', {}, { headers: { 'If-None-Match': treeResponse.headers.get('ETag') } })).status, 304);
    const empty = await readLink('share-folder-link', 'empty');
    assert.deepEqual(await (await api('tree', Object.fromEntries(empty.searchParams))).json(), []);

    const body = await api('content', { path: start });
    assert.equal(body.status, 200);
    const { html } = await body.json();
    assert.ok(html.includes(`#file/${encodeURIComponent(detail)}#section`));
    assert.ok(html.includes(`href="#file/${encodeURIComponent(detail)}"`));
    for (const label of ['Sibling', 'Hidden', 'Ignored']) {
        assert.ok(html.includes(label));
        assert.ok(!html.includes(`>${label}</a>`));
    }
    assert.doesNotMatch(html, /Outside image|Raw Markdown/);
    assert.match((await (await api('content', { path: detail })).json()).html, /Shared detail/);
    assert.equal((await api('content', { path: start }, { headers: { 'If-None-Match': body.headers.get('ETag') } })).status, 304);

    const paths = [`${sibling}/private.md`, `${folder}/../${path.basename(sibling)}/private.md`,
        `${folder}/%2e%2e/private.md`, `${folder}\\子目录\\明细.markdown`, `${folder}/alias/private.md`,
        `${folder}/internal-alias/明细.markdown`, `${folder}/.hidden/hidden.md`, `${folder}/images/ignored.md`,
        `${folder}/images/示例 #%.svg`, `/${start}`];
    for (const requested of paths) {
        assert.equal((await api('content', { path: requested })).status, 404, requested);
    }
    assert.equal((await api('tree', { folder: sibling })).status, 404);
    assert.equal((await api('tree', { token: '' })).status, 404);
    const articleToken = (await readLink('share-link', start)).searchParams.get('token');
    assert.equal((await api('content', { path: start, token: articleToken })).status, 404);
    assert.equal((await get(`/api/shared/content?${new URLSearchParams({ path: start, token })}`)).status, 404);
    assert.equal((await get('/api/tree')).status, 401);
    assert.equal((await get(`/api/content?${new URLSearchParams({ path: start })}`)).status, 401);

    const assetLinks = [...html.matchAll(/src="([^"]+)"/g)].map(match => new URL(match[1].replaceAll('&amp;', '&'), base));
    const image = assetLinks.find(asset => asset.searchParams.get('path') === `${folder}/images/示例 #%.svg`);
    const alias = assetLinks.find(asset => asset.searchParams.get('path') === `${folder}/alias/private.svg`);
    assert.ok(image);
    const asset = await get(image);
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get('Content-Security-Policy'), 'sandbox');
    assert.match(await asset.text(), /<title>shared<\/title>/);
    assert.ok(alias);
    assert.equal((await get(alias)).status, 404);
    for (const target of [`${folder}/images/unlinked.svg`, `${sibling}/private.svg`, start]) {
        const assetToken = image.searchParams.get('token');
        assert.equal((await api('asset', { path: target, token: assetToken })).status, 404);
        assert.equal((await api('asset', { path: target })).status, 404);
    }
    assert.equal((await api('asset', { path: `${folder}/images/示例 #%.svg` })).status, 404);

    await write(`${folder}/new.md`, '# New');
    const updated = await api('tree', {}, { headers: { 'If-None-Match': treeResponse.headers.get('ETag') } });
    assert.equal(updated.status, 200);
    assert.ok((await updated.json()).some(item => item.name === 'new.md'));
    await write(start, '# Changed');
    assert.match((await (await api('content', { path: start }, { headers: { 'If-None-Match': body.headers.get('ETag') } })).json()).html, /Changed/);
    await fs.rename(path.join(root, folder), path.join(root, 'renamed'));
    await fs.symlink(path.join(root, 'renamed'), path.join(root, folder), 'junction');
    assert.equal((await api('tree')).status, 404);
    assert.equal((await api('content', { path: start })).status, 404);
    assert.equal((await get(image)).status, 404);
});
