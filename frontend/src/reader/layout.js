import { useCallback, useEffect, useRef, useState } from 'react';
import { MOBILE_QUERY, SIDEBAR_KEY, readStorage, writeStorage } from './session.mjs';

export function useSidebar(preferenceKey = SIDEBAR_KEY) {
    const [mobile, setMobile] = useState(() => matchMedia(MOBILE_QUERY).matches);
    const [collapsed, updateCollapsed] = useState(() => mobile || readStorage(preferenceKey) === 'true');
    const setCollapsed = useCallback((next, persist = true) => {
        updateCollapsed(next);
        if (!mobile && persist) writeStorage(preferenceKey, String(next));
    }, [mobile, preferenceKey]);
    useEffect(() => {
        const query = matchMedia(MOBILE_QUERY);
        const change = event => {
            setMobile(event.matches);
            updateCollapsed(event.matches || readStorage(preferenceKey) === 'true');
        };
        query.addEventListener('change', change);
        return () => query.removeEventListener('change', change);
    }, [preferenceKey]);
    return { mobile, collapsed, setCollapsed };
}

export function useLandscape({ mobile, collapsed, setCollapsed, content, reader, text, blocked, button }) {
    const [active, setActive] = useState(false);
    const [busy, setBusy] = useState(false);
    const [hint, setHint] = useState('');
    const session = useRef(null);
    const pending = useRef(false);
    const blockedRef = useRef(blocked);
    blockedRef.current = blocked;
    const preserve = change => {
        const top = content.current.scrollTop;
        const path = reader.snapshot().path;
        change();
        requestAnimationFrame(() => { if (content.current && reader.snapshot().path === path) content.current.scrollTop = top; });
    };
    const release = async state => {
        if (state.locked) {
            state.locked = false;
            try { screen.orientation.unlock(); } catch { /* The browser may have released it. */ }
        }
        if (state.owned) {
            state.owned = false;
            if (document.fullscreenElement === document.documentElement) {
                try { await document.exitFullscreen(); } catch { /* Native controls remain available. */ }
            }
        }
    };
    const exit = () => {
        const state = session.current;
        if (!state) return;
        session.current = null;
        setHint('');
        preserve(() => { setActive(false); if (matchMedia(MOBILE_QUERY).matches) setCollapsed(state.collapsed, false); });
        void release(state);
    };
    const toggle = async () => {
        if (session.current) { exit(); return; }
        if (pending.current) return;
        if (!matchMedia('(pointer: coarse)').matches) { setHint(text.desktopLandscapeHint); return; }
        const state = { collapsed, owned: false, locked: false, fullscreen: false };
        session.current = state;
        pending.current = true;
        setBusy(true);
        setHint('');
        preserve(() => { setActive(true); setCollapsed(true, false); });
        try {
            if (!document.fullscreenElement && document.fullscreenEnabled && document.documentElement.requestFullscreen) {
                try {
                    await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
                    state.owned = document.fullscreenElement === document.documentElement;
                } catch { /* Use in-page reading. */ }
            }
            if (session.current !== state) return;
            state.fullscreen = Boolean(document.fullscreenElement);
            if (screen.orientation?.lock && screen.orientation.unlock) {
                await screen.orientation.lock('landscape');
                state.locked = true;
            }
        } catch { /* Preserve the in-page or fullscreen reader. */ }
        finally {
            if (session.current !== state) await release(state);
            else if (!state.locked && !matchMedia('(orientation: landscape)').matches) setHint(text.landscapeHint);
            pending.current = false;
            setBusy(false);
        }
    };
    const dismiss = () => { setHint(''); button.current?.focus({ preventScroll: true }); };
    useEffect(() => {
        const orientation = matchMedia('(orientation: landscape)');
        const rotate = event => { if (event.matches) setHint(''); };
        const fullscreen = () => { if (session.current?.fullscreen && !document.fullscreenElement) exit(); };
        const key = event => {
            if (event.key !== 'Escape' || event.defaultPrevented || blockedRef.current) return;
            if (hint) { event.preventDefault(); dismiss(); }
            else if (session.current) { event.preventDefault(); exit(); button.current?.focus({ preventScroll: true }); }
        };
        orientation.addEventListener('change', rotate);
        document.addEventListener('fullscreenchange', fullscreen);
        document.addEventListener('keydown', key);
        window.addEventListener('pagehide', exit);
        return () => {
            orientation.removeEventListener('change', rotate);
            document.removeEventListener('fullscreenchange', fullscreen);
            document.removeEventListener('keydown', key);
            window.removeEventListener('pagehide', exit);
        };
    }, [hint, mobile]);
    useEffect(() => { if (!mobile) { setHint(''); exit(); } }, [mobile]);
    return { active, busy, hint, toggle, dismiss };
}
