import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Text } from '@codemirror/state';
import { isolateHistory, redoDepth } from '@codemirror/commands';
import { MAX_EDITOR_FILES, MAX_EDITOR_FILE, MAX_EDITOR_UPLOAD,
    pendingResourcePaths, pendingResourcePattern, resourceImageExtension } from '../../../../src/editor-contract.mjs';
import { currentResource, setOpenResource, sourceMode } from './live.js';
import { escapeResourceLabel, formatImage, formatResourcePath, mapResource, pathShown, projectPaths, refreshResources } from './resources.js';
import { createEditorState, mountEditorView, setEditorMode } from './editor-view.js';
import ConflictPane from './ConflictPane.jsx';
import ResourceEditor from './ResourceEditor.jsx';
import { finalizedResources, historyDirection, runDocumentHistory } from './history.js';
import { useDraftPreview } from './draft-preview.js';
import { Icon } from '../Icon.jsx';
import './editor.css';

const strings = {
    loading: ['Opening editor…', '正在打开编辑器…'], loadFailed: ['Could not open this document for editing.', '无法打开此文档进行编辑。'],
    label: ['Markdown editor', 'Markdown 编辑器'], visual: ['Live editing', '即时编辑'], source: ['Source', '源码'],
    editingMode: ['Split editing', '双栏编辑'], editFormat: ['Editor format', '编辑方式'],
    saved: ['Saved', '已保存'], saving: ['Saving…', '正在保存…'], dirty: ['Unsaved', '未保存'], typing: ['Typing…', '正在输入…'],
    saveShortcut: ['Save with {shortcut}', '按 {shortcut} 保存'],
    exitEditing: ['Exit editing', '退出编辑'],
    insert: ['Insert image', '插入图片'], replace: ['Replace image', '替换图片'], download: ['Download', '下载'], openLink: ['Open link', '打开链接'],
    linkPlaceholder: ['Relative path or URL', '相对路径或链接'],
    pathNeeded: ['Path needed', '待补路径'],
    imagesOnly: ['Only image files can be inserted. For other files, type a Markdown link.', '只能插入图片。其他文件请手动输入 Markdown 链接。'],
    editImage: ['Edit image: {name}', '编辑图片：{name}'], editAttachment: ['Edit attachment: {name}', '编辑附件：{name}'],
    resourceName: ['Display name', '显示名称'], imageAlt: ['Alt text', '替代文本'], resourcePath: ['Path', '路径'],
    collapseResource: ['Collapse resource editor', '收起资源编辑'],
    resourceUnavailable: ['File unavailable', '文件不可用'], cancel: ['Cancel', '取消'],
    cell: ['Table row {row}, column {column}', '表格第 {row} 行第 {column} 列'],
    conflict: ['The file changed on disk. Your draft is still open.', '磁盘上的文件已变更，当前草稿已保留。'],
    compare: ['Compare versions', '查看差异'], disk: ['On disk', '磁盘版本'], draft: ['Your draft', '当前草稿'],
    saveDraft: ['Save draft over disk version', '用当前草稿覆盖磁盘版本'],
    overwrite: ['Replace the disk version shown here with your draft?', '用当前草稿替换这里显示的磁盘版本？'],
    unavailable: ['This document no longer exists at its original path.', '原路径下的文档已不存在。'],
    readDisk: ['Use disk version', '采用磁盘版本'], confirmDisk: ['Discard this draft and open the disk version?', '放弃草稿并打开磁盘版本？'],
    documentTooLarge: ['Editing supports Markdown files up to 1 MiB.', '内置编辑支持最大 1 MiB 的 Markdown 文件。'],
    invalidMarkdown: ['This file must be UTF-8 text to be edited here.', '内置编辑需要 UTF-8 文本。'],
    resourcesTooLarge: ['Use up to 12 images, 16 MiB each and 32 MiB total per save.', '每次最多保存 12 张图片，单张不超过 16 MiB，合计不超过 32 MiB。'],
    mixedLineEndings: ['This edit could not safely preserve the file’s mixed line endings.', '这次修改无法安全保留文件中混用的换行符。'],
    invalidResources: ['A pending image is missing or its path is invalid.', '待保存的图片已缺失或路径无效。'],
    resourceNameConflict: ['A different file already exists at the resource path. Rename it or update the link before saving.', '资源路径已有不同的文件，请重命名该文件或修改链接后再保存。'],
    cleanupPending: ['Saved. Some unused resources could not be cleaned up.', '已保存。部分未使用的资源暂未清理。'],
    saveFailed: ['Save failed. Your draft is still open.', '保存失败，当前草稿已保留。'],
    lockedItem: ['The file is locked or its directory cannot be written.', '文件被占用或所在目录不可写。'],
    retry: ['Retry', '重试']
};

