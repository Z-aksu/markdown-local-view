import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button, ConfigProvider, Input, Tree } from 'antd';
import { Icon, TreeItemIcon } from './Icon.jsx';
import { fileName, itemLabel } from '../reader/session.mjs';
import { parents, requestJSON } from '../reader/workspace.js';

const rootDirectory = '/';
function directoryNodes(items, query, expanded, excluded, current) {
    return items.flatMap(item => {
        if (item.type !== 'directory' || item.path === excluded) return [];
        const children = directoryNodes(item.children || [], query, expanded, excluded, current);
        const matches = (query.includes('/') ? item.path : item.name).toLocaleLowerCase().includes(query);
        if (!matches && !children.length) return [];
        if (query && children.length) expanded.push(item.path);
        return [{ title: item.name, key: item.path, selectable: item.path !== current, children }];
    });
}

function DialogHeader({ label, title, titleId, icon, children }) {
    return <header className="library-dialog-header">
        <span className="library-dialog-emblem" aria-hidden="true"><Icon name={icon} className="library-icon"/></span>
        <div><p className="library-dialog-kicker">{label}</p><h2 id={titleId}>{title}</h2></div>
        {children}
    </header>;
}

function LibraryFormView({ form, workspace, text }) {
    const dialog = useRef(null);
    const input = useRef(null);
    const locked = useRef(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [extensionTyped, setExtensionTyped] = useState(false);
    const rename = form.action === 'rename';
    const move = form.action === 'move';
    const folder = form.type === 'directory';
    const markdown = !rename && !move && !folder;
    const currentFolder = move ? parents(form.path)[0] || '' : null;
    const excludedFolder = move && folder ? form.path : null;
    const [destination, setDestination] = useState(move ? null : form.path);
    const [choosingLocation, setChoosingLocation] = useState(move);
    const [folderSearch, setFolderSearch] = useState('');
    const [expandedFolders, setExpandedFolders] = useState(() => move ? [rootDirectory, ...parents(form.path)] : []);
    const locationPicker = useRef(null);
    const locationButton = useRef(null);
    const folderQuery = folderSearch.trim().toLocaleLowerCase().replace(/\s*\/\s*/g, '/');
    const { directoryTree, searchExpanded } = useMemo(() => {
        const searchExpanded = [rootDirectory];
        const children = choosingLocation ? directoryNodes(workspace.tree, folderQuery, searchExpanded, excludedFolder, currentFolder) : [];
        const showRoot = children.length || text.libraryRoot.toLocaleLowerCase().includes(folderQuery);
        const tree = showRoot ? [{ title: text.libraryRoot, key: rootDirectory, selectable: currentFolder !== '', children }] : [];
        return { directoryTree: tree, searchExpanded };
    }, [choosingLocation, folderQuery, text.libraryRoot, workspace.tree, excludedFolder, currentFolder]);
    const root = workspace.capability.libraryName || text.documentLibrary;
    const locationLabel = path => path ? [root, ...path.split('/')].join(' / ') : text.libraryRoot;
    const title = move ? text.moveTo : rename ? (folder ? text.renameFolder : text.renameFile) : (folder ? text.newFolder : text.newFile);
    const submitLabel = move ? text.move : rename ? text.rename : text.create;
    const icon = move ? 'move' : rename ? 'rename' : folder ? 'folder-new' : 'file-new';
    const movedPath = destination && move ? `${destination}/${fileName(form.path)}` : fileName(form.path);
    const initialName = rename ? fileName(form.path) : '';
    const close = () => { if (!locked.current) workspace.setForm(null); };
    useLayoutEffect(() => {
        const element = dialog.current;
        element.showModal();
        if (input.current) {
            input.current.focus();
            input.current.input.setSelectionRange(0, rename && !folder ? initialName.length - 3 : initialName.length);
        }
        return () => { if (element.open) element.close(); };
    }, []);
    useLayoutEffect(() => {
        if (choosingLocation) locationPicker.current.focus();
    }, [choosingLocation]);
    function toggleLocation() {
        if (!choosingLocation) {
            setFolderSearch('');
            setExpandedFolders([rootDirectory, ...parents(destination)]);
        }
        setChoosingLocation(!choosingLocation);
    }
    function selectLocation(value) {
        setDestination(value === rootDirectory ? '' : value);
        setError('');
        if (!move) {
            setChoosingLocation(false);
            input.current.focus();
        }
    }
    async function submit(event) {
        event.preventDefault();
        if (locked.current) return;
        if (move && destination === null) return;
        const name = input.current?.input.value.trim();
        if (!move && !name) { setError(text.nameRequired); input.current.focus(); return; }
        locked.current = true;
        setBusy(true);
        setError('');
        try {
            const payload = move ? { path: form.path, directory: destination }
                : { ...(rename ? { path: form.path } : { directory: destination }), type: form.type, name };
            await workspace.manage(form.action, payload);
        } catch (failure) {
            setError(failure.message);
            requestAnimationFrame(() => (move ? locationPicker : input).current?.focus());
        } finally { setBusy(false); locked.current = false; }
    }
    return <dialog ref={dialog} id="library-dialog" className="library-dialog" aria-labelledby="library-dialog-title" aria-describedby="library-dialog-location"
        onKeyDownCapture={event => {
            if (event.key !== 'Escape' || !choosingLocation || move) return;
            event.preventDefault();
            event.stopPropagation();
            setChoosingLocation(false);
            locationButton.current.focus();
        }}
        onCancel={event => { event.preventDefault(); close(); }}>
        <DialogHeader label={text.documentLibrary} title={title} titleId="library-dialog-title" icon={icon}/>
        <div className="library-dialog-body">
            {move && <div className="library-move-source">
                <span className="library-dialog-context-label">{text.moveSource}</span>
                <p className="library-dialog-location">{locationLabel(form.path)}</p>
            </div>}
            <div className={`library-dialog-context${move ? ' library-move-target' : ''}`}>
                <span className="library-dialog-context-label">{move ? text.moveDestination : text.location}</span>
                <p id="library-dialog-location" className="library-dialog-location">
                    {move ? (destination === null ? text.selectMoveDestination : locationLabel(movedPath)) : rename ? form.path : locationLabel(destination)}
                </p>
                {!rename && !move && <button ref={locationButton} type="button" className="library-location-change" disabled={busy} aria-expanded={choosingLocation}
                    aria-controls="library-destination" onClick={toggleLocation}>{text.changeLocation}</button>}
                {!rename && <div id="library-destination" className="library-destination" hidden={!choosingLocation}>
                    {choosingLocation && <>
                        <Input ref={locationPicker} className="library-folder-search" aria-label={text.searchFolders}
                            placeholder={text.searchFolders} prefix={<Icon name="search" size={15}/>} value={folderSearch}
                            disabled={busy} onChange={event => setFolderSearch(event.target.value)}/>
                        {directoryTree.length ? <Tree aria-label={text.destinationFolder} blockNode disabled={busy}
                            treeData={directoryTree} selectedKeys={destination === null ? [] : [destination || rootDirectory]}
                            expandedKeys={folderQuery ? searchExpanded : expandedFolders} onExpand={setExpandedFolders}
                            onSelect={(_, info) => selectLocation(info.node.key)} height={Math.min(184, Math.max(88, window.innerHeight * .25))}
                            titleRender={node => <span className="library-destination-option" title={node.key === rootDirectory ? text.libraryRoot : locationLabel(node.key)}>
                                <TreeItemIcon folder/><span>{node.title}</span>
                                {node.selectable === false && <small className="library-current-folder">{text.currentFolder}</small>}
                            </span>}/>
                            : <p className="library-destination-empty" role="status">{text.noMatchingFolders}</p>}
                    </>}
                </div>}
            </div>
            <form id="library-dialog-form" noValidate onSubmit={submit}>
                {!move && <><label htmlFor="library-name">{text.name}</label>
                <Input ref={input} id="library-name" defaultValue={initialName} placeholder={folder ? text.exampleFolder : markdown ? text.exampleMarkdownName : text.exampleFile}
                    suffix={markdown ? <span className="library-file-extension" aria-hidden="true" hidden={extensionTyped}>.md</span> : undefined}
                    onChange={markdown ? event => setExtensionTyped(/\.md$/i.test(event.target.value.trim())) : undefined}
                    maxLength={255} autoComplete="off" spellCheck={false}
                    aria-describedby="library-dialog-error" aria-invalid={Boolean(error)} required disabled={busy}/></>}
            </form>
            <p id="library-dialog-error" className="library-dialog-error" role="alert">{error}</p>
        </div>
        <footer className="library-dialog-footer">
            <Button className="library-button" id="library-cancel" onClick={close} disabled={busy}>{text.cancel}</Button>
            <Button type="primary" className="library-button library-button-primary" id="library-confirm" htmlType="submit" form="library-dialog-form"
                aria-label={submitLabel} disabled={busy || (move && destination === null)} loading={busy}>{submitLabel}</Button>
        </footer>
    </dialog>;
}

function DestroyConfirmation({ entry, count, text, busy, error, onCancel, onConfirm }) {
    const dialog = useRef(null);
    const cancelButton = useRef(null);
    // A running backend can still supply messages from before the latest viewer build.
    const chinese = document.documentElement.lang === 'zh-CN';
    const title = entry ? text.confirmDestroy || (chinese ? '确认永久删除' : 'Confirm permanent deletion') : text.confirmEmptyTrash;
    const warning = !entry ? itemLabel(text, 'emptyTrashWarning', count) : entry.type === 'directory'
        ? text.destroyFolderWarning || (chinese ? '此文件夹及其中的所有内容删除后无法恢复。' : 'This folder and its contents cannot be recovered after deletion.')
        : text.destroyFileWarning || (chinese ? '永久删除后，文档和随它移入回收站的图片均无法恢复。' : 'This file and any images stored with it in the Recycle bin cannot be recovered after deletion.');
    useLayoutEffect(() => {
        const element = dialog.current;
        element.showModal();
        cancelButton.current.focus();
        return () => { if (element.open) element.close(); };
    }, []);
    return <dialog ref={dialog} className="library-dialog trash-confirm-dialog" aria-labelledby="trash-confirm-title"
        aria-describedby={entry ? 'trash-confirm-path trash-confirm-warning' : 'trash-confirm-warning'}
        onCancel={event => { event.preventDefault(); onCancel(); }}>
        <DialogHeader label={text.recycleBin} title={title} titleId="trash-confirm-title" icon="delete"/>
        <div className="library-dialog-body">
            {entry && <div className="library-dialog-context"><p id="trash-confirm-path" className="library-dialog-location">{entry.path}</p></div>}
            <p id="trash-confirm-warning" className="trash-description">{warning}</p>
            <p className="library-dialog-error" role="alert">{error}</p>
        </div>
        <footer className="library-dialog-footer">
            <Button ref={cancelButton} className="library-button" onClick={onCancel} disabled={busy}>{text.cancel}</Button>
            <Button type="primary" danger className="library-button" onClick={onConfirm} loading={busy}>
                {entry ? text.destroy : busy ? text.emptyingTrash : text.emptyTrash}
            </Button>
        </footer>
    </dialog>;
}

function RecycleBinView({ workspace, text }) {
    const dialog = useRef(null);
    const body = useRef(null);
    const closeButton = useRef(null);
    const working = useRef(false);
    const [entries, setEntries] = useState([]);
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState(text.loadingTrash);
    const [error, setError] = useState('');
    const [pendingDestroy, setPendingDestroy] = useState(null);
    const [destroyError, setDestroyError] = useState('');
    const close = () => { if (!working.current) workspace.setTrash(false); };
    useLayoutEffect(() => {
        const element = dialog.current;
        element.showModal();
        closeButton.current.focus();
        return () => { if (element.open) element.close(); };
    }, []);
    useEffect(() => {
        const controller = new AbortController();
        requestJSON('/api/trash', { signal: controller.signal }, text.loadTrashError).then(items => {
            if (controller.signal.aborted) return;
            setEntries(items); setMessage(items.length ? '' : text.trashEmpty);
        }).catch(failure => { if (!controller.signal.aborted) { setMessage(''); setError(failure.message); } });
        return () => controller.abort();
    }, [text]);
    function cancelDestroy() {
        if (working.current) return;
        const { button } = pendingDestroy;
        setPendingDestroy(null);
        requestAnimationFrame(() => button.focus());
    }
    async function emptyTrash(ids) {
        if (working.current) return;
        working.current = true;
        setBusy(true); setMessage(''); setError('');
        const removed = new Set();
        const failed = new Set();
        for (const id of ids) {
            try {
                await workspace.api('destroy', { id });
                removed.add(id);
            } catch {
                failed.add(id);
            }
        }
        try {
            const remaining = await requestJSON('/api/trash', {}, text.loadTrashError);
            setEntries(remaining);
            const failedCount = remaining.filter(entry => failed.has(entry.id)).length;
            if (failedCount) setError(itemLabel(text, 'trashClearFailed', failedCount));
            else setMessage(remaining.length ? text.trashClearedSnapshot : text.trashCleared);
        } catch {
            setEntries(values => values.filter(value => !removed.has(value.id)));
            setError(failed.size ? itemLabel(text, 'trashClearFailed', failed.size) : text.loadTrashError);
        } finally {
            working.current = false;
            setBusy(false);
            setPendingDestroy(null);
            requestAnimationFrame(() => {
                if (body.current) body.current.scrollTop = 0;
                closeButton.current?.focus({ preventScroll: true });
            });
        }
    }
    async function run(action, entry, button) {
        if (working.current) return;
        working.current = true;
        setBusy(true); setMessage(''); setError(''); setDestroyError('');
        let removed = false;
        try {
            const result = await (action === 'restore' ? workspace.manage(action, { id: entry.id }) : workspace.api(action, { id: entry.id }));
            setEntries(values => values.filter(value => value.id !== entry.id));
            const done = action === 'restore' ? text.restored : text.destroyed;
            setMessage(entries.length === 1 ? `${done} ${text.trashEmpty}` : done);
            if (result?.treeError) setError(result.treeError);
            if (action === 'destroy') setPendingDestroy(null);
            removed = true;
        } catch (failure) {
            if (action === 'destroy') setDestroyError(failure.message);
            else setError(failure.message);
        } finally {
            working.current = false;
            setBusy(false);
            if (removed || button) requestAnimationFrame(() => (removed ? closeButton.current : button)?.focus());
        }
    }
    return <><dialog ref={dialog} id="trash-dialog" className="library-dialog trash-dialog" aria-labelledby="trash-title" aria-describedby="trash-description" onCancel={event => { event.preventDefault(); close(); }}>
        <DialogHeader label={text.documentLibrary} title={text.recycleBin} titleId="trash-title" icon="delete">
            <Button danger className="library-button trash-destroy trash-clear" disabled={busy || !entries.length}
                onClick={event => { setDestroyError(''); setPendingDestroy({ ids: entries.map(entry => entry.id), button: event.currentTarget }); }}>
                {text.emptyTrash}
            </Button>
        </DialogHeader>
        <div ref={body} className="library-dialog-body trash-scroll">
            <p id="trash-description" className="trash-description">{text.recycleDescription}</p>
            <p id="trash-message" className="trash-message" role="status">{message}</p>
            <p id="trash-error" className="library-dialog-error" role="alert">{error}</p>
            <ul id="trash-items" className="trash-items" aria-label={text.deletedItems}>
                {entries.map(entry => <li className="trash-item" key={entry.id}>
                    <div className="trash-item-info"><span className="trash-item-path">{entry.path}</span><span className="trash-item-detail">{entry.type === 'directory' ? text.folder : text.markdownFile} · {new Date(entry.deletedAt).toLocaleString(document.documentElement.lang)}</span></div>
                    <div className="trash-item-actions">
                        <Button className="library-button trash-restore" disabled={busy || entry.destroying} aria-label={itemLabel(text, 'restoreItem', entry.path)} onClick={event => run('restore', entry, event.currentTarget)}>{text.restore}</Button>
                        <Button danger className="library-button trash-destroy" disabled={busy} aria-label={itemLabel(text, 'destroyItem', entry.path)} onClick={event => { setDestroyError(''); setPendingDestroy({ entry, button: event.currentTarget }); }}>{text.destroy}</Button>
                    </div>
                </li>)}
            </ul>
        </div>
        <footer className="library-dialog-footer"><Button ref={closeButton} id="trash-close" className="library-button" disabled={busy} onClick={close}>{text.close}</Button></footer>
    </dialog>
        {pendingDestroy && <DestroyConfirmation entry={pendingDestroy.entry} count={pendingDestroy.ids?.length} text={text}
            busy={busy} error={destroyError} onCancel={cancelDestroy}
            onConfirm={() => pendingDestroy.ids ? emptyTrash(pendingDestroy.ids) : run('destroy', pendingDestroy.entry)}/>}
    </>;
}

const theme = { token: {
    colorPrimary: '#285dc4', colorError: '#b42318', colorText: '#1f2937', colorBorder: '#c8d5e5', borderRadius: 8,
    fontFamily: 'Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif'
} };
const button = { autoInsertSpace: false };
export const LibraryForm = props => <ConfigProvider theme={theme} button={button}><LibraryFormView {...props}/></ConfigProvider>;
export const RecycleBin = props => <ConfigProvider theme={theme} button={button}><RecycleBinView {...props}/></ConfigProvider>;
