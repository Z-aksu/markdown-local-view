import { useCallback, useEffect, useRef, useState } from 'react';
import { api, attachmentUrl, limits, query, readImage } from './api.js';
import { AssistantReply } from './AssistantReply.jsx';
import { TurnProgress } from './TurnProgress.jsx';
import { ClearChatDialog } from './ClearChatDialog.jsx';
import { Icon } from '../Icon.jsx';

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
        try {
            await api('/apply', { path, sessionId, turnId: turn.id });
            await onApplied(turn.id);
        }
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

export function Conversation({ path, t, draft, onApplied }) {
    const [sessionId, setSessionId] = useState(null);
    const [confirmClear, setConfirmClear] = useState(false);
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
    const composer = useRef(null);

    const load = useCallback(async (session, { older, poll, signal, recover } = {}) => {
        const ticket = ++sequence.current;
        if (!poll && !older) setLoading(true);
        try {
            const data = await api(`/history?${query(path, session, older ? { before: older } : {})}`, undefined, signal).catch(error => {
                if (recover && session && error.message === 'notFound' && !signal?.aborted) {
                    return api(`/history?${query(path)}`, undefined, signal);
                }
                throw error;
            });
            if (ticket !== sequence.current || signal?.aborted) return;
            const same = lastLoaded.current === data.sessionId;
            lastLoaded.current = data.sessionId;
            setSessionId(data.sessionId);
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
    }, [path]);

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
            await load(undefined, { signal: controller.signal });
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

    function track(action) {
        const pending = Promise.resolve().then(action).finally(() => {
            if (draft.pending === pending) draft.pending = null;
        });
        draft.pending = pending;
        return pending;
    }
    async function clearChat() {
        if (!sessionId || draft.pending || running) return;
        setBusy(true); setError(null);
        try {
            await track(async () => {
                await api('/history/clear', { path, sessionId });
                draft.message = '';
                for (const image of draft.images) URL.revokeObjectURL(image.url);
                draft.images = [];
            });
            if (!requests.current?.signal.aborted) {
                setMessage(''); setImages([]); setTurns([]); setBefore(null); setConfirmClear(false);
                follow.current = true;
                requestAnimationFrame(() => composer.current?.focus());
            }
        } catch (error) { if (!requests.current?.signal.aborted) setError(error.message); }
        finally { if (!requests.current?.signal.aborted) setBusy(false); }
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
                const accepted = await api('/turns', { path, sessionId, documentChat: true, prompt: message, images: values });
                draft.message = '';
                const used = new Set(images.map(image => image.id));
                draft.images = draft.images.filter(image => !used.has(image.id));
                images.forEach(image => URL.revokeObjectURL(image.url));
                return accepted;
            });
            if (requests.current?.signal.aborted) return;
            setMessage(draft.message); setImages(draft.images);
            setSessionId(result.sessionId);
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
        <div className="mda-timeline" ref={timeline} onScroll={event => {
            const node = event.currentTarget;
            follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 36;
        }}>
            {before && <button type="button" className="mda-secondary mda-older" onClick={() => {
                follow.current = false; void load(sessionId, { older: before, signal: requests.current?.signal });
            }}>{t.older}</button>}
            {loading && !turns.length && <p className="mda-empty" role="status">{t.loading}</p>}
            {!loading && !turns.length && <div className="mda-greeting">
                <div className="mda-greeting-message"><strong>{t.greeting}</strong><p>{t.emptyHelp}</p></div>
                <div className="mda-starters">{t.starters.map(starter => <button key={starter} type="button" onClick={() => {
                    changeMessage(starter);
                    composer.current?.focus();
                }}>{starter}</button>)}</div>
            </div>}
            {turns.map(turn => <article className="mda-turn" key={turn.id}>
                <div className="mda-user"><strong>{t.you}</strong><p>{turn.prompt || t.noMessage}</p>
                    {!!turn.attachments.length && <Images items={turn.attachments} path={path} session={sessionId}/>}</div>
                <div className="mda-answer"><strong>{t.model}</strong>
                    <TurnProgress turn={turn} t={t}/>
                    {turn.status !== 'running' && (turn.error
                        ? <p className="mda-error" role="alert">{t.errors[turn.error] || t.errors.modelFailed}</p>
                        : <AssistantReply text={turn.reply}/>)}
                    {turn.hasProposal && <Proposal path={path} sessionId={sessionId} turn={turn} t={t}
                        onApplied={async id => {
                            await onApplied(path);
                            setTurns(previous => previous.map(item => item.id === id ? { ...item, applied: true } : item));
                        }}/>}
                </div>
            </article>)}
        </div>
        <form className="mda-form" ref={form} onSubmit={send} onDragOver={event => {
            if (event.dataTransfer.types.includes('Files')) event.preventDefault();
        }} onDrop={event => {
            if (event.dataTransfer.files.length) { event.preventDefault(); addImages(event.dataTransfer.files); }
        }}>
            {error && !confirmClear && <p className="mda-error" role="alert">{t.errors[error] || t.errors.unavailable}</p>}
            <div className="mda-composer">
                {!!images.length && <div className="mda-images mda-staged">{images.map(item => <div key={item.id}>
                    <img src={item.url} alt={item.file.name}/>
                    <button type="button" aria-label={`${t.remove}: ${item.file.name}`} disabled={busy} onClick={() => {
                        URL.revokeObjectURL(item.url);
                        const remaining = images.filter(image => image.id !== item.id);
                        draft.images = remaining; setImages(remaining);
                    }}>×</button>
                </div>)}</div>}
                <textarea ref={composer} rows={1} maxLength={16000} aria-label={t.composer} placeholder={t.composer} aria-description={t.composerKeys} title={t.composerKeys}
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
                    <button type="button" className="mda-icon mda-clear-chat" aria-label={t.clearChat} title={t.clearChat}
                        disabled={!turns.length || busy || loading || !!running} onClick={() => { setError(null); setConfirmClear(true); }}>
                        <Icon name="delete" size={16}/>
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
        {confirmClear && <ClearChatDialog t={t} busy={busy} error={error} onClear={clearChat}
            onCancel={() => { setConfirmClear(false); setError(null); }}/>}
    </>;
}
