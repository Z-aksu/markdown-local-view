import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon, TreeItemIcon } from './Icon.jsx';
import { documentHash, itemLabel } from '../reader/session.mjs';
import { matchingBranches, parents } from '../reader/workspace.js';

export function Sidebar({ sidebar, layout, workspace: w, hideSearch, path, openFile, text, logout, logoutPending }) {
    const [menu, setMenu] = useState(null);
    const [settings, setSettings] = useState(false);
    const [searchCollapsed, setSearchCollapsed] = useState({ query: '', paths: new Set() });
    const settingsFooter = useRef(null);
    const settingsButton = useRef(null);
    const query = useDeferredValue(w.query.trim().toLocaleLowerCase());
    const deferred = hideSearch ? '' : query;
    const tree = useMemo(() => matchingBranches(w.tree, deferred), [w.tree, deferred]);
    const selected = w.selected;
    const createDirectory = selected || parents(path)[0] || '';
    const cap = w.capability;
    const title = cap.libraryName || text.localDocuments;
    const destination = createDirectory ? createDirectory.split('/').join(' / ') : text.libraryRoot;
    // A running server may still provide the previous locale payload after a frontend rebuild.
    const settingsLabel = text.settings || (document.documentElement.lang === 'zh-CN' ? '设置' : 'Settings');
    const settingsOpen = settings && !layout.collapsed;
    const collapse = () => { setMenu(null); layout.setCollapsed(true); };
    const form = (action, type, path) => w.setForm({ action, type, path });
    const closeMenu = focus => {
        setMenu(null);
        if (focus) menu?.trigger.focus({ preventScroll: true });
    };
    useEffect(() => { setSearchCollapsed({ query: deferred, paths: new Set() }); }, [deferred]);
    useEffect(() => {
        if (layout.collapsed) { setMenu(null); setSettings(false); }
    }, [layout.collapsed]);
    useEffect(() => {
        if (!settingsOpen) return;
        const outside = event => { if (!settingsFooter.current?.contains(event.target)) setSettings(false); };
        document.addEventListener('pointerdown', outside, true);
        return () => document.removeEventListener('pointerdown', outside, true);
    }, [settingsOpen]);
    useEffect(() => { setMenu(null); }, [w.tree]);
    useEffect(() => {
        if (!path || layout.collapsed) return;
        requestAnimationFrame(() => {
            const row = sidebar.current?.querySelector(`.tree-item.file[data-path="${CSS.escape(path)}"]`);
            const pane = sidebar.current?.querySelector('#file-tree');
            if (!row || !pane) return;
            const a = row.getBoundingClientRect(); const b = pane.getBoundingClientRect();
            if (a.bottom > b.bottom) pane.scrollTop += a.bottom - b.bottom;
            else if (a.top < b.top) pane.scrollTop += a.top - b.top;
        });
    }, [path, w.expanded, w.tree, layout.collapsed, sidebar]);

    const editorKey = cap.editorLabel === 'Typora' ? 'Typora' : cap.editorLabel === 'VS Code' ? 'VSCode' : 'Externally';
    const editorTitle = { Typora: 'editInTypora', VSCode: 'editInVSCode', Externally: 'editExternally' }[editorKey];
    const editorAccessible = { Typora: 'editFileInTypora', VSCode: 'editFileInVSCode', Externally: 'editFileExternally' }[editorKey];
    const keyMenu = (event, item) => {
        if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
        event.preventDefault();
        setMenu({ item, trigger: event.currentTarget, focus: event.key === 'ArrowUp' ? 'last' : 'first' });
    };
    const closeSettings = () => {
        settingsButton.current?.focus({ preventScroll: true });
        setSettings(false);
    };
    const rows = items => items.map(item => {
        const folder = item.type === 'directory';
        const autoOpen = Boolean(deferred && item.children?.length);
        const collapsedForSearch = searchCollapsed.query === deferred && searchCollapsed.paths.has(item.path);
        const open = folder && (autoOpen ? !collapsedForSearch : w.expanded.has(item.path));
        const toggleLabel = folder && itemLabel(text, open ? 'collapseFolder' : 'expandFolder', item.name);
        const expand = next => {
            if (autoOpen) setSearchCollapsed(previous => {
                const paths = new Set(previous.query === deferred ? previous.paths : []);
                if (next) paths.delete(item.path);
                else paths.add(item.path);
                return { query: deferred, paths };
            });
            w.setFolderExpanded(item.path, next);
        };
        const managed = folder || /\.md$/i.test(item.path);
        const edit = !folder && managed && cap.edit;
        const actions = folder || cap.move || (managed && (cap.rename || cap.delete));
        const label = <><span className="icon"><TreeItemIcon folder={folder} open={open}/></span><span className="item-text">{item.name}</span></>;
        return <div key={item.path} className={`tree-item ${item.type}${!folder && item.path === path ? ' active' : ''}`} data-path={item.path}>
            {folder && cap.create && <button type="button" className="folder-disclosure" aria-label={toggleLabel}
                title={toggleLabel} aria-expanded={open} onClick={() => expand(!open)}>
                <Icon name={open ? 'down' : 'right'} size={14}/>
            </button>}
            {folder ? <button type="button" className="item-name" title={item.name}
                aria-expanded={cap.create ? undefined : open} aria-current={selected === item.path ? 'location' : undefined}
                onClick={() => {
                    if (!cap.create) { expand(!open); return; }
                    w.setSelected(item.path);
                    if (!open) expand(true);
                }}>{label}</button>
                : <a className="item-name" title={item.name} href={documentHash(item.path)} onClick={event => {
                    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                    event.preventDefault(); openFile(item.path);
                }}>{label}</a>}
            {(edit || actions) && <div className="tree-controls">
                {edit && <button className="icon-button tree-edit" type="button" title={text[editorTitle]} aria-label={itemLabel(text, editorAccessible, item.name)} aria-disabled={w.editing === item.path} onClick={() => w.edit(item.path)}><Icon name="rename" size={16}/></button>}
                {actions && <button className="icon-button tree-actions" type="button" title={text.documentActions} aria-haspopup="menu" aria-controls="library-menu" aria-expanded={menu?.item.path === item.path}
                    aria-label={itemLabel(text, 'actionsFor', item.name)} onKeyDown={event => keyMenu(event, item)} onClick={event => {
                        if (menu?.item.path === item.path) closeMenu(true);
                        else setMenu({ item, trigger: event.currentTarget, focus: event.detail === 0 ? 'first' : null });
                    }}>⋯</button>}
            </div>}
            {folder && open && <div className="children expanded">{item.children?.length ? rows(item.children) : <div className="empty-directory">{text.emptyDirectory}</div>}</div>}
        </div>;
    });
    return <>
        <aside ref={sidebar} id="sidebar" className="sidebar" aria-label={text.documentTree} inert={layout.collapsed}>
            <div className="sidebar-header">
                <div className="sidebar-heading">
                    <h2 className="title" id="library-title" title={title}>{title}</h2>
                    <div id="library-actions" className="sidebar-create" role="group" aria-label={text.createInLibrary} hidden={!cap.create}>
                        <button className="icon-button" id="new-root-folder" type="button" aria-haspopup="dialog" aria-label={text.newFolder} aria-describedby="creation-destination" title={text.newFolder} onClick={() => form('create', 'directory', createDirectory)}><Icon name="folder-new" className="library-icon"/></button>
                        <button className="icon-button" id="new-root-file" type="button" aria-haspopup="dialog" aria-label={text.newFile} aria-describedby="creation-destination" title={text.newFile} onClick={() => form('create', 'file', createDirectory)}><Icon name="file-new" className="library-icon"/></button>
                    </div>
                    <button className="sidebar-toggle icon-button" id="sidebar-toggle" type="button" aria-label={text.collapseSidebar} title={text.collapseSidebar} aria-controls="sidebar" aria-expanded={!layout.collapsed} onClick={collapse}><Icon name="left"/></button>
                </div>
                {cap.create && <p id="creation-destination" className="creation-destination" title={destination}>
                    <span>{text.createDestination}</span> <strong>{destination}</strong>
                </p>}
                <label className="search-label" htmlFor="search-input">{text.searchDocuments}</label>
                <input type="search" id="search-input" aria-label={text.searchDocuments} placeholder={text.searchPlaceholder}
                    autoComplete="off" spellCheck={false} value={w.query} onChange={event => w.setQuery(event.target.value)}/>
            </div>
            <div id="file-tree" className={`file-tree${cap.create ? ' is-editable' : ''}`} aria-live="polite" onScroll={() => { if (menu) closeMenu(); }} onKeyDown={event => {
                if (event.key === 'Escape' && selected && !menu) { event.preventDefault(); w.setSelected(''); }
            }}>
                {w.treeStatus === 'loading' ? <div className="tree-status">{text.loadingTree}</div>
                    : w.treeStatus === 'error' ? <div className="tree-status tree-status-error">{text.loadTreeError}</div>
                    : tree.length ? rows(tree) : <div className="tree-status">{text.noMarkdown}</div>}
            </div>
            {(cap.delete || logout) && <div ref={settingsFooter} className="sidebar-footer" onBlur={event => {
                if (!event.currentTarget.contains(event.relatedTarget)) setSettings(false);
            }} onKeyDown={event => {
                if (settingsOpen && event.key === 'Escape') { event.preventDefault(); closeSettings(); }
            }}>
                <button ref={settingsButton} id="settings-toggle" className="sidebar-settings icon-button" type="button"
                    aria-expanded={settingsOpen} aria-controls="sidebar-settings-panel" onClick={event => {
                        event.currentTarget.focus({ preventScroll: true });
                        setMenu(null);
                        setSettings(open => !open);
                    }}>
                    <Icon name="settings" className="library-icon"/><span>{settingsLabel}</span><Icon name="down" size={14} className="settings-chevron"/>
                </button>
                <div id="sidebar-settings-panel" className="sidebar-settings-panel" hidden={!settingsOpen}>
                    {cap.delete && <button className="library-menu-item" type="button" aria-haspopup="dialog" onClick={() => { closeSettings(); w.setTrash(true); }}>
                        <Icon name="delete" className="library-icon"/><span>{text.recycleBin}</span>
                    </button>}
                    {logout && <button className="library-menu-item settings-logout" type="button" onClick={() => { closeSettings(); void logout(); }} disabled={logoutPending}>
                        <Icon name="logout" className="library-icon"/><span>{text.logout}</span>
                    </button>}
                </div>
            </div>}
        </aside>
        {menu && <ActionsMenu data={menu} cap={cap} text={text} close={closeMenu} form={form} remove={w.remove}/>}
    </>;
}

