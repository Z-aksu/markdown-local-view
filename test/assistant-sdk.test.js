const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { once } = require('node:events');
const { createSdkRunner, prepareSdk, purgeLegacyThreads } = require('../src/assistant/codex');

const pixels = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAwAAAAMCAIAAADZF8uwAAAAE0lEQVR4nGNQLDxHEDGMKhqMigBeccYBhIhcewAAAABJRU5ErkJggg==', 'base64');

test('Codex SDK sends multiple images, resumes threads and isolates deletable local history', { timeout: 70_000 }, async t => {
    const temp = await fs.realpath(os.tmpdir());
    const root = await fs.mkdtemp(path.join(temp, 'md-ai-sdk-'));
    const home = path.join(root, '.md', 'data', 'codex');
    const [run, attachments] = ['run', 'attachments'].map(name => path.join(root, name));
    for (const folder of [home, run, attachments]) await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(home, 'writing-assistant.txt'), 'You are a fixture assistant.');
    for (const name of ['a.png', 'b.png']) await fs.writeFile(path.join(attachments, name), pixels);
    const posts = [];
    const server = http.createServer(async (req, res) => {
        if (req.method !== 'POST') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"object":"list","data":[],"models":[]}');
            return;
        }
        const data = [];
        for await (const chunk of req) data.push(chunk);
        posts.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(data)) });
        const text = JSON.stringify({ reply: 'Mock gateway success', markdown: null });
        const item = { type: 'message', role: 'assistant', id: `msg_${posts.length}`, status: 'completed',
            content: [{ type: 'output_text', text, annotations: [] }] };
        const reasoning = { type: 'reasoning', id: `rs_${posts.length}`,
            summary: [{ type: 'summary_text', text: 'Checked the document structure.' }] };
        const response = { id: `resp_${posts.length}`, status: 'completed', output: [reasoning, item],
            usage: { input_tokens: 3, output_tokens: 3, total_tokens: 6, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        for (const [type, fields] of [
            ['response.created', { response: { ...response, status: 'in_progress', output: [] } }],
            ['response.output_item.added', { item: { ...reasoning, summary: [] }, output_index: 0 }],
            ['response.output_item.done', { item: reasoning, output_index: 0 }],
            ['response.output_item.added', { item: { ...item, status: 'in_progress', content: [] }, output_index: 1 }],
            ['response.output_text.delta', { item_id: item.id, output_index: 1, content_index: 0, delta: text }],
            ['response.output_item.done', { item, output_index: 1 }], ['response.completed', { response }]
        ]) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
        res.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
        const resolved = await fs.realpath(root);
        if (resolved === root && path.dirname(resolved) === temp && path.basename(resolved).startsWith('md-ai-sdk-')) {
            await fs.rm(resolved, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
        }
    });
    const { Codex } = await import('@openai/codex-sdk');
    const config = { apiKey: 'local-fixture-only', model: 'gpt-6.2-astra', baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
    const runner = createSdkRunner(Codex, config, home, root);
    const observed = { stages: [], summaries: [] };
    const input = { document: 'synthetic.md', source: '# Synthetic note', prompt: 'Only for a local test',
        workspace: { run, attachments }, history: [], onProgress: stage => observed.stages.push(stage),
        onSummary: (id, text) => observed.summaries.push({ id, text }) };
    const first = await runner({ ...input, images: ['a.png', 'b.png'].map(file => ({ name: file, file })), signal: AbortSignal.timeout(30_000) });
    assert.equal(first.reply, 'Mock gateway success');
    assert.ok(observed.stages.includes('reasoning'));
    assert.ok(observed.stages.includes('responding'));
    assert.ok(observed.summaries.some(({ id, text }) => id && text === 'Checked the document structure.'));
    assert.match(first.threadId, /^[a-f0-9-]{36}$/);
    const second = await runner({ ...input, images: [], threadId: first.threadId, signal: AbortSignal.timeout(30_000) });
    assert.equal(second.threadId, first.threadId);
    const isolated = await prepareSdk(config, home, root);
    const parts = ['.md', 'agent-workspace', 'fixture-doc', 'fixture-session'];
    const scoped = { ...input, images: [], workspace: { ...input.workspace, parts } };
    const local = await isolated({ ...scoped, signal: AbortSignal.timeout(30_000) });
    const resumed = await isolated({ ...scoped, threadId: local.threadId, signal: AbortSignal.timeout(30_000) });
    assert.equal(resumed.threadId, local.threadId);
    const containsRollout = async (where, id) => (await fs.readdir(path.join(where, 'sessions'), { recursive: true }))
        .some(name => name.endsWith(`${id}.jsonl`));
    const sessionHome = path.join(root, ...parts, 'codex');
    assert.equal(await containsRollout(home, first.threadId), true);
    assert.equal(await containsRollout(home, local.threadId), false);
    assert.equal(await containsRollout(sessionHome, local.threadId), true);
    await purgeLegacyThreads(root, [first.threadId]);
    await purgeLegacyThreads(root, [first.threadId]); // Retry when the thread is already gone.
    assert.equal(await containsRollout(home, first.threadId), false);
    assert.equal(await containsRollout(sessionHome, local.threadId), true);
    assert.equal(posts.length, 4);
    for (const post of posts) {
        assert.equal(post.path, '/v1/responses');
        assert.equal(post.auth, 'Bearer local-fixture-only');
        assert.equal(post.body.model, 'gpt-6.2-astra');
        assert.equal(post.body.text.format.type, 'json_schema');
    }
    const contents = posts[0].body.input.flatMap(item => item.content || []);
    assert.equal(contents.filter(content => content.type === 'input_image').length, 2);
    assert.ok(contents.some(content => content.text?.includes('# Synthetic note')));
});
