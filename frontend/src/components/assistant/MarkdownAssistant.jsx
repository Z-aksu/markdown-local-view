import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../Icon.jsx';
import { api } from './api.js';
import { assistantText } from './labels.js';
import { Conversation } from './Conversation.jsx';
import './assistant.css';

const clamp = ({ x, y }, size) => ({ x: Math.max(6, Math.min(x, window.innerWidth - size - 6)),
    y: Math.max(6, Math.min(y, window.innerHeight - size - 6)) });

export function Robot({ size = 26 }) {
    return <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
        <path d="M16 8V5m-11 9H3v7h2m22-7h2v7h-2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/>
        <circle cx="16" cy="4" r="2" fill="currentColor"/>
        <rect x="5" y="9" width="22" height="17" rx="6" stroke="currentColor" strokeWidth="1.7"/>
        <rect x="9" y="13" width="14" height="8" rx="4" fill="currentColor" opacity=".2"/>
        <path d="M12.5 16v2m7-2v2" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"/>
    </svg>;
}

export default function MarkdownAssistant({ path, launcher, open, onOpen, onClose, docked, focusReading, maximized, onToggleMaximized }) {
    const [enabled, setEnabled] = useState(false);
    const [position, setPosition] = useState(null);
    const panel = useRef(null);
    const closer = useRef(null);
    const drag = useRef(null);
    const suppressed = useRef(false);
    const drafts = useRef(new Map());
    const trashedDrafts = useRef(new Map());
    const t = assistantText();
    useEffect(() => {
        const controller = new AbortController();
        api('/status', undefined, controller.signal).then(result => setEnabled(result.enabled)).catch(() => {});
        const resize = () => setPosition(pos => pos && clamp(pos, launcher.current?.offsetWidth || 54));
        const documentMutation = ({ detail: { action, result } }) => {
            const release = draft => draft.images.forEach(image => URL.revokeObjectURL(image.url));
            const relocated = action === 'rename' || action === 'move';
            if (relocated || action === 'delete') {
                const previous = result.previousPath || result.path;
                const entries = [...drafts.current].filter(([name]) => name === previous ||
                    (result.type === 'directory' && name.startsWith(previous + '/')));
                for (const [name] of entries) drafts.current.delete(name);
                if (action === 'delete' && entries.length) trashedDrafts.current.set(result.id, entries);
                if (relocated) for (const [name, draft] of entries) {
                    drafts.current.set(result.path + name.slice(previous.length), draft);
                }
            } else if (action === 'restore' || action === 'destroy') {
                for (const [name, draft] of trashedDrafts.current.get(result.id) || []) {
                    if (action === 'destroy') release(draft);
                    else drafts.current.set(name, draft);
                }
                trashedDrafts.current.delete(result.id);
            }
        };
        window.addEventListener('resize', resize);
        window.addEventListener('md-view:document-mutation', documentMutation);
        return () => {
            controller.abort();
            window.removeEventListener('resize', resize);
            window.removeEventListener('md-view:document-mutation', documentMutation);
            const draftsToRelease = [...drafts.current.values(), ...[...trashedDrafts.current.values()].flatMap(entries => entries.map(([, draft]) => draft))];
            for (const draft of draftsToRelease) draft.images.forEach(image => URL.revokeObjectURL(image.url));
        };
    }, [launcher]);
    const dismiss = () => {
        panel.current?.close();
        onClose();
    };
    const escapePanel = () => {
        const historyBack = panel.current?.querySelector('[data-history-back]');
        if (historyBack) { historyBack.click(); return; }
        if (maximized) onToggleMaximized();
        else dismiss();
    };
    useLayoutEffect(() => {
        if (!enabled || !open) return;
        const element = panel.current;
        const focused = element.contains(document.activeElement) ? document.activeElement : closer.current;
        // Change modality without remounting the conversation or losing its in-progress state.
        if (element.open) element.close();
        if (maximized) element.showModal();
        else element.show();
        focused?.focus({ preventScroll: true });
    }, [enabled, open, maximized]);
    if (!enabled) return null;
    if (path && !drafts.current.has(path)) drafts.current.set(path, { message: '', images: [], session: undefined });
    return <>
        <button type="button" className="mda-launcher" ref={launcher} aria-label={open ? t.close : t.launcher}
            aria-expanded={open} aria-controls={open ? 'mda-panel' : undefined}
            style={position ? { left: position.x, top: position.y, right: 'auto', bottom: 'auto', visibility: open ? 'hidden' : undefined } : { visibility: open ? 'hidden' : undefined }}
            onPointerDown={event => {
                if (event.button !== 0 || !event.isPrimary) return;
                const rect = event.currentTarget.getBoundingClientRect();
                drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, left: rect.left, top: rect.top, moved: false };
                suppressed.current = false;
                event.currentTarget.setPointerCapture(event.pointerId);
            }} onPointerMove={event => {
                const value = drag.current;
                if (!value || value.id !== event.pointerId) return;
                const dx = event.clientX - value.x, dy = event.clientY - value.y;
                if (value.moved || Math.hypot(dx, dy) > 5) {
                    value.moved = true;
                    setPosition(clamp({ x: value.left + dx, y: value.top + dy }, event.currentTarget.offsetWidth));
                }
            }} onPointerUp={event => {
                if (drag.current?.id !== event.pointerId) return;
                suppressed.current = drag.current.moved;
                drag.current = null;
            }} onLostPointerCapture={() => { drag.current = null; }}
            onClick={event => {
                if (event.detail && suppressed.current) { suppressed.current = false; return; }
                onOpen();
            }}><Robot/></button>
        {open && <dialog className="mda-panel" id="mda-panel" ref={panel} aria-label={t.title}
            data-docked={docked ? '' : undefined} data-focus-reading={focusReading ? '' : undefined} data-maximized={maximized ? '' : undefined}
            onCancel={event => { event.preventDefault(); escapePanel(); }} onKeyDown={event => {
                if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing) {
                    event.preventDefault(); event.stopPropagation(); escapePanel();
                }
            }}>
            <header className="mda-header">
                <span className="mda-emblem"><Robot size={18}/></span>
                <div className="mda-header-labels">
                    <h2>{t.title}</h2>
                    {path && <p title={path}>{path}</p>}
                </div>
                <div className="mda-header-actions">
                    <button type="button" className="mda-icon" aria-label={maximized ? t.restore : t.maximize}
                        title={maximized ? t.restore : t.maximize} onClick={onToggleMaximized}>
                        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
                            strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            {maximized ? <><rect x="4" y="8" width="12" height="12" rx="2"/><path d="M8 4h10a2 2 0 0 1 2 2v10"/></>
                                : <rect x="4" y="4" width="16" height="16" rx="2"/>}
                        </svg>
                    </button>
                    <button type="button" ref={closer} className="mda-icon" aria-label={t.close} onClick={dismiss}>
                        <Icon name="close" size={17}/>
                    </button>
                </div>
            </header>
            {path ? <Conversation key={path} path={path} t={t} draft={drafts.current.get(path)}/>
                : <p className="mda-empty">{t.noDoc}</p>}
        </dialog>}
    </>;
}
