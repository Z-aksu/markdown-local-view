import { useEffect, useMemo, useRef, useState } from 'react';

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
export function sortedTree(items) {
    return items.toSorted((a, b) => {
        const an = a.name.match(/^\d+/)?.[0];
        const bn = b.name.match(/^\d+/)?.[0];
        if (an && bn && Number(an) !== Number(bn)) return Number(an) - Number(bn);
        if (Boolean(an) !== Boolean(bn)) return an ? -1 : 1;
        if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
        return collator.compare(a.name, b.name);
    }).map(item => item.children ? { ...item, children: sortedTree(item.children) } : item);
}
export const filesIn = (items, files = new Set()) => {
    for (const item of items) if (item.type === 'file') files.add(item.path); else filesIn(item.children || [], files);
    return files;
};
function hasDirectory(items, path) {
    return items.some(item => item.type === 'directory' &&
        (item.path === path || (path.startsWith(`${item.path}/`) && hasDirectory(item.children || [], path))));
}
export function parents(path, include = false) {
    const parts = path.split('/');
    if (!include) parts.pop();
    const result = [];
    while (parts.length) { result.push(parts.join('/')); parts.pop(); }
    return result;
}
export function matchingBranches(items, query) {
    if (!query) return items;
    return items.flatMap(item => {
        if (item.name.toLocaleLowerCase().includes(query)) return [item];
        if (item.type === 'file') return [];
        const children = matchingBranches(item.children || [], query);
        return children.length ? [{ ...item, children }] : [];
    });
}
export async function requestJSON(url, options, fallback) {
    const response = await fetch(url, options).catch(() => null);
    const result = await response?.json().catch(() => null);
    if (!response?.ok || !result) throw new Error(result?.error || fallback);
    return result;
}

