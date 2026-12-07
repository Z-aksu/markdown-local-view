const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { createApp } = require('../src/server');
const { DEFAULT_CONFIG } = require('../src/workspace-config');

async function service(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'md-view-auth-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const credentials = { username: 'account-not-for-guests', password: 'password-not-for-guests' };
    await fs.writeFile(path.join(root, 'public.md'), '# Shared\n![asset](image.svg)\n![raw Markdown](other.md)\n![config](.md/config.json)');
    await fs.writeFile(path.join(root, 'other.md'), '# Private');
    await fs.writeFile(path.join(root, 'image.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    const app = createApp(root, { config: { ...DEFAULT_CONFIG, ...credentials }, signingKey: randomBytes(32) });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { app.locals.closeLivePreview(); return new Promise(resolve => server.close(resolve)); });
    const url = `http://127.0.0.1:${server.address().port}`;
    const get = (route, options) => fetch(url + route, options);
    const post = (route, body, headers = {}) => get(`/api/auth/${route}`, {
        method: 'POST', body: body && JSON.stringify(body), headers: { Origin: url, 'Content-Type': 'application/json', ...headers }
    });
    return { url, get, post, credentials };
}

const pairs = (response) => response.headers.getSetCookie().map(cookie => cookie.split(';', 1)[0]);

test('authentication gates library data, keeps the remembered device separate, and scopes public shares', async t => {
    const { get, post, credentials, url } = await service(t);
    const paths = ['/api/tree', '/api/content?path=other.md', '/api/content/events?path=other.md',
        '/api/capabilities', '/api/trash', '/api/share-link?path=public.md', '/assets/image.svg'];
    for (const route of paths) assert.equal((await get(route)).status, 401, route);
    assert.equal((await get('/api/manage/delete', { method: 'POST' })).status, 401);
    for (const route of ['/', '/index.html', '/edit/public.md', '/share', '/api/viewer-config', '/api/auth/status']) {
        const response = await get(route);
        assert.equal(response.status, 200);
        const body = await response.text();
        assert.ok(!body.includes(credentials.password) && !body.includes(credentials.username));
    }
    assert.equal((await post('login', credentials, { Origin: 'https://elsewhere.example' })).status, 403);
    assert.equal((await post('login', credentials, { 'Sec-Fetch-Site': 'same-site' })).status, 403);
    assert.equal((await post('login', { ...credentials, password: 'invalid' })).status, 401);
    const login = await post('login', { ...credentials, remember: true });
    assert.equal(login.status, 204);
    assert.match(login.headers.getSetCookie()[0], /Path=\/; HttpOnly; SameSite=Strict/i);
    assert.match(login.headers.getSetCookie()[1], /Max-Age=2592000; Path=\/api\/auth; .*HttpOnly; SameSite=Strict/i);
    const [session, remembered] = pairs(login);
    assert.equal((await get('/api/content?path=other.md', { headers: { Cookie: remembered } })).status, 401);
    assert.equal((await get('/api/content?path=other.md', { headers: { Cookie: session } })).status, 200);
    const asset = await get('/assets/image.svg', { headers: { Cookie: session } });
    assert.equal(asset.headers.get('Cache-Control'), 'no-store');
    assert.equal(asset.headers.get('Content-Security-Policy'), 'sandbox');

    const redirect = await get('/api/share-link?path=public.md', { headers: { Cookie: session }, redirect: 'manual' });
    assert.equal(redirect.status, 303);
    const destination = new URL(redirect.headers.get('Location'), url);
    assert.equal(destination.pathname, '/share');
    const article = await get(`/api/shared/content${destination.search}`);
    const { html } = await article.json();
    assert.equal(article.status, 200);
    assert.ok(!html.includes('other.md') && !html.includes('.md/config.json'));
    const resource = html.match(/src="([^\"]+)"/)[1].replace('&amp;', '&');
    const publicAsset = await get(resource);
    assert.equal(publicAsset.status, 200);
    assert.equal(publicAsset.headers.get('Content-Security-Policy'), 'sandbox');
    assert.equal((await get(resource.replace('image.svg', 'other.md'))).status, 404);
    assert.equal((await get(resource.replace('image.svg', 'different.svg'))).status, 404);
    assert.equal((await get(`/api/shared/content${destination.search.replace('public.md', 'other.md')}`)).status, 404);
    assert.equal((await get('/api/shared/content?path=public.md')).status, 404);
    assert.equal((await get(`/api/shared/content${destination.search}`, { headers: { 'If-None-Match': article.headers.get('ETag') } })).status, 304);

    assert.equal((await post('logout', null, { Cookie: session })).status, 204);
    assert.equal((await get('/api/tree', { headers: { Cookie: session } })).status, 401);
    assert.deepEqual(await (await get('/api/auth/status', { headers: { Cookie: remembered } })).json(), {
        enabled: true, authenticated: false, rememberedUsername: credentials.username
    });
    const retry = { username: credentials.username, useRemembered: true, remember: true };
    assert.equal((await post('login', retry, { Cookie: `${remembered}a` })).status, 401);
    const resume = await post('login', retry, { Cookie: remembered });
    assert.equal(resume.status, 204);
    assert.equal((await get('/api/tree', { headers: { Cookie: pairs(resume)[0] } })).status, 200);
    assert.match((await post('forget')).headers.get('Set-Cookie'), /Path=\/api\/auth; Expires=Thu, 01 Jan 1970/);
});

test('login rejects malformed JSON without echoing it and limits repeated incorrect attempts', async t => {
    const { get, post, credentials, url } = await service(t);
    const invalid = await get('/api/auth/login', {
        method: 'POST', headers: { Origin: url, 'Content-Type': 'application/json' }, body: '{"bad secret":}'
    });
    assert.equal(invalid.status, 400);
    assert.doesNotMatch(await invalid.text(), /bad secret/);
    for (let attempt = 0; attempt < 10; attempt++) assert.equal((await post('login', { username: credentials.username })).status, 401);
    const limited = await post('login', credentials);
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('Retry-After')) > 0);
});
