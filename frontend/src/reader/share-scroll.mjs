import { readHash } from '../../../src/viewer-routes.mjs';
import { readStorage, writeStorage } from './session.mjs';

const scrollKeys = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);
const inputEvents = ['wheel', 'touchstart', 'pointerdown'];

function readPosition(key) {
    try {
        const value = JSON.parse(readStorage(key));
        if (Number.isFinite(value?.top) && value.top >= 0 && typeof value.hash === 'string') return value;
    } catch { /* Treat unavailable or invalid storage as a fresh visit. */ }
    return null;
}

export function rememberSharedScroll(path, scroll, { node, ready }, position, goToAnchor, acceptsHash = () => true, getAnchor = hash => readHash(hash).path) {
    const key = `markdown-view.share-scroll.v1:${path}`;
    const live = position.current?.path === path ? position.current : null;
    let last = live ?? readPosition(key);
    let lastHash = window.location.hash;
    // A new heading link takes priority over a stored offset, but a live DOM
    // update or a reload at the same hash should not jump back to the heading.
    const anchor = !live && lastHash && last?.hash !== lastHash ? getAnchor(lastHash) : null;
    const target = anchor === null ? last?.top ?? 0 : 0;
    const images = new Set([...node.querySelectorAll('img')].filter(image => !image.complete));
    let math = Boolean(ready);
    let restoring = true;
    let attached = true;
    let frame;
    let timer;

    function save() {
        if (timer === undefined) return;
        window.clearTimeout(timer);
        timer = undefined;
        const { top, hash } = last;
        writeStorage(key, JSON.stringify({ top, hash }));
    }
    function capture() {
        if (restoring || !node.isConnected) return;
        const top = scroll.scrollTop;
        const locationHash = window.location.hash;
        if (acceptsHash(locationHash)) lastHash = locationHash;
        const hash = lastHash;
        const current = position.current;
        if (current?.path !== path || current.top !== top || current.hash !== hash) position.current = { path, top, hash };
        if ((!last && !top && !hash) || (last?.top === top && last.hash === hash)) return;
        last = position.current;
        timer ??= window.setTimeout(save, 150);
    }
    function flush() { capture(); save(); }
    function apply() {
        if (!attached || !restoring) return;
        scroll.scrollTop = target;
        goToAnchor(node, scroll, anchor);
        if (!images.size && !math) { restoring = false; capture(); }
    }
    function schedule() {
        if (!attached || !restoring) return;
        window.cancelAnimationFrame(frame);
        frame = window.requestAnimationFrame(apply);
    }
    function imageSettled(event) { if (images.delete(event.target)) schedule(); }
    function cancelRestore() { restoring = false; capture(); }
    function keyDown(event) {
        if (!event.defaultPrevented && scrollKeys.has(event.key) && !event.target.closest?.('button, input, textarea, [role="button"]')) cancelRestore();
    }
    function visibility() { if (document.hidden) flush(); }
    function hashChange() { if (acceptsHash(window.location.hash)) cancelRestore(); }

    node.addEventListener('load', imageSettled, true);
    node.addEventListener('error', imageSettled, true);
    scroll.addEventListener('scroll', capture, { passive: true });
    for (const name of inputEvents) scroll.addEventListener(name, cancelRestore, { passive: true });
    document.addEventListener('keydown', keyDown);
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('hashchange', hashChange);
    window.addEventListener('pagehide', flush);
    apply();
    if (ready) void ready.then(() => { math = false; schedule(); });

    return () => {
        flush();
        attached = false;
        window.cancelAnimationFrame(frame);
        node.removeEventListener('load', imageSettled, true);
        node.removeEventListener('error', imageSettled, true);
        scroll.removeEventListener('scroll', capture);
        for (const name of inputEvents) scroll.removeEventListener(name, cancelRestore);
        document.removeEventListener('keydown', keyDown);
        document.removeEventListener('visibilitychange', visibility);
        window.removeEventListener('hashchange', hashChange);
        window.removeEventListener('pagehide', flush);
    };
}
