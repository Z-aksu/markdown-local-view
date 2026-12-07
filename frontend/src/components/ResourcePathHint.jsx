import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

const resource = element => element instanceof Element ? element.closest('[data-resource-path]') : null;
const inset = 8;
const gap = 6;

export function useResourcePathHint(documentKey, markup, previewing) {
    const [target, setTarget] = useState(null);
    const hint = useRef(null);
    const hide = useCallback(() => setTarget(null), []);

    useLayoutEffect(hide, [hide, documentKey, markup, previewing]);
    useLayoutEffect(() => {
        if (!target?.isConnected || !hint.current) return;
        const element = hint.current;
        const anchor = target.getBoundingClientRect();
        const { clientWidth, clientHeight } = document.documentElement;
        const { width, height } = element.getBoundingClientRect();
        const below = anchor.bottom + gap;
        const top = below + height <= clientHeight - inset ? below : anchor.top - height - gap;
        element.style.left = `${Math.max(inset, Math.min(anchor.left, clientWidth - width - inset))}px`;
        element.style.top = `${Math.max(inset, Math.min(top, clientHeight - height - inset))}px`;
    }, [target]);

    useEffect(() => {
        if (!target) return;
        const dismiss = event => { if (event.key === 'Escape') hide(); };
        window.addEventListener('scroll', hide, true);
        window.addEventListener('resize', hide);
        window.addEventListener('keydown', dismiss);
        return () => {
            window.removeEventListener('scroll', hide, true);
            window.removeEventListener('resize', hide);
            window.removeEventListener('keydown', dismiss);
        };
    }, [hide, target]);

    return {
        handlers: {
            onPointerOver(event) { if (event.pointerType === 'mouse') setTarget(resource(event.target)); },
            onPointerOut(event) {
                if (event.pointerType === 'mouse' && resource(event.target) !== resource(event.relatedTarget)) hide();
            },
            onFocus(event) { if (event.target.matches(':focus-visible')) setTarget(resource(event.target)); },
            onBlur: hide,
            onPointerDown: hide
        },
        tooltip: target?.isConnected ? createPortal(<div ref={hint} className="resource-path-hint" role="tooltip">
            {target.dataset.resourcePath}
        </div>, document.body) : null
    };
}