function postManagement(action, body, fallback, signal) {
    return requestJSON(`/api/manage/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal
    }, fallback);
}

export async function requestDocumentPath(path, fallback, signal) {
    const result = await postManagement('document-path', { path }, fallback, signal);
    if (typeof result.absolutePath !== 'string' || !result.absolutePath) throw new Error(fallback);
    return result;
}

const EMPTY = [];
const NO_CAPABILITIES = {};
const TREE_CHECK_INTERVAL = 3000;
const TREE_REQUEST_TIMEOUT = 10000;
export function useWorkspace(reader, activePath, text) {
    const [raw, setTree] = useState(EMPTY);
    const [treeStatus, setTreeStatus] = useState('loading');
    const [capability, setCapability] = useState(null);
    const [expanded, setExpanded] = useState(() => new Set(parents(activePath)));
    const [selected, setSelected] = useState('');
    const [query, setQuery] = useState('');
    const [form, setForm] = useState(null);
    const [trash, setTrash] = useState(false);
    const [status, setStatus] = useState(null);
    const statusTimer = useRef(null);
    const busy = useRef(false);
    const mounted = useRef(false);
    const reloadTree = useRef(null);
    const tree = useMemo(() => sortedTree(raw), [raw]);

    const notify = (message, error = false) => {
        if (!mounted.current) return;
        clearTimeout(statusTimer.current);
        setStatus({ message, error });
        statusTimer.current = setTimeout(() => setStatus(null), error ? 10000 : 5000);
    };
    useEffect(() => {
        mounted.current = true;
        const lifetime = new AbortController();
        let revision, pending, timer;
        let ready = false, suspended = false;

        function stop() {
            clearTimeout(timer);
            pending?.abort();
            pending = undefined;
        }
        async function loadTree(afterMutation = false) {
            if (suspended) return false;
            // An explicit refresh after a management operation supersedes any earlier scan.
            stop();
            const controller = pending = new AbortController();
            const { signal } = controller;
            const timeout = setTimeout(() => controller.abort(), TREE_REQUEST_TIMEOUT);
            try {
                const response = await fetch('/api/tree', {
                    signal, cache: 'no-store', headers: revision ? { 'If-None-Match': revision } : undefined
                });
                if (signal.aborted) return false;
                if (response.status === 304) return ready;
                if (!response.ok) throw new Error(text.loadTreeError);
                const items = await response.json();
                // Let the management response remap open tabs before a poll can close their old paths.
                if (signal.aborted || (busy.current && !afterMutation)) return false;
                if (!Array.isArray(items)) throw new Error('Invalid tree response');
                revision = response.headers.get('ETag');
                reader.reconcile(filesIn(items));
                setSelected(value => value && !hasDirectory(items, value) ? '' : value);
                ready = true;
                setTree(items);
                setTreeStatus('ready');
                return true;
            } catch {
                // Keep the last working tree during a transient network or filesystem failure.
                if (!ready && pending === controller) setTreeStatus('error');
                return false;
            } finally {
                clearTimeout(timeout);
                if (pending === controller) {
                    pending = undefined;
                    if (!document.hidden) timer = setTimeout(check, TREE_CHECK_INTERVAL);
                }
            }
        }
        function check() {
            if (!document.hidden && !pending) void loadTree();
        }
        function visibility() {
            if (document.hidden) clearTimeout(timer);
            else check();
        }
        function suspend() { suspended = true; stop(); }
        function resume() { if (suspended) { suspended = false; check(); } }

        reloadTree.current = loadTree;
        document.addEventListener('visibilitychange', visibility);
        window.addEventListener('focus', check);
        window.addEventListener('pagehide', suspend);
        window.addEventListener('pageshow', resume);
        void loadTree();
        requestJSON('/api/capabilities', { signal: lifetime.signal }, text.operationFailed)
            .then(value => { if (!lifetime.signal.aborted) setCapability(value); })
            .catch(() => { if (!lifetime.signal.aborted) setCapability(NO_CAPABILITIES); });
        return () => {
            mounted.current = false;
            reloadTree.current = null;
            suspend();
            lifetime.abort();
            clearTimeout(statusTimer.current);
            document.removeEventListener('visibilitychange', visibility);
            window.removeEventListener('focus', check);
            window.removeEventListener('pagehide', suspend);
            window.removeEventListener('pageshow', resume);
        };
    }, [reader, text]);
    useEffect(() => {
        setSelected('');
        if (activePath) setExpanded(previous => new Set([...previous, ...parents(activePath)]));
    }, [activePath]);

    const setFolderExpanded = (value, open) => {
        setExpanded(previous => {
            if (previous.has(value) === open) return previous;
            const next = new Set(previous);
            if (open) next.add(value);
            else next.delete(value);
            return next;
        });
    };
    const api = (action, body) => postManagement(action, body, text.operationFailed).then(result => {
        window.dispatchEvent(new CustomEvent('md-view:document-mutation', { detail: { action, result } }));
        return result;
    });
    const refresh = async (action, previous, result) => {
        const remap = reader.applyMutation(action, previous, result);
        const isFolder = result.type === 'directory';
        const focusPath = action === 'delete' ? parents(result.path)[0] : result.path;
        setSelected(value => action === 'create' && isFolder ? result.path : remap(value) || '');
        setExpanded(value => new Set([...([...value].map(remap).filter(Boolean)), ...parents(result.path, isFolder && action !== 'delete')]));
        setQuery('');
        const ok = await reloadTree.current?.(true);
        if (ok && action === 'move' && isFolder) setSelected(result.path);
        if (ok && action !== 'restore') requestAnimationFrame(() => {
            const target = focusPath && document.querySelector(`#file-tree [data-path="${CSS.escape(focusPath)}"] > .item-name`);
            // Creation keeps the dialog's native focus restoration; just reveal the new row.
            if (action !== 'create') (target || (action === 'delete' ? document.getElementById('search-input') : null))?.focus({ preventScroll: true });
            target?.scrollIntoView({ block: 'nearest' });
        });
        return ok;
    };
    const manage = async (action, payload) => {
        if (busy.current) return;
        busy.current = true;
        try {
            const result = await api(action, payload);
            if (action === 'create' || action === 'rename' || action === 'move') setForm(null);
            if (!await refresh(action, result.previousPath || payload.path || '', result)) {
                if (action === 'restore') return { treeError: text.restoredTreeError };
                notify(action === 'delete' ? text.movedTreeError : text.savedTreeError, true);
            } else if (action === 'delete') notify(result.resourcesPending ? text.movedToTrashResourcesPending || text.movedToTrash : text.movedToTrash);
            else if (action !== 'restore') notify({ rename: text.renamed, create: text.created, move: text.moved }[action]);
            return result;
        } finally { busy.current = false; }
    };
    const remove = async item => {
        try { await manage('delete', { path: item.path, type: item.type }); }
        catch (error) { notify(error.message, true); }
    };
    const copyDocumentPath = async path => {
        try {
            const clipboard = navigator.clipboard;
            if (!clipboard) throw new Error(text.copyPathFailed);
            const absolutePath = requestDocumentPath(path, text.copyPathFailed).then(result => result.absolutePath);
            if (clipboard.write && typeof ClipboardItem === 'function') {
                // Start the clipboard write in the click handler while the browser still has user activation.
                const content = absolutePath.then(value => new Blob([value], { type: 'text/plain' }));
                await Promise.all([content, clipboard.write([new ClipboardItem({ 'text/plain': content })])]);
            } else {
                await clipboard.writeText(await absolutePath);
            }
            notify(text.pathCopied);
        } catch {
            notify(text.copyPathFailed, true);
        }
    };
    const copyReferencePath = async path => {
        const chinese = document.documentElement.lang === 'zh-CN';
        try {
            await navigator.clipboard.writeText(path);
            notify(text.referencePathCopied ?? (chinese ? '路径已复制到剪贴板' : 'Path copied to clipboard.'));
        } catch {
            notify(text.referencePathCopyFailed ?? (chinese ? '无法复制路径到剪贴板' : 'Could not copy the path to the clipboard.'), true);
        }
    };

    return { tree, treeStatus, capability: capability ?? NO_CAPABILITIES, capabilityReady: capability !== null,
        expanded, selected, setSelected, query, setQuery, setFolderExpanded,
        form, setForm, trash, setTrash, status, remove, manage, api, copyDocumentPath, copyReferencePath };
}
