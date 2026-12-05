import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, query } from './api.js';
import { Icon } from '../Icon.jsx';

function DeleteConfirmation({ title, current, t, busy, error, onCancel, onDelete }) {
    const dialog = useRef(null);
    const cancel = useRef(null);
    useLayoutEffect(() => {
        const element = dialog.current;
        element.showModal();
        cancel.current.focus();
        return () => element.close();
    }, []);
    return <dialog className="mda-delete-confirm" ref={dialog} role="alertdialog" aria-modal="true"
        aria-labelledby="mda-delete-title" aria-describedby="mda-delete-help"
        onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}
        onCancel={event => { event.preventDefault(); event.stopPropagation(); if (!busy) onCancel(); }}>
        <h3 id="mda-delete-title">{t.deleteTitle}</h3>
        <p className="mda-delete-name">{title}</p>
        <p id="mda-delete-help">{current ? t.deleteCurrentHelp : t.deleteHelp}</p>
        {error && <p className="mda-error" role="alert">{t.errors[error] || t.errors.unavailable}</p>}
        <div className="mda-delete-actions">
            <button type="button" className="mda-secondary" ref={cancel} disabled={busy} onClick={onCancel}>{t.keepChat}</button>
            <button type="button" className="mda-primary mda-danger" disabled={busy} onClick={onDelete}>
                {busy ? t.deletingChat : t.confirmDeleteChat}
            </button>
        </div>
    </dialog>;
}

