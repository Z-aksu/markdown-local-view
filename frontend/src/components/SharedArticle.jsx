import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { fileName } from '../reader/session.mjs';
import { createEntry, goToAnchor, ImagePreview } from './MarkdownPane.jsx';
import { useResourcePathHint } from './ResourcePathHint.jsx';
import { useSharedResource } from '../reader/shared-resource.js';
import { rememberSharedScroll } from '../reader/share-scroll.mjs';
import { DOCUMENT_HASH_PREFIX, readHash, shareHref } from '../../../src/viewer-routes.mjs';

function readArticle({ html }) {
    if (typeof html !== 'string') throw new Error('Invalid document response');
    return html;
}

function documentHashFor(path, hash) {
    return hash.startsWith(DOCUMENT_HASH_PREFIX) && readHash(hash).path === path;
}

export function SharedArticle(props) {
    return <div className="container shared-reader"><SharedArticleContent {...props}/></div>;
}

export function SharedArticleContent({ path, token, folder, allowedDocuments, text }) {
    const [image, setImage] = useState(null);
    const content = useRef(null);
    const slot = useRef(null);
    const position = useRef(null);

    useEffect(() => {
        if (path?.trim()) document.title = `${fileName(path)} · ${text.pageTitle}`;
    }, [path, text.pageTitle]);
    const params = new URLSearchParams({ path });
    if (token) params.set('token', token);
    if (folder) params.set('folder', folder);
    const endpoint = folder ? '/api/shared/folder/content' : token ? '/api/shared/content' : '/api/content';
    const { result, retry } = useSharedResource(path?.trim() ? `${endpoint}?${params}` : null, Boolean(token), readArticle);

    const html = result?.data;
    const pathHint = useResourcePathHint(path, html);
    useLayoutEffect(() => {
        if (html === undefined) return;
        // Markdown links stay in the standalone reader, without opening a library session.
        const entry = createEntry(html, text, { rewriteLink: link => {
            const target = readHash(link.getAttribute('href'));
            if (folder) {
                if (!allowedDocuments.has(target.path)) link.replaceWith(...link.childNodes);
            } else if (target.path === path) link.setAttribute('href', `#${encodeURIComponent(target.anchor ?? '')}`);
            else if (token) link.replaceWith(...link.childNodes);
            else link.setAttribute('href', shareHref(target));
        } });
        const { node } = entry;
        slot.current.append(node);
        const scroll = content.current;
        const acceptsHash = folder ? hash => documentHashFor(path, hash) : undefined;
        const release = rememberSharedScroll(path, scroll, entry, position, goToAnchor,
            acceptsHash, folder ? hash => readHash(hash).anchor : undefined);
        const followAnchor = () => {
            const hash = window.location.hash;
            if (documentHashFor(path, hash)) goToAnchor(node, scroll, readHash(hash).anchor);
        };
        const repeatAnchor = event => {
            if (event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey &&
                event.target.closest('a')?.getAttribute('href') === window.location.hash) followAnchor();
        };
        if (folder) {
            window.addEventListener('hashchange', followAnchor);
            node.addEventListener('click', repeatAnchor);
        }
        return () => {
            release();
            node.remove();
            if (folder) {
                window.removeEventListener('hashchange', followAnchor);
                node.removeEventListener('click', repeatAnchor);
            }
        };
    }, [html, path, token, folder, allowedDocuments, text]);

    const previewableImage = target => target instanceof HTMLImageElement && !target.closest('a');
    const closeImage = () => {
        setImage(null);
        requestAnimationFrame(() => image?.focus({ preventScroll: true }));
    };
    return <>
        <main className="content" ref={content}>
            <article id="markdown-content" className="markdown-body" onClick={event => {
                if (previewableImage(event.target)) setImage(event.target);
            }} onKeyDown={event => {
                if (previewableImage(event.target) && (event.key === 'Enter' || event.key === ' ')) {
                    event.preventDefault();
                    setImage(event.target);
                }
            }}>
                {!path?.trim() || result?.unavailable ? <p className="loading-state error-state" role="alert">{text.sharedDocumentUnavailable}</p>
                    : result?.error ? <div className="loading-state error-state"><p role="alert">{text.loadContentError}</p><button className="retry-button" type="button" onClick={retry}>{text.retry}</button></div>
                    : html === undefined ? <div className="loading-state" role="status"><span className="loading-spinner" aria-hidden="true"/>{text.loading}</div>
                    : <div ref={slot} className="markdown-slot" {...pathHint.handlers}/>}
            </article>
        </main>
        {pathHint.tooltip}
        <ImagePreview image={image} close={closeImage} text={text}/>
    </>;
}
