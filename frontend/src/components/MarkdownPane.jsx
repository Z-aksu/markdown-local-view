import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { Icon } from './Icon.jsx';
import { useResourcePathHint } from './ResourcePathHint.jsx';
import { DOCUMENT_HASH_PREFIX, readHash } from '../../../src/viewer-routes.mjs';
import { readDocumentPosition, restoreDocumentPosition } from '../reader/document-position.js';
import { updateDocumentMarkup } from '../reader/document-markup.js';

const MAX_DOM_ENTRIES = 4;
const pathReference = 'span[data-resource-path][tabindex="0"]';
export function createEntry(html, text, options) {
    const node = document.createElement('div');
    node.className = 'markdown-document';
    const entry = { node, blocks: [] };
    updateDocumentMarkup(entry, html, text, options);
    return entry;
}

export function goToAnchor(node, scroll, anchor) {
    if (anchor === '') scroll.scrollTop = 0;
    else if (anchor !== null) node.querySelector(`#${CSS.escape(anchor)}`)?.scrollIntoView({ block: 'start' });
}

function readHeadings(node) {
    const levels = [];
    return Array.from(node.querySelectorAll(':is(h1, h2, h3, h4, h5, h6)[id]'), element => {
        const level = Number(element.tagName.slice(1));
        while (levels.length && levels.at(-1) >= level) levels.pop();
        const depth = levels.length;
        levels.push(level);
        const label = element.textContent.trim().replace(/\s+/g, ' ')
            || Array.from(element.querySelectorAll('img[alt]'), image => image.alt.trim()).filter(Boolean).join(' ');
        return { element, label, depth };
    });
}