const labels = () => Object.fromEntries(Object.entries(strings).map(([key, pair]) =>
    [key, pair[document.documentElement.lang === 'zh-CN' ? 1 : 0]]));

const endpoint = '/api/editor/document';
const readVersion = (path, signal) => editorRequest(endpoint + '?' + new URLSearchParams({ path }), { signal });
const normalize = source => source.replace(/\r\n?/g, '\n');
async function editorRequest(url, options) {
    const response = await fetch(url, { cache: 'no-store', ...options });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(body.error), { code: body.error, status: response.status });
    return body;
}

function base64(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(reader.error);
        reader.onload = () => resolve(reader.result.split(',', 2)[1]);
        reader.readAsDataURL(file);
    });
}

function documentIsDirty(doc, session) {
    return !doc.eq(session.savedDoc) && (!session.savedResources.size ||
        projectPaths(doc.toString(), session.savedResources) !== session.savedDoc.toString());
}

function resourceChanges(doc, replacements) {
    const changes = [];
    for (const match of doc.matchAll(pendingResourcePattern)) {
        const path = replacements.get(match[0]);
        if (path) {
            changes.push({ from: match.index, to: match.index + match[0].length, insert: path });
        }
    }
    return changes;
}

function disposeResources(session) {
    for (const resource of session.files?.values() ?? []) URL.revokeObjectURL(resource.preview);
    session.files?.clear();
}

