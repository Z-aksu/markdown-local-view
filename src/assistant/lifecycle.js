const fs = require('node:fs/promises');
const path = require('node:path');
const { directory, fileIdentity, UUID, fail } = require('./files');
const { lockStore } = require('./store');
const { purgeLegacyThreads } = require('./codex');
const { isMarkdownFile } = require('../markdown-file');

// Match the physical files in this trash entry, not its original path. A different
// document can already exist (or even have been trashed again) at that path.
async function documentsIn(store, payload, folder) {
    const byIdentity = new Map(store.all('SELECT identity, id FROM documents').map(row => [row.identity, row.id]));
    const ids = new Set();
    if (!byIdentity.size) return ids;
    async function visit(file, isFolder) {
        if (isFolder) {
            for await (const entry of await fs.opendir(file)) {
                if (entry.isDirectory() || (entry.isFile() && isMarkdownFile(entry.name))) {
                    await visit(path.join(file, entry.name), entry.isDirectory());
                }
            }
        } else {
            const stat = await fs.lstat(file, { bigint: true });
            if (stat.isFile() && stat.nlink === 1n) {
                const id = byIdentity.get(fileIdentity(stat));
                if (id) ids.add(id);
            }
        }
    }
    await visit(payload, folder);
    return ids;
}

async function detachAndMove(store, item, move) {
    if (store) {
        const ids = await documentsIn(store, item.full, item.stat.isDirectory());
        // Also detach stale path mappings, but never reassign their identities.
        const prefix = item.relative + '/';
        const rows = store.all('SELECT id FROM documents WHERE path = ? OR substr(path, 1, length(?)) = ?',
            [item.relative, prefix, prefix]);
        for (const row of rows) ids.add(row.id);
        if (ids.size) await store.change(() => {
            for (const id of ids) store.run("UPDATE documents SET path = '@removed/' || id WHERE id = ?", [id]);
        });
    }
    return move();
}

async function removeWorkspace(root, docId, sessionId) {
    const ids = sessionId === undefined ? [docId] : [docId, sessionId];
    if (!ids.every(id => UUID.test(id))) fail(503, 'storageFailed');
    // directory validates the resolved path and rejects links in every component.
    const workspace = await directory(root, ['.md', 'agent-workspace', ...ids]).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
    });
    if (workspace) await fs.rm(workspace, { recursive: true, force: true });
}

async function purgeTrash(root, store, entry, erase, stopJobs = async () => {}) {
    if (!store) return erase();
    const { id, type } = entry.record;
    const pending = () => store.all('SELECT document_id FROM trash_documents WHERE trash_id = ?', [id]).map(row => row.document_id);
    if (!entry.destroying) {
        const ids = await documentsIn(store, entry.payload, type === 'directory');
        const previous = pending();
        if (ids.size || previous.length) await store.change(() => {
            store.run('DELETE FROM trash_documents WHERE trash_id = ?', [id]);
            for (const doc of ids) store.run('INSERT INTO trash_documents VALUES (?, ?)', [id, doc]);
        });
    }
    const ids = pending();
    // Do not erase assistant history unless the trash payload was actually destroyed.
    // The journal remains if the process stops before the private data can be removed.
    await erase();
    if (!ids.length) return;
    await stopJobs(ids);
    const threads = ids.flatMap(doc => store.all('SELECT thread FROM sessions WHERE document_id = ? AND thread IS NOT NULL', [doc]).map(row => row.thread));
    await purgeLegacyThreads(root, threads);
    for (const id of ids) await removeWorkspace(root, id);
    await store.change(() => {
        for (const doc of ids) {
            store.run('DELETE FROM turns WHERE session_id IN (SELECT id FROM sessions WHERE document_id = ?)', [doc]);
            store.run('DELETE FROM sessions WHERE document_id = ?', [doc]);
            store.run('DELETE FROM documents WHERE id = ?', [doc]);
        }
        store.run('DELETE FROM trash_documents WHERE trash_id = ?', [id]);
    });
}

async function withStoredAssistant(root, action) {
    const locked = await lockStore(root, { create: false });
    try { return await action(locked?.store); }
    finally { await locked?.close(); }
}

module.exports = { detachAndMove, purgeTrash, removeWorkspace, withStoredAssistant };
