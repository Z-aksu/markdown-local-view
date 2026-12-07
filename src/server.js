const express = require('express');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('os');
const path = require('path');
const { marked, Marked } = require('marked');
const { createMathExtensions, mathHooks } = require('./markdown-math.mjs');
const { isMarkdownFile } = require('./markdown-file');
const { attachmentPath, attachmentKind, displayResourcePath, localFileReference } = require('./editor-contract.mjs');
const open = require('open');
const { DEFAULT_CONFIG, isConfigPath, loadSigningKey, loadWorkspaceConfig } = require('./workspace-config');
const { canManage, installManagement, isLocalRequest } = require('./document-management');
const { createLivePreview, MAX_LIVE_BYTES } = require('./live-preview');
const { createAuthentication, matchesSignature, signature } = require('./authentication');
const { installAssistant } = require('./assistant/routes');
const { getViewerMessages, renderViewerPage } = require('./viewer-locale');
const { ARTICLE_SHARE_REQUEST, EDIT_PATH_PREFIX, FOLDER_SHARE_REQUEST, SHARE_PATH, documentHash, isSharePath, shareHref } = require('./viewer-routes.mjs');

const FRONTEND_PATH = path.join(__dirname, '../dist');

function toPosixPath(value) {
    return value.split(path.sep).join('/');
}

