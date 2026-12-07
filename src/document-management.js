const express = require('express');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { resolveEditor, launchEditor } = require('./external-editor');
const { DEFAULT_CONFIG, isConfigPath } = require('./workspace-config');
const { actionMessage } = require('./viewer-locale');
const { isMarkdownFile } = require('./markdown-file');
const { relativeTo } = require('./assistant/files');
const { AssistantError, readEditableDocument, saveEditableDocument } = require('./document-editor');
const { MAX_EDITOR_DOCUMENT } = require('./editor-contract.mjs');
const { detachAndMove, purgeTrash, withStoredAssistant } = require('./assistant/lifecycle');
const { markdownDocuments, readResourceInventory, removeUnusedOriginals, restoreDocumentResources, stageDocumentResources } = require('./trash-resources');

const isManagedMarkdown = name => /\.md$/i.test(name);

function isLocalRequest(req) {
    const { remoteAddress, localPort } = req.socket;
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remoteAddress)) return false;
    if (Object.keys(req.headers).some(key => key === 'forwarded' || key.startsWith('x-forwarded-'))) return false;
    const port = localPort === 80 ? '(?::80)?' : `:${localPort}`;
    return new RegExp(`^(?:localhost|127\\.0\\.0\\.1|\\[::1\\])${port}$`, 'i').test(req.get('host') || '');
}

function canManage(req, auth) {
    return isLocalRequest(req) && !!auth?.isActive(req);
}

function isLocalAction(req, auth) {
    return canManage(req, auth) && req.get('origin') === new URL(`http://${req.get('host')}`).origin &&
        (!req.get('sec-fetch-site') || req.get('sec-fetch-site') === 'same-origin');
}

class ActionError extends Error {
    constructor(status, messageKey) {
        super(actionMessage('en', messageKey));
        this.status = status;
        this.messageKey = messageKey;
    }
}

function validName(name) {
    return typeof name === 'string' && name.length > 0 && name === name.trim() && !name.startsWith('.') &&
        !name.endsWith('.') && !/[\x00-\x1f\x7f<>:"/\\|?*]/.test(name) &&
        !/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])\s*(?:\.|$)/i.test(name) &&
        Buffer.byteLength(name, 'utf8') <= 255;
}

function itemName(name, type) {
    if (!validName(name)) throw new ActionError(400, 'invalidName');
    if (type === 'file' && !isManagedMarkdown(name)) {
        if (path.extname(name)) throw new ActionError(400, 'markdownOnly');
        name += '.md';
        if (!validName(name)) throw new ActionError(400, 'filenameTooLong');
    }
    return name;
}

function itemPathParts(relative, validateName = validName) {
    const parts = typeof relative === 'string' ? relative.split('/') : [];
    return parts.length && parts.every(validateName) ? parts : null;
}

async function existingItem(root, relative, { allowRoot = false, validateName } = {}) {
    if (relative === '' && allowRoot) return { full: root, relative };
    const parts = itemPathParts(relative, validateName);
    if (!parts) throw new ActionError(400, 'invalidPath');
    let full = root;
    let stat;
    for (const [index, part] of parts.entries()) {
        full = path.join(full, part);
        stat = await fs.lstat(full);
        if (stat.isSymbolicLink() || (index < parts.length - 1 && !stat.isDirectory())) {
            throw new ActionError(403, 'linkedPath');
        }
    }
    // Check the actual target as well, including alternate Windows spellings such as short names.
    const real = await fs.realpath(full);
    const realRelative = path.relative(root, real);
    if (!realRelative || realRelative === '..' || realRelative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(realRelative) || isConfigPath(realRelative)) {
        throw new ActionError(403, 'forbiddenPath');
    }
    return { full: real, relative, stat };
}

