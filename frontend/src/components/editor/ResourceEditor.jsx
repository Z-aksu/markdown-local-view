import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { attachmentKind } from '../../../../src/editor-contract.mjs';
import { pathShown } from './resources.js';

export default function ResourceEditor({ item, view, t, close, finish, replace, onDirty }) {
    const { resource } = item;
    const [label, setLabel] = useState(item.label);
    const [path, setPath] = useState(item.path);
    const [missing, setMissing] = useState(false);
    const form = useRef(null);
    const kind = resource.image ? 'image' : attachmentKind(resource.attachment ?? resource.label);
    useLayoutEffect(() => {
        view.requestMeasure();
        const observer = new ResizeObserver(() => view.requestMeasure());
        observer.observe(form.current);
        if (!item.focused) {
            item.focused = true;
            const input = form.current.querySelector(resource.unresolved ? '.md-resource-path' : 'input');
            const field = input.getBoundingClientRect();
            const viewport = view.scrollDOM.getBoundingClientRect();
            if (field.top >= viewport.top && field.bottom <= viewport.bottom) input.focus({ preventScroll: true });
        }
        return () => observer.disconnect();
    }, [item, resource.unresolved, view]);
    useEffect(() => {
        if (resource.image || resource.pending || !resource.source?.startsWith('/assets/')) return;
        const controller = new AbortController();
        fetch(resource.source, { method: 'HEAD', signal: controller.signal }).then(response => {
            if (response.status === 404 || response.status === 403) setMissing(true);
        }).catch(() => {});
        return () => controller.abort();
    }, [resource]);

    function editField(key, value) {
        item[key] = value;
        item.dirty = item.label !== resource.label || item.path !== pathShown(resource);
        onDirty(item.dirty);
        (key === 'label' ? setLabel : setPath)(value);
    }

    return <form className="md-resource-editor" ref={form} aria-label={resource.image ? t.imageAlt : t.resourceName}
        onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape') { event.stopPropagation(); close(); }
            if (event.key === 'Enter' && event.target.matches('input, textarea')) {
                event.preventDefault();
                finish();
            }
        }}
        onSubmit={event => { event.preventDefault(); finish(); }}>
        <div className="md-resource-header">
            <div className="md-resource-syntax">
                <button type="button" className={'md-resource-mark md-attachment--' + kind} aria-label={t.collapseResource} title={t.collapseResource}
                    onClick={finish}/>
                <span aria-hidden="true">{resource.image ? '![' : '['}</span>
                <input className="md-resource-label" aria-label={resource.image ? t.imageAlt : t.resourceName} value={label}
                    onChange={event => editField('label', event.target.value)} size={Math.max(1, label.length)}/>
                <span aria-hidden="true">](</span>
                <textarea className="md-resource-path" aria-label={t.resourcePath} placeholder={resource.unresolved ? t.linkPlaceholder : undefined} rows={1} value={path}
                    onChange={event => editField('path', event.target.value.replace(/[\r\n]/g, ''))}/>
                <span aria-hidden="true">)</span>
            </div>
            <div className="md-resource-actions">
                {resource.image && <button type="button" onClick={() => replace(label)}>{t.replace}</button>}
                {!resource.image && !missing && resource.source && <a href={resource.source}
                    download={resource.source.startsWith('/assets/') || undefined}>{resource.source.startsWith('/assets/') ? t.download : t.openLink}</a>}
            </div>
        </div>
        {missing && <div role="status" className="md-resource-unavailable">{t.resourceUnavailable}</div>}
    </form>;
}
