const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { createApp, isMarkdownFile } = require('../src/server');
const { createAssistant } = require('../src/assistant/service');
const { settings } = require('../src/assistant/codex');
const { DEFAULT_CONFIG, loadWorkspaceConfig } = require('../src/workspace-config');

const account = { username: 'ai-test', password: 'fixture password' };
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAwAAAAMCAIAAADZF8uwAAAAE0lEQVR4nGNQLDxHEDGMKhqMigBeccYBhIhcewAAAABJRU5ErkJggg==';

async function fixture(t, runner) {
    const temp = await fs.realpath(os.tmpdir());
    const root = await fs.mkdtemp(path.join(temp, 'md-ai-service-'));
    await fs.mkdir(path.join(root, 'notes'));
    await fs.writeFile(path.join(root, 'notes', 'README.md'), '\ufeff# Original\r\n\r\nA note.\r\n');
    await fs.writeFile(path.join(root, 'README.md'), '# Other note\n');
    let assistant;
    const serverList = [];
    t.after(async () => {
        for (const server of serverList) if (server.listening) await new Promise(resolve => server.close(resolve));
        await assistant?.close();
        const resolved = await fs.realpath(root);
        if (path.dirname(resolved) === temp && path.basename(resolved).startsWith('md-ai-service-')) await fs.rm(resolved, { recursive: true, force: true });
    });
    return { root, async start({ enabled = true } = {}) {
        await assistant?.close();
        assistant = enabled ? await createAssistant(root, { isMarkdown: isMarkdownFile, runner }) : null;
        const app = createApp(root, { config: { ...DEFAULT_CONFIG, ...account }, signingKey: randomBytes(32), assistant });
        const server = app.listen(0, '127.0.0.1');
        await once(server, 'listening');
        serverList.push(server);
        const base = `http://127.0.0.1:${server.address().port}`;
        const login = await fetch(base + '/api/auth/login', {
            method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify(account)
        });
        assert.equal(login.status, 204);
        const Cookie = login.headers.getSetCookie()[0].split(';')[0];
        const get = (url, headers) => fetch(base + url, { headers: { Cookie, ...headers } });
        const post = (url, body, headers) => fetch(base + url, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, Cookie, ...headers }, body: JSON.stringify(body)
        });
        const history = async (name, session) => (await get('/api/assistant/history?' + params(name, session))).json();
        const sessions = async (name, cursor) => result(await get('/api/assistant/sessions?' + params(name, null, cursor ? { cursor } : {})));
        return { base, get, post, history, sessions, close: () => new Promise(resolve => server.close(resolve)) };
    } };
}

const params = (name, session, extra = {}) => new URLSearchParams({ path: name, ...(session ? { session } : {}), ...extra });
async function finished(app, name, session) {
    for (let n = 0; n < 150; n++) {
        const history = await app.history(name, session);
        const turn = history.turns.at(-1);
        if (turn?.status !== 'running') return turn;
        await delay(28);
    }
    assert.fail('model did not finish');
}

const result = async response => {
    const data = await response.json();
    assert.ok(response.ok, JSON.stringify(data));
    return data;
};

test('assistant settings require a key and an HTTPS endpoint', () => {
    assert.equal(settings({}), null);
    assert.throws(() => settings({ MD_VIEW_AI_ENABLED: '1' }));
    assert.throws(() => settings({ MD_VIEW_AI_ENABLED: '1', MD_VIEW_AI_API_KEY: 'fixture', MD_VIEW_AI_BASE_URL: 'http://example.org' }));
    const config = settings({ MD_VIEW_AI_ENABLED: 'true', MD_VIEW_AI_API_KEY: 'fixture' });
    assert.equal(config.baseUrl, 'https://api.ai-bro.net/v1');
    assert.equal(config.model, 'gpt-6.2-astra');
});

test('startup fills agent defaults and reloads edited server-only settings without overwriting them', async t => {
    const { root } = await fixture(t, async () => { throw new Error('unexpected model request'); });
    const initial = await loadWorkspaceConfig(root, assert.fail, { requireLogin: true });
    assert.deepEqual(initial.agent, { enabled: true, baseUrl: 'https://api.ai-bro.net', apiKey: '', model: 'gpt-6.2-astra' });
    const file = path.join(root, '.md', 'config.json');
    const agent = { baseUrl: 'https://gateway.example/v2', apiKey: 'fixture-only-not-a-real-key', model: 'fixture-model' };
    await fs.writeFile(file, JSON.stringify({ ...initial, agent }));
    const reloaded = await loadWorkspaceConfig(root, assert.fail, { requireLogin: true });
    assert.deepEqual(reloaded.agent, { ...agent, enabled: true });
    assert.deepEqual(settings({}, reloaded.agent), agent);
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), reloaded);
    assert.equal(settings({}, { ...reloaded.agent, enabled: false }), null);
});

