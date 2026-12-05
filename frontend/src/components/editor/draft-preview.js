import { useCallback, useEffect, useRef } from 'react';
import { projectPaths } from './resources.js';

export function useDraftPreview({ session, enabled, publish }) {
    const pending = useRef(null);
    const timer = useRef(null);
    const last = useRef(null);
    const running = useRef(0);
    const active = useRef(false);

    const clear = useCallback(() => {
        clearTimeout(timer.current);
        pending.current?.abort();
        pending.current = null;
        running.current++;
    }, []);

    const schedule = useCallback(() => {
        if (!active.current) return;
        clear();
        const stamp = running.current;
        timer.current = setTimeout(async () => {
            const state = session.view?.state;
            if (!state) return;
            const markdown = projectPaths(state.doc.toString(), session.savedResources);
            if (markdown === session.savedDoc.toString() || last.current?.markdown === markdown) {
                publish(session, markdown === session.savedDoc.toString() ? null : last.current);
                return;
            }
            const controller = new AbortController();
            pending.current = controller;
            try {
                const response = await fetch('/api/editor/preview', {
                    method: 'POST', cache: 'no-store', signal: controller.signal,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ path: session.path, markdown })
                });
                if (!response.ok) throw new Error('Preview request failed');
                const { html } = await response.json();
                if (running.current !== stamp || typeof html !== 'string') return;
                const assets = new Map();
                for (const [path, file] of [...session.files, ...session.detachedFiles]) assets.set(path, file.preview);
                last.current = { markdown, html, assets };
                publish(session, last.current);
            } catch {
                if (running.current === stamp) publish(session, { ...last.current, failed: true });
            }
        }, 160);
    }, [clear, publish, session]);

    useEffect(() => {
        active.current = enabled;
        if (enabled) schedule();
        return () => { active.current = false; clear(); };
    }, [clear, enabled, schedule]);

    const saved = useCallback(() => {
        clear();
        last.current = null;
        if (active.current) publish(session, null);
        if (session.dirty) schedule();
    }, [clear, publish, schedule, session]);

    return { schedule, saved };
}
