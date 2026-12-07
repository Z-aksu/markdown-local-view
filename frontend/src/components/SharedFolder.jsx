import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon, TreeItemIcon } from './Icon.jsx';
import { SharedArticleContent } from './SharedArticle.jsx';
import { useSidebar } from '../reader/layout.js';
import { fileName } from '../reader/session.mjs';
import { useSharedResource } from '../reader/shared-resource.js';
import { filesIn, parents, sortedTree } from '../reader/workspace.js';
import { DOCUMENT_HASH_PREFIX, documentHash, readHash } from '../../../src/viewer-routes.mjs';

function readTree(items) {
    if (!Array.isArray(items)) throw new Error('Invalid folder response');
    return sortedTree(items);
}

function defaultDocument(tree, documents) {
    const files = tree.filter(item => item.type === 'file');
    return files.find(item => /^(?:readme|index)\./i.test(item.name))?.path ?? files[0]?.path ?? documents.values().next().value;
}

export function SharedFolder({ folder, token, text }) {
    const url = token && folder ? `/api/shared/folder/tree?${new URLSearchParams({ folder, token })}` : null;
    const { result, retry } = useSharedResource(url, true, readTree);
    const tree = result?.data;
    const allowed = useMemo(() => filesIn(tree ?? []), [tree]);
    const [hash, setHash] = useState(() => location.hash);
    const [expanded, setExpanded] = useState(() => new Set(parents(readHash(location.hash).path)));
    const { mobile, collapsed, setCollapsed } = useSidebar('markdown-view.shared-sidebar-collapsed.v1');
    const openButton = useRef(null);
    const closeButton = useRef(null);
    const wanted = hash ? (hash.startsWith(DOCUMENT_HASH_PREFIX) ? readHash(hash).path : '') : tree && defaultDocument(tree, allowed);
    const active = allowed.has(wanted) ? wanted : null;
    const name = fileName(folder) || text.sharedFolder;

    useEffect(() => {
        const changed = () => setHash(location.hash);
        window.addEventListener('hashchange', changed);
        return () => window.removeEventListener('hashchange', changed);
    }, []);
    useEffect(() => {
        // Canonicalize the initial selection so reload, back and the copied URL
        // keep the same document even if new files are later added to the folder.
        if (active && !location.hash) {
            const selection = documentHash(active);
            history.replaceState(history.state, '', selection);
            setHash(selection);
        }
        if (active) setExpanded(current => new Set([...current, ...parents(active)]));
        else document.title = `${name} · ${text.pageTitle}`;
    }, [active, name, text.pageTitle]);

    const showTree = show => {
        setCollapsed(!show);
        requestAnimationFrame(() => (show ? closeButton : openButton).current?.focus({ preventScroll: true }));
    };
    const rows = items => items.map(item => {
        const directory = item.type === 'directory';
        const open = directory && expanded.has(item.path);
        const label = <><span className="icon"><TreeItemIcon folder={directory} open={open}/></span><span className="item-text">{item.name}</span></>;
        return <div key={item.path} className={`tree-item ${item.type}${item.path === active ? ' active' : ''}`}>
            {directory ? <button type="button" className="item-name" title={item.name} aria-expanded={open} onClick={() => setExpanded(previous => {
                const next = new Set(previous);
                if (open) next.delete(item.path); else next.add(item.path);
                return next;
            })}>{label}</button>
                : <a className="item-name" href={documentHash(item.path)} title={item.name} aria-current={item.path === active ? 'page' : undefined} onClick={event => {
                    if (mobile && event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) showTree(false);
                }}>{label}</a>}
            {open && <div className="children expanded">{rows(item.children)}</div>}
        </div>;
    });
    const unavailable = !url || result?.unavailable;
    return <div className={`container shared-reader shared-folder${collapsed ? ' sidebar-collapsed' : ''}`}>
        <aside className="sidebar" id="shared-folder-sidebar" aria-label={text.documentTree} aria-hidden={collapsed} inert={collapsed} onKeyDown={event => {
            if (event.key === 'Escape' && mobile) showTree(false);
        }}>
            <div className="sidebar-header">
                <div className="shared-folder-kicker"><Icon name="share" size={14}/>{text.sharedFolder}</div>
                <div className="sidebar-heading">
                    <h2 className="title" title={name}>{name}</h2>
                    <button type="button" className="sidebar-toggle icon-button" ref={closeButton} aria-label={text.collapseSidebar}
                        title={text.collapseSidebar} aria-controls="shared-folder-sidebar" aria-expanded={!collapsed} onClick={() => showTree(false)}><Icon name="left"/></button>
                </div>
            </div>
            <nav className="file-tree" aria-label={text.documentTree}>
                {tree?.length ? rows(tree) : <p className="tree-status">{unavailable ? text.sharedFolderUnavailable
                    : result?.error ? text.loadTreeError : tree ? text.noMarkdown : text.loadingTree}</p>}
            </nav>
        </aside>
        <div className={`sidebar-backdrop${mobile && !collapsed ? ' visible' : ''}`} aria-hidden="true" onClick={() => showTree(false)}/>
        <div className="shared-folder-reader" aria-hidden={mobile && !collapsed} inert={mobile && !collapsed}>
            <header className="shared-folder-toolbar" hidden={!collapsed}>
                <button type="button" className="icon-button" ref={openButton} aria-label={text.documentTree} aria-controls="shared-folder-sidebar"
                    aria-expanded={!collapsed} onClick={() => showTree(true)}><Icon name="menu" size={20}/><span>{name}</span></button>
            </header>
            {active ? <SharedArticleContent key={active} path={active} token={token} folder={folder} allowedDocuments={allowed} text={text}/>
                : <main className="content"><div className="markdown-body">
                    {unavailable || (tree && hash) ? <p className="loading-state error-state" role="alert">{unavailable ? text.sharedFolderUnavailable : text.sharedFolderDocumentUnavailable}</p>
                        : result?.error ? <div className="loading-state error-state"><p role="alert">{text.loadTreeError}</p><button className="retry-button" type="button" onClick={retry}>{text.retry}</button></div>
                        : tree ? <p className="loading-state">{text.noMarkdown}</p>
                        : <div className="loading-state" role="status"><span className="loading-spinner" aria-hidden="true"/>{text.loading}</div>}
                </div></main>}
        </div>
    </div>;
}
