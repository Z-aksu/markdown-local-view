const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { diffLines } = require('diff');
const { isMarkdownFile } = require('./markdown-file');
const { AssistantError, directory, fail, readDocument, relativeTo, revisionOf, target } = require('./assistant/files');
const { cleanupImports, importPath, recordImport, restoreImport } = require('./editor-imports');
const { MAX_EDITOR_DOCUMENT, MAX_EDITOR_FILES, MAX_EDITOR_FILE, MAX_EDITOR_UPLOAD,
    encodePathPart, pendingResourcePaths, pendingResourcePattern, resourceImageExtension } = require('./editor-contract.mjs');

function version(item, snapshot) {
    return revisionOf(item.identity + ':' + snapshot.revision);
}

async function openDocument(root, relative) {
    const item = await target(root, relative, isMarkdownFile);
    const snapshot = await readDocument(item.full, MAX_EDITOR_DOCUMENT);
    const current = await target(root, relative, isMarkdownFile);
    if (current.identity !== item.identity) fail(409, 'conflict');
    return { item, snapshot, revision: version(item, snapshot) };
}

async function readEditableDocument(root, relative) {
    const { snapshot, revision } = await openDocument(root, relative);
    return { source: snapshot.source, revision };
}

function restoreLineEndings(source, markdown) {
    const lines = source.match(/[^\r\n]*(?:\r\n|\n|\r)|[^\r\n]+$/g) ?? [];
    const normalized = source.replace(/\r\n?/g, '\n');
    if (normalized === markdown) return source;
    const lineEndings = lines.map(line => /\r\n|\n|\r$/.exec(line)?.[0] ?? '');
    const preferred = lineEndings.find(Boolean) ?? '\n';
    if (lineEndings.every(ending => !ending || ending === preferred)) return markdown.replaceAll('\n', preferred);
    let index = 0;
    let replaced = [];
    return diffLines(normalized, markdown, { timeout: 150 })?.map(part => {
        if (part.removed) {
            replaced = lineEndings.slice(index, index + part.count);
            index += part.count;
            return '';
        }
        if (part.added) {
            let added = 0;
            const result = part.value.replaceAll('\n', () => replaced[added++] || lineEndings[index] || lineEndings[index - 1] || preferred);
            replaced = [];
            return result;
        }
        replaced = [];
        const original = lines.slice(index, index + part.count).join('');
        index += part.count;
        return original;
    }).join('') ?? fail(422, 'mixedLineEndings');
}

function safeFileName(value) {
    let name = value.split(/[/\\]/).at(-1).replace(/[\x00-\x1f\x7f<>:"|?*]/g, '-').trim()
        .replace(/^\.+|[. ]+$/g, '');
    if (!name) name = 'file';
    if (/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])\s*(?:\.|$)/i.test(name)) name = '_' + name;
    const extension = path.extname(name);
    const suffix = Buffer.byteLength(extension) <= 24 ? extension : '';
    let base = suffix ? name.slice(0, -suffix.length) : name;
    while (Buffer.byteLength(base) > 170) base = Array.from(base).slice(0, -1).join('');
    return base + suffix;
}

function readUploads(input, referenced, restore) {
    if (!Array.isArray(input) || !Array.isArray(restore) || input.length + restore.length > MAX_EDITOR_FILES) fail(400, 'invalidResources');
    let total = 0;
    function readBytes(data) {
        if (typeof data !== 'string' || data.length % 4) fail(400, 'invalidResources');
        if (data.length > Math.ceil(MAX_EDITOR_FILE / 3) * 4) fail(413, 'resourcesTooLarge');
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data)) fail(400, 'invalidResources');
        const bytes = Buffer.from(data, 'base64');
        total += bytes.length;
        if (bytes.length > MAX_EDITOR_FILE || total > MAX_EDITOR_UPLOAD) fail(413, 'resourcesTooLarge');
        return bytes;
    }
    const files = new Map();
    for (const file of input) {
        if (!referenced.has(file?.key) || files.has(file.key) || typeof file.name !== 'string' ||
            file.name.length > 1024 || !file.name.isWellFormed() || typeof file.mime !== 'string' || file.mime.length > 100) fail(400, 'invalidResources');
        const bytes = readBytes(file.data);
        const imageExtension = resourceImageExtension(file.name, file.mime);
        if (!imageExtension) fail(400, 'invalidResources');
        let name = safeFileName(file.name);
        if (imageExtension && !resourceImageExtension(name, '')) {
            name = (path.parse(name).name || 'image') + '.' + imageExtension;
        }
        files.set(file.key, { name, bytes });
    }
    if (files.size !== referenced.size) fail(400, 'invalidResources');
    const restored = new Map();
    for (const file of restore) {
        const parts = importPath(file?.path);
        if (!parts || restored.has(file.path)) fail(400, 'invalidResources');
        restored.set(file.path, { parts, bytes: readBytes(file.data) });
    }
    return { files, restored };
}