function isWithinRoot(rootPath, candidatePath, allowRoot = false) {
    const relative = path.relative(rootPath, candidatePath);
    if (relative === '') return allowRoot;
    return !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

function resolveWithinRoot(rootPath, requestPath) {
    if (typeof requestPath !== 'string' || !requestPath.trim()) return null;

    // URLs use forward slashes. A leading slash is treated as root-relative to the
    // selected document directory, while drive-qualified paths remain outside.
    const relativeRequest = requestPath.replace(/^[/\\]+/, '');
    const candidate = path.resolve(rootPath, relativeRequest);
    return isWithinRoot(rootPath, candidate) ? candidate : null;
}

function encodeAssetPath(assetPath) {
    return assetPath.split('/').map(segment => encodeURIComponent(segment)).join('/');
}

function splitHref(href) {
    const value = String(href || '');
    const match = value.match(/^([^?#]*)([?#][\s\S]*)?$/);
    return {
        pathname: match ? match[1] : value,
        suffix: match?.[2] || ''
    };
}

function splitSuffix(suffix) {
    const hashIndex = suffix.indexOf('#');
    if (hashIndex === -1) return { query: suffix, hash: '' };
    return { query: suffix.slice(0, hashIndex), hash: suffix.slice(hashIndex) };
}

function resolveDocumentPath(documentPath, hrefPath) {
    const normalizedHref = hrefPath.replace(/\\/g, '/');
    const baseDir = path.posix.dirname(toPosixPath(documentPath));
    const joined = normalizedHref.startsWith('/')
        ? path.posix.normalize(normalizedHref.slice(1))
        : path.posix.normalize(path.posix.join(baseDir, normalizedHref));

    if (!joined || joined === '.' || joined === '..' || joined.startsWith('../') || joined.startsWith('/')) {
        return null;
    }
    return joined;
}

function decodeUrlComponent(value) {
    try { return decodeURIComponent(value); } catch (_) { return value; }
}

function isExternalHref(href) {
    return /^(?:https?:|mailto:|tel:|\/\/)/i.test(href);
}

function isLocalHref(href) {
    return !/^[a-z][a-z\d+.-]*:/i.test(href);
}

function documentFragment(documentPath, hash) {
    return documentHash(documentPath, hash ? decodeUrlComponent(hash.slice(1)) : null);
}

function imageAltText(tokens) {
    return tokens.map(token => {
        if (token.type === 'inlineMath' || token.type === 'html') return token.raw;
        return token.tokens ? imageAltText(token.tokens) : token.text ?? token.raw;
    }).join('');
}

function createMarkdownRenderer(documentPath, assetUrl, {
    allowDocument = () => true, allowExternal = () => true, showUnavailablePaths = true
} = {}) {
    const renderer = new marked.Renderer();
    const usedHeadingIds = new Set();
    const nextHeadingSuffix = new Map();
    renderer.html = token => escapeHtml(token.raw ?? token.text ?? '');
    // Retain the soft break in textContent for heading IDs and the editor's scroll anchors.
    renderer.br = ({ raw }) => /^ ?\n/.test(raw) ? '<br>\n' : '<br>';
    renderer.space = ({ blankLines }) => blankLines
        ? `<div class="md-blank-lines" aria-hidden="true" style="--md-blank-lines:${blankLines}"></div>\n` : '';

    renderer.image = token => {
        let href = token.href;
        if (!href) return '';
        if (isExternalHref(href)) {
            if (!allowExternal(href)) return '';
        } else {
            if (!isLocalHref(href)) return '';
            const { pathname, suffix } = splitHref(href);
            const assetPath = resolveDocumentPath(documentPath, decodeUrlComponent(pathname));
            if (!pathname || !assetPath) return '';
            href = assetUrl(assetPath, suffix, 'image');
            if (!href) return '';
        }
        const title = token.title ? ` title="${escapeHtml(token.title)}"` : '';
        return `<img src="${escapeHtml(href)}" alt="${escapeHtml(token.tokens ? imageAltText(token.tokens) : token.text)}"${title}>`;
    };

    renderer.link = function (token) {
        let href = token.href;
        const label = this.parser.parseInline(token.tokens);
        if (!href) return /\(<>\)$/.test(token.raw)
            ? `<span class="md-attachment md-attachment--${attachmentKind(token.text)}" data-unresolved-resource>${label}</span>` : label;
        const attachment = attachmentPath(href);
        const style = attachment ? ` class="md-attachment md-attachment--${attachmentKind(attachment)}"` : '';
        const path = attachment ? escapeHtml(displayResourcePath(href)) : '';
        const pathHint = path ? ` data-resource-path="${path}" aria-description="${path}"` : '';
        const title = token.title ? ` title="${escapeHtml(token.title)}"` : '';
        const unavailable = () => attachment
            ? `<span${style}${showUnavailablePaths && pathHint ? ` tabindex="0"${pathHint}${title}` : ''}>${label}</span>` : label;
        if (localFileReference(href)) return unavailable();
        if (href.startsWith('#')) {
            href = documentFragment(documentPath, href);
        } else if (isExternalHref(href)) {
            if (!allowExternal(href)) return unavailable();
        } else {
            if (!isLocalHref(href)) return label;
            const { pathname, suffix } = splitHref(href);
            const target = resolveDocumentPath(documentPath, decodeUrlComponent(pathname));
            if (!target) return unavailable();
            const { hash } = splitSuffix(suffix);
            href = isMarkdownFile(target) && !attachment
                ? (allowDocument(target) ? documentFragment(target, hash) : null)
                : assetUrl(target, suffix, 'link');
            if (!href) return unavailable();
        }
        const download = attachment && !isExternalHref(href) ? ' download' : '';
        return `<a href="${escapeHtml(href)}"${style}${pathHint}${title}${download}>${label}</a>`;
    };

    renderer.heading = function ({ tokens, depth }) {
        const html = this.parser.parseInline(tokens);
        const baseId = slugifyHeading(html) || 'section';
        let id = baseId;
        let suffix = nextHeadingSuffix.get(baseId) || 1;
        while (usedHeadingIds.has(id)) id = `${baseId}-${suffix++}`;
        nextHeadingSuffix.set(baseId, suffix);
        usedHeadingIds.add(id);
        return `<h${depth} id="${id}">${html}</h${depth}>\n`;
    };

    return renderer;
}

function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, character => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    })[character]);
}

