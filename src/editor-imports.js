const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { directory, fail, relativeTo, revisionOf } = require('./assistant/files');
const { decodePath, encodePathPart } = require('./editor-contract.mjs');
const { removeUnusedOriginals, resourceStamp } = require('./trash-resources');

const missing = error => error.code === 'ENOENT' || error.code === 'ENOTDIR';
const ledgerPath = (root, create) => directory(root, ['.md', 'editor-imports'], create);
const ledgerEntry = (ledger, relative) => path.join(ledger, revisionOf(process.platform === 'win32' ? relative.toLowerCase() : relative));

async function readImport(ledger, relative) {
    if (!ledger) return null;
    const file = ledgerEntry(ledger, relative);
    try {
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.size > 1024) return null;
        const data = JSON.parse(await fs.readFile(file, 'utf8'));
        return typeof data?.stamp === 'string' && /^[a-f0-9]{64}$/.test(data.digest) ? data : null;
    } catch (error) {
        if (missing(error) || error instanceof SyntaxError) return null;
        throw error;
    }
}

async function writeRecord(file, data) {
    const temporary = path.join(path.dirname(file), randomUUID() + '.tmp');
    try {
        await fs.writeFile(temporary, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
        await fs.rename(temporary, file);
    } finally { await fs.unlink(temporary).catch(() => {}); }
}

async function recordImport(root, full, bytes, stat) {
    const ledger = await ledgerPath(root, true);
    const relative = relativeTo(root, full);
    const file = ledgerEntry(ledger, relative);
    const previous = await readImport(ledger, relative);
    await writeRecord(file, { stamp: resourceStamp(stat), digest: revisionOf(bytes) });
    return () => previous ? writeRecord(file, previous) : fs.unlink(file);
}

// Restore uploads use the exact original path. Only bytes previously recorded by this editor may use it.
function importPath(value) {
    if (typeof value !== 'string') return null;
    const parts = decodePath(value).split('/');
    const [folder, name] = parts;
    if (parts.length !== 2 || folder !== 'images' || !name || /^\.|[\\:\x00-\x1f<>"|?*]|[. ]$/.test(name) ||
        parts.map(encodePathPart).join('/') !== value) return null;
    return parts;
}

async function restoreImport(root, parent, parts, bytes, write) {
    const ledger = await ledgerPath(root, false).catch(error => { if (missing(error)) return null; throw error; });
    const full = path.join(parent, ...parts);
    const record = await readImport(ledger, relativeTo(root, full));
    if (!record || record.digest !== revisionOf(bytes)) fail(400, 'invalidResources');
    const folder = await directory(parent, [parts[0]], true);
    const destination = path.join(folder, parts[1]);
    if (await write(destination, bytes)) return;
    const existing = await fs.lstat(destination, { bigint: true }).catch(error => { if (missing(error)) return null; throw error; });
    if (!existing?.isFile() || resourceStamp(existing) !== record.stamp) fail(409, 'resourceNameConflict');
}

async function cleanupImports(root, item, before, after, { referencedAssets, recoverableDocuments }) {
    const ledger = await ledgerPath(root, false).catch(error => { if (missing(error)) return null; throw error; });
    if (!ledger) return { removedResources: [] };
    const document = relativeTo(root, item.full);
    const kept = referencedAssets(after, document, { includeDocumentLinks: true });
    const candidates = [];
    for (const asset of referencedAssets(before, document, { imagesOnly: true })) {
        if (kept.has(asset)) continue;
        const relative = relativeTo(item.parent, path.join(root, asset));
        if (!importPath(relative.split('/').map(encodePathPart).join('/'))) continue;
        const record = await readImport(ledger, asset);
        if (record) candidates.push({ path: relative, stamp: record.stamp });
    }
    let cleanupPending = false;
    const removed = await removeUnusedOriginals(root, document, candidates, referencedAssets, recoverableDocuments,
        () => { cleanupPending = true; });
    return { removedResources: removed.map(relative => relative.split('/').map(encodePathPart).join('/')),
        ...(cleanupPending && { cleanupPending }) };
}

module.exports = { cleanupImports, importPath, recordImport, restoreImport };
