import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, attachmentUrl, limits, query, readImage } from './api.js';
import { AssistantReply } from './AssistantReply.jsx';
import { TurnProgress } from './TurnProgress.jsx';
import { ConversationHistory } from './ConversationHistory.jsx';
import { Icon } from '../Icon.jsx';

const emptyConversation = { sessionId: null, title: '', turns: [], before: null };

function Images({ items, path, session }) {
    return <div className="mda-images">{items.map(item => {
        const url = attachmentUrl(path, session, item.id);
        return <a key={item.id} href={url} target="_blank" rel="noreferrer" title={item.name}>
            <img src={url} alt={item.name} loading="lazy"/>
        </a>;
    })}</div>;
}

function Proposal({ path, sessionId, turn, t, onApplied }) {
    const [preview, setPreview] = useState(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(null);
    const params = query(path, sessionId, { turn: turn.id });
    async function review() {
        if (preview) { setPreview(null); return; }
        setBusy(true); setError(null);
        try { setPreview(await api(`/proposal?${params}`)); }
        catch (error) { setError(error.message); }
        finally { setBusy(false); }
    }
    async function apply() {
        setBusy(true); setError(null);
        try { await api('/apply', { path, sessionId, turnId: turn.id }); onApplied(turn.id); }
        catch (error) { setError(error.message); }
        finally { setBusy(false); }
    }
    if (turn.applied || preview?.applied) return <span className="mda-applied">✓ {t.applied}</span>;
    return <div className="mda-proposal">
        <button type="button" className="mda-secondary" onClick={review} disabled={busy} aria-expanded={!!preview}>{preview ? t.dismiss : t.review}</button>
        {error && <p className="mda-error" role="alert">{t.errors[error] || t.errors.unavailable}</p>}
        {preview && !preview.stale && <section aria-label={t.changes}>
            <h4>{t.changes}</h4>
            {preview.parts ? <pre className="mda-diff" tabIndex={0}>{preview.parts.map((part, i) =>
                <span className={`mda-diff-${part.kind}`} key={i}>{part.text}</span>)}</pre> :
                <div className="mda-fallback"><details><summary>{t.previous}</summary><pre className="mda-diff">{preview.before}</pre></details>
                    <details open><summary>{t.next}</summary><pre className="mda-diff">{preview.after}</pre></details></div>}
            {!!preview.images.length && <><p>{t.addedImages}</p><Images items={preview.images} path={path} session={sessionId}/></>}
            <button type="button" className="mda-primary" onClick={apply} disabled={busy || error === 'conflict'}>{t.confirm}</button>
        </section>}
        {preview?.stale && <p className="mda-error" role="alert">{t.errors.conflict}</p>}
    </div>;
}

export function Conversation({ path, t, draft }) {
    const [sessionId, setSessionId] = useState(draft.session ?? null);
    const [title, setTitle] = useState('');
    const [historyOpen, setHistoryOpen] = useState(false);
    const [turns, setTurns] = useState([]);
    const [before, setBefore] = useState(null);
    const [message, setMessage] = useState(draft.message);
    const [images, setImages] = useState(draft.images);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(!!draft.pending);
    const [error, setError] = useState(null);
    const sequence = useRef(0);
    const lastLoaded = useRef(null);
    const requests = useRef(null);
    const form = useRef(null);
    const files = useRef(null);
    const timeline = useRef(null);
    const follow = useRef(true);
    const historyEntry = useRef(null);
    const returnScroll = useRef(null);
    const restoreFocus = useRef(false);
    useLayoutEffect(() => {
        if (historyOpen || !restoreFocus.current) return;
        if (returnScroll.current !== null && timeline.current) timeline.current.scrollTop = returnScroll.current;
        restoreFocus.current = false;
        returnScroll.current = null;
        historyEntry.current?.focus({ preventScroll: true });
    }, [historyOpen]);

    const load = useCallback(async (session, { older, poll, signal, recover } = {}) => {
        const ticket = ++sequence.current;
        if (!poll && !older) setLoading(true);
        try {
            const data = session === null ? emptyConversation : await api(`/history?${query(path, session, older ? { before: older } : {})}`, undefined, signal).catch(error => {
                if (recover && session && error.message === 'notFound' && !signal?.aborted) {
                    return emptyConversation;
                }
                throw error;
            });
            if (ticket !== sequence.current || signal?.aborted) return;
            const same = lastLoaded.current === data.sessionId;
            draft.session = data.sessionId;
            lastLoaded.current = data.sessionId;
            setSessionId(data.sessionId); setTitle(data.title);
            if (older || !poll || !same) setBefore(data.before);
            setTurns(previous => {
                if (!same || (!older && !poll)) return data.turns;
                if (older) return [...data.turns.filter(turn => !previous.some(item => item.id === turn.id)), ...previous];
                const ids = new Set(data.turns.map(turn => turn.id));
                return [...previous.filter(turn => !ids.has(turn.id)), ...data.turns];
            });
        } catch (error) {
            if (ticket === sequence.current && !signal?.aborted) setError(error.message);
        } finally { if (ticket === sequence.current && !signal?.aborted) setLoading(false); }
    }, [path, draft]);

    useEffect(() => {
        const controller = new AbortController();
        requests.current = controller;
        async function initialize() {
            if (draft.pending) {
                // A submission can outlive this panel when closing it or switching documents.
                try { await draft.pending; }
                catch (error) { if (!controller.signal.aborted) setError(error.message); }
                if (controller.signal.aborted) return;
                setMessage(draft.message); setImages(draft.images); setBusy(false);
            }
            await load(draft.session, { signal: controller.signal, recover: true });
        }
        void initialize();
        return () => { controller.abort(); sequence.current++; };
    }, [load, draft]);
    const running = turns.find(turn => turn.status === 'running');
    const runningId = running?.id;
    useEffect(() => {
        if (!runningId || !sessionId || busy || loading) return;
        const controller = new AbortController();
        const { signal } = controller;
        let timer;
        let retryDelay = 850;
        const schedule = () => {
            timer = setTimeout(async () => {
                try {
                    // Poll only the in-progress turn; old replies, attachments and session titles are already loaded.
                    const { turn } = await api(`/history?${query(path, sessionId, { turn: runningId })}`, undefined, signal);
                    if (signal.aborted) return;
                    setTurns(previous => previous.map(item => item.id === turn.id ? turn : item));
                    if (turn.status !== 'running') return;
                    retryDelay = 850;
                } catch (error) {
                    if (signal.aborted) return;
                    if (error.message === 'notFound') {
                        await load(sessionId, { signal: requests.current?.signal, recover: true });
                        return;
                    }
                    retryDelay = Math.min(5000, retryDelay * 2);
                }
                if (!signal.aborted) schedule();
            }, retryDelay);
        };
        schedule();
        return () => { controller.abort(); clearTimeout(timer); };
    }, [runningId, sessionId, load, busy, loading, path]);
    const latestId = turns.at(-1)?.id;
    const latestStatus = turns.at(-1)?.status;
    useEffect(() => {
        const list = timeline.current;
        if (list && !list.hidden && follow.current && !list.lastElementChild?.querySelector('.mda-activity[open]')) list.scrollTop = list.scrollHeight;
    }, [latestId, latestStatus, loading, message, images.length]);

    function openHistory() {
        returnScroll.current = timeline.current?.scrollTop ?? null;
        setHistoryOpen(true);
    }
    function leaveHistory() {
        restoreFocus.current = true;
        setHistoryOpen(false);
    }
    function select(session, nextTitle = '') {
        if (historyOpen) {
            if (session !== sessionId) returnScroll.current = null;
            leaveHistory();
            if (session === sessionId) return;
        }
        draft.session = session;
        setError(null); setSessionId(session); setTitle(nextTitle); setTurns([]); setBefore(null);
        follow.current = true;
        void load(session, { signal: requests.current?.signal });
    }
    function track(action) {
        const pending = Promise.resolve().then(action).finally(() => {
            if (draft.pending === pending) draft.pending = null;
        });
        draft.pending = pending;
        return pending;
    }
    async function newSession() {
        if (draft.pending) return;
        setBusy(true); setError(null);
        try {
            const id = await track(async () => {
                const result = await api('/sessions', { path });
                draft.session = result.id;
                return result.id;
            });
            if (!requests.current?.signal.aborted) select(id);
        } catch (error) { if (!requests.current?.signal.aborted) setError(error.message); }
        finally { if (!requests.current?.signal.aborted) setBusy(false); }
    }

    async function deleteHistorySession(item) {
        const active = item.id === sessionId;
        await track(async () => {
            await api('/sessions/delete', { path, sessionId: item.id });
            if (!active) return;
            draft.session = null; // A deliberately blank conversation is different from an initial visit.
            draft.message = '';
            for (const image of draft.images) URL.revokeObjectURL(image.url);
            draft.images = [];
        });
        if (active && !requests.current.signal.aborted) {
            setMessage(''); setImages([]);
            select(null);
        }
    }

    function addImages(incoming) {
        if (busy) return;
        const selected = Array.from(incoming);
        if (!selected.length) return;
        setError(null);
        const valid = selected.filter(file => /^image\/(?:png|jpeg|webp)$/.test(file.type));
        if (valid.length !== selected.length) { setError('invalidImage'); return; }
        if (images.length + valid.length > limits.count) { setError('tooManyImages'); return; }
        if (valid.some(file => file.size > limits.image) || [...images.map(item => item.file), ...valid]
            .reduce((size, file) => size + file.size, 0) > limits.total) { setError('imagesTooLarge'); return; }
        const next = [...images, ...valid.map(file => ({ file, id: crypto.randomUUID(), url: URL.createObjectURL(file) }))];
        draft.images = next; setImages(next);
    }
    function changeMessage(value) { draft.message = value; setMessage(value); }
    async function send(event) {
        event.preventDefault();
        if (!(message.trim() || images.length) || loading || busy || running || draft.pending) return;
        setError(null); setBusy(true); follow.current = true;
        try {
            const result = await track(async () => {
                const values = await Promise.all(images.map(item => readImage(item.file)));
                const accepted = await api('/turns', { path, sessionId, prompt: message, images: values });
                draft.session = accepted.sessionId;
                draft.message = '';
                const used = new Set(images.map(image => image.id));
                draft.images = draft.images.filter(image => !used.has(image.id));
                images.forEach(image => URL.revokeObjectURL(image.url));
                return accepted;
            });
            if (requests.current?.signal.aborted) return;
            setMessage(draft.message); setImages(draft.images);
            setSessionId(result.sessionId); setTitle(result.title);
            setTurns(previous => [...previous, result.turn]);
            lastLoaded.current = result.sessionId;
            await load(result.sessionId, { poll: true, signal: requests.current?.signal });
        } catch (error) { if (!requests.current?.signal.aborted) setError(error.message); }
        finally { if (!requests.current?.signal.aborted) setBusy(false); }
    }
    async function stop() {
        setError(null);
        try { await api('/cancel', { path, sessionId, turnId: running.id }); }
        catch (error) { setError(error.message); }
    }
    return <>
        {historyOpen && <ConversationHistory path={path} t={t} currentId={sessionId} locked={busy || loading}
            onBack={leaveHistory} onSelect={item => select(item.id, item.title)} onDelete={deleteHistorySession}
            onRename={item => { if (item.id === sessionId) setTitle(item.title); }}/>}
        <div className="mda-sessionbar" hidden={historyOpen}>
            <button type="button" ref={historyEntry} className="mda-secondary mda-history-entry" onClick={openHistory}>
                <Icon name="history" size={17}/>{t.sessions}<Icon name="right" size={13}/>
            </button>
            <span className="mda-session-title" title={title || t.untitled}>{title || t.untitled}</span>
            <button type="button" className="mda-secondary" disabled={busy || loading} onClick={newSession}>＋ {t.newChat}</button>
        </div>
        <div className="mda-timeline" hidden={historyOpen} ref={timeline} onScroll={event => {
            const node = event.currentTarget;
            if (historyOpen) return;
            follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 36;
        }}>
            {before && <button type="button" className="mda-secondary mda-older" onClick={() => {
                follow.current = false; void load(sessionId, { older: before, signal: requests.current?.signal });
            }}>{t.older}</button>}
            {loading && !turns.length && <p className="mda-empty" role="status">{t.loading}</p>}
            {!loading && !turns.length && <div className="mda-empty"><span aria-hidden="true">#</span><h3>{t.empty}</h3><p>{t.emptyHelp}</p></div>}
            {turns.map(turn => <article className="mda-turn" key={turn.id}>
                <div className="mda-user"><strong>{t.you}</strong><p>{turn.prompt || t.noMessage}</p>
                    {!!turn.attachments.length && <Images items={turn.attachments} path={path} session={sessionId}/>}</div>
                <div className="mda-answer"><strong>{t.model}</strong>
                    <TurnProgress turn={turn} t={t}/>
                    {turn.status !== 'running' && (turn.error
                        ? <p className="mda-error" role="alert">{t.errors[turn.error] || t.errors.modelFailed}</p>
                        : <AssistantReply text={turn.reply}/>)}
                    {turn.hasProposal && <Proposal path={path} sessionId={sessionId} turn={turn} t={t}
                        onApplied={id => setTurns(previous => previous.map(item => item.id === id ? { ...item, applied: true } : item))}/>}
                </div>
            </article>)}
        </div>
        <form className="mda-form" hidden={historyOpen} ref={form} onSubmit={send} onDragOver={event => {
            if (event.dataTransfer.types.includes('Files')) event.preventDefault();
        }} onDrop={event => {
            if (event.dataTransfer.files.length) { event.preventDefault(); addImages(event.dataTransfer.files); }
        }}>
            {error && <p className="mda-error" role="alert">{t.errors[error] || t.errors.unavailable}</p>}
            <div className="mda-composer">
                {!!images.length && <div className="mda-images mda-staged">{images.map(item => <div key={item.id}>
                    <img src={item.url} alt={item.file.name}/>
                    <button type="button" aria-label={`${t.remove}: ${item.file.name}`} disabled={busy} onClick={() => {
                        URL.revokeObjectURL(item.url);
                        const remaining = images.filter(image => image.id !== item.id);
                        draft.images = remaining; setImages(remaining);
                    }}>×</button>
                </div>)}</div>}
                <textarea rows={1} maxLength={16000} aria-label={t.composer} placeholder={t.composer} aria-description={t.composerKeys} title={t.composerKeys}
                    enterKeyHint="send" value={message} disabled={busy}
                    onChange={event => changeMessage(event.target.value)} onPaste={event => {
                        if (event.clipboardData.files.length) { event.preventDefault(); addImages(event.clipboardData.files); }
                    }} onKeyDown={event => {
                        if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
                        event.preventDefault();
                        if (!event.repeat) form.current?.requestSubmit();
                    }}/>
                <div className="mda-composer-toolbar">
                    <input type="file" hidden ref={files} multiple accept="image/png,image/jpeg,image/webp" onChange={event => {
                        addImages(event.currentTarget.files); event.currentTarget.value = '';
                    }}/>
                    <button type="button" className="mda-composer-attach" disabled={busy} onClick={() => files.current?.click()}>
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="9" cy="9" r="1.8"/><path d="m4 18 5-5 3 2 4-5 4 4"/></svg>
                        {t.attach}
                    </button>
                    {running ? <button type="button" className="mda-composer-action" aria-label={t.cancel} title={t.cancel} onClick={stop}>
                        <Icon name="stop" size={16}/>
                    </button> : <button type="submit" className="mda-composer-action" aria-label={t.send} title={t.send}
                        disabled={busy || loading || (!message.trim() && !images.length)}>
                        <Icon name="send" size={18}/>
                    </button>}
                </div>
            </div>
            <p className="mda-privacy">{t.privacy}</p>
        </form>
    </>;
}
