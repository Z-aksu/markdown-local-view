import { useLayoutEffect, useRef } from 'react';

export function ClearChatDialog({ t, busy, error, onCancel, onClear }) {
    const dialog = useRef(null);
    useLayoutEffect(() => {
        const element = dialog.current;
        element.showModal();
        return () => element.close();
    }, []);
    return <dialog className="mda-delete-confirm" ref={dialog} role="alertdialog" aria-modal="true"
        aria-labelledby="mda-delete-title" aria-describedby="mda-delete-help"
        onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}
        onCancel={event => { event.preventDefault(); event.stopPropagation(); if (!busy) onCancel(); }}>
        <h3 id="mda-delete-title">{t.clearTitle}</h3>
        <p id="mda-delete-help">{t.clearHelp}</p>
        {error && <p className="mda-error" role="alert">{t.errors[error] || t.errors.unavailable}</p>}
        <div className="mda-delete-actions">
            <button type="button" className="mda-secondary" autoFocus disabled={busy} onClick={onCancel}>{t.keepChat}</button>
            <button type="button" className="mda-primary mda-danger" disabled={busy} onClick={onClear}>
                {busy ? t.clearingChat : t.confirmClearChat}
            </button>
        </div>
    </dialog>;
}
