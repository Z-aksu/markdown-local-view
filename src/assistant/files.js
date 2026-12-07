const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { isConfigPath } = require('../workspace-config');

const MAX_DOCUMENT = 192 * 1024;
const MAX_IMAGES = 6;
const MAX_IMAGE = 4 * 1024 * 1024;
const MAX_UPLOAD = 12 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const generatedName = /^[a-z0-9][a-z0-9_-]{0,79}\.(?:png|jpe?g|webp)$/i;

class AssistantError extends Error {
    constructor(status, code) { super(code); this.status = status; this.code = code; }
}
const fail = (status, code) => { throw new AssistantError(status, code); };
const fileIdentity = stat => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
const revisionOf = data => createHash('sha256').update(data).digest('hex');
const relativeTo = (root, file) => path.relative(root, file).split(path.sep).join('/');
const inside = relative => relative && relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative);

async function directory(base, parts, create = false) {
    let full = base;
    for (const part of parts) {
        full = path.join(full, part);
        if (create) await fs.mkdir(full, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
        const stat = await fs.lstat(full);
        if (!stat.isDirectory() || stat.isSymbolicLink()) fail(403, 'unsafePath');
        if (relativeTo(base, await fs.realpath(full)) !== relativeTo(base, full)) fail(403, 'unsafePath');
    }
    return full;
}

async function target(root, requested, isMarkdown) {
    if (typeof requested !== 'string' || !requested || requested.length > 4096 || path.isAbsolute(requested) ||
        requested.split('/').some(part => !part || part === '.' || part === '..' || /[\\:\x00-\x1f]|[. ]$/.test(part)) ||
        isConfigPath(requested) || !isMarkdown(requested)) fail(400, 'invalidDocument');
    const parts = requested.split('/');
    const name = parts.pop();
    const parent = await directory(root, parts);
    const full = path.join(parent, name);
    const stat = await fs.lstat(full, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) fail(403, 'unsafePath');
    const real = await fs.realpath(full);
    const relative = relativeTo(root, real);
    if (!inside(relative) || isConfigPath(relative) || !isMarkdown(real)) fail(403, 'unsafePath');
    return { full: real, path: relative, parent, identity: fileIdentity(stat), mode: Number(stat.mode) & 0o777 };
}

async function readLimited(file, max, code) {
    const before = await fs.lstat(file);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) fail(403, 'unsafePath');
    if (before.size > max) fail(413, code);
    const handle = await fs.open(file, 'r');
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) fail(409, 'conflict');
        if (stat.size > max) fail(413, code);
        const data = Buffer.allocUnsafe(stat.size + 1);
        let offset = 0;
        while (offset < data.length) {
            const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
            if (!bytesRead) break;
            offset += bytesRead;
        }
        if (offset !== stat.size) fail(409, 'conflict');
        return data.subarray(0, offset);
    } finally { await handle.close(); }
}

async function readDocument(file, max = MAX_DOCUMENT) {
    const bytes = await readLimited(file, max, 'documentTooLarge');
    let source;
    try { source = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { fail(415, 'invalidMarkdown'); }
    if (source.includes('\0')) fail(415, 'invalidMarkdown');
    return { source, revision: revisionOf(bytes), bom: bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])),
        crlf: source.includes('\r\n') && !source.replaceAll('\r\n', '').includes('\n') };
}

function imageType(bytes) {
    if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
        bytes.toString('ascii', 12, 16) === 'IHDR') return { ext: 'png', mime: 'image/png' };
    if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' };
    if (bytes.length >= 16 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
        return { ext: 'webp', mime: 'image/webp' };
    }
    fail(415, 'invalidImage');
}

function decodeImages(values = []) {
    if (!Array.isArray(values) || values.length > MAX_IMAGES) fail(400, 'tooManyImages');
    let total = 0;
    return values.map(value => {
        if (typeof value?.name !== 'string' || typeof value?.data !== 'string' || !value.data.length || value.data.length % 4 ||
            !/^[A-Za-z0-9+/]+={0,2}$/.test(value.data)) fail(400, 'invalidImage');
        if (value.data.length > Math.ceil(MAX_IMAGE / 3) * 4) fail(413, 'imagesTooLarge');
        const bytes = Buffer.from(value.data, 'base64');
        total += bytes.length;
        if (bytes.length > MAX_IMAGE || total > MAX_UPLOAD) fail(413, 'imagesTooLarge');
        return { name: value.name.split(/[/\\]/).at(-1).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 180) || 'image', bytes, ...imageType(bytes) };
    });
}

async function saveImage(dir, image) {
    const id = randomUUID();
    const file = `md-ai-${id}.${image.ext}`;
    await fs.writeFile(path.join(dir, file), image.bytes, { flag: 'wx', mode: 0o600 });
    return { id, file, name: image.name, mime: image.mime, digest: revisionOf(image.bytes) };
}

module.exports = { AssistantError, MAX_DOCUMENT, MAX_IMAGES, MAX_IMAGE, MAX_UPLOAD, UUID, generatedName, fail, revisionOf,
    relativeTo, directory, fileIdentity, target, readLimited, readDocument, imageType, decodeImages, saveImage };
