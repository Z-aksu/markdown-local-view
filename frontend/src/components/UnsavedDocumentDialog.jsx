import { useLayoutEffect, useRef } from 'react';
import { Icon } from './Icon.jsx';

export function UnsavedDocumentDialog({ path, text, saving, decide }) {
    const dialog = useRef(null);
    const stay = useRef(null);
    useLayoutEffect(() => {
        const element = dialog.current;
        element.showModal();
        stay.current.focus({ preventScroll: true });
        return () => element.close();
    }, []);

    return <dialog ref={dialog} className="library-dialog unsaved-document-dialog" aria-labelledby="unsaved-document-title"
        aria-describedby="unsaved-document-path unsaved-document-description" aria-busy={saving}
        onCancel={event => { event.preventDefault(); void decide('stay'); }}>
        <header className="library-dialog-header">
            <span className="library-dialog-emblem" aria-hidden="true"><Icon name="rename"/></span>
            <h2 id="unsaved-document-title">{text.unsavedDocument}</h2>
        </header>
        <div className="library-dialog-body">
            <div className="library-dialog-context"><p className="library-dialog-location" id="unsaved-document-path">{path}</p></div>
            <p className="trash-description" id="unsaved-document-description">{text.unsavedDocumentDescription}</p>
        </div>
        <footer className="library-dialog-footer">
            <button ref={stay} type="button" className="library-button" aria-disabled={saving} onClick={() => void decide('stay')}>{text.continueEditing}</button>
            <button type="button" className="library-button" disabled={saving} onClick={() => void decide('discard')}>{text.discardAndLeave}</button>
            <button type="button" className="library-button library-button-primary" disabled={saving} onClick={() => void decide('save')}>
                {saving ? text.savingDocument : text.saveAndLeave}
            </button>
        </footer>
    </dialog>;
}