function ActionsMenu({ data, cap, text, close, form, remove }) {
    const menu = useRef(null);
    const { item, trigger, focus } = data;
    const folder = item.type === 'directory';
    const managed = folder || /\.md$/i.test(item.path);
    const choices = [];
    if (folder && cap.create) {
        choices.push([text.newFileHere, 'file-new', () => form('create', 'file', item.path)]);
        choices.push([text.newFolderHere, 'folder-new', () => form('create', 'directory', item.path)]);
    }
    if (managed && cap.rename) choices.push([folder ? text.renameFolder : text.renameFile, 'rename', () => form('rename', item.type, item.path)]);
    if (cap.move) choices.push([text.moveTo, 'move', () => form('move', item.type, item.path)]);
    if (folder) choices.push([text.shareFolder, 'share', () => {
        window.open(`/api/share-folder-link?${new URLSearchParams({ path: item.path })}`, '_blank', 'noopener,noreferrer');
    }]);
    if (managed && cap.delete) choices.push([text.moveToTrash, 'delete', () => remove(item)]);
    useLayoutEffect(() => {
        const element = menu.current;
        const a = trigger.getBoundingClientRect();
        const { width, height } = element.getBoundingClientRect();
        const gap = 5, edge = 8;
        const topSpace = Math.max(0, a.top - gap - edge);
        const bottomSpace = Math.max(0, innerHeight - a.bottom - gap - edge);
        const above = height > bottomSpace && topSpace > bottomSpace;
        const available = above ? topSpace : bottomSpace;
        element.style.maxHeight = `${available}px`;
        element.style.left = `${Math.max(edge, Math.min(innerWidth - width - edge, a.right - width))}px`;
        element.style.top = `${Math.max(edge, above ? a.top - Math.min(height, available) - gap : a.bottom + gap)}px`;
        if (focus) element.querySelector(focus === 'last' ? 'button:last-child' : 'button')?.focus({ preventScroll: true });
        const outside = event => { if (!element.contains(event.target) && !trigger.contains(event.target)) close(); };
        const resize = () => close();
        document.addEventListener('pointerdown', outside);
        window.addEventListener('resize', resize);
        return () => { document.removeEventListener('pointerdown', outside); window.removeEventListener('resize', resize); };
    }, [data]);
    function key(event) {
        if (event.key === 'Escape' || event.key === 'Tab') {
            if (event.key === 'Escape') event.preventDefault();
            close(true); // Resume native Tab navigation from the trigger, not the portal.
            return;
        }
        const items = [...menu.current.children];
        const index = items.indexOf(document.activeElement);
        const next = { Home: 0, End: items.length - 1, ArrowUp: (index + items.length - 1) % items.length, ArrowDown: (index + 1) % items.length }[event.key];
        if (next !== undefined) { event.preventDefault(); items[next]?.focus(); }
    }
    return createPortal(<div ref={menu} id="library-menu" className="library-menu" role="menu" aria-label={itemLabel(text, 'actionsFor', item.name)} onKeyDown={key}>
        {choices.map(([label, icon, action]) => <button key={icon} type="button" data-icon={icon} className="library-menu-item" role="menuitem" tabIndex={-1} onClick={() => { close(true); action(); }}><Icon name={icon} className="library-icon"/><span>{label}</span></button>)}
    </div>, document.body);
}
