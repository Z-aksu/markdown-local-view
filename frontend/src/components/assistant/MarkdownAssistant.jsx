import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../Icon.jsx';
import { api } from './api.js';
import { assistantText } from './labels.js';
import { Conversation } from './Conversation.jsx';
import { usePetPosition } from './usePetPosition.js';
import doraemon from './doraemon.svg';
import './assistant.css';

function AssistantPet() {
    const canvas = useRef(null);
    const artwork = useRef(null);
    useEffect(() => {
        const controller = new AbortController();
        const host = canvas.current;
        const picture = artwork.current;
        Promise.all([import('./assistant-pet.js'), picture.decode()]).then(([{ mountPet }]) => {
            if (!controller.signal.aborted) return mountPet(host, picture, controller.signal);
        }).catch(() => {}); // Keep the same character visible if Canvas cannot initialize.
        return () => controller.abort();
    }, []);
    return <span className="mda-pet" ref={canvas} aria-hidden="true"><img ref={artwork} src={doraemon} alt=""/></span>;
}

export default function MarkdownAssistant({ path, documentPath, documentStatus, launcher, open, onOpen, onClose, blocked, maximized, onToggleMaximized }) {
    const [enabled, setEnabled] = useState(false);
    const panel = useRef(null);
    const closer = useRef(null);
    const drafts = useRef(new Map());
    const trashedDrafts = useRef(new Map());
    const t = assistantText();
    const pet = usePetPosition();
    useEffect(() => {
        const controller = new AbortController();
        api('/status', undefined, controller.signal).then(result => setEnabled(result.enabled)).catch(() => {});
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
        window.addEventListener('md-view:document-mutation', documentMutation);
        return () => {
            controller.abort();
            window.removeEventListener('md-view:document-mutation', documentMutation);
            const draftsToRelease = [...drafts.current.values(), ...[...trashedDrafts.current.values()].flatMap(entries => entries.map(([, draft]) => draft))];
            for (const draft of draftsToRelease) draft.images.forEach(image => URL.revokeObjectURL(image.url));
        };
    }, []);
    const dismiss = () => {
        panel.current?.close();
        onClose();
    };
    const escapePanel = () => {
        if (maximized) onToggleMaximized();
        else dismiss();
    };
    useLayoutEffect(() => {
        if (enabled && open) {
            panel.current.show();
            closer.current?.focus({ preventScroll: true });
        }
    }, [enabled, open]);
    useEffect(() => {
        if (!enabled || !open || blocked) return;
        const outside = event => {
            if (launcher.current?.contains(event.target) || panel.current?.contains(event.target)) return;
            onClose(false);
        };
        document.addEventListener('pointerdown', outside);
        return () => document.removeEventListener('pointerdown', outside);
    }, [enabled, open, blocked, launcher, onClose]);
    if (!enabled) return null;
    if (path && !drafts.current.has(path)) drafts.current.set(path, { message: '', images: [] });
    const label = open ? t.hide : t.launcher;
    return <div className="mda-overlay" data-bubble={open && !maximized && !blocked ? pet.side : undefined} style={pet.style}>
        <button type="button" className="mda-launcher" ref={launcher} aria-label={label} title={label}
            aria-expanded={open} aria-controls={open ? 'mda-panel' : undefined} hidden={blocked || maximized}
            {...pet.controls} onClick={event => {
                if (!pet.wasDrag(event)) (open ? dismiss : onOpen)();
            }}>
            <AssistantPet/>
        </button>
        {open && <dialog className="mda-panel" id="mda-panel" ref={panel} aria-label={t.title} inert={blocked}
            data-single={maximized ? '' : undefined}
            onCancel={event => { event.preventDefault(); escapePanel(); }} onKeyDown={event => {
                if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing) {
                    event.preventDefault(); event.stopPropagation(); escapePanel();
                }
            }}>
            <header className="mda-header" {...(!maximized ? { ...pet.controls, onPointerDown: event => {
                if (!event.target.closest('button')) pet.controls.onPointerDown(event);
            } } : {})}>
                <div className="mda-header-labels">
                    <h2>{t.companion}</h2>
                    {documentPath && <p title={documentPath}>{documentPath.split('/').at(-1)}</p>}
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
                : <p className="mda-empty" role="status">{!documentPath ? t.noDoc : documentStatus === 'error' ? t.errors.notFound : t.loading}</p>}
        </dialog>}
    </div>;
}
