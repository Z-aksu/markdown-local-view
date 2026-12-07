import { documentHash, editHref, isEditPath, readDocumentLocation, readHash } from '../../../src/viewer-routes.mjs';

export { documentHash, readHash };
export const SESSION_KEY = 'markdown-view.tabs.v1';
export const SIDEBAR_KEY = 'markdown-view.sidebar-collapsed.v1';
export const MOBILE_QUERY = '(max-width: 768px), (max-height: 768px) and (pointer: coarse)';
const legacyEditingKey = 'markdown-view.editing-document.v1';

export const fileName = path => path.split('/').at(-1);
export const itemLabel = (text, key, name) => text[key].replace('{name}', () => name);
export const readStorage = (key, storage = () => localStorage) => {
    try { return storage().getItem(key); } catch { return null; }
};
export const writeStorage = (key, value, storage = () => localStorage) => {
    try { storage().setItem(key, value); } catch { /* Private or disabled storage is optional. */ }
};

export function restoreSession(serialized) {
    const tabs = new Map();
    let saved;
    try { saved = JSON.parse(serialized); } catch { return { tabs, path: '' }; }
    for (const item of Array.isArray(saved?.tabs) ? saved.tabs : []) {
        if (typeof item?.path !== 'string' || !item.path || tabs.has(item.path)) continue;
        tabs.set(item.path, { path: item.path, status: 'idle', scrollTop: Math.max(0, Number.isFinite(item.scrollTop) ? item.scrollTop : 0) });
    }
    const path = tabs.has(saved?.activePath) ? saved.activePath : [...tabs.keys()].at(-1) || '';
    return { tabs, path };
}

function openLiveEvents(browser, path, onRevision) {
    const locks = browser.navigator?.locks;
    if (!locks || typeof browser.EventSource !== 'function') return;
    const queued = new AbortController();
    let source;
    let release;

    // Leave HTTP/1.1 connections available for fetching the tree, content and assets.
    // The other requests are canceled when a visible page receives its first free slot.
    for (let slot = 0; slot < 4; slot++) {
        void locks.request('markdown-view.live-preview.' + slot, { signal: queued.signal }, () => {
            if (queued.signal.aborted) return;
            queued.abort();
            source = new browser.EventSource('/api/content/events?' + new URLSearchParams({ path }));
            source.onmessage = event => onRevision(event.data);
            source.onerror = () => { if (source.readyState === browser.EventSource.CLOSED) release(); };
            return new Promise(resolve => { release = resolve; });
        }).catch(() => { /* The page was hidden or the browser disallows locks. */ });
    }
    return () => {
        queued.abort();
        source?.close();
        release?.();
    };
}

const locationHref = ({ pathname = '/', search = '', hash = '' }) => `${pathname}${search}${hash}`;

