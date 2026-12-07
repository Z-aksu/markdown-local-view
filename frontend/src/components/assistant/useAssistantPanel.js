import { useEffect, useRef, useState } from 'react';
import { readStorage, writeStorage } from '../../reader/session.mjs';

const margin = 12;
const gap = 8;
const minPanelSize = 280;
const panelKey = 'markdown-view.assistant-size.v1';
const clamp = (value, low, high) => Math.min(Math.max(low, high), Math.max(low, value));
const viewportSize = () => ({ w: document.documentElement.clientWidth, h: document.documentElement.clientHeight });

function restorePanel() {
    try {
        const saved = JSON.parse(readStorage(panelKey));
        if (!Number.isFinite(saved?.w) || !Number.isFinite(saved?.h) || saved.w <= 0 || saved.h <= 0) return null;
        return saved;
    } catch { /* Ignore invalid stored bounds. */ }
    return null;
}

function fitChat(box, viewport, inset = 0) {
    const w = Math.min(box.w, Math.max(0, viewport.w - 2 * inset));
    const h = Math.min(box.h, Math.max(0, viewport.h - 2 * inset));
    return { ...box, w, h,
        x: clamp(box.x, inset, viewport.w - w - inset),
        y: clamp(box.y, inset, viewport.h - h - inset) };
}

function placePanel(saved, viewport, launcherBottom) {
    if (Number.isFinite(saved?.x) && Number.isFinite(saved?.y)) return fitChat(saved, viewport);
    const y = Math.max(margin, launcherBottom + gap);
    const w = saved?.w ?? 438;
    const h = Math.min(saved?.h ?? 510, Math.max(minPanelSize, viewport.h - y - margin));
    return fitChat({ x: viewport.w - w - margin, y, w, h }, viewport, margin);
}

function resizeRange(box, viewport, edge) {
    const horizontal = edge === 'left' || edge === 'right';
    const axis = horizontal ? 'x' : 'y';
    const dimension = horizontal ? 'w' : 'h';
    const fromStart = edge === 'left' || edge === 'top';
    const max = fromStart ? box[axis] + box[dimension] : viewport[dimension] - box[axis];
    const min = Math.min(minPanelSize, box[dimension]);
    return { horizontal, axis, dimension, fromStart, min, max };
}

function resizeChat(box, { axis, dimension, fromStart, min, max }, delta) {
    const length = clamp(box[dimension] + (fromStart ? -delta : delta), min, max);
    if (length === box[dimension]) return box;
    return { ...box, [dimension]: length, [axis]: fromStart ? box[axis] + box[dimension] - length : box[axis] };
}

export function useAssistantPanel(launcherBottom) {
    const [viewport, setViewport] = useState(viewportSize);
    const [bounds, setBounds] = useState(restorePanel);
    const chat = placePanel(bounds, viewport, launcherBottom);
    const panelDrag = useRef(null);

    useEffect(() => {
        const resize = () => setViewport(viewportSize());
        window.addEventListener('resize', resize);
        return () => window.removeEventListener('resize', resize);
    }, []);

    function updateBounds({ x, y, w, h }, ranges) {
        const next = {
            x, y,
            w: ranges.some(range => range.horizontal) ? w : bounds?.w ?? w,
            h: ranges.some(range => !range.horizontal) ? h : bounds?.h ?? h
        };
        setBounds(next);
        return next;
    }

    function movePanel(event) {
        const active = panelDrag.current;
        if (active?.id !== event.pointerId || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const dx = event.clientX - active.x;
        const dy = event.clientY - active.y;
        const next = active.ranges.length
            ? active.ranges.reduce((box, range) => resizeChat(box, range, range.horizontal ? dx : dy), active.box)
            : fitChat({ ...active.box, x: active.box.x + dx, y: active.box.y + dy }, viewport);
        if (next.x === active.last.x && next.y === active.last.y && next.w === active.last.w && next.h === active.last.h) return;
        active.last = next;
        active.bounds = updateBounds(next, active.ranges);
    }

    function finishPanelDrag(event) {
        const active = panelDrag.current;
        if (active?.id !== event.pointerId) return;
        panelDrag.current = null;
        if (active.bounds) writeStorage(panelKey, JSON.stringify(active.bounds));
    }

    function panelPointerControls(ranges) {
        return {
            onPointerDown(event) {
                if (event.button !== 0 || !event.isPrimary || event.target.closest('button')) return;
                event.preventDefault();
                event.currentTarget.setPointerCapture(event.pointerId);
                panelDrag.current = { id: event.pointerId, box: chat, last: chat, x: event.clientX, y: event.clientY, ranges };
            },
            onPointerMove: movePanel, onPointerUp: finishPanelDrag, onPointerCancel: finishPanelDrag,
            onLostPointerCapture: finishPanelDrag
        };
    }

    function resizeHandle(edges) {
        const ranges = edges.map(edge => resizeRange(chat, viewport, edge));
        const pointerControls = panelPointerControls(ranges);
        if (ranges.length > 1) return pointerControls;
        const [range] = ranges;
        return {
            ...pointerControls,
            'aria-orientation': range.horizontal ? 'vertical' : 'horizontal',
            'aria-valuemin': range.min,
            'aria-valuemax': range.max,
            'aria-valuenow': chat[range.dimension],
            onKeyDown(event) {
                const previous = range.horizontal ? 'ArrowLeft' : 'ArrowUp';
                const next = range.horizontal ? 'ArrowRight' : 'ArrowDown';
                if (event.key !== previous && event.key !== next) return;
                event.preventDefault();
                const box = resizeChat(chat, range, event.key === previous ? -16 : 16);
                if (box !== chat) writeStorage(panelKey, JSON.stringify(updateBounds(box, ranges)));
            }
        };
    }

    return {
        style: { '--chat-left': `${chat.x}px`, '--chat-top': `${chat.y}px`, '--chat-width': `${chat.w}px`, '--chat-height': `${chat.h}px` },
        movePanel: panelPointerControls([]),
        resizeHandle
    };
}
