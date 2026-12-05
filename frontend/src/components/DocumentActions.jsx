import { useEffect, useState } from 'react';
import { requestDocumentPath } from '../reader/workspace.js';
import { Icon } from './Icon.jsx';

function OpenInCodex({ path, text, close }) {
    const [link, setLink] = useState(null);
    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        // Resolve the paths before the click so the browser can launch Codex with user activation.
        requestDocumentPath(path, text.openInCodexFailed, signal).then(({ absolutePath, workspaceRoot }) => {
            if (signal.aborted) return;
            if (typeof workspaceRoot !== 'string' || !workspaceRoot) throw new Error(text.openInCodexFailed);
            const params = new URLSearchParams({ path: workspaceRoot, prompt: absolutePath });
            setLink(`codex://threads/new?${params}`);
        }).catch(() => {
            if (!signal.aborted) setLink('');
        });
        return () => controller.abort();
    }, [path, text.openInCodexFailed]);

    return <button className="library-menu-item" type="button" role="menuitem" tabIndex={-1}
        aria-disabled={!link || undefined} title={link === '' ? text.openInCodexFailed : undefined}
        onClick={() => {
            if (!link) return;
            window.location.assign(link);
            close();
        }}>
        <Icon name="external-link" className="library-icon"/><span>{text.openInCodex}</span>
    </button>;
}

export function DocumentActions({ path, text, copyPath, share, close }) {
    return <>
        {copyPath && text.openInCodex && <OpenInCodex key={path} path={path} text={text} close={close}/>}
        {copyPath && <button className="library-menu-item" type="button" role="menuitem" tabIndex={-1}
            onClick={() => { close(); void copyPath(path); }}>
            <Icon name="copy" className="library-icon"/><span>{text.copyAbsolutePath}</span>
        </button>}
        <button className="library-menu-item" type="button" role="menuitem" tabIndex={-1} data-icon="share"
            title={text.shareDocumentAction ? text.shareDocument : undefined} onClick={() => { close(); share(path); }}>
            <Icon name="share" className="library-icon"/><span>{text.shareDocumentAction ?? text.share}</span>
        </button>
    </>;
}