async function checkRenameTarget(source, target) {
    let stat;
    try { stat = await fs.lstat(target); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    // Case-insensitive file systems expose the original name at both paths during a case-only rename.
    if (!stat.isSymbolicLink() && source.toLowerCase() === target.toLowerCase() &&
        await fs.realpath(source) === await fs.realpath(target)) return;
    throw new ActionError(409, 'nameConflict');
}

function fsError(error) {
    if (error instanceof ActionError) return error;
    switch (error.code) {
        case 'RESTORE_RESOURCE_CONFLICT': return new ActionError(409, 'restoreResourceConflict');
        case 'EEXIST': case 'ENOTEMPTY': return new ActionError(409, 'nameConflict');
        case 'ENOENT': case 'ENOTDIR': return new ActionError(404, 'unavailableItem');
        case 'EACCES': case 'EPERM': case 'EBUSY': case 'EROFS': return new ActionError(403, 'lockedItem');
        case 'ENAMETOOLONG': return new ActionError(400, 'pathTooLong');
        default: return new ActionError(500, 'operationFailed');
    }
}

const trashId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

async function trashDirectory(root, create = false) {
    const configDir = path.join(root, '.md');
    const directory = path.join(configDir, 'trash');
    for (const candidate of [configDir, directory]) {
        if (create) {
            try { await fs.mkdir(candidate, { mode: 0o700 }); }
            catch (error) { if (error.code !== 'EEXIST') throw error; }
        }
        try {
            const stat = await fs.lstat(candidate);
            if (!stat.isDirectory() || stat.isSymbolicLink()) throw new ActionError(403, 'linkedTrash');
        } catch (error) {
            if (error.code === 'ENOENT' && !create) return null;
            throw error;
        }
    }
    return directory;
}

async function readTrashEntry(trash, id) {
    if (!trash || typeof id !== 'string' || !trashId.test(id)) return null;
    const directory = path.join(trash, id);
    const metadata = path.join(directory, 'metadata.json');
    const payload = path.join(directory, 'item');
    try {
        const entry = await fs.lstat(directory);
        if (!entry.isDirectory() || entry.isSymbolicLink()) return null;
        const info = await fs.lstat(metadata);
        if (!info.isFile() || info.isSymbolicLink() || info.size > 16 * 1024) return null;
        const data = JSON.parse(await fs.readFile(metadata, 'utf8'));
        if (!data || !itemPathParts(data.path) || typeof data.deletedAt !== 'string' || !Number.isFinite(Date.parse(data.deletedAt))) return null;
        if (data.type !== 'directory' && !(data.type === 'file' && isManagedMarkdown(data.path))) return null;
        const optionalStat = file => fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
        const marker = path.join(directory, 'destroying');
        const markerStat = await optionalStat(marker);
        if (markerStat && (!markerStat.isFile() || markerStat.nlink !== 1 || markerStat.size !== 0)) return null;
        const destroying = !!markerStat;
        const stat = await optionalStat(payload);
        if (!stat ? !destroying : stat.isSymbolicLink() || !(data.type === 'directory' ? stat.isDirectory() : stat.isFile())) return null;
        const record = { id, path: data.path, type: data.type, deletedAt: data.deletedAt, ...(destroying && { destroying }) };
        return { directory, metadata, payload, marker, destroying, record };
    } catch (error) {
        if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
        throw error;
    }
}

async function removeTrashWrapper(directory, metadata) {
    // Once its payload is gone, an incomplete wrapper is harmless and is ignored by the bin.
    await fs.rm(path.join(directory, 'resources'), { recursive: true, force: true }).catch(() => {});
    await fs.unlink(path.join(directory, 'resources.json')).catch(() => {});
    await fs.unlink(metadata).catch(() => {});
    await fs.rmdir(directory).catch(() => {});
}

function installManagement(app, rootPath, config, options, auth, preview, referencedAssets, renderMarkdown) {
    const json = express.json({ limit: '8kb' });
    const sendError = (res, status, key) => res.status(status).json({ error: actionMessage(config.language, key) });
    let pending = Promise.resolve();
    let editor;
    const editorApp = config.editor?.app ?? DEFAULT_CONFIG.editor.app;
    const editorLabels = { typora: 'Typora', vscode: 'VS Code' };
    const editorLabel = (options.editorPath === undefined && editorLabels[editorApp]) || 'External editor';
    const getEditor = () => {
        editor ||= resolveEditor(options.editorPath, editorApp, rootPath).catch(error => {
            editor = null;
            throw new ActionError(503, error.messageKey || 'editorLaunchFailed');
        });
        return editor;
    };

    const libraryName = path.basename(rootPath) || null;
    app.get('/api/capabilities', (req, res) => {
        const editable = canManage(req, auth);
        res.set('Cache-Control', 'no-store').json({ create: editable, rename: editable, move: editable, delete: editable, edit: editable, copyPath: editable, libraryName, editorLabel });
    });
    const ignoredFolders = new Set((config.ignoreFolders ?? DEFAULT_CONFIG.ignoreFolders).map(name => name.toLowerCase()));
    function relocate(root, item, move) {
        return options.assistant
            ? options.assistant.relocate(item, move)
            : withStoredAssistant(root, store => detachAndMove(store, item, move));
    }

    async function* unbundledTrashDocuments(root, except) {
        const trash = await trashDirectory(root);
        if (!trash) return;
        for (const id of await fs.readdir(trash)) {
            if (id === except) continue;
            const entry = await readTrashEntry(trash, id);
            if (!entry || entry.destroying) continue;
            if (entry.record.type === 'directory') yield* markdownDocuments(entry.payload, entry.record.path + '/');
            else if (!await readResourceInventory(entry.directory)) yield { full: entry.payload, relative: entry.record.path };
        }
    }

    app.get('/api/trash', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const site = req.get('sec-fetch-site');
        if (!canManage(req, auth) || (site && site !== 'same-origin')) {
            return sendError(res, 403, 'trashUnavailable');
        }
        try {
            await pending;
            const trash = await trashDirectory(await fs.realpath(rootPath));
            const items = [];
            if (trash) {
                for (const id of await fs.readdir(trash)) {
                    const entry = await readTrashEntry(trash, id);
                    if (entry) items.push(entry.record);
                }
            }
            items.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
            return res.json(items);
        } catch (error) {
            const { status, messageKey } = fsError(error);
            return sendError(res, status, messageKey);
        }
    });

    function serialize(handler) {
        const operation = pending.then(async () => handler(await fs.realpath(rootPath)));
        pending = operation.catch(() => {});
        return operation;
    }

    const editorJson = express.json({ limit: '52mb', inflate: false });
    function sendEditorError(res, error) {
        if (error instanceof AssistantError) return res.status(error.status).json({ error: error.code });
        const { status, messageKey } = fsError(error);
        return res.status(status).json({ error: messageKey });
    }
    app.get('/api/editor/document', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const site = req.get('sec-fetch-site');
        if (!canManage(req, auth) || (site && site !== 'same-origin')) return res.status(403).json({ error: 'forbidden' });
        try {
            await pending;
            return res.json(await readEditableDocument(await fs.realpath(rootPath), req.query.path));
        } catch (error) { return sendEditorError(res, error); }
    });
    const previewJson = express.json({ limit: 6 * MAX_EDITOR_DOCUMENT + 8192, inflate: false });
    app.post('/api/editor/preview', (req, res) => {
        res.set('Cache-Control', 'no-store');
        if (!isLocalAction(req, auth)) return res.status(403).json({ error: 'forbidden' });
        if (!req.is('application/json')) return res.status(415).json({ error: 'invalidRequest' });
        return previewJson(req, res, error => {
            if (error) return res.status(error.status === 413 ? 413 : 400).json({ error: 'invalidRequest' });
            const { path: relative, markdown } = req.body ?? {};
            if (typeof relative !== 'string' || relative.length > 4096 || !isMarkdownFile(relative) ||
                /[\\:\x00-\x1f]/.test(relative) || relative.split('/').some(part => !part || part === '.' || part === '..') ||
                isConfigPath(relative) || typeof markdown !== 'string') return res.status(400).json({ error: 'invalidRequest' });
            if (Buffer.byteLength(markdown) > MAX_EDITOR_DOCUMENT) return res.status(413).json({ error: 'documentTooLarge' });
            try { return res.json({ html: renderMarkdown(markdown, relative) }); }
            catch (cause) { return sendEditorError(res, cause); }
        });
    });
    app.put('/api/editor/document', (req, res, next) => {
        res.set('Cache-Control', 'no-store');
        if (!isLocalAction(req, auth)) return res.status(403).json({ error: 'forbidden' });
        if (!req.is('application/json')) return res.status(415).json({ error: 'invalidRequest' });
        return editorJson(req, res, error => {
            if (error) return res.status(error.status === 413 ? 413 : 400).json({ error: error.status === 413 ? 'resourcesTooLarge' : 'invalidRequest' });
            return next();
        });
    }, async (req, res) => {
        try {
            const result = await serialize(root => {
                const write = () => saveEditableDocument(root, req.body || {}, {
                    referencedAssets, recoverableDocuments: () => unbundledTrashDocuments(root)
                });
                return options.assistant?.coordinateDocumentWrite ? options.assistant.coordinateDocumentWrite(write) : write();
            });
            const { source, ...outcome } = result;
            // The write already committed. A failed preview can be retried by the reader.
            try { outcome.html = renderMarkdown(source, req.body.path); } catch {}
            return res.json(outcome);
        } catch (error) { return sendEditorError(res, error); }
    });

    function onAction(action, handler) {
        app.post(`/api/manage/${action}`, (req, res, next) => {
            res.set('Cache-Control', 'no-store');
            if (!isLocalAction(req, auth)) {
                return sendError(res, 403, 'actionUnavailable');
            }
            if (!req.is('application/json')) return sendError(res, 415, 'expectedJson');
            return json(req, res, error => {
                if (error) return sendError(res, error.status === 413 ? 413 : 400, 'invalidRequest');
                return next();
            });
        }, async (req, res) => {
            // Serialize viewer operations so concurrent requests cannot overwrite each other.
            const operation = serialize(root => handler(root, req.body || {}));
            try {
                const result = await operation;
                return res.status(action === 'create' ? 201 : 200).json(result);
            } catch (error) {
                const { status, messageKey } = fsError(error);
                if (action === 'create' && messageKey === 'unavailableItem') {
                    return sendError(res, status, 'createDirectoryUnavailable');
                }
                return sendError(res, status, messageKey);
            }
        });
    }

    onAction('document-path', async (root, { path: documentPath }) => {
        // Existing files can have names the viewer would refuse to create.
        const validateName = name => name.length > 0 && !name.startsWith('.') && !name.includes('\0') &&
            (process.platform !== 'win32' || !/[<>:"\\|?*]|[. ]$/.test(name));
        const item = await existingItem(root, documentPath, { validateName });
        if (!item.stat.isFile() || !isMarkdownFile(item.full)) throw new ActionError(400, 'chooseMarkdownFile');
        return { absolutePath: item.full, workspaceRoot: root };
    });

    onAction('create', async (root, { directory, type, name }) => {
        if (!['directory', 'file'].includes(type)) throw new ActionError(400, 'cannotCreateType');
        const basename = itemName(name, type);
        const parent = await existingItem(root, directory, { allowRoot: true });
        if (parent.stat && !parent.stat.isDirectory()) throw new ActionError(400, 'chooseFolder');
        const full = path.join(parent.full, basename);
        if (type === 'directory') await fs.mkdir(full);
        else await fs.writeFile(full, '', { flag: 'wx' });
        return { path: parent.relative ? `${parent.relative}/${basename}` : basename, type };
    });

    onAction('rename', async (root, { path: previousPath, name }) => {
        const item = await existingItem(root, previousPath);
        const type = item.stat.isDirectory() ? 'directory' : 'file';
        if (type === 'file' && !(item.stat.isFile() && isManagedMarkdown(item.full))) {
            throw new ActionError(400, 'cannotRenameType');
        }
        const basename = itemName(name, type);
        const parent = path.posix.dirname(item.relative);
        const renamed = parent === '.' ? basename : `${parent}/${basename}`;
        if (renamed !== item.relative) {
            const target = path.join(path.dirname(item.full), basename);
            await checkRenameTarget(item.full, target);
            await fs.rename(item.full, target);
        }
        return { path: renamed, previousPath: item.relative, type };
    });

    onAction('move', async (root, { path: previousPath, directory }) => {
        const item = await existingItem(root, previousPath);
        const type = item.stat.isDirectory() ? 'directory' : 'file';
        if (type === 'file' && !(item.stat.isFile() && isMarkdownFile(item.full))) throw new ActionError(400, 'cannotMoveType');
        const parent = await existingItem(root, directory, { allowRoot: true }).catch(error => {
            if (['ENOENT', 'ENOTDIR'].includes(error.code)) throw new ActionError(404, 'createDirectoryUnavailable');
            throw error;
        });
        if (parent.stat && !parent.stat.isDirectory()) throw new ActionError(400, 'chooseFolder');
        const destination = relativeTo(root, parent.full);
        if (destination.split('/').some(part => ignoredFolders.has(part.toLowerCase()))) {
            throw new ActionError(400, 'moveIgnoredFolder');
        }
        if (!path.relative(path.dirname(item.full), parent.full)) throw new ActionError(409, 'sameMoveDirectory');
        if (type === 'directory') {
            const nested = path.relative(item.full, parent.full);
            if (!nested || (nested !== '..' && !nested.startsWith(`..${path.sep}`) && !path.isAbsolute(nested))) {
                throw new ActionError(409, 'moveIntoDescendant');
            }
        }
        const target = path.join(parent.full, path.basename(item.full));
        const previous = relativeTo(root, item.full);
        await checkRenameTarget(item.full, target);
        await relocate(root, { ...item, relative: previous }, async () => {
            const move = async () => {
                await checkRenameTarget(item.full, target);
                await fs.rename(item.full, target);
            };
            try {
                if (type === 'directory' && process.platform === 'win32') await preview.withoutDirectoryWatchers(item.full, move);
                else await move();
            }
            catch (error) {
                if (error.code === 'EXDEV') throw new ActionError(409, 'moveCrossDevice');
                throw error;
            }
        });
        return { path: relativeTo(root, target), previousPath: previous, type };
    });

    onAction('delete', async (root, { path: documentPath, type }) => {
        if (!['directory', 'file'].includes(type)) throw new ActionError(400, 'chooseManagedItem');
        const item = await existingItem(root, documentPath);
        if (!((type === 'directory' && item.stat.isDirectory()) ||
            (type === 'file' && item.stat.isFile() && isManagedMarkdown(item.full)))) {
            throw new ActionError(400, 'cannotTrashType');
        }
        const trash = await trashDirectory(root, true);
        const id = randomUUID();
        const directory = path.join(trash, id);
        const metadata = path.join(directory, 'metadata.json');
        const relative = relativeTo(root, item.full);
        const record = { id, path: relative, type, deletedAt: new Date().toISOString() };
        await fs.mkdir(directory, { mode: 0o700 });
        let resourcesPending = false;
        let moved = false;
        try {
            // Write recovery metadata before moving the data. Rename never falls back to deleting the source.
            await fs.writeFile(metadata, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
            await relocate(root, { ...item, relative }, async () => {
                const resources = type === 'file' ? await stageDocumentResources(root, { ...item, relative }, directory, referencedAssets) : [];
                await fs.rename(item.full, path.join(directory, 'item'));
                moved = true;
                try {
                    await removeUnusedOriginals(root, relative, resources, referencedAssets, () => unbundledTrashDocuments(root, id));
                } catch {
                    // The document and its resource copies are already recoverable. Retry the original cleanup on purge.
                    resourcesPending = true;
                }
            });
        } catch (error) {
            if (!moved) await removeTrashWrapper(directory, metadata);
            if (error.code === 'EXDEV') throw new ActionError(409, 'trashCrossDevice');
            throw error;
        }
        return resourcesPending ? { ...record, resourcesPending } : record;
    });

    async function findTrashEntry(root, id) {
        const entry = await readTrashEntry(await trashDirectory(root), id);
        if (!entry) throw new ActionError(404, 'missingTrashItem');
        return entry;
    }

    onAction('restore', async (root, { id }) => {
        const entry = await findTrashEntry(root, id);
        const { directory, metadata, payload, record, destroying } = entry;
        if (destroying) throw new ActionError(409, 'missingTrashItem');
        const parts = record.path.split('/');
        const name = parts.pop();
        let parent;
        try { parent = await existingItem(root, parts.join('/'), { allowRoot: true }); }
        catch (error) {
            if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
        }
        if (!parent || (parent.stat && !parent.stat.isDirectory())) {
            throw new ActionError(409, 'missingParent');
        }
        const target = path.join(parent.full, name);
        async function checkVacant() {
            try {
                await fs.lstat(target);
                throw new ActionError(409, 'restoreConflict');
            } catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        const restore = async () => {
            await checkVacant();
            await fs.rename(payload, target);
        };
        if (record.type === 'file') {
            await checkVacant();
            await restoreDocumentResources(root, entry, restore);
        } else await restore();
        await removeTrashWrapper(directory, metadata);
        return record;
    });

    onAction('destroy', async (root, { id }) => {
        const entry = await findTrashEntry(root, id);
        const { directory, metadata, payload, marker, destroying, record } = entry;
        async function erase() {
            if (!destroying) await fs.writeFile(marker, '', { flag: 'wx', mode: 0o600 });
            if (record.type === 'file') {
                const resources = await readResourceInventory(directory);
                if (resources?.length) {
                    await removeUnusedOriginals(root, record.path, resources, referencedAssets, () => unbundledTrashDocuments(root, id));
                }
                await fs.rm(path.join(directory, 'resources'), { recursive: true, force: true });
            }
            if (record.type === 'directory') await fs.rm(payload, { recursive: true, force: destroying });
            else await fs.unlink(payload).catch(error => { if (!destroying || error.code !== 'ENOENT') throw error; });
        }
        if (options.assistant) await options.assistant.destroyed(entry, erase);
        else await withStoredAssistant(root, store => purgeTrash(root, store, entry, erase));
        await fs.unlink(marker).catch(() => {});
        await removeTrashWrapper(directory, metadata);
        return { id };
    });

    onAction('edit', async (root, { path: documentPath }) => {
        const item = await existingItem(root, documentPath);
        if (!(item.stat.isFile() && isManagedMarkdown(item.full))) throw new ActionError(400, 'cannotEditType');
        const executable = await getEditor();
        try { await (options.launchEditor || launchEditor)(executable, item.full); }
        catch (_) {
            editor = null;
            throw new ActionError(503, 'editorLaunchFailed');
        }
        return { path: item.relative };
    });
}

module.exports = { canManage, installManagement, isLocalRequest, isLocalAction };
