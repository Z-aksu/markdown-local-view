import { useLayoutEffect, useRef, useState } from 'react';
import { readStorage, writeStorage } from './session.mjs';

const minPane = 320;
const gutter = 8;
const collapseOverrun = 24;
const widthKey = 'markdown-view.editor-split-width.v1';
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

export function useEditorLayout(workspace, editing, previewOpen, rememberPosition, collapsePreview) {
    const [width, setWidth] = useState(0);
    const [fraction, setFraction] = useState(() => {
        const saved = Number(readStorage(widthKey));
        return saved > 0 && saved < 1 ? saved : .58;
    });
    const [preview, setPreview] = useState(null);
    const drag = useRef(null);
    const wide = width >= minPane * 2 + gutter;
    const split = previewOpen && wide;
    const available = width - gutter;
    const maxLeft = available - minPane;
    const left = wide ? clamp(preview?.left ?? Math.round(available * fraction), minPane, maxLeft) : width;

    useLayoutEffect(() => {
        const element = workspace.current;
        const railWidth = editing ? Number.parseFloat(getComputedStyle(element).getPropertyValue('--editor-mode-width')) : 0;
        const measure = () => setWidth(element.clientWidth - railWidth);
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        return () => observer.disconnect();
    }, [workspace, editing]);

    useLayoutEffect(() => {
        drag.current = null;
        setPreview(null);
    }, [split, width]);

    function saveWidth(value) {
        const next = value / available;
        setFraction(next);
        writeStorage(widthKey, String(next));
    }

    function resizeTo(event) {
        const active = drag.current;
        if (active?.id !== event.pointerId) return null;
        const intended = active.left + Math.round(event.clientX - active.x);
        return { left: clamp(intended, minPane, maxLeft), collapse: intended >= maxLeft + collapseOverrun };
    }

    function endResize(event, commit) {
        const next = resizeTo(event);
        if (!next) return;
        const { left: startLeft } = drag.current;
        drag.current = null;
        rememberPosition();
        setPreview(null);
        if (!commit) return;
        if (next.collapse) collapsePreview();
        else if (next.left !== startLeft) saveWidth(next.left);
    }

    return {
        wide, split, left, collapsePending: preview?.collapse,
        separator: {
            'aria-valuemin': minPane, 'aria-valuemax': maxLeft, 'aria-valuenow': left,
            onPointerDown(event) {
                if (event.button !== 0 || !event.isPrimary) return;
                event.preventDefault();
                event.currentTarget.focus({ preventScroll: true });
                event.currentTarget.setPointerCapture(event.pointerId);
                drag.current = { id: event.pointerId, x: event.clientX, left };
            },
            onPointerMove(event) {
                const next = resizeTo(event);
                if (!next || (next.left === left && next.collapse === Boolean(preview?.collapse))) return;
                rememberPosition();
                setPreview(next);
            },
            onPointerUp(event) { endResize(event, true); },
            onPointerCancel(event) { endResize(event, false); },
            onLostPointerCapture(event) { endResize(event, false); },
            onKeyDown(event) {
                if (event.key === 'End') {
                    event.preventDefault();
                    collapsePreview();
                    return;
                }
                const next = { ArrowLeft: left - 16, ArrowRight: left + 16, Home: minPane };
                if (!Object.hasOwn(next, event.key)) return;
                event.preventDefault();
                const value = clamp(next[event.key], minPane, maxLeft);
                if (value === left) return;
                rememberPosition();
                saveWidth(value);
            }
        }
    };
}