export function ConversationHistory({ path, t, currentId, locked, onBack, onSelect, onRename, onDelete }) {
    const [items, setItems] = useState([]);
    const [next, setNext] = useState(null);
    const [pageState, setPageState] = useState({ loading: true, error: null });
    const [editing, setEditing] = useState(null);
    const [title, setTitle] = useState('');
    const [deleting, setDeleting] = useState(null);
    const [action, setAction] = useState(null);
    const [actionError, setActionError] = useState(null);
    const request = useRef(null);
    const actionRef = useRef(null);
    const alive = useRef(true);
    const back = useRef(null);
    const list = useRef(null);
    const input = useRef(null);
    const focusRow = useRef(undefined);
    const lastPageAction = useRef(null);
    const retryButton = useRef(null);
    const dates = useRef(null);
    dates.current ??= new Intl.DateTimeFormat(document.documentElement.lang || undefined, { dateStyle: 'medium', timeStyle: 'short' });

    const load = useCallback(async (cursor = null) => {
        if (request.current) return;
        const controller = new AbortController();
        request.current = controller;
        setPageState({ loading: true, error: null });
        try {
            const data = await api(`/sessions?${query(path, null, cursor ? { cursor } : {})}`, undefined, controller.signal);
            if (controller.signal.aborted) return;
            setItems(previous => {
                if (!cursor) return data.sessions;
                const seen = new Set(previous.map(item => item.id));
                return [...previous, ...data.sessions.filter(item => !seen.has(item.id))];
            });
            if (lastPageAction.current) {
                const seen = lastPageAction.current;
                focusRow.current = data.sessions.find(item => !seen.has(item.id))?.id ?? null;
            }
            lastPageAction.current = null;
            setNext(data.next);
            setPageState({ loading: false, error: null });
        } catch (error) {
            if (!controller.signal.aborted) {
                lastPageAction.current = null;
                setPageState({ loading: false, error: { code: error.message, cursor } });
            }
        } finally {
            if (request.current === controller) request.current = null;
        }
    }, [path]);
    useEffect(() => {
        alive.current = true;
        void load();
        return () => {
            alive.current = false;
            request.current?.abort();
            request.current = null;
        };
    }, [load]);
    useLayoutEffect(() => { back.current?.focus({ preventScroll: true }); }, []);
    useLayoutEffect(() => {
        if (!editing) return;
        input.current?.focus({ preventScroll: true });
        input.current?.select();
    }, [editing]);
    useLayoutEffect(() => {
        if (!editing && !deleting && focusRow.current !== undefined) {
            const id = focusRow.current;
            focusRow.current = undefined;
            const row = id && list.current?.querySelector(`[data-session-id="${CSS.escape(id)}"] button`);
            (row || back.current)?.focus({ preventScroll: true });
        }
    }, [editing, deleting, items, pageState.loading]);
    useLayoutEffect(() => {
        if (pageState.error && !editing && !deleting && document.activeElement === document.body) retryButton.current?.focus();
    }, [pageState.error, editing, deleting]);

    const finishEdit = id => { focusRow.current = id; setEditing(null); setActionError(null); };
    const finishDelete = id => { focusRow.current = id; setDeleting(null); setActionError(null); };
    async function perform(kind, task) {
        if (actionRef.current || locked) return;
        actionRef.current = kind;
        setAction(kind); setActionError(null);
        try { await task(); }
        catch (error) { if (alive.current) setActionError(error.message); }
        finally {
            actionRef.current = null;
            if (alive.current) setAction(null);
        }
    }
    function save(event) {
        event.preventDefault();
        const value = title.trim();
        if (!value || value.length > 80 || !value.isWellFormed()) { setActionError('invalidSessionTitle'); return; }
        void perform('rename', async () => {
            const item = await api('/sessions/rename', { path, sessionId: editing, title: value });
            if (!alive.current) return;
            setItems(previous => previous.map(entry => entry.id === item.id ? item : entry));
            onRename(item);
            finishEdit(item.id);
        });
    }
    function remove() {
        const removed = deleting;
        const index = items.findIndex(item => item.id === removed.id);
        const neighbor = items[index + 1]?.id || items[index - 1]?.id || null;
        void perform('delete', async () => {
            await onDelete(removed);
            if (!alive.current) return;
            setItems(previous => previous.filter(item => item.id !== removed.id));
            finishDelete(neighbor);
        });
    }
    useLayoutEffect(() => {
        const panel = back.current.closest('.mda-panel');
        const escape = event => {
            if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229 || deleting) return;
            event.preventDefault(); event.stopPropagation();
            if (actionRef.current) return;
            if (editing) finishEdit(editing);
            else onBack();
        };
        panel.addEventListener('keydown', escape, true);
        return () => panel.removeEventListener('keydown', escape, true);
    }, [editing, deleting, onBack]);

    const blocked = Boolean(action) || locked;
    const label = item => item.title || t.untitled;
    function fetchMore(cursor) {
        lastPageAction.current = new Set(items.map(item => item.id));
        void load(cursor);
    }
    return <section className="mda-history-page" aria-labelledby="mda-history-heading">
        <div className="mda-history-toolbar">
            <button type="button" className="mda-secondary" ref={back} data-history-back disabled={!!action} onClick={onBack}>
                <Icon name="left" size={16}/>{t.backToChat}
            </button>
            <h3 id="mda-history-heading">{t.sessions}</h3>
        </div>
        <div className="mda-history-scroll">
            {!items.length && !next && !pageState.loading && !pageState.error && <div className="mda-history-empty">
                <Icon name="history" size={26}/><h4>{t.historyEmpty}</h4><p>{t.historyEmptyHelp}</p>
            </div>}
            {!!items.length && <ul className="mda-history-list" ref={list}>{items.map(item => <li key={item.id}
                data-session-id={item.id} data-current={item.id === currentId ? '' : undefined}>
                {editing === item.id ? <form className="mda-history-edit" onSubmit={save}>
                    <label htmlFor="mda-history-title">{t.sessionTitle}</label>
                    <input ref={input} id="mda-history-title" value={title} maxLength={80} disabled={blocked}
                        aria-invalid={actionError === 'invalidSessionTitle' || undefined} onChange={event => { setTitle(event.target.value); setActionError(null); }}/>
                    {actionError && <p className="mda-error" role="alert">{t.errors[actionError] || t.errors.unavailable}</p>}
                    <div><button type="button" className="mda-secondary" disabled={blocked} onClick={() => finishEdit(item.id)}>{t.keepChat}</button>
                        <button type="submit" className="mda-primary" disabled={blocked}>{action ? t.savingTitle : t.saveTitle}</button></div>
                </form> : <>
                    <button type="button" className="mda-history-item" aria-current={item.id === currentId ? 'true' : undefined}
                        disabled={blocked || Boolean(editing)} onClick={() => onSelect(item)}>
                        <span className="mda-history-item-title" title={label(item)}>{label(item)}</span>
                        <span className="mda-history-meta"><time dateTime={new Date(item.updated).toISOString()}>{dates.current.format(item.updated)}</time>
                            {item.id === currentId && <span className="mda-history-current">{t.currentChat}</span>}</span>
                    </button>
                    <button type="button" className="mda-icon mda-history-action" aria-label={`${t.renameChat}: ${label(item)}`} title={t.renameChat}
                        disabled={blocked || Boolean(editing)} onClick={() => { setActionError(null); setTitle(item.title); setEditing(item.id); }}><Icon name="rename" size={16}/></button>
                    <button type="button" className="mda-icon mda-history-action mda-history-delete" aria-label={`${t.deleteChat}: ${label(item)}`} title={t.deleteChat}
                        disabled={blocked || Boolean(editing)} onClick={() => { setActionError(null); setDeleting(item); }}><Icon name="delete" size={16}/></button>
                </>}
            </li>)}</ul>}
            {pageState.loading && <p className="mda-history-status" role="status">{t.loading}</p>}
            {pageState.error && <div className="mda-history-status">
                <p className="mda-error" role="alert">{t.errors[pageState.error.code] || t.errors.unavailable}</p>
                <button type="button" className="mda-secondary" ref={retryButton} onClick={() => fetchMore(pageState.error.cursor)}>{t.retryHistory}</button>
            </div>}
            {next && !pageState.loading && !pageState.error && <div className="mda-history-status">
                <button type="button" className="mda-secondary" disabled={!!editing || !!action} onClick={() => fetchMore(next)}>{t.moreHistory}</button>
            </div>}
        </div>
        {deleting && <DeleteConfirmation title={label(deleting)} current={deleting.id === currentId} t={t} busy={action === 'delete'} error={actionError}
            onCancel={() => finishDelete(deleting.id)} onDelete={remove}/>}
    </section>;
}
