import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

const minimum = { left: 180, right: 320 };
const documentWidth = 640;
const gutter = 8;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const direction = { left: 1, right: -1 };
const viewportWidth = () => document.documentElement.clientWidth;

export function useReaderPanels({ mobile, collapsed, assistantOpen, assistantMaximized, collapseSidebar, closeAssistant }) {
    const [viewport, setViewport] = useState(viewportWidth);
    const [preferred, setPreferred] = useState({ left: 292, right: 420 });
    const [preview, setPreview] = useState(null);
    const pointer = useRef(null);
    const leftCap = Math.max(minimum.left, Math.min(500, Math.floor(viewport * .6)));
    const single = assistantOpen && (mobile || viewport < documentWidth + minimum.right + gutter);
    const docked = assistantOpen && !assistantMaximized && !single;
    // Committed widths keep the choice of a pinned sidebar or drawer stable while dragging.
    const leftAtRest = clamp(preferred.left, minimum.left, leftCap);
    const rightWithSidebar = viewport - leftAtRest - documentWidth - 2 * gutter;
    const drawer = mobile || single || assistantMaximized ||
        (docked && rightWithSidebar < minimum.right);
    const leftVisible = !drawer && !collapsed;
    const leftMax = docked && leftVisible
        ? Math.min(leftCap, viewport - documentWidth - Math.min(preferred.right, rightWithSidebar) - 2 * gutter)
        : leftCap;
    const shown = side => preview?.side === side ? preview.requested : preferred[side];
    const left = clamp(shown('left'), minimum.left, leftMax);
    const rightMax = Math.max(minimum.right, Math.min(640, viewport - documentWidth - gutter - (leftVisible ? left + gutter : 0)));
    const right = clamp(shown('right'), minimum.right, rightMax);
    const limits = { left: leftMax, right: rightMax };
    const widths = { left, right };

    const reset = useCallback(() => {
        const drag = pointer.current;
        if (!drag) return;
        pointer.current = null;
        setPreview(null);
        if (drag.handle.hasPointerCapture(drag.id)) drag.handle.releasePointerCapture(drag.id);
    }, []);
    useLayoutEffect(() => {
        if ((pointer.current?.side === 'left' && !leftVisible) || (pointer.current?.side === 'right' && !docked)) reset();
    }, [leftVisible, docked, reset]);
    useEffect(() => {
        const resize = () => { reset(); setViewport(viewportWidth()); };
        const escape = event => {
            if (event.key !== 'Escape' || event.defaultPrevented || !pointer.current) return;
            event.preventDefault();
            reset();
        };
        window.addEventListener('resize', resize);
        window.addEventListener('blur', reset);
        window.addEventListener('keydown', escape, true);
        return () => {
            window.removeEventListener('resize', resize);
            window.removeEventListener('blur', reset);
            window.removeEventListener('keydown', escape, true);
        };
    }, [reset]);

    const separator = side => {
        const min = minimum[side], max = limits[side], width = widths[side];
        const currentDrag = event => {
            const drag = pointer.current;
            return drag?.side === side && drag.id === event.pointerId ? drag : null;
        };
        const requested = (event, drag) => drag.width + direction[side] * (event.clientX - drag.x);
        const cancel = event => { if (currentDrag(event)) reset(); };
        const commit = value => setPreferred(previous => ({ ...previous, [side]: clamp(value, min, max) }));
        const active = preview?.side === side;
        return {
            active, hintY: active && preview.requested < min ? preview.y : null,
            controls: {
                'aria-valuemin': min, 'aria-valuemax': max, 'aria-valuenow': width,
                onPointerDown(event) {
                    if (event.button !== 0 || !event.isPrimary || pointer.current) return;
                    event.preventDefault();
                    const handle = event.currentTarget;
                    handle.focus({ preventScroll: true });
                    handle.setPointerCapture(event.pointerId);
                    pointer.current = { side, id: event.pointerId, handle, x: event.clientX, width };
                    setPreview({ side, requested: width, y: event.clientY });
                },
                onPointerMove(event) {
                    const drag = currentDrag(event);
                    if (drag) setPreview({ side, requested: requested(event, drag), y: event.clientY });
                },
                onPointerUp(event) {
                    const drag = currentDrag(event);
                    if (!drag) return;
                    const final = requested(event, drag);
                    reset();
                    if (final < min) (side === 'left' ? collapseSidebar : closeAssistant)();
                    else if (clamp(final, min, max) !== drag.width) commit(final);
                },
                onPointerCancel: cancel,
                onLostPointerCapture: cancel,
                onKeyDown(event) {
                    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                    event.preventDefault();
                    if (pointer.current) return;
                    const next = event.key === 'Home' ? min : event.key === 'End' ? max
                        : width + direction[side] * (event.key === 'ArrowRight' ? 16 : -16);
                    if (clamp(next, min, max) !== width) commit(next);
                }
            }
        };
    };
    return {
        docked, drawer, single, resizing: Boolean(preview), separator,
        style: { '--sidebar-width': `${left}px`, '--assistant-width': `${right}px`, '--panel-gutter': `${gutter}px` }
    };
}