export default function MarkdownEditor({ session, reader, tab, visible, toolbar, viewport, topToolbar,
    publishDraft, previewLabel, getEditPosition, onReady, confirmLeave, onClose }) {
    const [t] = useState(labels);
    const [feedback, setFeedback] = useState(session.feedback);
    const [dirty, setDirty] = useState(Boolean(session.dirty));
    const [typing, setTyping] = useState(false);
    const typingTimer = useRef(null);
    const composing = useRef(false);
    const [source, setSource] = useState(Boolean(session.source));
    const [loading, setLoading] = useState(!session.state);
    const [loadAttempt, setLoadAttempt] = useState(0);
    const [resourceHost, setResourceHost] = useState(null);
    const [resourceDirty, setResourceDirty] = useState(Boolean(session.activeResource?.dirty));
    const [rejectedFiles, setRejectedFiles] = useState(false);
    const [compare, setCompare] = useState(false);
    const parent = useRef(null);
    const initialPosition = useRef(null);
    const openingScroll = useRef(null);
    const picker = useRef(null);
    const replaceAt = useRef(null);
    const visibleRef = useRef(visible);
    const draftPreview = useDraftPreview({ session, enabled: visible, publish: publishDraft });
    visibleRef.current = visible;

    function publish(next) {
        session.feedback = next;
        session.setFeedback?.(next);
    }

    async function inspectConflict() {
        const expected = session.revision;
        try {
            const version = await readVersion(session.path);
            if (session.revision === expected && session.feedback?.type === 'conflict') publish({ type: 'conflict', version });
        } catch (error) {
            if (session.revision === expected && session.feedback?.type === 'conflict' && error.status === 404) publish({ type: 'error', code: 'unavailable' });
        }
    }

    function save(version = session.revision) {
        if (session.saving) return session.saving;
        if (session.view?.composing) return Promise.resolve(false);
        clearTimeout(typingTimer.current);
        setTyping(false);
        session.saving = writeDocument(version).catch(reportSaveFailure).finally(() => { session.saving = null; });
        return session.saving;
    }

    function reportSaveFailure(error) {
        if (error.status === 409 && error.code === 'conflict') {
            publish({ type: 'conflict' });
            void inspectConflict();
        } else {
            publish({ type: 'error', code: error.status === 404 ? 'unavailable' : error.code });
        }
        return false;
    }

    async function writeDocument(version) {
        setRejectedFiles(false);
        finishResource();
        const state = session.view?.state ?? session.state;
        if (!state) return false;
        const markdown = projectPaths(state.doc.toString(), session.savedResources);
        const referenced = pendingResourcePaths(markdown);
        if (!session.dirty && !referenced.size) return true;
        const staged = [...referenced].map(key => ({ key, resource: session.files.get(key) }));
        if (staged.some(({ resource }) => !resource)) { publish({ type: 'error', code: 'invalidResources' }); return false; }
        const restore = [...session.detachedFiles].filter(([path]) => markdown.includes(path));
        publish({ type: 'saving' });
        const [resources, restoreResources] = await Promise.all([
            Promise.all(staged.map(async ({ key, resource }) => ({
                key, name: resource.name, mime: resource.file.type, data: await base64(resource.file)
            }))),
            Promise.all(restore.map(async ([path, resource]) => ({ path, data: await base64(resource.file) })))
        ]);
        const result = await editorRequest(endpoint, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: session.path, revision: version, markdown, resources, restoreResources })
        });
        if (typeof result.revision !== 'string' || !result.replacements) throw new Error('Invalid save response');
        for (const [key, path] of Object.entries(result.replacements)) {
            session.savedResources.set(key, path);
            session.publishedFiles.set(path, session.files.get(key));
            session.detachedFiles.delete(path);
        }
        for (const path of result.removedResources ?? []) {
            const resource = session.publishedFiles.get(path);
            if (resource) session.detachedFiles.set(path, resource);
        }
        for (const path of result.restoredResources ?? []) session.detachedFiles.delete(path);
        session.savedDoc = Text.of(projectPaths(markdown, session.savedResources).split('\n'));
        session.revision = result.revision;
        const current = session.view?.state ?? session.state;
        const changes = resourceChanges(current.doc.toString(), session.savedResources);
        // Preserve the redo branch when saving an already-undone version.
        const spec = changes.length && !redoDepth(current)
            ? { changes, effects: finalizedResources.of(null), annotations: isolateHistory.of('full'), userEvent: 'resource.finalize' }
            : { effects: refreshResources.of(null) };
        if (session.view) session.view.dispatch(spec);
        else session.state = current.update(spec).state;
        session.dirty = documentIsDirty(session.state.doc, session);
        session.setDirty?.(session.dirty);
        publish(result.cleanupPending ? { type: 'error', code: 'cleanupPending' } : { type: 'saved' });
        if (typeof result.html === 'string') reader.acceptSavedContent(session.path, result.html);
        else reader.refreshActive();
        draftPreview.saved();
        return true;
    }

    function clearResource() {
        session.activeResource = null;
        setResourceDirty(false);
    }

    function closeResource() {
        clearResource();
        const view = session.view;
        view?.dispatch({ effects: setOpenResource.of(null) });
        view?.focus();
    }

    function finishResource(refocus = false, nextResource) {
        const item = session.activeResource;
        const view = session.view;
        if (!view || (!item && !nextResource)) return;
        const changes = item ? view.state.changes(resourceEdits(item)) : undefined;
        const resource = nextResource && (changes ? mapResource(nextResource, changes) : nextResource);
        const next = resource ? { resource, label: resource.label, path: pathShown(resource), dirty: false } : null;
        session.activeResource = next;
        setResourceDirty(false);
        view.dispatch({ changes, effects: setOpenResource.of(next), annotations: item ? isolateHistory.of('full') : undefined });
        if (refocus) view.focus();
        return changes;
    }

    function openResource(resource) {
        if (session.activeResource?.resource.from === resource.from) finishResource(true);
        else finishResource(false, resource);
    }

    function onFiles(items, replace, position) {
        const view = session.view;
        if (!view || !items.length) return;
        const images = [];
        for (const file of items) {
            const extension = resourceImageExtension(file.name, file.type);
            if (extension) images.push({ file, extension });
        }
        const rejected = images.length !== items.length;
        if (!images.length) {
            setRejectedFiles(true);
            return;
        }
        const changes = !replace && finishResource();
        if (changes && position !== undefined) position = changes.mapPos(position);
        const referenced = pendingResourcePaths(view.state.doc.toString());
        if (replace?.resource.pending) referenced.delete(replace.resource.url);
        const staged = [...referenced].map(key => session.files.get(key)).filter(Boolean);
        const size = images.reduce((total, { file }) => total + file.size, staged.reduce((total, item) => total + item.file.size, 0));
        if (images.length + staged.length > MAX_EDITOR_FILES || size > MAX_EDITOR_UPLOAD || images.some(({ file }) => file.size > MAX_EDITOR_FILE)) {
            setRejectedFiles(rejected);
            publish({ type: 'error', code: 'resourcesTooLarge' });
            return;
        }
        const inserted = [];
        for (const { file, extension } of images) {
            const key = 'images/mdv-pending-' + crypto.randomUUID() + '.' + extension;
            const name = file.name || 'image.' + extension;
            session.files.set(key, { file, name, preview: URL.createObjectURL(file) });
            inserted.push(formatImage(replace?.label || name, key));
        }
        const selection = view.state.selection.main;
        const from = replace?.resource.from ?? position ?? selection.from;
        const to = replace?.resource.to ?? position ?? selection.to;
        const doc = view.state.doc;
        const prefix = !replace && from > 0 && doc.sliceString(from - 1, from) !== '\n' ? '\n\n' : '';
        const suffix = !replace && to < doc.length && doc.sliceString(to, to + 1) !== '\n' ? '\n\n' : '';
        const text = prefix + inserted.join('\n\n') + suffix;
        view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length },
            effects: [setOpenResource.of(null), refreshResources.of(null)], annotations: isolateHistory.of('full'), userEvent: 'input.paste', scrollIntoView: true });
        clearResource();
        setRejectedFiles(rejected);
        view.focus();
    }

    function observe(update) {
        session.state = update.state;
        if (update.docChanged) {
            draftPreview.schedule();
            if (!update.view.composing && update.transactions.some(transaction => transaction.isUserEvent('input.type') ||
                transaction.isUserEvent('input.table'))) showTyping();
            setRejectedFiles(false);
            const nextDirty = documentIsDirty(update.state.doc, session);
            if (session.dirty !== nextDirty) {
                session.dirty = nextDirty;
                setDirty(nextDirty);
            }
            if (session.activeResource) {
                const resource = currentResource(update.state);
                if (resource) session.activeResource.resource = resource;
                else clearResource();
            }
        }
        const mode = update.state.field(sourceMode);
        if (mode !== session.source) {
            session.source = mode;
            setSource(mode);
        }
    }

    useLayoutEffect(() => {
        session.labels = t;
        session.dispose = () => disposeResources(session);
        session.setDirty = setDirty;
        session.setFeedback = setFeedback;
        session.openResource = openResource;
        session.mountResourceHost = (item, host) => {
            if (session.activeResource !== item) return;
            session.resourceHost = host;
            setResourceHost({ item, host });
        };
        session.unmountResourceHost = host => {
            if (session.resourceHost === host) session.resourceHost = null;
            setResourceHost(current => current?.host === host ? null : current);
        };
        session.save = save;
        session.runHistory = (direction, refocus = false) => {
            const view = session.view;
            if (!view || view.composing) return false;
            finishResource();
            const handled = runDocumentHistory(view, direction);
            if (refocus) view.focus();
            return handled;
        };

        const controller = new AbortController();
        initialPosition.current = getEditPosition() ?? initialPosition.current;
        const attach = state => {
            const position = getEditPosition() ?? initialPosition.current;
            session.view = mountEditorView({ state, parent: parent.current, position, scroll: session.scroll, fallbackScroll: tab.scrollTop,
                signal: controller.signal, onReady: atBlock => {
                    openingScroll.current = atBlock;
                    onReady(session);
                } });
            session.state = session.view.state;
            setLoading(false);
        };
        if (session.state) attach(session.state);
        else {
            setLoading(true);
            void readVersion(session.path, controller.signal).then(version => {
                if (controller.signal.aborted) return;
                if (typeof version.source !== 'string' || typeof version.revision !== 'string') throw new Error('Invalid source response');
                session.revision = version.revision;
                session.files ??= new Map();
                session.savedResources ??= new Map();
                session.publishedFiles ??= new Map();
                session.detachedFiles ??= new Map();
                session.savedDoc = Text.of(normalize(version.source).split('\n'));
                session.state = createEditorState(session.savedDoc, session);
                session.observe = observe;
                publish(undefined);
                attach(session.state);
            }).catch(error => {
                if (controller.signal.aborted) return;
                publish({ type: 'loadError', code: error.code });
                setLoading(false);
                onReady(session);
            });
        }
        session.observe = observe;
        return () => {
            controller.abort();
            const view = session.view;
            if (view) {
                if (visibleRef.current) {
                    session.scroll = view.scrollSnapshot();
                }
                session.state = view.state;
                view.destroy();
                session.view = null;
            }
            session.setDirty = session.setFeedback = session.observe = null;
            session.mountResourceHost = session.unmountResourceHost = session.resourceHost = null;
        };
    }, [session, tab, reader, t, loadAttempt, getEditPosition, onReady]);

    useLayoutEffect(() => {
        const view = session.view;
        if (!visible || loading || !view) return;
        view.focus();
        const atBlock = openingScroll.current;
        openingScroll.current = null;
        if (atBlock) view.dispatch({ effects: atBlock });
    }, [visible, loading, session]);

    useLayoutEffect(() => {
        if (visible) session.view?.requestMeasure();
    }, [visible, session]);

    useEffect(() => {
        if (!visible) return;
        const shortcut = event => {
            if (event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
                !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 's' ||
                !(viewport.current?.contains(event.target) || topToolbar.current?.contains(event.target))) return;
            event.preventDefault();
            void session.save();
        };
        document.addEventListener('keydown', shortcut);
        return () => document.removeEventListener('keydown', shortcut);
    }, [session, viewport, topToolbar, visible]);

    function setMode(value) {
        const view = session.view;
        if (!view || view.composing) return;
        finishResource();
        setEditorMode(view, value);
    }

    useEffect(() => () => clearTimeout(typingTimer.current), []);

    function showTyping() {
        clearTimeout(typingTimer.current);
        setTyping(true);
        if (!composing.current) typingTimer.current = setTimeout(() => setTyping(false), 700);
    }

    function exitEditing() {
        if (confirmLeave(onClose)) onClose();
    }

    function adoptDisk(version) {
        if (!window.confirm(t.confirmDisk)) return;
        const view = session.view;
        if (!view) return;
        session.revision = version.revision;
        session.savedDoc = Text.of(normalize(version.source).split('\n'));
        // Keep the former draft in the undo history until the user leaves the editor.
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: session.savedDoc },
            annotations: isolateHistory.of('full') });
        session.dirty = false;
        setDirty(false);
        publish({ type: 'saved' });
        setCompare(false);
    }

    function resourceEdits({ resource, label, path: draftPath }) {
        const changes = [];
        const path = draftPath.trim() || pathShown(resource);
        const labelChanged = label !== resource.label;
        if (labelChanged) changes.push({ from: resource.labelFrom, to: resource.labelTo, insert: escapeResourceLabel(label) });
        if (path !== pathShown(resource)) {
            const pending = resource.pending;
            const folder = resource.url.split('/')[0];
            if (pending && path.startsWith(folder + '/') && path.length > folder.length + 1 && !/[/\\]/.test(path.slice(folder.length + 1))) {
                const name = path.slice(folder.length + 1);
                const key = resource.url.replace(/mdv-pending-[a-f0-9-]{36}/, 'mdv-pending-' + crypto.randomUUID());
                session.files.set(key, { ...pending, name });
                changes.push({ from: resource.urlFrom, to: resource.urlTo, insert: key });
            } else {
                changes.push({ from: resource.urlFrom, to: resource.urlTo, insert: formatResourcePath(path) });
            }
        }
        return changes;
    }

    const busy = feedback?.type === 'saving';
    const failed = feedback?.type === 'loadError';
    const conflict = feedback?.type === 'conflict';
    const saveError = conflict || feedback?.type === 'error';
    const dirtyDraft = dirty || resourceDirty;
    const status = busy ? t.saving : typing ? t.typing : dirtyDraft ? t.dirty : t.saved;
    const errorMessage = conflict ? t.conflict : t[feedback?.code] ?? t.saveFailed;
    const shortcut = /Mac/.test(navigator.platform) ? '⌘S' : 'Ctrl+S';
    return <div className="md-editor"
        onCompositionStart={() => { composing.current = true; showTyping(); }}
        onCompositionEnd={() => { composing.current = false; showTyping(); }}
    onDragOverCapture={event => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
    }} onDropCapture={event => {
        if (!event.dataTransfer.files.length && !event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        event.stopPropagation();
        const position = session.view?.posAtCoords({ x: event.clientX, y: event.clientY }, false);
        onFiles(event.dataTransfer.files, null, position ?? undefined);
    }} onPasteCapture={event => {
        if (!event.clipboardData?.files.length) return;
        event.preventDefault();
        event.stopPropagation();
        onFiles(event.clipboardData.files);
    }} onClick={event => {
        const target = event.target;
        if (session.activeResource && target instanceof Element && session.view?.contentDOM.contains(target) &&
            !target.closest('.md-resource-inline-host, [data-resource-preview]')) finishResource();
    }} onKeyDownCapture={event => {
        const direction = historyDirection(event.nativeEvent);
        if (!direction || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        const cell = event.target.closest('.md-edit-table-cell');
        session.runHistory?.(direction, !cell);
        if (cell && !cell.isConnected) session.view?.focus();
    }} onKeyDown={event => {
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
            !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 's') return;
        event.preventDefault();
        void save();
    }}>
        {visible && createPortal(<div className="md-editor-toolbar" role="group" aria-label={t.label}>
            <div className="md-editor-state">
                <span className="document-mode-label" data-active><Icon name="preview" size={15}/>{t.editingMode}</span>
                {!loading && !failed && <span className="md-editor-save-status" role="status" data-dirty={dirtyDraft}
                    title={saveError ? errorMessage : t.saveShortcut.replace('{shortcut}', shortcut)}>
                    {saveError ? (dirtyDraft ? t.dirty : t.saved) : status}
                </span>}
            </div>
            <div className="md-editor-mode" role="group" aria-label={t.editFormat}>
                <button type="button" disabled={loading || failed} aria-pressed={!source} onClick={() => setMode(false)}>{t.visual}</button>
                <button type="button" disabled={loading || failed} aria-pressed={source} onClick={() => setMode(true)}>{t.source}</button>
            </div>
            <div className="md-editor-actions">
                {previewLabel && <span className="md-editor-preview-label">{previewLabel}</span>}
                {conflict && <button type="button" className="md-editor-compare" aria-label={t.compare} title={t.compare} onClick={() => { setCompare(!compare); if (!feedback.version) void inspectConflict(); }}><Icon name="history" size={15}/><span>{t.compare}</span></button>}
                <button type="button" className="md-editor-insert" disabled={loading || failed} aria-label={t.insert} title={t.insert} onClick={() => { replaceAt.current = null; picker.current.click(); }}><span className="md-editor-paperclip" aria-hidden="true"/><span>{t.insert}</span></button>
            </div>
        </div>, toolbar.current)}
        <input type="file" ref={picker} accept="image/*,.ico,.heic,.heif" multiple hidden onChange={event => {
            const files = Array.from(event.currentTarget.files);
            event.currentTarget.value = '';
            onFiles(replaceAt.current ? files.slice(0, 1) : files, replaceAt.current);
            replaceAt.current = null;
        }}/>
        {!loading && !failed && (saveError || rejectedFiles) && <div className="md-editor-status">
            {rejectedFiles && <span role="alert">{t.imagesOnly}</span>}
            {saveError && <span role="status">{errorMessage}</span>}
        </div>}
        {loading && <div className="md-editor-message" role="status">{t.loading}</div>}
        {failed && <div className="md-editor-message"><p>{t[feedback.code] ?? t.loadFailed}</p><button className="retry-button" type="button" onClick={() => setLoadAttempt(value => value + 1)}>{t.retry}</button></div>}
        <div className="md-editor-content" ref={parent}/>
        {compare && conflict && feedback.version && <ConflictPane disk={normalize(feedback.version.source)} getDraft={() => projectPaths(session.view?.state.doc.toString() ?? '', session.savedResources)} t={t}
            close={() => setCompare(false)} adopt={() => adoptDisk(feedback.version)}
            overwrite={() => { if (window.confirm(t.overwrite)) void save(feedback.version.revision); }}/>}
        {resourceHost && resourceHost.item === session.activeResource && createPortal(
            <ResourceEditor item={resourceHost.item} view={session.view} t={t} close={closeResource} finish={() => finishResource(true)}
                onDirty={value => { setResourceDirty(value); showTyping(); }} replace={label => {
                    replaceAt.current = { resource: resourceHost.item.resource, label };
                    picker.current.click();
                }}/>, resourceHost.host)}
        {visible && createPortal(<button type="button" className="icon-button editor-close-button" onClick={exitEditing} disabled={busy}>
            <Icon name="close" size={18}/><span>{t.exitEditing}</span></button>, topToolbar.current)}
    </div>;
}