test('startup persists a one-time setup key without overwriting an edited or cleared key', async t => {
    const { root } = await fixture(t);
    const file = path.join(root, '.md', 'config.json');
    const initialAgentKey = 'first-run-fixture-only';
    const load = (key = initialAgentKey) => loadWorkspaceConfig(root, assert.fail, { requireLogin: true, initialAgentKey: key });
    const initial = await load();
    assert.equal(initial.agent.apiKey, initialAgentKey);
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).agent.apiKey, initialAgentKey);
    assert.equal(settings({}, (await load('')).agent).apiKey, initialAgentKey);

    for (const apiKey of ['manually-edited-fixture-only', '']) {
        const agent = { enabled: true, baseUrl: 'https://example.test/v1', model: 'edited-model', apiKey };
        const text = JSON.stringify({ ...initial, agent });
        await fs.writeFile(file, text);
        assert.deepEqual((await load()).agent, agent);
        assert.equal(await fs.readFile(file, 'utf8'), text);
    }

    await fs.writeFile(file, JSON.stringify({ username: initial.username, password: initial.password, language: 'zh-CN' }));
    const upgraded = await load();
    assert.equal(upgraded.agent.apiKey, initialAgentKey);
    assert.equal(upgraded.language, 'zh-CN');
    assert.equal(upgraded.password, initial.password);
});