function slugifyHeading(value) {
    const withoutTags = String(value)
        .replace(/<span class="md-math" data-display="(?:true|false)">[^<]*<\/span>/g, ' ')
        .replace(/<[^>]*>/g, '')
        .replace(/&(?:amp|lt|gt|quot|#39);/gi, ' ')
        .normalize('NFKC')
        .toLocaleLowerCase();

    return withoutTags
        .replace(/[^\p{L}\p{N}\-_\s]/gu, '')
        .trim()
        .replace(/\s+/g, '-');
}

function trailingLineBreaks(raw) {
    let breaks = 0;
    for (let index = raw.length - 1; index >= 0; index--) {
        const character = raw[index];
        if (character === '\n') breaks++;
        else if (character !== ' ' && character !== '\t') break;
    }
    return breaks;
}

function preserveBlankLines(tokens) {
    if (!tokens.some(token => token.type !== 'space' && token.type !== 'def')) return tokens;
    const blocks = [];
    let breaks = 0;
    const addSpace = blankLines => {
        if (blankLines > 0) blocks.push({ type: 'space', raw: '', blankLines });
    };
    for (const token of tokens) {
        if (token.type === 'space') {
            breaks += trailingLineBreaks(token.raw);
            continue;
        }
        // Between blocks, the first break ends the line and the second is the usual paragraph separator.
        addSpace(breaks - (blocks.length ? 2 : 0));
        if (token.type === 'blockquote') token.tokens = preserveBlankLines(token.tokens);
        if (token.type === 'list') {
            for (const item of token.items) item.tokens = preserveBlankLines(item.tokens);
        }
        blocks.push(token);
        // Marked can attach a break to the preceding block. Code retains its own internal newlines.
        breaks = token.type === 'code' ? 0 : trailingLineBreaks(token.raw);
    }
    addSpace(breaks - 1);
    return blocks;
}

const markdown = new Marked({ extensions: createMathExtensions(escapeHtml), hooks: { ...mathHooks, processAllTokens: preserveBlankLines } });

function renderMarkdown(content, documentPath, assetUrl = (target, suffix) => `/assets/${encodeAssetPath(target)}${suffix}`, linkPolicy) {
    return markdown.parse(String(content).replace(/^\uFEFF/, ''), {
        gfm: true,
        breaks: true,
        renderer: createMarkdownRenderer(documentPath, assetUrl, linkPolicy)
    });
}

function referencedAssets(source, documentPath, { includeDocumentLinks = false, imagesOnly = false } = {}) {
    const paths = new Set();
    renderMarkdown(source, documentPath, (target, _suffix, type) => {
        if (!imagesOnly || type === 'image') paths.add(target);
        return '';
    }, { allowDocument: target => {
        if (includeDocumentLinks) paths.add(target);
        return false;
    } });
    return paths;
}

// Helper to get file tree. Directories without Markdown descendants are omitted,
// which keeps asset-only folders from cluttering the document navigator.
async function getFileTree(dir, includeEmpty = false, ignoreFolders = DEFAULT_CONFIG.ignoreFolders) {
    const rootRealPath = await fs.realpath(dir);
    const ignoredNames = new Set(ignoreFolders.map(name => name.toLowerCase()));
    return scanFileTree(rootRealPath, rootRealPath, new Set(), includeEmpty, ignoredNames);
}

async function scanFileTree(dir, rootRealPath, visited, includeEmpty, ignoredNames, allowName = () => true, boundary = rootRealPath) {
    const realDir = await fs.realpath(dir);
    if (!isWithinRoot(boundary, realDir, true) || visited.has(realDir)) return [];
    visited.add(realDir);

    const items = await fs.readdir(dir, { withFileTypes: true });
    const tree = [];

    for (const item of items) {
        if (item.name.startsWith('.') || item.isSymbolicLink() || !allowName(item.name)) continue;
        if (item.isDirectory() && ignoredNames.size && ignoredNames.has(item.name.toLowerCase())) continue;

        const fullPath = path.join(dir, item.name);
        const relativePath = toPosixPath(path.relative(rootRealPath, fullPath));

        if (item.isDirectory()) {
            const children = await scanFileTree(fullPath, rootRealPath, visited, includeEmpty, ignoredNames, allowName, boundary);
            if (includeEmpty || children.length > 0) {
                tree.push({ name: item.name, path: relativePath, type: 'directory', children });
            }
        } else if (item.isFile() && isMarkdownFile(item.name)) {
            tree.push({ name: item.name, path: relativePath, type: 'file' });
        }
    }

    return tree;
}

function normalizePort(port) {
    const normalizedPort = Number(port);
    if (!Number.isInteger(normalizedPort) || normalizedPort < 1 || normalizedPort > 65535) {
        throw new Error(`Invalid port: ${port}. Expected an integer between 1 and 65535.`);
    }
    return normalizedPort;
}

function tryListen(app, port, host) {
    return new Promise((resolve, reject) => {
        const server = app.listen(port, host);

        const onListening = () => {
            server.removeListener('error', onError);
            resolve(server);
        };

        const onError = error => {
            server.removeListener('listening', onListening);
            server.close(() => {
                if (error.code === 'EADDRINUSE') resolve(null);
                else reject(error);
            });
        };

        server.once('listening', onListening);
        server.once('error', onError);
    });
}

async function listenWithFallback(app, startPort, host, maxAttempts = 20) {
    for (let offset = 0; offset < maxAttempts; offset += 1) {
        const port = startPort + offset;
        if (port > 65535) break;
        const server = await tryListen(app, port, host);
        if (server) return { server, port };
        console.warn(`Port ${port} is already in use; trying port ${port + 1}.`);
    }

    const lastPort = Math.min(65535, startPort + maxAttempts - 1);
    throw new Error(`Unable to find an available port from ${startPort} to ${lastPort}.`);
}

function getLanAddresses() {
    const addresses = [];
    for (const interfaces of Object.values(os.networkInterfaces())) {
        for (const address of interfaces || []) {
            if (address.internal) continue;
            if (address.family !== 'IPv4' && address.family !== 4) continue;
            addresses.push(address.address);
        }
    }
    return [...new Set(addresses)];
}

function notModified(req, res, revision) {
    res.set('ETag', revision);
    const validators = req.get('If-None-Match')?.split(',') || [];
    if (!validators.some(value => ['*', revision, `W/${revision}`].includes(value.trim()))) return false;
    res.status(304).end();
    return true;
}

// Apply the same path rules before signing, listing or serving a folder share.
const publicShareName = name => name && !name.startsWith('.') && !/[. ]$/.test(name) && !/[:/\\\x00-\x1f\x7f]/.test(name) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name);
const publicSharePath = value => typeof value === 'string' && value.split('/').every(publicShareName);

function sendSharedAsset(res, requested, realRoot) {
    res.set({ 'Content-Security-Policy': 'sandbox', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
    return res.sendFile(requested, { root: realRoot, cacheControl: false, dotfiles: 'deny' }, error => {
        if (error && !res.headersSent) res.status(404).end();
        else if (error) res.destroy();
    });
}

// Absolute URLs pointing back to this viewer must not bypass the share renderer
// (an owner may still have a session cookie when opening their own share).
function allowFolderExternalUrl(href, hostname) {
    if (/^(?:mailto:|tel:)/i.test(href)) return true;
    if (!/^(?:https?:)?\/\//i.test(href)) return false;
    try {
        const url = new URL(href.startsWith('//') ? `https:${href}` : href);
        return url.hostname.replace(/\.$/, '') !== hostname && !isMarkdownFile(decodeUrlComponent(url.pathname).replace(/\/+$/, ''));
    } catch { return false; }
}

function folderSharing(app, rootPath, config, key) {
    const ignored = new Set((config.ignoreFolders ?? DEFAULT_CONFIG.ignoreFolders).map(name => name.toLowerCase()));
    const folderToken = folder => signature(key, 'folder', folder);
    const assetToken = (folder, asset) => signature(key, 'folder-asset', folder, asset);
    const visibleFolder = folder => publicSharePath(folder) && folder.split('/').every(name => !ignored.has(name.toLowerCase()));
    const inFolder = (folder, target) => publicSharePath(target) && target.startsWith(`${folder}/`);
    const documentInFolder = (folder, target) => inFolder(folder, target) && isMarkdownFile(target) &&
        target.split('/').slice(0, -1).every(name => !ignored.has(name.toLowerCase()));
    const unavailable = res => res.status(404).json({ error: 'Shared folder or document unavailable' });

    async function canonicalPath(realRoot, requested) {
        const real = await fs.realpath(path.resolve(realRoot, requested));
        // Compare the canonical workspace-relative path, not merely a string prefix.
        // Symlinks/junctions, alternate path spellings and aliases cannot retarget a share.
        return isWithinRoot(realRoot, real) && toPosixPath(path.relative(realRoot, real)) === requested ? real : null;
    }
    async function directory(realRoot, folder) {
        if (!visibleFolder(folder)) return null;
        const real = await canonicalPath(realRoot, folder);
        return real && (await fs.stat(real)).isDirectory() ? real : null;
    }

    app.get('/api/shared/folder/tree', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const { folder, token } = req.query;
        if (!visibleFolder(folder) || !matchesSignature(token, folderToken(folder))) return unavailable(res);
        try {
            const realRoot = await fs.realpath(rootPath);
            const realFolder = await directory(realRoot, folder);
            if (!realFolder) return unavailable(res);
            const tree = await scanFileTree(realFolder, realRoot, new Set(), false, ignored, publicShareName, realFolder);
            const json = JSON.stringify(tree);
            const revision = createHash('sha256').update(json).digest('hex');
            if (notModified(req, res, `"mdv-folder-tree-${revision}"`)) return;
            return res.type('json').send(json);
        } catch { return unavailable(res); }
    });

    app.get('/api/shared/folder/content', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const { folder, path: requested, token } = req.query;
        if (!visibleFolder(folder) || !matchesSignature(token, folderToken(folder)) || !documentInFolder(folder, requested)) return unavailable(res);
        try {
            const realRoot = await fs.realpath(rootPath);
            const file = await canonicalPath(realRoot, requested);
            if (!file || !(await fs.stat(file)).isFile()) return unavailable(res);
            const bytes = await fs.readFile(file);
            const hostname = new URL(`http://${req.get('host') || 'invalid.invalid'}`).hostname.replace(/\.$/, '');
            const revision = createHash('sha256').update(hostname).update('\0').update(folder).update('\0')
                .update(requested).update('\0').update(bytes).digest('hex');
            if (notModified(req, res, `"mdv-folder-content-${revision}"`)) return;
            const html = renderMarkdown(bytes.toString('utf8'), requested, (target, suffix) => {
                if (!inFolder(folder, target) || isMarkdownFile(target)) return null;
                const query = new URLSearchParams({ folder, path: target, token: assetToken(folder, target) });
                return `/api/shared/folder/asset?${query}${splitSuffix(suffix).hash}`;
            }, {
                allowDocument: target => documentInFolder(folder, target),
                allowExternal: href => allowFolderExternalUrl(href, hostname),
                showUnavailablePaths: false
            });
            return res.json({ html });
        } catch { return unavailable(res); }
    });

    app.get('/api/shared/folder/asset', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const { folder, path: requested, token } = req.query;
        const missing = () => res.status(404).end();
        if (!visibleFolder(folder) || !inFolder(folder, requested) || isMarkdownFile(requested) ||
            !matchesSignature(token, assetToken(folder, requested))) return missing();
        try {
            const realRoot = await fs.realpath(rootPath);
            const file = await canonicalPath(realRoot, requested);
            if (!file || !(await fs.stat(file)).isFile()) return missing();
            return sendSharedAsset(res, requested, realRoot);
        } catch { return missing(); }
    });

    // Register below the session gate; the public endpoints above only accept scoped tokens.
    return async (req, res) => {
        res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
        const folder = req.query.path;
        try {
            if (await directory(await fs.realpath(rootPath), folder)) {
                return res.redirect(303, shareHref({ folder, token: folderToken(folder) }));
            }
        } catch { /* A missing or unreadable directory has no share link. */ }
        return unavailable(res);
    };
}

function createApp(targetDir = process.cwd(), options = {}) {
    const config = options.config ?? DEFAULT_CONFIG;
    const rootPath = path.resolve(targetDir);
    const app = express();
    const signingKey = options.signingKey;
    const auth = signingKey || Object.hasOwn(config, 'username') || Object.hasOwn(config, 'password')
        ? createAuthentication(config, signingKey, rootPath) : null;

    async function markdownTarget(fullPath) {
        const [rootRealPath, fileRealPath] = await Promise.all([fs.realpath(rootPath), fs.realpath(fullPath)]);
        const relative = path.relative(rootRealPath, fileRealPath);
        if (!isWithinRoot(rootRealPath, fileRealPath) || isConfigPath(relative)) return { status: 403 };
        const stat = await fs.stat(fileRealPath);
        if (!stat.isFile() || !isMarkdownFile(fileRealPath)) return { status: 404 };
        return { fileRealPath, documentPath: toPosixPath(relative), stat };
    }

    async function readDocument(fullPath, live) {
        const target = await markdownTarget(fullPath);
        if (target.status) return target;
        const { fileRealPath, documentPath, stat } = target;
        let bytes;
        if (live) {
            if (stat.size > MAX_LIVE_BYTES) return { tooLarge: true };
            const file = await fs.open(fileRealPath, 'r');
            try {
                // Limit allocation even if another process grows or replaces the file.
                const before = await file.stat();
                if (!before.isFile()) return { status: 404 };
                if (before.size > MAX_LIVE_BYTES) return { tooLarge: true };
                bytes = Buffer.allocUnsafe(before.size);
                let offset = 0;
                while (offset < bytes.length) {
                    const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
                    if (!bytesRead) break;
                    offset += bytesRead;
                }
                const after = await file.stat();
                if (offset !== bytes.length || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
                    throw new Error('Document changed while reading');
                }
            } finally { await file.close(); }
        } else {
            bytes = await fs.readFile(fileRealPath);
        }
        const digest = createHash('sha256').update(documentPath).update('\0').update(bytes).digest('hex');
        return { bytes, documentPath, revision: `"mdv1-${digest}"` };
    }

    const preview = createLivePreview(async fullPath => {
        const result = await readDocument(fullPath, true);
        if (result.tooLarge) return null;
        if (!result.revision) throw new Error('Document unavailable');
        return { revision: result.revision, empty: result.bytes.length === 0 };
    });
    app.locals.closeLivePreview = preview.close;

    function documentRequest(req, res) {
        const filePath = req.query.path;
        if (!filePath) { res.status(400).json({ error: 'Path is required' }); return null; }
        const fullPath = resolveWithinRoot(rootPath, filePath);
        if (!fullPath || isConfigPath(path.relative(rootPath, fullPath))) {
            res.status(403).json({ error: 'Access denied' });
            return null;
        }
        return fullPath;
    }

    const language = config.language === 'zh-CN' ? 'zh-CN' : 'en';
    app.get('/api/viewer-config', (req, res) => {
        res.set('Cache-Control', 'no-store').json({ language, messages: getViewerMessages(language) });
    });
    app.get(['/', '/index.html', `${EDIT_PATH_PREFIX}*`, SHARE_PATH], async (req, res, next) => {
        try {
            // A rebuilt viewer can replace the hashed assets while this server is still running.
            const template = await fs.readFile(path.join(FRONTEND_PATH, 'index.html'), 'utf8');
            if (auth || isSharePath(req.path)) res.set({ 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' });
            res.set('Content-Language', language).set('Cache-Control', 'no-store').type('html').send(renderViewerPage(template, language));
        } catch (error) {
            if (error.code !== 'ENOENT') return next(error);
            res.status(503).type('text').send('Viewer build is missing. Run npm run build in the source checkout.');
        }
    });
    app.use('/_viewer', express.static(path.join(FRONTEND_PATH, '_viewer'), { immutable: true, maxAge: '1y', index: false }));
    const createFolderLink = folderSharing(app, rootPath, config, signingKey ?? randomBytes(32));
    if (auth) {
        auth.install(app);
        const articleToken = documentPath => signature(signingKey, 'article', documentPath);
        const assetToken = assetPath => signature(signingKey, 'article-asset', assetPath);
        // Never give a shared asset URL to Markdown, workspace metadata, or dotfiles.
        const publicAsset = assetPath => typeof assetPath === 'string' && !!assetPath &&
            !isMarkdownFile(assetPath) && !/[:\\]/.test(assetPath) &&
            assetPath.split('/').every(segment => segment && !segment.startsWith('.') && !/[. ]$/.test(segment));
        app.get('/api/shared/content', async (req, res) => {
            res.set('Cache-Control', 'no-store');
            const { path: requested, token } = req.query;
            const unavailable = () => res.status(404).json({ error: 'Shared document unavailable' });
            if (typeof requested !== 'string' || !matchesSignature(token, articleToken(requested))) return unavailable();
            const fullPath = resolveWithinRoot(rootPath, requested);
            if (!fullPath || isConfigPath(path.relative(rootPath, fullPath))) return unavailable();
            try {
                const { bytes, documentPath, revision } = await readDocument(fullPath);
                if (documentPath !== requested) return unavailable();
                const sharedRevision = revision.replace('mdv1-', 'mdv-share1-');
                if (notModified(req, res, sharedRevision)) return;
                const html = renderMarkdown(bytes.toString('utf8'), documentPath, (target, suffix) => publicAsset(target)
                    ? `/api/shared/asset?${new URLSearchParams({ path: target, token: assetToken(target) })}${splitSuffix(suffix).hash}`
                    : null, { showUnavailablePaths: false });
                return res.json({ html });
            } catch {
                return unavailable();
            }
        });
        app.get('/api/shared/asset', async (req, res) => {
            res.set('Cache-Control', 'no-store');
            const { path: requested, token } = req.query;
            if (!publicAsset(requested) || !matchesSignature(token, assetToken(requested))) return res.status(404).end();
            const fullPath = resolveWithinRoot(rootPath, requested);
            if (!fullPath) return res.status(404).end();
            try {
                const [realRoot, realFile] = await Promise.all([fs.realpath(rootPath), fs.realpath(fullPath)]);
                // Do not let an existing signed path be retargeted through a symlink.
                if (toPosixPath(path.relative(realRoot, realFile)) !== requested || !(await fs.stat(realFile)).isFile()) {
                    return res.status(404).end();
                }
                return sendSharedAsset(res, requested, realRoot);
            } catch {
                return res.status(404).end();
            }
        });
        // All library API and ordinary assets registered below require a real session.
        app.use(['/api', '/assets'], auth.requireLogin);
        app.get(ARTICLE_SHARE_REQUEST, async (req, res) => {
            res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
            const fullPath = documentRequest(req, res);
            if (!fullPath) return;
            try {
                const { documentPath, status } = await markdownTarget(fullPath);
                if (!status) return res.redirect(303, shareHref({ path: documentPath, token: articleToken(documentPath) }));
            } catch { /* A missing or unreadable article has no share link. */ }
            return res.status(404).json({ error: 'File not found' });
        });
    } else {
        // Embedders may use createApp without the CLI workspace/authentication setup.
        app.get('/api/auth/status', (req, res) => res.set('Cache-Control', 'no-store').json({ enabled: false }));
    }
    app.get(FOLDER_SHARE_REQUEST, createFolderLink);
    installAssistant(app, options.assistant, auth);
    installManagement(app, rootPath, config, options, auth, preview, referencedAssets, renderMarkdown);

    // Keep asset URLs relative to the selected directory, including for paths
    // containing encoded separators or symlinks.
    app.use('/assets', async (req, res, next) => {
        let requestPath;
        try {
            requestPath = decodeURIComponent(req.path).replace(/^[/\\]+/, '');
        } catch (_) {
            return res.status(400).end();
        }

        const candidate = resolveWithinRoot(rootPath, requestPath);
        if (!candidate || isConfigPath(path.relative(rootPath, candidate))) return res.status(403).json({ error: 'Access denied' });

        try {
            const [rootRealPath, candidateRealPath] = await Promise.all([
                fs.realpath(rootPath),
                fs.realpath(candidate)
            ]);
            if (!isWithinRoot(rootRealPath, candidateRealPath) || isConfigPath(path.relative(rootRealPath, candidateRealPath))) {
                return res.status(403).json({ error: 'Access denied' });
            }
        } catch (_) {
            // Let express.static produce the normal 404 for missing assets.
        }

        return next();
    }, express.static(rootPath, {
        dotfiles: 'deny', index: false,
        // Document assets may include HTML or SVG. Never let them run scripts as the viewer.
        setHeaders(res) {
            res.setHeader('Content-Security-Policy', 'sandbox');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            if (auth) res.setHeader('Cache-Control', 'no-store');
        }
    }));

    app.get('/api/tree', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const tree = await getFileTree(rootPath, canManage(req, auth), config.ignoreFolders);
            const body = JSON.stringify(tree);
            const revision = `"tree-${createHash('sha256').update(body).digest('hex')}"`;
            if (!notModified(req, res, revision)) res.type('json').send(body);
        } catch (error) {
            console.error(error);
            res.status(500).json({ error: 'Failed to scan directory' });
        }
    });

    app.get('/api/content/events', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const fetchSite = req.get('sec-fetch-site');
        const origin = req.get('origin');
        if (req.method !== 'GET' || !isLocalRequest(req) || (fetchSite && fetchSite !== 'same-origin') ||
            (origin && origin !== `http://${req.get('host')}`)) return res.status(204).end();
        const fullPath = documentRequest(req, res);
        if (!fullPath) return;
        try {
            const target = await markdownTarget(fullPath);
            if (!target.status && target.stat.size <= MAX_LIVE_BYTES && preview.subscribe(fullPath, target.fileRealPath, res, auth ? () => auth.isActive(req) : undefined)) return;
        } catch { /* Explicit selection can retry when a document is available again. */ }
        return res.status(204).end();
    });

    app.get('/api/content', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const fullPath = documentRequest(req, res);
        if (!fullPath) return;
        try {
            const { status, tooLarge, bytes, documentPath, revision } = await readDocument(fullPath, req.query.live === '1');
            if (status === 403) return res.status(403).json({ error: 'Access denied' });
            if (status === 404) return res.status(404).json({ error: 'File not found' });
            if (tooLarge) return res.status(204).end();
            if (notModified(req, res, revision)) return;
            const html = preview.render(fullPath, revision, () => renderMarkdown(bytes.toString('utf8'), documentPath));
            return res.json({ html });
        } catch {
            return res.status(404).json({ error: 'File not found' });
        }
    });

    return app;
}