export function MarkdownPane({ documentState, reader, content, text, showImage, onOutlineChange, editBlank, editing, previewing, draft, previewPosition, copyPath }) {
    const slot = useRef(null);
    const cache = useRef(new Map());
    const presented = useRef(null);
    const anchorRef = useRef(null);
    const lastTab = useRef(null);
    const lastPreviewPosition = useRef(null);
    const savedHtml = useSyncExternalStore(reader.subscribeContent, reader.contentSnapshot);
    const html = draft?.html ?? savedHtml;
    const assets = draft?.assets;
    const { active: tab, anchor, tabs } = documentState;
    const previewRef = useRef(previewing);
    previewRef.current = previewing;
    anchorRef.current = anchor;
    const ready = tab?.status === 'ready';
    const blank = ready && !html?.trim();
    const pathHint = useResourcePathHint(tab, html, previewing);

    useEffect(() => {
        const keep = new Set(tabs);
        for (const key of cache.current.keys()) if (!keep.has(key)) cache.current.delete(key);
    }, [tabs]);

    useLayoutEffect(() => {
        const sameTab = lastTab.current === tab;
        lastTab.current = ready ? tab : null;
        if (!ready) { onOutlineChange(null); return; }
        const outlet = slot.current;
        const scroll = content.current ?? outlet.closest('main');
        const stored = cache.current;
        const entry = stored.get(tab) ?? createEntry('', text);
        const openingPosition = lastPreviewPosition.current !== previewPosition ? previewPosition : null;
        lastPreviewPosition.current = previewPosition;
        const position = openingPosition ?? (sameTab && entry.node.isConnected && (previewRef.current || entry.assets)
            ? readDocumentPosition(scroll) : null);
        updateDocumentMarkup(entry, html, text, { path: tab.path, assets });
        const headings = readHeadings(entry.node);
        stored.delete(tab);
        stored.set(tab, entry);
        if (stored.size > MAX_DOM_ENTRIES) stored.delete(stored.keys().next().value);
        if (entry.node.parentNode !== outlet) outlet.replaceChildren(entry.node);
        const pendingImages = new Set([...entry.node.querySelectorAll('img')].filter(image => !image.complete));
        const targetTop = tab.scrollTop;
        let alive = true;
        let applying = true;
        let frame = 0;
        let mathPending = Boolean(entry.ready);
        // Keep an explicit jump aligned while the same entry is still laying out.
        let outlineTarget = null;
        let editPosition = position;
        const save = () => {
            if (alive && (!applying || outlineTarget)) reader.saveScroll(tab, scroll.scrollTop);
        };
        const cancelRestore = () => {
            if (!applying) return;
            applying = false;
            outlineTarget = null;
            editPosition = null;
            save();
        };
        const apply = () => {
            if (!alive || !applying) return;
            if (outlineTarget) outlineTarget.scrollIntoView({ block: 'start' });
            else if (editPosition) restoreDocumentPosition(scroll, entry.node, editPosition);
            else {
                scroll.scrollTop = targetTop;
                if (!sameTab) goToAnchor(entry.node, scroll, anchorRef.current);
            }
            if (!pendingImages.size && !mathPending) { applying = false; outlineTarget = null; editPosition = null; }
            save();
        };
        const jump = heading => {
            if (!alive || !entry.node.contains(heading)) return;
            if (!heading.hasAttribute('tabindex')) heading.tabIndex = -1;
            heading.focus({ preventScroll: true });
            outlineTarget = heading;
            applying = true;
            apply();
        };
        const key = event => {
            if (!event.defaultPrevented && ['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' '].includes(event.key)
                && !event.target.closest('button, input, textarea, [role="tab"], [role="button"]')) cancelRestore();
        };
        const pointer = event => {
            if (outlineTarget && event.target === scroll) cancelRestore();
        };
        const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(apply); };
        const imageSettled = event => { if (pendingImages.delete(event.target)) schedule(); };
        entry.node.addEventListener('load', imageSettled, true);
        entry.node.addEventListener('error', imageSettled, true);
        scroll.addEventListener('scroll', save, { passive: true });
        scroll.addEventListener('wheel', cancelRestore, { passive: true });
        scroll.addEventListener('touchmove', cancelRestore, { passive: true });
        scroll.addEventListener('keydown', key);
        scroll.addEventListener('pointerdown', pointer);
        const detachCapture = reader.captureScroll(save);
        presented.current = { applyAnchor: value => {
            if (outlineTarget) cancelRestore();
            goToAnchor(entry.node, scroll, value);
        } };
        apply();
        onOutlineChange({ tab, headings, jump });
        const math = entry.ready;
        if (math) math.then(() => {
            if (entry.ready === math) entry.ready = null;
            mathPending = false;
            if (alive) schedule();
        });
        return () => {
            alive = false;
            detachCapture();
            presented.current = null;
            cancelAnimationFrame(frame);
            for (const type of ['load', 'error']) entry.node.removeEventListener(type, imageSettled, true);
            scroll.removeEventListener('scroll', save);
            scroll.removeEventListener('wheel', cancelRestore);
            scroll.removeEventListener('touchmove', cancelRestore);
            scroll.removeEventListener('keydown', key);
            scroll.removeEventListener('pointerdown', pointer);
        };
    }, [tab, ready, html, assets, content, reader, text, onOutlineChange, previewPosition]);

    useLayoutEffect(() => { presented.current?.applyAnchor(anchor); }, [anchor]);

    const canCopyPath = Boolean(copyPath);
    useLayoutEffect(() => {
        for (const reference of slot.current?.querySelectorAll(pathReference) ?? []) {
            if (canCopyPath) reference.setAttribute('role', 'button');
            else reference.removeAttribute('role');
        }
    }, [tab, ready, html, assets, canCopyPath]);

    function onClick(event) {
        const node = event.target;
        if (!(node instanceof Element) || event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
        const reference = copyPath && node.closest(pathReference);
        if (reference) {
            event.preventDefault();
            void copyPath(reference.dataset.resourcePath);
            return;
        }
        const link = node.closest('a');
        const href = link?.getAttribute('href');
        if (href?.startsWith(`/${DOCUMENT_HASH_PREFIX}`)) {
            event.preventDefault();
            const next = readHash(href.slice(1));
            if (next.path === tab?.path && next.anchor === anchor) presented.current?.applyAnchor(anchor);
            else reader.navigate(next.path, next.anchor);
        } else if (!link && node instanceof HTMLImageElement) showImage(node);
    }
    function onKeyDown(event) {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        if (copyPath && event.target.matches(pathReference)) {
            event.preventDefault();
            if (!event.repeat) void copyPath(event.target.dataset.resourcePath);
        } else if (event.target instanceof HTMLImageElement && !event.target.closest('a')) {
            event.preventDefault();
            showImage(event.target);
        }
    }
    return <article id="markdown-content" className="markdown-body" aria-live={previewing ? 'off' : 'polite'} onClick={onClick} onKeyDown={onKeyDown}>
        {!tab ? <div className="empty-state"><span className="empty-state-icon"><Icon name="book" size={34}/></span><h1>{text.selectFileTitle}</h1><p>{text.selectFileDescription}</p></div>
            : tab.status === 'error' ? <div className="loading-state error-state"><p>{text.loadContentError}</p><button type="button" className="retry-button" onClick={() => reader.retry(tab)}>{text.retry}</button></div>
            : ready ? <>
                {blank && <div className="blank-document">
                    <h1>{editBlank ? text.startBlankDocument : text.blankDocument}</h1>
                    {editBlank && <button type="button" className="icon-button blank-document-edit" aria-disabled={editing}
                        onClick={() => { if (!editing) editBlank(tab.path); }}><Icon name="rename" size={16}/>{text.editDocument}</button>}
                </div>}
                <div ref={slot} className="markdown-slot" {...pathHint.handlers}/>
            </> : <div className="loading-state"><span className="loading-spinner" aria-hidden="true"/>{text.loading}</div>}
        {pathHint.tooltip}
    </article>;
}

export function ImagePreview({ image, close, text }) {
    const dialog = useRef(null);
    const button = useRef(null);
    const caption = useRef(null);
    useLayoutEffect(() => {
        if (image && !dialog.current.open) { dialog.current.showModal(); button.current.focus(); }
        else if (!image && dialog.current.open) dialog.current.close();
    }, [image]);
    return <dialog id="image-modal" ref={dialog} className={`modal${image ? ' is-open' : ''}`} aria-label={text.imagePreview} aria-hidden={!image} aria-modal={true}
        onCancel={event => { event.preventDefault(); close(); }} onClick={event => { if (event.target === dialog.current) close(); }}
        onKeyDown={event => {
            if (event.key !== 'Tab') return;
            event.preventDefault();
            const description = caption.current;
            if (event.target === button.current && description.scrollHeight > description.clientHeight) description.focus();
            else button.current.focus();
        }}>
        <button ref={button} className="close icon-button" type="button" aria-label={text.closeImage} onClick={close}><Icon name="close" size={20}/></button>
        <img className="modal-content" id="img01" src={image?.currentSrc || image?.src} alt={image?.alt || ''}/>
        <div ref={caption} id="caption" tabIndex={-1}>{image?.alt}</div>
    </dialog>;
}
