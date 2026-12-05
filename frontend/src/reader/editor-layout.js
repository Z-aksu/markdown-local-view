import { useLayoutEffect, useRef, useState } from 'react';

const minPane = 320;
const gutter = 8;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

export function useEditorLayout(viewport, session, rememberPosition) {
    const [width, setWidth] = useState(0);
    const [fraction, setFraction] = useState(.5);
    const drag = useRef(null);
    const sideBySide = width >= minPane * 2 + gutter;
    const split = Boolean(session);
    const available = width - gutter;
    const left = sideBySide ? clamp(Math.round(available * fraction), minPane, available - minPane) : width;

    useLayoutEffect(() => {
        const element = viewport.current;
        const measure = () => setWidth(element.clientWidth);
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        return () => observer.disconnect();
    }, [viewport]);

    // Preview also changes whether the files panel takes up space. Measure the new width before paint.
    useLayoutEffect(() => {
        setWidth(viewport.current.clientWidth);
        if (!split || !sideBySide) drag.current = null;
    }, [viewport, split, sideBySide]);

    function move(next) {
        const value = clamp(next, minPane, available - minPane);
        if (left === value) return;
        rememberPosition();
        setFraction(value / available);
    }

    return {
        split, sideBySide, left,
        separator: {
            'aria-valuemin': minPane, 'aria-valuemax': available - minPane, 'aria-valuenow': left,
            onPointerDown(event) {
                if (event.button !== 0 || !event.isPrimary) return;
                event.preventDefault();
                event.currentTarget.focus({ preventScroll: true });
                event.currentTarget.setPointerCapture(event.pointerId);
                drag.current = { id: event.pointerId, x: event.clientX, left };
            },
            onPointerMove(event) {
                if (drag.current?.id === event.pointerId) move(drag.current.left + event.clientX - drag.current.x);
            },
            onLostPointerCapture() { drag.current = null; },
            onKeyDown(event) {
                const next = { ArrowLeft: left - 16, ArrowRight: left + 16, Home: minPane, End: available - minPane };
                if (!Object.hasOwn(next, event.key)) return;
                event.preventDefault();
                move(next[event.key]);
            }
        }
    };
}