async function startServer(port = 51221, targetDir = process.cwd(), host = '0.0.0.0', options = {}) {
    let requestedPort;
    try {
        requestedPort = normalizePort(port);
    } catch (error) {
        console.error(`Could not start Markdown Server: ${error.message}`);
        process.exitCode = 1;
        return null;
    }

    let assistant;
    try {
        const root = path.resolve(targetDir);
        const { agent, ...config } = await loadWorkspaceConfig(root, console.warn, {
            requireLogin: true,
            initialAgentKey: process.env.MD_VIEW_AI_SETUP_KEY
        });
        const signingKey = await loadSigningKey(root);
        try {
            const ai = require('./assistant/codex').settings(process.env, agent);
            if (ai) assistant = await require('./assistant/service').createAssistant(root, { isMarkdown: isMarkdownFile, config: ai });
        } catch {
            console.warn('Markdown assistant is unavailable. Check .md/config.json, any MD_VIEW_AI_* environment overrides, and workspace access.');
        }
        const app = createApp(root, { ...options, config, signingKey, assistant });
        const { server, port: actualPort } = await listenWithFallback(app, requestedPort, host);
        const close = () => { app.locals.closeLivePreview(); void assistant?.close().catch(() => {}); server.close(); };
        const signals = ['SIGINT', 'SIGTERM'];
        for (const signal of signals) process.once(signal, close);
        server.once('close', () => {
            void assistant?.close().catch(() => {});
            for (const signal of signals) process.off(signal, close);
        });
        const localHost = host === '0.0.0.0' || host === '::' ? 'localhost' : host.includes(':') ? `[${host}]` : host;
        const localUrl = `http://${localHost}:${actualPort}`;
        console.log(`Markdown Server running at ${localUrl}`);
        if (host === '0.0.0.0' || host === '::') {
            for (const address of getLanAddresses()) console.log(`LAN access: http://${address}:${actualPort}`);
        }
        console.log(`Serving files from: ${path.resolve(targetDir)}`);
        if (options.openBrowser !== false) {
            open(localUrl).catch(error => {
                console.warn(`Could not open the browser automatically: ${error.message}`);
            });
        }
        return actualPort;
    } catch (error) {
        await assistant?.close().catch(() => {});
        console.error(`Could not start Markdown Server: ${error.message}`);
        process.exitCode = 1;
        return null;
    }
}

module.exports = {
    createApp,
    getFileTree,
    isMarkdownFile,
    renderMarkdown,
    startServer
};