export function createReader(browser = window, request = fetch, navigateURL) {
    const pageStorage = () => browser.sessionStorage;
    const sharedStorage = () => browser.localStorage;
    // A reload restores this page first. New pages can still resume the last-used session.
    const savedSession = readStorage(SESSION_KEY, pageStorage) ?? readStorage(SESSION_KEY, sharedStorage);
    const { tabs, path } = restoreSession(savedSession);
    const listeners = new Set();
    const contentListeners = new Set();
    const page = browser.document;
    let live;
    let suspended = false;
    let current = browser.location.hash || isEditPath(browser.location.pathname)
        ? readDocumentLocation(browser.location) : { path, anchor: null, editing: false };
    const legacyEdit = readStorage(legacyEditingKey, pageStorage);
    const migrateEdit = Boolean(legacyEdit && legacyEdit === current.path && !current.editing);
    if (legacyEdit) writeStorage(legacyEditingKey, '', pageStorage);
    if (migrateEdit) current.editing = true;
    let snapshot;
    let timer;
    let capture;
    let treeFiles;
    let protectsDraft;
    let guardChange;

    const update = () => {
        snapshot = { ...current, tabs: [...tabs.values()], active: tabs.get(current.path) };
        listeners.forEach(listener => listener());
        timer ??= browser.setTimeout(persist, 150);
    };
    function persist() {
        capture?.();
        browser.clearTimeout(timer);
        timer = undefined;
        const serialized = JSON.stringify({
            activePath: current.path,
            tabs: [...tabs.values()].map(({ path, scrollTop }) => ({ path, scrollTop }))
        });
        writeStorage(SESSION_KEY, serialized, pageStorage);
        writeStorage(SESSION_KEY, serialized, sharedStorage);
    }
    const contentUrl = (tab, bounded = false) => {
        const query = new URLSearchParams({ path: tab.path });
        if (bounded) query.set('live', '1');
        return '/api/content?' + query;
    };
    function stopLive() {
        const state = live;
        live = undefined;
        state?.closeEvents?.();
        state?.controller?.abort();
        browser.clearTimeout(state?.retry);
    }
    async function refresh(state, revision = null, retried = false) {
        if (live !== state) return;
        if (state.controller) {
            if (revision !== null) state.pending = revision;
            return;
        }
        const { tab } = state;
        if (revision === tab.revision) return;
        browser.clearTimeout(state.retry);
        const controller = new AbortController();
        state.controller = controller;
        try {
            const response = await request(contentUrl(tab, revision !== null), {
                cache: 'no-store', signal: controller.signal, headers: { 'If-None-Match': tab.revision }
            });
            if (response.status === 304 || response.status === 204) return;
            if (!response.ok) throw new Error('Could not refresh document');
            const { html } = await response.json();
            if (typeof html !== 'string') throw new Error('Invalid document response');
            if (live !== state) return;
            tab.revision = response.headers?.get('ETag') || tab.revision;
            if (html !== tab.html) {
                capture?.();
                tab.html = html;
                contentListeners.forEach(listener => listener());
            }
        } catch {
            if (live === state && revision !== null && !retried && state.pending === undefined) {
                state.retry = browser.setTimeout(() => void refresh(state, revision, true), 1000);
            }
        } finally {
            state.controller = undefined;
            const pending = state.pending;
            state.pending = undefined;
            if (pending !== undefined) void refresh(state, pending);
        }
    }
    function syncLive(revalidate = false) {
        const tab = tabs.get(current.path);
        if (suspended || page?.hidden || tab?.status !== 'ready' || !tab.revision) { stopLive(); return; }
        if (live?.tab !== tab) {
            stopLive();
            const state = live = { tab };
            state.closeEvents = openLiveEvents(browser, tab.path, revision => void refresh(state, revision));
        }
        if (revalidate) void refresh(live);
    }
    function load(tab) {
        const controller = new AbortController();
        tab.controller = controller;
        tab.status = 'loading';
        update();
        request(contentUrl(tab), { signal: controller.signal })
            .then(async response => {
                if (!response.ok) throw new Error('Could not load document');
                const { html } = await response.json();
                if (typeof html !== 'string') throw new Error('Invalid document response');
                if (tabs.get(tab.path) !== tab) return;
                Object.assign(tab, { html, status: 'ready', revision: response.headers?.get('ETag') });
            }).catch(() => { if (tabs.get(tab.path) === tab) tab.status = 'error'; })
            .finally(() => {
                if (tabs.get(tab.path) !== tab) return;
                delete tab.controller;
                update();
                if (tab.path === current.path) syncLive();
            });
    }
    function ensureActive() {
        if (!current.path) { stopLive(); update(); return; }
        let tab = tabs.get(current.path);
        if (!tab) { tab = { path: current.path, status: 'idle', scrollTop: 0 }; tabs.set(current.path, tab); }
        if (tab.status === 'idle') load(tab);
        else update();
        syncLive(live?.tab !== tab);
    }
    function select(path) {
        if (path !== current.path) { navigate(path); return; }
        const tab = tabs.get(path);
        if (tab?.status === 'error') load(tab);
        else syncLive(true);
    }
    function navigate(path = '', anchor = null, replace = false) {
        if (path !== current.path && guardChange && !guardChange(() => navigateTo(path, anchor, replace))) return;
        navigateTo(path, anchor, replace, path === current.path && current.editing);
    }
    function writeRoute({ path, anchor, editing }, replace) {
        const { pathname, hash } = browser.location;
        const onEditorPath = isEditPath(pathname);
        if (!path && !hash && !onEditorPath) return;
        const destination = editing && path ? editHref(path, anchor)
            : `${onEditorPath ? '/' : ''}${documentHash(path, anchor)}`;
        if (destination === (destination.startsWith('#') ? hash : locationHref(browser.location))) return;
        if (navigateURL) navigateURL(destination, replace);
        else browser.history[replace ? 'replaceState' : 'pushState'](null, '', destination);
    }
    function navigateTo(path = '', anchor = null, replace = false, editing = false) {
        capture?.();
        writeRoute({ path, anchor, editing }, replace);
        if (current.path === path && current.anchor === anchor && current.editing === editing) return;
        current = { path, anchor, editing };
        ensureActive();
    }
    function setEditing(editing) {
        if (current.path && current.editing !== editing) navigateTo(current.path, current.anchor, true, editing);
    }
    function syncLocation() {
        const href = locationHref(browser.location);
        const next = readDocumentLocation(browser.location);
        const legacyEditUrl = next.editing && !isEditPath(browser.location.pathname);
        const needsGuard = next.path !== current.path || next.editing !== current.editing;
        if (!needsGuard && next.anchor === current.anchor) {
            if (legacyEditUrl) writeRoute(next, true);
            return;
        }
        const proceed = () => {
            if (locationHref(browser.location) !== href) return;
            capture?.();
            current = next;
            if (legacyEditUrl) writeRoute(next, true);
            ensureActive();
        };
        const cancel = () => {
            if (locationHref(browser.location) === href) writeRoute(current, true);
        };
        if (!needsGuard || !guardChange || guardChange(proceed, cancel)) proceed();
    }
    function remove(tab) {
        tabs.delete(tab.path);
        tab.controller?.abort();
    }
    function closeTabs(paths, fallback, replace = false) {
        const closing = [...paths];
        if (closing.includes(current.path) && guardChange && !guardChange(() => removeTabs(closing, fallback, replace))) return;
        removeTabs(closing, fallback, replace);
    }
    function removeTabs(paths, fallback, replace) {
        let changed = false;
        for (const path of paths) {
            const tab = tabs.get(path);
            if (!tab) continue;
            remove(tab);
            changed = true;
        }
        if (!changed) return;
        if ((current.path && !tabs.has(current.path)) || (!tabs.size && current.anchor !== null)) {
            navigateTo(tabs.has(fallback) ? fallback : [...tabs.keys()].at(-1), null, replace);
        }
        else update();
    }
    function close(path) { closeTabs([path]); }
    function closeRelated(path, scope) {
        const paths = [...tabs.keys()];
        const index = paths.indexOf(path);
        if (index < 0) return;
        if (scope === 'left') closeTabs(paths.slice(0, index), path);
        else if (scope === 'right') closeTabs(paths.slice(index + 1), path);
        else if (scope === 'others') closeTabs(paths.filter(item => item !== path), path);
    }
    function reorder(path, index) {
        if (!tabs.has(path) || !Number.isInteger(index) || index < 0 || index >= tabs.size) return;
        const ordered = [...tabs.values()];
        const previous = ordered.indexOf(tabs.get(path));
        if (previous === index) return;
        const [tab] = ordered.splice(previous, 1);
        ordered.splice(index, 0, tab);
        tabs.clear();
        for (const item of ordered) tabs.set(item.path, item);
        update();
    }
    function closeAll() { closeTabs(tabs.keys()); }
    const reconcile = files => {
        const previous = treeFiles;
        treeFiles = files;
        // On startup, clean up stale restored tabs. Later, only close paths that disappeared from the tree.
        const removed = [...tabs.keys()].filter(path => !protectsDraft?.(path) && !files.has(path) && (!previous || previous.has(path)));
        closeTabs(removed, undefined, true);
    };
    function applyMutation(action, previous, result) {
        capture?.();
        const affected = value => value && (value === previous || (result.type === 'directory' && value.startsWith(`${previous}/`)));
        const relocated = (action === 'rename' || action === 'move') && previous !== result.path;
        const deleted = action === 'delete';
        const remap = value => affected(value) ? (deleted ? '' : relocated ? result.path + value.slice(previous.length) : value) : value;
        if (relocated || deleted) {
            const next = [...tabs.values()];
            tabs.clear();
            for (const tab of next) {
                const path = remap(tab.path);
                if (path !== tab.path) tab.controller?.abort();
                if (path) tabs.set(path, path === tab.path ? tab : { path, status: 'idle', scrollTop: tab.scrollTop });
            }
            if (affected(current.path)) {
                navigateTo(remap(current.path) || [...tabs.keys()].at(-1), deleted ? null : current.anchor, true, !deleted && current.editing);
            }
            else update();
        } else if (action === 'create' && result.type === 'file') navigate(result.path);
        return remap;
    }
    const onFocus = () => syncLive(true);
    const onVisibility = () => syncLive(!page.hidden);
    const onPageHide = () => { suspended = true; stopLive(); persist(); };
    const onPageShow = () => { suspended = false; syncLive(true); };
    browser.history.scrollRestoration = 'manual';
    if (!isEditPath(browser.location.pathname) && (current.editing || (!browser.location.hash && current.path))) writeRoute(current, true);
    browser.addEventListener('hashchange', syncLocation);
    browser.addEventListener('popstate', syncLocation);
    browser.addEventListener('beforeunload', persist);
    browser.addEventListener('pagehide', onPageHide);
    browser.addEventListener('pageshow', onPageShow);
    browser.addEventListener('focus', onFocus);
    page?.addEventListener('visibilitychange', onVisibility);
    ensureActive();

    return {
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        snapshot: () => snapshot,
        subscribeContent(listener) { contentListeners.add(listener); return () => contentListeners.delete(listener); },
        contentSnapshot: () => tabs.get(current.path)?.html,
        acceptSavedContent(path, html) {
            const tab = tabs.get(path);
            if (!tab || tab.status !== 'ready') return;
            if (live?.tab === tab) stopLive();
            if (tab.html !== html) {
                tab.html = html;
                if (current.path === path) contentListeners.forEach(listener => listener());
            }
            if (current.path === path) syncLive(true);
        },
        navigate, setEditing, syncLocation, select, close, closeAll, closeRelated, reorder, reconcile, applyMutation,
        refreshActive() {
            if (live?.controller && live.pending === undefined) live.pending = null;
            syncLive(true);
        },
        protectDraftTabs(check) { protectsDraft = check; return () => { if (protectsDraft === check) protectsDraft = undefined; }; },
        guardDocumentChange(check) { guardChange = check; return () => { if (guardChange === check) guardChange = undefined; }; },
        retry(tab) { if (tabs.get(tab.path) === tab && tab.status === 'error') load(tab); },
        captureScroll(fn) { capture = fn; return () => { if (capture === fn) capture = undefined; }; },
        saveScroll(tab, top) { if (tab.scrollTop !== top) { tab.scrollTop = top; timer ??= browser.setTimeout(persist, 150); } },
        dispose() {
            persist();
            browser.removeEventListener('hashchange', syncLocation);
            browser.removeEventListener('popstate', syncLocation);
            browser.removeEventListener('beforeunload', persist);
            browser.removeEventListener('pagehide', onPageHide);
            browser.removeEventListener('pageshow', onPageShow);
            browser.removeEventListener('focus', onFocus);
            page?.removeEventListener('visibilitychange', onVisibility);
            stopLive();
            contentListeners.clear();
            for (const tab of tabs.values()) remove(tab);
            listeners.clear();
        }
    };
}
