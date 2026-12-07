import { useEffect, useLayoutEffect, useRef } from 'react';
import { Icon } from '../Icon.jsx';
import { assistantText } from './labels.js';
import { Conversation } from './Conversation.jsx';
import { useAssistantPanel } from './useAssistantPanel.js';
import './assistant.css';

const resizeHandles = ['top', 'right', 'bottom', 'left', 'top-left', 'top-right', 'bottom-right', 'bottom-left'];

export default function MarkdownAssistant({ path, documentPath, documentStatus, launcher, launcherBottom, open, onClose, onApplied, blocked, maximized, onToggleMaximized }) {
    const panel = useRef(null);
    const closer = useRef(null);
    const drafts = useRef(new Map());
    const trashedDrafts = useRef(new Map());
    const t = assistantText();
    const layout = useAssistantPanel(launcherBottom);
    useEffect(() => {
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
        if (open) {
            panel.current.show();
            closer.current?.focus({ preventScroll: true });
        }
    }, [open]);
    useEffect(() => {
        if (!open || blocked) return;
        const outside = event => {
            if (launcher.current?.contains(event.target) || panel.current?.contains(event.target)) return;
            onClose(false);
        };
        document.addEventListener('pointerdown', outside);
        return () => document.removeEventListener('pointerdown', outside);
    }, [open, blocked, launcher, onClose]);
    if (path && !drafts.current.has(path)) drafts.current.set(path, { message: '', images: [] });
    if (!open) return null;
    return <div className="mda-overlay" style={layout.style}>
        <dialog className="mda-panel" id="mda-panel" ref={panel} aria-label={t.title} inert={blocked}
            data-single={maximized ? '' : undefined}
            onCancel={event => { event.preventDefault(); escapePanel(); }} onKeyDown={event => {
                if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing) {
                    event.preventDefault(); event.stopPropagation(); escapePanel();
                }
            }}>
            <header className="mda-header" {...(!maximized ? layout.movePanel : {})}>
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
            {path ? <Conversation key={path} path={path} t={t} draft={drafts.current.get(path)} onApplied={onApplied}/>
                : <p className="mda-empty" role="status">{!documentPath ? t.noDoc : documentStatus === 'error' ? t.errors.notFound : t.loading}</p>}
            {!maximized && resizeHandles.map(handle => {
                const edges = handle.split('-');
                const accessibility = edges.length === 1
                    ? { role: 'separator', tabIndex: 0, 'aria-label': t.resize[handle], 'aria-controls': 'mda-panel' }
                    : { 'aria-hidden': true };
                return <div key={handle} className="mda-resize" data-edge={handle} {...accessibility} {...layout.resizeHandle(edges)}/>;
            })}
        </dialog>
    </div>;
}
