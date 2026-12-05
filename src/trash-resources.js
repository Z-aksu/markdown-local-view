const fs = require('node:fs/promises');
const { constants, createReadStream } = require('node:fs');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { directory, fileIdentity, relativeTo } = require('./assistant/files');
const { isMarkdownFile } = require('./markdown-file');

const missing = error => error.code === 'ENOENT' || error.code === 'ENOTDIR';
const copyFlags = constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE;
const stamp = stat => `${fileIdentity(stat)}:${stat.size}:${stat.mtimeNs}`;
function resourceParts(relative) {
    const parts = typeof relative === 'string' ? relative.split('/') : [];
    return parts.length > 1 && parts[0].toLowerCase() === 'images' && parts.every(part => part && !part.startsWith('.') &&
        !/[\x00-\x1f\x7f<>:"\\|?*]|[. ]$/.test(part) &&
        !/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])\s*(?:\.|$)/i.test(part)) ? parts : null;
}

async function fileInfo(full) {
    const stat = await fs.lstat(full, { bigint: true }).catch(error => { if (missing(error)) return null; throw error; });
    return stat?.isFile() && stat.nlink === 1n ? { full, stat } : null;
}

async function originalFile(root, documentPath, resource, create = false) {
    const parts = resourceParts(resource);
    const name = parts.pop();
    const parent = documentPath.split('/').slice(0, -1);
    const base = await directory(root, parent);
    return path.join(await directory(base, parts, create), name);
}

async function existingOriginal(root, documentPath, resource) {
    try {
        const full = await originalFile(root, documentPath, resource);
        const info = await fileInfo(full);
        if (info && path.relative(full, await fs.realpath(full)) === '') return info;
    } catch (error) {
        if (!missing(error) && error.code !== 'unsafePath') throw error;
    }
    return null;
}

async function* markdownDocuments(folder, prefix = '') {
    let stream;
    try { stream = await fs.opendir(folder); }
    catch (error) { if (missing(error)) return; throw error; }
    for await (const entry of stream) {
        if (entry.name.startsWith('.')) continue;
        const full = path.join(folder, entry.name);
        const relative = prefix + entry.name;
        if (entry.isDirectory()) yield* markdownDocuments(full, relative + '/');
        else if (entry.isFile() && isMarkdownFile(entry.name)) yield { full, relative };
    }
}

async function sharedOriginals(root, originals, referencedAssets, recoverableDocuments) {
    const key = full => process.platform === 'win32' ? full.toLowerCase() : full;
    const remaining = new Set(originals.map(file => key(file.full)));
    const shared = new Set();
    const resolved = new Map();
    async function scan(documents) {
        for await (const { full, relative } of documents) {
            let source;
            try { source = await fs.readFile(full, 'utf8'); }
            catch (error) { if (missing(error)) continue; throw error; }
            for (const reference of referencedAssets(source, relative, { includeDocumentLinks: true })) {
                const candidate = path.resolve(root, reference);
                const relativeCandidate = relativeTo(root, candidate);
                if (!relativeCandidate || relativeCandidate.startsWith('../') || relativeCandidate === '..' || path.isAbsolute(relativeCandidate)) continue;
                let target = key(candidate);
                if (!remaining.has(target)) {
                    if (!resolved.has(target)) {
                        const actual = await fs.realpath(candidate).catch(error => { if (missing(error)) return null; throw error; });
                        resolved.set(target, actual && key(actual));
                    }
                    target = resolved.get(target);
                }
                if (remaining.delete(target)) shared.add(target);
                if (!remaining.size) return;
            }
        }
    }
    try {
        await scan(markdownDocuments(root));
        if (remaining.size) await scan(recoverableDocuments());
    } catch {
        // An unreadable document or directory may still refer to these files.
        return new Set(originals.map(file => file.full));
    }
    return new Set(originals.filter(file => shared.has(key(file.full))).map(file => file.full));
}