async function writeResource(parent, file, write) {
    const folder = await directory(parent, ['images'], true);
    const { name, ext } = path.parse(file.name);
    for (let number = 1; number <= 1000; number++) {
        const basename = number === 1 ? file.name : name + '-' + number + ext;
        if (await write(path.join(folder, basename), file.bytes)) return 'images/' + encodePathPart(basename);
    }
    fail(409, 'resourceNameConflict');
}

async function saveEditableDocument(root, { path: relative, revision, markdown, resources = [], restoreResources = [] }, resourceOptions) {
    if (typeof markdown !== 'string' || !markdown.isWellFormed() || /[\r\0]/.test(markdown) ||
        typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) fail(400, 'invalidRequest');
    if (Buffer.byteLength(markdown) > MAX_EDITOR_DOCUMENT) fail(413, 'documentTooLarge');

    const initial = await openDocument(root, relative);
    if (initial.revision !== revision) fail(409, 'conflict');
    const referenced = pendingResourcePaths(markdown);
    const { files, restored } = readUploads(resources, referenced, restoreResources);
    const replacements = {};
    const { item, snapshot } = initial;
    const temporary = path.join(item.parent, '.mdv-edit-' + randomUUID() + '.tmp');
    const added = [];
    const rollbackRecords = [];
    const restoredResources = [];
    let committed = false;
    let hasTemporary = false;
    async function write(destination, bytes) {
        const handle = await fs.open(destination, 'wx', 0o644).catch(error => {
            if (error.code !== 'EEXIST') throw error;
        });
        if (!handle) return false;
        added.push(destination);
        try { await handle.writeFile(bytes); }
        finally { await handle.close(); }
        rollbackRecords.push(await recordImport(root, destination, bytes, await fs.lstat(destination, { bigint: true })));
        return true;
    }
    try {
        if (files.size || restored.size) {
            const inDraft = resourceOptions.referencedAssets(markdown, relativeTo(root, item.full), { imagesOnly: true });
            for (const key of files.keys()) {
                if (!inDraft.has(relativeTo(root, path.join(item.parent, key)))) fail(400, 'invalidResources');
            }
            for (const [key, { parts, bytes }] of restored) {
                if (!inDraft.has(relativeTo(root, path.join(item.parent, ...parts)))) continue;
                await restoreImport(root, item.parent, parts, bytes, write);
                restoredResources.push(key);
            }
        }
        for (const [key, file] of files) replacements[key] = await writeResource(item.parent, file, write);
        markdown = markdown.replaceAll(pendingResourcePattern, key => replacements[key]);
        const source = restoreLineEndings(snapshot.source, markdown);
        if (Buffer.byteLength(source) + (snapshot.bom ? 3 : 0) > MAX_EDITOR_DOCUMENT) fail(413, 'documentTooLarge');
        if (source === snapshot.source) {
            committed = true;
            return { revision, replacements, restoredResources, source };
        }
        const bytes = Buffer.from((snapshot.bom ? '\ufeff' : '') + source);
        const handle = await fs.open(temporary, 'wx', item.mode);
        hasTemporary = true;
        try { await handle.writeFile(bytes); }
        finally { await handle.close(); }
        const current = await openDocument(root, relative);
        if (current.revision !== revision) fail(409, 'conflict');
        await fs.rename(temporary, current.item.full);
        committed = true;
        const saved = await target(root, relative, isMarkdownFile);
        const cleanup = await cleanupImports(root, saved, snapshot.source, source, resourceOptions).catch(() => ({ cleanupPending: true }));
        return { revision: version(saved, { revision: revisionOf(bytes) }), replacements, restoredResources, ...cleanup, source };
    } finally {
        if (!committed) await Promise.allSettled([
            ...added.map(file => fs.unlink(file)), ...rollbackRecords.map(rollback => rollback()),
            ...(hasTemporary ? [fs.unlink(temporary)] : [])
        ]);
    }
}

module.exports = { AssistantError, readEditableDocument, saveEditableDocument };