test('assistant gates private resources, keeps document sessions isolated, and applies images only after review', async t => {
    const calls = [];
    const thread = randomUUID();
    const f = await fixture(t, async input => {
        calls.push(input);
        assert.ok(input.workspace.run.includes(path.join('.md', 'agent-workspace')));
        assert.ok(input.source.startsWith('# Original'));
        const file = input.images[0]?.file;
        if (file) {
            await fs.writeFile(path.join(input.workspace.run, 'chart.png'), Buffer.from(png, 'base64'));
            await fs.writeFile(path.join(input.workspace.run, 'draft.ps1'), '# fixture scratch file\n');
        }
        return { reply: 'Review this edit', markdown: '# Updated\n\n' + (file ? `![Source](images/${file})\n\n![Chart](images/chart.png)\n` : 'Further edits\n'), threadId: thread };
    });
    const name = 'notes/README.md';
    const app = await f.start();
    assert.deepEqual(await result(await app.get('/api/assistant/status')), { enabled: true });
    assert.equal((await fetch(app.base + '/api/assistant/history?' + params(name))).status, 401);
    assert.deepEqual(await result(await app.get('/api/assistant/status', { 'x-forwarded-for': '127.0.0.1' })), { enabled: false });
    assert.equal((await app.post('/api/assistant/turns', { path: name, prompt: 'text' }, { Origin: 'https://example.org' })).status, 403);
    assert.equal((await app.get('/api/assistant/history?' + params('../outside.md'))).status, 400);
    assert.equal((await app.post('/api/assistant/turns', { path: name, prompt: 'photos', images: [{ name: 'x.png', data: 'eHh4' }] })).status, 415);
    const { sessionId } = await result(await app.post('/api/assistant/turns', { path: name, prompt: 'Add chart', images: [{ name: 'x.png', data: png }, { name: 'y.png', data: png }] }));
    const turn = await finished(app, name, sessionId);
    assert.equal(turn.status, 'done', JSON.stringify(turn));
    assert.equal(turn.attachments.length, 2);
    assert.equal(calls[0].images.length, 2);
    assert.deepEqual((await app.history('README.md')).turns, []);
    assert.equal((await app.get('/api/assistant/history?' + params('README.md', sessionId))).status, 404);
    const photo = '/api/assistant/images/' + turn.attachments[0].id + '?' + params(name, sessionId);
    assert.equal((await app.get(photo, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal((await app.get(photo.replace(encodeURIComponent(name), 'README.md'))).status, 404);
    const served = await app.get(photo);
    assert.equal(served.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), Buffer.from(png, 'base64'));
    assert.equal((await app.get('/assets/.md/data/assistant.sqlite')).status, 403);
    await assert.rejects(fs.stat(path.join(f.root, 'notes', 'images')), { code: 'ENOENT' });
    const preview = await result(await app.get('/api/assistant/proposal?' + params(name, sessionId, { turn: turn.id })));
    assert.ok(preview.parts.some(part => part.kind === 'remove'));
    assert.ok(preview.parts.some(part => part.kind === 'add'));
    assert.equal(preview.images.length, 2);
    const apply = { path: name, sessionId, turnId: turn.id };
    const source = path.join(f.root, name);
    const original = await fs.readFile(source);
    await fs.writeFile(source, '# External save');
    assert.equal((await app.post('/api/assistant/apply', apply)).status, 409);
    assert.equal(await fs.readFile(source, 'utf8'), '# External save');
    await fs.writeFile(source, original);
    await result(await app.post('/api/assistant/apply', apply));
    const revised = await fs.readFile(source, 'utf8');
    assert.ok(revised.startsWith('\ufeff# Updated\r\n'));
    assert.equal((await fs.readdir(path.join(f.root, 'notes', 'images'))).length, 2);
    assert.match(revised, /images\/md-ai-[a-f0-9-]+\.png/);
    assert.ok(!revised.includes('images/chart.png'));
    assert.equal((await app.history(name, sessionId)).turns[0].applied, true);
    assert.ok((await fs.readFile(path.join(f.root, '.md', 'data', 'assistant.sqlite'))).subarray(0, 15).equals(Buffer.from('SQLite format 3')));
    const created = await result(await app.post('/api/assistant/sessions', { path: name }));
    assert.notEqual(created.id, sessionId);
    assert.deepEqual((await app.history(name, created.id)).turns, []);
    await app.close();
    const reopened = await f.start();
    assert.equal((await reopened.history(name, sessionId)).turns[0].reply, 'Review this edit');
    await fs.rename(source, path.join(f.root, 'notes', 'renamed.md'));
    assert.equal((await reopened.history('notes/renamed.md', sessionId)).turns[0].applied, true);
    const trash = await result(await reopened.post('/api/manage/delete', { path: 'notes/renamed.md', type: 'file' }));
    await fs.writeFile(path.join(f.root, 'notes', 'renamed.md'), '# Different file');
    assert.deepEqual((await reopened.history('notes/renamed.md')).turns, []);
    await fs.unlink(path.join(f.root, 'notes', 'renamed.md'));
    await result(await reopened.post('/api/manage/restore', { id: trash.id }));
    assert.equal((await reopened.history('notes/renamed.md', sessionId)).turns[0].applied, true);
});

test('document chat resumes its latest session and clearing it stays blank after restart', async t => {
    const input = [];
    const fixtureApp = await fixture(t, async ({ prompt, history }) => {
        input.push({ prompt, history });
        return { reply: prompt, markdown: null, threadId: randomUUID() };
    });
    const name = 'notes/README.md';
    let app = await fixtureApp.start();
    const submit = async (path, prompt) => {
        const turn = await result(await app.post('/api/assistant/turns', { path, documentChat: true, prompt }));
        await finished(app, path, turn.sessionId);
        return turn.sessionId;
    };
    const old = await result(await app.post('/api/assistant/turns', { path: name, prompt: 'Older chat' }));
    await finished(app, name, old.sessionId);
    const current = await result(await app.post('/api/assistant/turns', { path: name, prompt: 'Latest chat' }));
    await finished(app, name, current.sessionId);
    assert.equal(await submit(name, 'Follow-up'), current.sessionId);
    const other = await submit('README.md', 'Other document');
    assert.equal((await app.post('/api/assistant/history/clear', { path: name, sessionId: old.sessionId })).status, 404);
    await result(await app.post('/api/assistant/history/clear', { path: name, sessionId: current.sessionId }));
    assert.equal((await app.history(name, old.sessionId)).turns.length, 1);
    await app.close();
    app = await fixtureApp.start();
    assert.deepEqual(await app.history(name), { sessionId: current.sessionId, title: '', before: null, turns: [] });
    assert.equal((await app.history('README.md', other)).turns[0].prompt, 'Other document');
    assert.equal(await submit(name, 'Fresh context'), current.sessionId);
    assert.deepEqual(input.at(-1).history, []);
});

test('resumes the correct thread and recovers missing Codex state without losing SQLite history', async t => {
    const thread = randomUUID();
    const replacement = randomUUID();
    const calls = [];
    const f = await fixture(t, async request => {
        calls.push(request);
        if (request.threadId) throw new Error('No session found for thread');
        return { reply: 'Saved answer', markdown: null, threadId: calls.length === 1 ? thread : replacement };
    });
    const app = await f.start();
    const name = 'README.md';
    const a = await result(await app.post('/api/assistant/turns', { path: name, prompt: 'First question' }));
    assert.equal((await finished(app, name, a.sessionId)).status, 'done');
    await result(await app.post('/api/assistant/turns', { path: name, sessionId: a.sessionId, prompt: 'Second question' }));
    assert.equal((await finished(app, name, a.sessionId)).status, 'done');
    assert.equal(calls[1].threadId, thread);
    assert.equal(calls[2].threadId, null);
    assert.deepEqual(calls[2].history, [{ prompt: 'First question', reply: 'Saved answer' }]);
    assert.equal((await app.history(name, a.sessionId)).turns.length, 2);
});


test('deleting one assistant session removes its private files and turns but keeps published images and other sessions', async t => {
    const runs = new Map();
    const f = await fixture(t, async ({ prompt, workspace, images }) => {
        runs.set(prompt, workspace);
        await fs.writeFile(path.join(workspace.run, 'draft.ps1'), '# Temporary script');
        const codex = path.join(workspace.run, '..', '..', 'codex');
        await fs.mkdir(codex);
        await fs.writeFile(path.join(codex, 'thread.jsonl'), prompt);
        return { reply: `Saved ${prompt}`, markdown: images[0] ? `# Edited\n\n![Figure](images/${images[0].file})\n` : null };
    });
    const app = await f.start();
    const name = 'notes/README.md';
    const submit = async (doc, prompt) => {
        const { sessionId } = await result(await app.post('/api/assistant/turns', {
            path: doc, prompt, images: [{ name: 'fixture.png', data: png }, { name: 'second.png', data: png }]
        }));
        const turn = await finished(app, doc, sessionId);
        assert.equal(turn.status, 'done');
        return { sessionId, turn };
    };
    const deleted = await submit(name, 'Delete this single conversation');
    const target = { path: name, sessionId: deleted.sessionId };
    const remove = (body = target, headers) => app.post('/api/assistant/sessions/delete', body, headers);
    const images = deleted.turn.attachments.map(({ id }) => '/api/assistant/images/' + id + '?' + params(name, deleted.sessionId));
    await result(await app.post('/api/assistant/apply', { ...target, turnId: deleted.turn.id }));
    const published = await fs.readdir(path.join(f.root, 'notes', 'images'));
    assert.equal(published.length, 1);
    const kept = await submit(name, 'Another conversation for this document');
    const other = await submit('README.md', 'Conversation for another document');
    assert.equal((await remove(target, { Origin: 'https://example.org' })).status, 403);
    assert.equal((await remove({ ...target, path: 'README.md' })).status, 404);
    assert.equal((await remove({ path: name, sessionId: '../README.md' })).status, 404);
    for (const image of images) assert.equal((await app.get(image)).status, 200);
    await result(await remove());
    for (const image of images) assert.equal((await app.get(image)).status, 404);
    assert.equal((await app.get('/api/assistant/history?' + params(name, deleted.sessionId))).status, 404);
    const removedWorkspace = path.join(f.root, ...runs.get('Delete this single conversation').parts);
    await assert.rejects(fs.stat(removedWorkspace), { code: 'ENOENT' });
    assert.deepEqual(await fs.readdir(path.join(f.root, 'notes', 'images')), published);
    assert.deepEqual(await fs.readFile(path.join(f.root, 'notes', 'images', published[0])), Buffer.from(png, 'base64'));
    assert.match(await fs.readFile(path.join(f.root, name), 'utf8'), /!\[Figure\]\(images\//);
    for (const prompt of ['Another conversation for this document', 'Conversation for another document']) {
        assert.equal((await fs.readdir(runs.get(prompt).attachments)).length, 2);
    }
    await app.close();
    const reopened = await f.start();
    const history = await reopened.history(name);
    assert.deepEqual((await reopened.sessions(name)).sessions.map(session => session.id), [kept.sessionId]);
    assert.equal(history.sessionId, kept.sessionId);
    assert.equal((await reopened.history('README.md')).sessionId, other.sessionId);
    const persisted = await fs.readFile(path.join(f.root, '.md', 'data', 'assistant.sqlite'));
    assert.ok(!persisted.includes('Delete this single conversation'));
});

test('deleting a running assistant session stops its job before removing files and does not resurrect history', async t => {
    let markStarted;
    const started = new Promise(resolve => { markStarted = resolve; });
    let stopped = false;
    const f = await fixture(t, async ({ prompt, workspace, signal }) => {
        const abort = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        markStarted(workspace);
        await abort;
        await fs.writeFile(path.join(workspace.run, 'late.txt'), prompt);
        stopped = true;
        return { reply: prompt };
    });
    const app = await f.start();
    const name = 'notes/README.md';
    const { sessionId } = await result(await app.post('/api/assistant/turns', { path: name, prompt: 'Delete active conversation' }));
    const workspace = await started;
    await result(await app.post('/api/assistant/sessions/delete', { path: name, sessionId }));
    assert.equal(stopped, true);
    await assert.rejects(fs.stat(path.join(f.root, ...workspace.parts)), { code: 'ENOENT' });
    assert.deepEqual(await app.history(name), { sessionId: null, title: '', turns: [], before: null });
});

test('destroying a trashed document purges only its own sessions, attachments and work files', async t => {
    const runs = new Map();
    const f = await fixture(t, async ({ prompt, workspace, images }) => {
        await fs.writeFile(path.join(workspace.run, 'scratch.txt'), prompt);
        runs.set(prompt, workspace);
        return { reply: `Saved ${prompt}`, markdown: images[0] ? `# Edited\n\n![Figure](images/${images[0].file})\n` : null };
    });
    const app = await f.start();
    const name = 'notes/README.md';
    const submit = async (doc, prompt, images) => {
        const { sessionId } = await result(await app.post('/api/assistant/turns', { path: doc, prompt, images }));
        const turn = await finished(app, doc, sessionId);
        assert.equal(turn.status, 'done');
        return { sessionId, turn };
    };
    const original = await submit(name, 'Original fixture history', [{ name: 'original.png', data: png }]);
    await result(await app.post('/api/assistant/apply', { path: name, sessionId: original.sessionId, turnId: original.turn.id }));
    const published = await fs.readdir(path.join(f.root, 'notes', 'images'));
    assert.equal(published.length, 1);
    const secondSession = await submit(name, 'Another conversation on original');
    const other = await submit('README.md', 'Keep this document');
    let old = await result(await app.post('/api/manage/delete', { path: name, type: 'file' }));
    const publishedFile = path.join(f.root, 'notes', 'images', published[0]);
    await assert.rejects(fs.stat(publishedFile), { code: 'ENOENT' });
    await result(await app.post('/api/manage/restore', { id: old.id }));
    assert.deepEqual(await fs.readFile(publishedFile), Buffer.from(png, 'base64'));
    assert.equal((await app.history(name, original.sessionId)).turns[0].reply, 'Saved Original fixture history');
    assert.equal((await app.history(name, secondSession.sessionId)).turns.length, 1);
    old = await result(await app.post('/api/manage/delete', { path: name, type: 'file' }));
    await result(await app.post('/api/manage/create', { directory: 'notes', name: 'README.md', type: 'file' }));
    assert.deepEqual((await app.sessions(name)).sessions, []);
    const replacement = await submit(name, 'Replacement at the same path');
    const newer = await result(await app.post('/api/manage/delete', { path: name, type: 'file' }));
    await result(await app.post('/api/manage/destroy', { id: old.id }));
    await result(await app.post('/api/manage/restore', { id: newer.id }));
    assert.equal((await app.history(name, replacement.sessionId)).turns[0].reply, 'Saved Replacement at the same path');
    assert.equal((await app.history('README.md', other.sessionId)).turns.length, 1);
    assert.equal((await app.get('/api/assistant/history?' + params(name, original.sessionId))).status, 404);
    for (const prompt of ['Original fixture history', 'Another conversation on original']) {
        const workspace = runs.get(prompt);
        await assert.rejects(fs.stat(workspace.attachments), { code: 'ENOENT' });
        await assert.rejects(fs.stat(workspace.run), { code: 'ENOENT' });
    }
    assert.equal(await fs.readFile(path.join(runs.get('Replacement at the same path').run, 'scratch.txt'), 'utf8'), 'Replacement at the same path');
    assert.deepEqual(await fs.readdir(path.join(f.root, 'notes', 'images')), []);
    const persisted = await fs.readFile(path.join(f.root, '.md', 'data', 'assistant.sqlite'));
    assert.ok(!persisted.includes('Original fixture history'));
    assert.ok(!persisted.includes('Another conversation on original'));
    assert.ok(persisted.includes('Saved Keep this document'));
});

test('destroying a folder stops its in-flight assistant work after a rename without clearing unrelated documents', async t => {
    let running;
    const started = new Promise(resolve => { running = resolve; });
    let stopped = false;
    const f = await fixture(t, async ({ prompt, workspace, signal }) => {
        if (prompt === 'Active fixture job') {
            running(workspace);
            await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
            // A runner can still finish its current filesystem operation before exiting.
            await fs.writeFile(path.join(workspace.run, 'late.txt'), prompt);
            stopped = true;
        }
        return { reply: `Saved ${prompt}`, markdown: null };
    });
    const app = await f.start();
    await fs.mkdir(path.join(f.root, 'notes', 'nested'));
    await fs.writeFile(path.join(f.root, 'notes', 'nested', 'child.markdown'), '# Child');
    await fs.mkdir(path.join(f.root, 'renamed-neighbor'));
    await fs.writeFile(path.join(f.root, 'renamed-neighbor', 'safe.md'), '# Neighbor');
    const keepPath = 'renamed-neighbor/safe.md';
    const keep = await result(await app.post('/api/assistant/turns', { path: keepPath, prompt: 'Neighbor fixture history' }));
    await finished(app, keepPath, keep.sessionId);
    await result(await app.post('/api/assistant/turns', { path: 'notes/nested/child.markdown', prompt: 'Active fixture job' }));
    const workspace = await started;
    await fs.rename(path.join(f.root, 'notes'), path.join(f.root, 'renamed'));
    const trash = await result(await app.post('/api/manage/delete', { path: 'renamed', type: 'directory' }));
    assert.equal(stopped, false, 'recycling is not permanent');
    await result(await app.post('/api/manage/destroy', { id: trash.id }));
    assert.equal(stopped, true);
    await assert.rejects(fs.stat(workspace.run), { code: 'ENOENT' });
    await fs.mkdir(path.join(f.root, 'renamed', 'nested'), { recursive: true });
    await fs.writeFile(path.join(f.root, 'renamed', 'nested', 'child.markdown'), '# New child');
    assert.deepEqual((await app.sessions('renamed/nested/child.markdown')).sessions, []);
    assert.equal((await app.history(keepPath, keep.sessionId)).turns[0].reply, 'Saved Neighbor fixture history');
});

test('permanent deletion can retry private cleanup after restart with the assistant disabled', async t => {
    let work;
    const f = await fixture(t, async ({ workspace }) => { work = workspace; return { reply: 'Delete this fixture history' }; });
    const app = await f.start();
    const name = 'notes/README.md';
    const { sessionId } = await result(await app.post('/api/assistant/turns', { path: name, prompt: 'Fixture prompt' }));
    await finished(app, name, sessionId);
    const entry = await result(await app.post('/api/manage/delete', { path: name, type: 'file' }));
    const dir = path.join(f.root, ...work.parts.slice(0, -1));
    await fs.rename(dir, dir + '-backup');
    await fs.writeFile(dir, 'Not a workspace directory');
    assert.ok(!(await app.post('/api/manage/destroy', { id: entry.id })).ok, 'an unsafe workspace is not silently ignored');
    const [retry] = await result(await app.get('/api/trash'));
    assert.equal(retry.id, entry.id);
    assert.equal(retry.destroying, true);
    assert.equal((await app.post('/api/manage/restore', { id: entry.id })).status, 409);
    await fs.unlink(dir);
    await fs.rename(dir + '-backup', dir);
    await app.close();
    const disabled = await f.start({ enabled: false });
    await result(await disabled.post('/api/manage/destroy', { id: entry.id }));
    assert.deepEqual(await result(await disabled.get('/api/trash')), []);
    await assert.rejects(fs.stat(dir), { code: 'ENOENT' });
    const persisted = await fs.readFile(path.join(f.root, '.md', 'data', 'assistant.sqlite'));
    assert.ok(!persisted.includes('Delete this fixture history'));
});

test('assistant activity is bounded, document scoped and persisted without replaying private stream events', async t => {
    const live = Promise.withResolvers();
    const f = await fixture(t, async ({ onProgress, onSummary, signal, prompt }) => {
        if (prompt === 'No summary') return { reply: 'No summary is available' };
        if (prompt === 'Failure') throw new Error('private provider detail');
        onProgress('private tool output');
        onProgress('reasoning');
        onSummary('summary-1', 'First version');
        onSummary('summary-1', 'Updated version');
        onSummary('bad'.repeat(60), 'private item without a valid id');
        live.resolve();
        await delay(60000, undefined, { signal });
        return { reply: 'Not sent' };
    });
    const app = await f.start();
    const name = 'notes/README.md';
    const submission = await result(await app.post('/api/assistant/turns', { path: name, prompt: 'Cancel this turn' }));
    await live.promise;
    const { sessionId, turn: { id } } = submission;
    const poll = (client, document = name) => client.get('/api/assistant/history?' + params(document, sessionId, { turn: id }));
    const { turn } = await result(await poll(app));
    assert.equal(turn.status, 'running');
    assert.equal(turn.reply, null);
    assert.deepEqual(turn.activity.steps.map(step => step.stage), ['waiting', 'reasoning']);
    assert.deepEqual(turn.activity.summaries, [{ id: 'summary-1', text: 'Updated version' }]);
    assert.equal((await poll(app, 'README.md')).status, 404);
    await result(await app.post('/api/assistant/cancel', { path: name, sessionId, turnId: id }));
    const cancelled = await finished(app, name, sessionId);
    assert.equal(cancelled.error, 'cancelled');
    assert.deepEqual(cancelled.activity.steps, turn.activity.steps);
    assert.ok(cancelled.activity.elapsedMs >= turn.activity.elapsedMs);
    assert.deepEqual((await result(await poll(app))).turn.activity, cancelled.activity);
    for (const prompt of ['No summary', 'Failure']) {
        const accepted = await result(await app.post('/api/assistant/turns', { path: name, prompt }));
        const completed = await finished(app, name, accepted.sessionId);
        assert.equal(completed.status, prompt === 'Failure' ? 'error' : 'done');
        assert.equal(completed.error, prompt === 'Failure' ? 'modelFailed' : null);
        assert.deepEqual(completed.activity.summaries, []);
        assert.deepEqual(completed.activity.steps.map(step => step.stage), ['waiting']);
    }
    await app.close();
    const restarted = await f.start();
    assert.deepEqual((await result(await poll(restarted))).turn.activity, cancelled.activity);
});

test('assistant caps stage and summary event payloads and freezes the elapsed time', () => {
    const { createProgress } = require('../src/assistant/progress');
    const activity = createProgress();
    for (let index = 0; index < 2000; index++) {
        activity.stage(index % 2 ? 'working' : 'reasoning');
        activity.summary(`item-${index}`, '🙂'.repeat(2000));
    }
    activity.finish();
    const snapshot = activity.snapshot();
    assert.equal(snapshot.steps.length, 16);
    assert.equal(snapshot.steps[0].stage, 'waiting');
    assert.equal(snapshot.steps.at(-1).stage, 'working');
    assert.equal(snapshot.summaries.length, 4);
    assert.ok(snapshot.summaries.every(({ text }) => text.length <= 1500 && text.isWellFormed()));
    assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) < 14000);
    activity.stage('responding');
    activity.summary('ignored', 'ignored');
    assert.deepEqual(activity.snapshot(), snapshot);
});

test('opening an older assistant database leaves completed history intact and does not invent activity', async t => {
    const f = await fixture(t, async () => ({ reply: 'Saved before this upgrade' }));
    const app = await f.start();
    const name = 'notes/README.md';
    const { sessionId, turn } = await result(await app.post('/api/assistant/turns', { path: name, prompt: 'Legacy turn' }));
    await finished(app, name, sessionId);
    await app.close();
    const disabled = await f.start({ enabled: false });
    await disabled.close();
    const database = path.join(f.root, '.md', 'data', 'assistant.sqlite');
    const SQL = await require('sql.js')();
    const db = new SQL.Database(await fs.readFile(database));
    try {
        db.run('ALTER TABLE turns DROP COLUMN activity');
        db.run("INSERT INTO turns (id, session_id, created, prompt, attachments, status) VALUES (?, ?, ?, '', '[]', 'running')",
            [randomUUID(), sessionId, Date.now()]);
        await fs.writeFile(database, db.export());
    } finally { db.close(); }
    const restarted = await f.start();
    const history = await restarted.history(name, sessionId);
    assert.equal(history.turns.length, 2);
    assert.equal(history.turns[0].id, turn.id);
    assert.equal(history.turns[0].reply, 'Saved before this upgrade');
    assert.equal(history.turns[0].activity, undefined);
    assert.equal(history.turns[1].error, 'interrupted');
    assert.equal(history.turns[1].activity, undefined);
});


test('history pages are bounded metadata and renames preserve ordering and document isolation', async t => {
    const f = await fixture(t, async () => ({ reply: 'History transcript not returned in the list' }));
    const first = await f.start();
    const name = 'notes/README.md';
    const { sessionId } = await result(await first.post('/api/assistant/turns', { path: name, prompt: 'First session' }));
    await finished(first, name, sessionId);
    const { id: other } = await result(await first.post('/api/assistant/sessions', { path: 'README.md' }));
    await first.close();
    await (await f.start({ enabled: false })).close();
    const database = path.join(f.root, '.md', 'data', 'assistant.sqlite');
    const SQL = await require('sql.js')();
    const db = new SQL.Database(await fs.readFile(database));
    let expected;
    try {
        const [[owner]] = db.exec('SELECT document_id FROM sessions WHERE id = ?', [sessionId])[0].values;
        const records = Array.from({ length: 1000 }, (_, n) => ({ id: randomUUID(), updated: 1700000000000 + Math.floor(n / 50) }));
        db.run('BEGIN');
        for (const row of records) db.run('INSERT INTO sessions VALUES (?, ?, ?, ?, NULL)', [row.id, owner, 'Seeded session', row.updated]);
        db.run('COMMIT');
        await fs.writeFile(database, db.export());
        expected = [sessionId, ...records.sort((a, b) => b.updated - a.updated || (a.id < b.id ? 1 : -1)).map(row => row.id)];
    } finally { db.close(); }
    const app = await f.start();
    const start = performance.now();
    const initial = await app.sessions(name);
    const firstPageMs = performance.now() - start;
    assert.equal(initial.sessions.length, 30);
    const bytes = Buffer.byteLength(JSON.stringify(initial));
    assert.ok(bytes < 5000);
    t.diagnostic(`1001 sessions: first 30 fetched over loopback in ${firstPageMs.toFixed(1)} ms; ${bytes} JSON bytes`);
    assert.deepEqual(Object.keys(initial.sessions[0]), ['id', 'title', 'updated']);
    assert.equal(initial.sessions[0].id, sessionId);
    const rename = (path, sessionId, title) => app.post('/api/assistant/sessions/rename', { path, sessionId, title });
    assert.equal((await rename('README.md', sessionId, 'Wrong document')).status, 404);
    assert.equal((await app.post('/api/assistant/sessions/delete', { path: 'README.md', sessionId })).status, 404);
    assert.equal((await rename(name, sessionId, '   ')).status, 400);
    assert.equal((await rename(name, sessionId, 'x'.repeat(81))).status, 400);
    assert.equal((await app.get('/api/assistant/sessions?' + params(name, null, { cursor: 'bad' }))).status, 400);
    const renamed = await result(await rename(name, sessionId, '  Renamed title  '));
    assert.deepEqual(renamed, { ...initial.sessions[0], title: 'Renamed title' });
    const ids = [];
    let cursor = null, pages = 0;
    do {
        const data = await app.sessions(name, cursor);
        assert.ok(data.sessions.length <= 30);
        ids.push(...data.sessions.map(item => item.id));
        cursor = data.next;
        pages++;
        assert.ok(pages <= 34);
    } while (cursor);
    assert.deepEqual(ids, expected);
    assert.equal(pages, 34);
    assert.deepEqual((await app.sessions('README.md')).sessions.map(item => item.id), [other]);
    const conversation = await app.history(name, sessionId);
    assert.equal(conversation.sessions, undefined);
    assert.equal(conversation.title, renamed.title);
    assert.equal(conversation.turns[0].reply, 'History transcript not returned in the list');
    await app.close();
    const reopened = await f.start();
    assert.equal((await reopened.history(name, sessionId)).title, renamed.title);
});