async function stageDocumentResources(root, item, entry, referencedAssets) {
    const source = await fs.readFile(item.full, 'utf8');
    const base = path.dirname(item.full);
    const resources = [];
    const seen = new Set();
    for (const reference of referencedAssets(source, item.relative, { imagesOnly: true })) {
        const relative = relativeTo(base, path.join(root, reference));
        if (!resourceParts(relative)) continue;
        const file = await existingOriginal(root, item.relative, relative);
        if (!file || seen.has(fileIdentity(file.stat))) continue;
        try {
            const staged = await directory(entry, ['resources'], true);
            await fs.copyFile(file.full, path.join(staged, String(resources.length)), copyFlags);
        } catch (error) { if (missing(error)) continue; throw error; }
        seen.add(fileIdentity(file.stat));
        resources.push({ path: relative, stamp: stamp(file.stat) });
    }
    // Commit the inventory before moving the Markdown or unlinking any original.
    await fs.writeFile(path.join(entry, 'resources.json'), JSON.stringify(resources), { flag: 'wx', mode: 0o600 });
    return resources;
}

async function readResourceInventory(entry) {
    const file = path.join(entry, 'resources.json');
    const stat = await fs.lstat(file).catch(error => { if (missing(error)) return null; throw error; });
    if (!stat) return null;
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid trash resource inventory');
    const entries = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!Array.isArray(entries) || !entries.every(item => typeof item?.path === 'string' && typeof item.stamp === 'string' && /^-?\d+(?::-?\d+){4}$/.test(item.stamp))) {
        throw new Error('Invalid trash resource inventory');
    }
    return entries;
}

async function removeUnusedOriginals(root, documentPath, resources, referencedAssets, recoverableDocuments,
    onError = error => { throw error; }) {
    const originals = [];
    for (const resource of resources) {
        if (!resourceParts(resource.path)) continue;
        const file = await existingOriginal(root, documentPath, resource.path).catch(onError);
        if (file && stamp(file.stat) === resource.stamp) originals.push({ full: file.full, ...resource });
    }
    if (!originals.length) return [];
    const shared = await sharedOriginals(root, originals, referencedAssets, recoverableDocuments);
    const removed = [];
    for (const file of originals) {
        if (shared.has(file.full)) continue;
        try {
            const current = await existingOriginal(root, documentPath, file.path);
            if (current && stamp(current.stat) === file.stamp) {
                await fs.unlink(current.full).catch(error => { if (!missing(error)) throw error; });
                removed.push(file.path);
            }
        } catch (error) { onError(error); }
    }
    return removed;
}

async function digest(file) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
}

async function compareRestoredResource(stored, original) {
    const file = await fileInfo(original);
    if (file && stored.stat.size === file.stat.size && await digest(stored.full) === await digest(file.full)) return;
    throw Object.assign(new Error('A different resource exists at the original path'), { code: 'RESTORE_RESOURCE_CONFLICT' });
}

async function restoreDocumentResources(root, entry, restoreDocument) {
    const resources = await readResourceInventory(entry.directory);
    if (!resources?.length) return restoreDocument();
    const staged = await directory(entry.directory, ['resources']).catch(error => { if (missing(error)) return null; throw error; });
    if (!staged) return restoreDocument();
    const added = [];
    try {
        for (const [index, resource] of resources.entries()) {
            if (!resourceParts(resource.path)) continue;
            const stored = await fileInfo(path.join(staged, String(index)));
            if (!stored) continue;
            const original = await originalFile(root, entry.record.path, resource.path, true);
            try { await fs.copyFile(stored.full, original, copyFlags); }
            catch (error) {
                if (error.code !== 'EEXIST') throw error;
                await compareRestoredResource(stored, original);
                continue;
            }
            const copied = await fileInfo(original);
            if (copied) added.push({ full: original, stamp: stamp(copied.stat) });
        }
        await restoreDocument();
    } catch (error) {
        await Promise.allSettled(added.map(async file => {
            const current = await fileInfo(file.full);
            if (current && stamp(current.stat) === file.stamp) await fs.unlink(file.full);
        }));
        throw error;
    }
}

module.exports = { markdownDocuments, readResourceInventory, removeUnusedOriginals, restoreDocumentResources,
    stageDocumentResources, resourceStamp: stamp };
