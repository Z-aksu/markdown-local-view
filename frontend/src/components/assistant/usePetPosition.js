import { useEffect, useRef, useState } from 'react';
import { readStorage, writeStorage } from '../../reader/session.mjs';

const margin = 12;
const width = 80;
const height = 90;
const defaultPosition = { right: 12, bottom: 74 };
const positionKey = 'markdown-view.assistant-position.v1';
const clamp = (value, low, high) => Math.min(Math.max(low, high), Math.max(low, value));
const viewportSize = () => ({ w: document.documentElement.clientWidth, h: document.documentElement.clientHeight });

function restorePosition() {
    try {
        const saved = JSON.parse(readStorage(positionKey));
        if (Number.isFinite(saved?.right) && Number.isFinite(saved?.bottom)) return saved;
    } catch { /* Ignore invalid stored positions. */ }
    return defaultPosition;
}

function fitPosition({ right, bottom }, { w, h }) {
    return {
        right: clamp(right, margin, w - width - margin),
        bottom: clamp(bottom, margin, h - height - margin)
    };
}

function placeChat({ right, bottom }, { w, h }) {
    const gap = 8;
    const left = w - right - width;
    const top = h - bottom - height;
    const centerX = left + width / 2;
    const centerY = top + height / 2;
    const preferredWidth = Math.max(0, Math.min(438, w - 2 * margin));
    const preferredHeight = Math.max(0, Math.min(510, h - 2 * margin));
    const available = {
        above: Math.max(0, top - gap - margin), below: Math.max(0, bottom - gap - margin),
        left: Math.max(0, left - gap - margin), right: Math.max(0, right - gap - margin)
    };
    // Above reads like a speech bubble. Flip when it can keep more of the composer and history visible.
    const order = ['above', 'below', 'left', 'right'];
    const vertical = side => side === 'above' || side === 'below';
    const size = side => vertical(side)
        ? { w: preferredWidth, h: Math.min(preferredHeight, available[side]) }
        : { w: Math.min(preferredWidth, available[side]), h: preferredHeight };
    const area = side => {
        const box = size(side);
        return box.w * box.h;
    };
    const comfortableHeight = Math.min(345, Math.floor(h * .57));
    const side = order.find(side => {
        const box = size(side);
        return box.h >= comfortableHeight && box.w >= (vertical(side) ? preferredWidth : Math.min(356, preferredWidth));
    }) ?? order.reduce((best, candidate) => area(candidate) > area(best) ? candidate : best);
    const box = size(side);
    const x = vertical(side) ? clamp(left + width - box.w + 4, margin, w - box.w - margin)
        : side === 'left' ? left - gap - box.w : left + width + gap;
    const y = vertical(side) ? (side === 'above' ? top - gap - box.h : top + height + gap)
        : clamp(centerY - box.h / 2, margin, h - box.h - margin);
    return { side, x, y, ...box, tailX: centerX, tailY: centerY };
}

export function usePetPosition() {
    const [viewport, setViewport] = useState(viewportSize);
    const [position, setPosition] = useState(restorePosition);
    const fitted = fitPosition(position, viewport);
    const chat = placeChat(fitted, viewport);
    const drag = useRef(null);
    const dragged = useRef(false);

    useEffect(() => {
        const resize = () => setViewport(viewportSize());
        window.addEventListener('resize', resize);
        return () => window.removeEventListener('resize', resize);
    }, []);

    function start(event) {
        if (event.button !== 0 || !event.isPrimary) return;
        dragged.current = false;
        drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, ...fitted };
        event.currentTarget.setPointerCapture(event.pointerId);
    }
    function move(event) {
        const start = drag.current;
        if (start?.id !== event.pointerId) return;
        const dx = event.clientX - start.x, dy = event.clientY - start.y;
        if (!dragged.current && Math.hypot(dx, dy) < 6) return;
        dragged.current = true;
        start.position = fitPosition({ right: start.right - dx, bottom: start.bottom - dy }, viewport);
        setPosition(start.position);
    }
    function end(event) {
        const active = drag.current;
        if (active?.id !== event.pointerId) return;
        drag.current = null;
        if (active.position) writeStorage(positionKey, JSON.stringify(active.position));
    }
    return {
        side: chat.side,
        style: { '--pet-right': `${fitted.right}px`, '--pet-bottom': `${fitted.bottom}px`, '--pet-width': `${width}px`, '--pet-height': `${height}px`,
            '--chat-left': `${chat.x}px`, '--chat-top': `${chat.y}px`, '--chat-width': `${chat.w}px`, '--chat-height': `${chat.h}px`,
            '--chat-tail-x': `${chat.tailX}px`, '--chat-tail-y': `${chat.tailY}px` },
        controls: { onPointerDown: start, onPointerMove: move, onPointerUp: end, onPointerCancel: end, onLostPointerCapture: end },
        wasDrag: event => event.detail !== 0 && dragged.current
    };
}
