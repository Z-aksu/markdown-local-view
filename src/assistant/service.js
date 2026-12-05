const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { diffLines } = require('diff');
const { marked } = require('marked');
const { lockStore } = require('./store');
const { createProgress } = require('./progress');
const { detachAndMove, purgeTrash, removeWorkspace } = require('./lifecycle');
const { prepareSdk, isMissingThread, purgeLegacyThreads } = require('./codex');
const { directory, target, readDocument, readLimited, imageType, decodeImages, saveImage, revisionOf, fail, generatedName,
    AssistantError, MAX_DOCUMENT, MAX_IMAGE, MAX_IMAGES, MAX_UPLOAD, UUID } = require('./files');

const PAGE = 20;
const SESSION_PAGE = 30;
const SESSION_FIELDS = 'id, title, updated';
const MAX_REPLY = 48 * 1024;
const MAX_PROMPT = 16 * 1024;
const MAX_JOBS = 3;
const publicImage = ({ id, name }) => ({ id, name });
const isId = id => typeof id === 'string' && UUID.test(id);

async function createAssistant(rootPath, { isMarkdown, config, runner } = {}) {
    const root = await fs.realpath(rootPath);
    const locked = await lockStore(root);
    const { store } = locked;
    let runModel = runner;
    try {
        const home = await directory(root, ['.md', 'data', 'codex'], true);
        await directory(root, ['.md', 'agent-workspace'], true);
        runModel ||= await prepareSdk(config, home, root);
    } catch (error) { await locked.close(); throw error; }

    const jobs = new Map();
    let queue = Promise.resolve();
    let closing = false;
    let closePromise;
    function enqueue(action) {
        const operation = queue.then(action);
        queue = operation.catch(() => {});
        return operation;
    }
    function serialize(action) {
        if (closing) fail(503, 'unavailable');
        locked.check();
        return enqueue(action);
    }
    const document = requested => target(root, requested, isMarkdown);
    const atPath = name => store.one('SELECT * FROM documents WHERE path = ?', [name]);
    const byIdentity = identity => store.one('SELECT * FROM documents WHERE identity = ?', [identity]);
    async function ensure(doc, create = false) {
        const found = byIdentity(doc.identity) || atPath(doc.path);
        if (!found && !create) return null;
        if (found?.path === doc.path && found.identity === doc.identity) return found;
        const id = found?.id ?? randomUUID();
        return store.change(() => {
            // Renames keep the same document ID. Dormant entries retain their identity for trash restore.
            store.run("UPDATE documents SET path = '@removed/' || id WHERE path = ? AND id != ?", [doc.path, id]);
            store.run('INSERT INTO documents VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET path=excluded.path,identity=excluded.identity',
                [id, doc.path, doc.identity]);
            return { id, path: doc.path, identity: doc.identity };
        });
    }
    function sessionFor(doc, id) {
        if (!doc || !isId(id)) fail(404, 'notFound');
        const session = store.one('SELECT * FROM sessions WHERE id = ? AND document_id = ?', [id, doc.id]);
        if (!session) fail(404, 'notFound');
        return session;
    }
    const latestSession = doc => doc && store.one(`SELECT ${SESSION_FIELDS} FROM sessions WHERE document_id = ?
        ORDER BY updated DESC, id DESC LIMIT 1`, [doc.id]);
    const listSessions = (name, cursor) => serialize(async () => {
        let before;
        if (cursor !== undefined) {
            const match = typeof cursor === 'string' && /^(\d{1,15}):([0-9a-f-]{36})$/.exec(cursor);
            if (!match || !isId(match[2])) fail(400, 'invalidRequest');
            before = [Number(match[1]), match[2]];
        }
        const doc = await ensure(await document(name));
        if (!doc) return { sessions: [], next: null };
        const rows = store.all(`SELECT ${SESSION_FIELDS} FROM sessions WHERE document_id = ?
            ${before ? 'AND (updated, id) < (?, ?)' : ''} ORDER BY updated DESC, id DESC LIMIT ${SESSION_PAGE + 1}`,
        [doc.id, ...(before || [])]);
        const last = rows[SESSION_PAGE - 1];
        return { sessions: rows.slice(0, SESSION_PAGE), next: rows.length > SESSION_PAGE ? `${last.updated}:${last.id}` : null };
    });

    const renameSession = (name, sessionId, requested) => serialize(async () => {
        const title = typeof requested === 'string' && requested.trim();
        if (!title || title.length > 80 || !title.isWellFormed() || /[\u0000-\u001f\u007f]/.test(title)) fail(400, 'invalidSessionTitle');
        const session = sessionFor(await ensure(await document(name)), sessionId);
        return store.change(() => {
            store.run('UPDATE sessions SET title = ? WHERE id = ?', [title, session.id]);
            return { id: session.id, title, updated: session.updated };
        });
    });
    function makeSession(doc, title) {
        const session = { id: randomUUID(), document_id: doc.id, title, updated: Date.now(), thread: null };
        store.run('INSERT INTO sessions VALUES (?, ?, ?, ?, NULL)', [session.id, doc.id, title, session.updated]);
        return session;
    }
    const paths = (doc, session) => ['.md', 'agent-workspace', doc.id, session.id];
    const attachmentsDir = (doc, session, create = false) => directory(root, [...paths(doc, session), 'attachments'], create);
    const turnFor = (session, id) => {
        if (!isId(id)) fail(404, 'notFound');
        const row = store.one('SELECT * FROM turns WHERE session_id = ? AND id = ?', [session.id, id]);
        if (!row) fail(404, 'notFound');
        return row;
    };
    const exposeTurn = row => {
        const job = jobs.get(row.session_id);
        const active = job?.id === row.id;
        const unsaved = !active && row.status === 'running';
        return { id: row.id, prompt: row.prompt, created: row.created, status: unsaved ? 'error' : row.status,
            reply: row.reply, error: unsaved ? 'storageFailed' : row.error, applied: !!row.applied, hasProposal: !!row.proposal,
            activity: row.activity ? JSON.parse(row.activity) : active ? job.progress.snapshot() : undefined,
            attachments: JSON.parse(row.attachments).map(publicImage) };
    };

    const state = (name, sessionId, before, turnId) => serialize(async () => {
        const doc = await ensure(await document(name));
        if (turnId !== undefined) {
            if (before !== undefined) fail(400, 'invalidRequest');
            return { turn: exposeTurn(turnFor(sessionFor(doc, sessionId), turnId)) };
        }
        const session = sessionId === undefined ? latestSession(doc) : sessionFor(doc, sessionId);
        if (!session) return { sessionId: null, title: '', turns: [], before: null };
        if (before != null && (!/^\d{1,15}$/.test(before) || typeof before !== 'string')) fail(400, 'invalidRequest');
        const turns = store.all(`SELECT rowid AS cursor, * FROM turns WHERE session_id = ? ${before ? 'AND rowid < ?' : ''}
            ORDER BY rowid DESC LIMIT ${PAGE + 1}`, before ? [session.id, Number(before)] : [session.id]);
        const cursor = turns.length > PAGE ? String(turns[PAGE - 1].cursor) : null;
        return { sessionId: session.id, title: session.title, turns: turns.slice(0, PAGE).reverse().map(exposeTurn), before: cursor };
    });

    const newSession = name => serialize(async () => {
        const doc = await ensure(await document(name), true);
        return store.change(() => ({ id: makeSession(doc, '').id }));
    });

    const removeSession = (name, sessionId, clearCurrent) => serialize(async () => {
        const doc = await ensure(await document(name));
        const session = sessionFor(doc, sessionId);
        if (clearCurrent && latestSession(doc)?.id !== session.id) fail(404, 'notFound');
        const job = jobs.get(session.id);
        if (job) {
            job.controller.abort();
            await job.execution;
        }
        // Keep the database record until private files are gone so a failed cleanup can be retried.
        await purgeLegacyThreads(root, [session.thread]);
        await removeWorkspace(root, doc.id, session.id);
        await store.change(() => {
            store.run('DELETE FROM turns WHERE session_id = ?', [session.id]);
            if (clearCurrent) {
                // Keep the empty chat current so that an older conversation cannot reappear on reload.
                store.run("UPDATE sessions SET title = '', thread = NULL WHERE id = ?", [session.id]);
            } else store.run('DELETE FROM sessions WHERE id = ?', [session.id]);
        });
        jobs.delete(session.id);
        return { ok: true };
    });
    const deleteSession = (name, id) => removeSession(name, id, false);
    const clearChat = (name, id) => removeSession(name, id, true);

    async function formProposal(output, snapshot, doc, session, workspace) {
        if (output === null || output === snapshot.source) return null;
        if (typeof output !== 'string' || output.includes('\0') || Buffer.byteLength(output) > MAX_DOCUMENT) fail(422, 'invalidProposal');
        const tokens = marked.lexer(output);
        const hrefs = new Set();
        marked.walkTokens(tokens, token => {
            if (token.type !== 'image') return;
            const match = /^(?:\.\/)?images\/([^/]+)$/.exec(token.href);
            if (match && generatedName.test(match[1])) hrefs.add(match[1]);
        });
        const sourceImages = new Map(store.all('SELECT attachments FROM turns WHERE session_id = ?', [session.id])
            .flatMap(row => JSON.parse(row.attachments)).map(image => [image.file, image]));
        const images = [];
        let total = 0;
        for (const name of hrefs) {
            let image = sourceImages.get(name);
            let bytes;
            if (image) bytes = await readLimited(path.join(workspace.attachments, name), MAX_IMAGE, 'imagesTooLarge');
            else {
                await directory(root, [...paths(doc, session), 'runs', workspace.id]);
                bytes = await readLimited(path.join(workspace.run, name), MAX_IMAGE, 'imagesTooLarge').catch(error => {
                    if (error.code !== 'ENOENT') throw error;
                    return null;
                });
                if (!bytes) continue; // Existing ordinary Markdown image; do not move it.
            }
            total += bytes.length;
            if (images.length >= MAX_IMAGES || total > MAX_UPLOAD) fail(413, 'imagesTooLarge');
            if (!image) {
                image = await saveImage(workspace.attachments, { name, bytes, ...imageType(bytes) });
                const escaped = name.replace('.', '\\.');
                output = output.replace(new RegExp(`((?:\\./)?images/)${escaped}(?=[)>\\s])`, 'g'), `$1${image.file}`);
            }
            images.push(image);
        }
        const normalized = snapshot.crlf ? output.replace(/\r?\n/g, '\r\n') : output;
        if (Buffer.byteLength(normalized) + (snapshot.bom ? 3 : 0) > MAX_DOCUMENT) fail(422, 'invalidProposal');
        return { markdown: normalized, revision: snapshot.revision, identity: doc.identity, bom: snapshot.bom, images };
    }

    function modelError(error, signal) {
        if (signal.aborted) return 'cancelled';
        if (error instanceof AssistantError) return error.code;
        if (/(?:422|400|404|not supported|unsupported|model_not_found)/i.test(error.message)) return 'gatewayIncompatible';
        if (/(?:401|403|unauthorized|authentication|invalid.api.key)/i.test(error.message)) return 'gatewayAuth';
        if (/(?:429|rate.limit)/i.test(error.message)) return 'gatewayBusy';
        if (/sandbox/i.test(error.message)) return 'sandboxUnavailable';
        return 'modelFailed';
    }

    async function execute(job, context) {
        const { doc, session, snapshot, workspace, images, prompt } = context;
        const signal = AbortSignal.any([job.controller.signal, AbortSignal.timeout(5 * 60 * 1000)]);
        const { progress } = job;
        let persist;
        const recordError = (error, activity) => store.run("UPDATE turns SET status = 'error', error = ?, activity = ? WHERE id = ?",
            [error, activity, job.id]);
        try {
            const history = store.all("SELECT prompt, reply FROM turns WHERE session_id = ? AND status = 'done' ORDER BY rowid DESC LIMIT 6", [session.id])
                .reverse().map(row => ({ prompt: row.prompt.slice(0, 2500), reply: row.reply?.slice(0, 3500) }));
            const input = { document: doc.path, source: snapshot.source, prompt, images, workspace, history, signal,
                onProgress: stage => { if (!signal.aborted) progress.stage(stage); },
                onSummary: (id, text) => { if (!signal.aborted) progress.summary(id, text); } };
            let answer;
            try { answer = await runModel({ ...input, threadId: session.thread }); }
            catch (error) {
                if (!session.thread || signal.aborted || !isMissingThread(error)) throw error;
                progress.stage('retrying');
                answer = await runModel({ ...input, threadId: null });
            }
            signal.throwIfAborted();
            if (typeof answer?.reply !== 'string') fail(422, 'invalidProposal');
            if (answer.markdown != null) progress.stage('finalizing');
            const proposal = await formProposal(answer.markdown ?? null, snapshot, doc, session, workspace);
            signal.throwIfAborted();
            persist = activity => {
                if (signal.aborted) { recordError('cancelled', activity); return; }
                store.run("UPDATE turns SET status = 'done', reply = ?, proposal = ?, activity = ? WHERE id = ?",
                    [answer.reply.slice(0, MAX_REPLY), proposal ? JSON.stringify(proposal) : null, activity, job.id]);
                store.run('UPDATE sessions SET thread = ?, updated = ? WHERE id = ?',
                    [isId(answer.threadId) ? answer.threadId : null, Date.now(), session.id]);
            };
        } catch (error) {
            persist = activity => recordError(modelError(error, signal), activity);
        }
        progress.finish();
        const activity = JSON.stringify(progress.snapshot());
        return () => persist(activity);
    }

    const send = ({ path: name, sessionId, documentChat, prompt, images: uploads }) => serialize(async () => {
        if (typeof prompt !== 'string' || Buffer.byteLength(prompt) > MAX_PROMPT) fail(400, 'invalidPrompt');
        const decoded = decodeImages(uploads);
        const text = prompt.trim();
        if (!text && !decoded.length) fail(400, 'invalidPrompt');
        const item = await document(name);
        const doc = await ensure(item, true);
        if (jobs.size >= MAX_JOBS || (sessionId && jobs.has(sessionId))) fail(409, 'alreadyRunning');
        const snapshot = await readDocument(item.full);
        const current = documentChat === true ? latestSession(doc) : null;
        if (documentChat === true && sessionId && current?.id !== sessionId) fail(404, 'notFound');
        const session = sessionId ? sessionFor(doc, sessionId) : current ?? await store.change(() => makeSession(doc, ''));
        if (jobs.has(session.id)) fail(409, 'alreadyRunning');
        const id = randomUUID();
        const attachments = await attachmentsDir(doc, session, true);
        const run = await directory(root, [...paths(doc, session), 'runs', id], true);
        const images = [];
        try {
            for (const image of decoded) images.push(await saveImage(attachments, image));
            await store.change(() => {
                store.run("INSERT INTO turns (id, session_id, created, prompt, attachments, status) VALUES (?, ?, ?, ?, ?, 'running')",
                    [id, session.id, Date.now(), text, JSON.stringify(images)]);
                store.run("UPDATE sessions SET title=CASE WHEN title='' THEN ? ELSE title END, updated=? WHERE id=?",
                    [text.replace(/\s+/g, ' ').slice(0, 60) || images[0]?.name || '', Date.now(), session.id]);
            });
        } catch (error) {
            await Promise.all(images.map(image => fs.unlink(path.join(attachments, image.file)).catch(() => {})));
            throw error;
        }
        const job = { id, documentId: doc.id, progress: createProgress(), controller: new AbortController() };
        jobs.set(session.id, job);
        job.execution = execute(job, { doc, session, snapshot, workspace: { id, attachments, run, parts: paths(doc, session) }, images,
            prompt: text || 'Analyze the attached images in the context of this Markdown document.' });
        // Keep model completion separate from queued persistence so destruction can wait safely.
        job.done = job.execution.then(persist => enqueue(async () => {
            if (jobs.get(session.id) !== job) return; // The session or its document was deleted.
            try { await store.change(persist); }
            finally { jobs.delete(session.id); }
        })).catch(() => {}); // Never expose filesystem/provider details to the browser.
        return { sessionId: session.id, title: store.one('SELECT title FROM sessions WHERE id = ?', [session.id]).title,
            turn: exposeTurn(turnFor(session, id)) };
    });

    const cancel = (name, sessionId, id) => serialize(async () => {
        const session = sessionFor(await ensure(await document(name)), sessionId);
        const job = jobs.get(session.id);
        if (job?.id === id) job.controller.abort();
        return { ok: true };
    });

    const attachment = (name, sessionId, id) => serialize(async () => {
        const doc = await ensure(await document(name));
        const session = sessionFor(doc, sessionId);
        if (!isId(id)) fail(404, 'notFound');
        const image = store.all('SELECT attachments, proposal FROM turns WHERE session_id = ?', [session.id])
            .flatMap(row => [...JSON.parse(row.attachments), ...(row.proposal ? JSON.parse(row.proposal).images : [])])
            .find(image => image.id === id);
        if (!image) fail(404, 'notFound');
        const bytes = await readLimited(path.join(await attachmentsDir(doc, session), image.file), MAX_IMAGE, 'imagesTooLarge');
        if (revisionOf(bytes) !== image.digest) fail(409, 'conflict');
        return { bytes, mime: image.mime };
    });

    function proposalFor(session, id) {
        const row = turnFor(session, id);
        if (!row.proposal) fail(404, 'notFound');
        return { proposal: JSON.parse(row.proposal), applied: !!row.applied };
    }
    const fresh = (proposal, item, snapshot) => item.identity === proposal.identity && snapshot.revision === proposal.revision;
    const preview = (name, sessionId, id) => serialize(async () => {
        const item = await document(name);
        const session = sessionFor(await ensure(item), sessionId);
        const { proposal, applied } = proposalFor(session, id);
        if (applied) return { applied: true };
        const snapshot = await readDocument(item.full);
        const stale = !fresh(proposal, item, snapshot);
        const parts = stale ? [] : diffLines(snapshot.source, proposal.markdown, { timeout: 180, stripTrailingCr: true });
        return { stale, before: parts ? undefined : snapshot.source, after: parts ? undefined : proposal.markdown,
            parts: parts?.map(part => ({ kind: part.added ? 'add' : part.removed ? 'remove' : 'same', text: part.value })),
            images: proposal.images.map(publicImage) };
    });

    const apply = (name, sessionId, id) => serialize(async () => {
        const item = await document(name);
        const doc = await ensure(item);
        const session = sessionFor(doc, sessionId);
        const { proposal, applied } = proposalFor(session, id);
        if (applied) return { ok: true };
        if (!fresh(proposal, item, await readDocument(item.full))) fail(409, 'conflict');
        const temporary = path.join(item.parent, `.md-ai-${randomUUID()}.tmp`);
        const added = [];
        let replaced = false;
        try {
            await fs.writeFile(temporary, (proposal.bom ? '\ufeff' : '') + proposal.markdown, { mode: item.mode, flag: 'wx' });
            if (proposal.images.length) {
                const privateDir = await attachmentsDir(doc, session);
                const imageDir = await directory(item.parent, ['images'], true);
                for (const image of proposal.images) {
                    const bytes = await readLimited(path.join(privateDir, image.file), MAX_IMAGE, 'imagesTooLarge');
                    if (revisionOf(bytes) !== image.digest) fail(409, 'conflict');
                    const to = path.join(imageDir, image.file);
                    try {
                        await fs.writeFile(to, bytes, { flag: 'wx', mode: 0o644 });
                        added.push(to);
                    } catch (error) {
                        if (error.code !== 'EEXIST' || revisionOf(await readLimited(to, MAX_IMAGE, 'imagesTooLarge')) !== image.digest) throw error;
                    }
                }
            }
            const current = await document(name);
            if (!fresh(proposal, current, await readDocument(current.full))) fail(409, 'conflict');
            await fs.rename(temporary, current.full);
            replaced = true;
            const next = await document(name);
            await store.change(() => {
                store.run('UPDATE documents SET identity=? WHERE id=?', [next.identity, doc.id]);
                store.run('UPDATE turns SET applied=1 WHERE id=?', [id]);
            });
            return { ok: true };
        } finally {
            if (!replaced) await Promise.all([temporary, ...added].map(file => fs.unlink(file).catch(() => {})));
        }
    });

    const relocate = (item, move) => serialize(() => detachAndMove(store, item, move));
    const destroyed = (entry, erase) => serialize(() => purgeTrash(root, store, entry, erase, async ids => {
        const deleted = new Set(ids);
        const active = [...jobs].filter(([, job]) => deleted.has(job.documentId));
        for (const [, job] of active) job.controller.abort();
        await Promise.allSettled(active.map(([, job]) => job.execution));
        for (const [session] of active) jobs.delete(session);
    }));
    function close() {
        if (closePromise) return closePromise;
        closing = true;
        closePromise = (async () => {
            await queue;
            for (const job of jobs.values()) job.controller.abort();
            await Promise.all([...jobs.values()].map(job => job.done));
            await locked.close();
        })();
        return closePromise;
    }
    return { state, listSessions, renameSession, newSession, deleteSession, clearChat, send, cancel, attachment, preview, apply, relocate, destroyed, close,
        coordinateDocumentWrite: serialize };
}

module.exports = { createAssistant };
