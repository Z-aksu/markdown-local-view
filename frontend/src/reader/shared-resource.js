import { useEffect, useState } from 'react';

const POLL_INTERVAL = 5000;

export function useSharedResource(url, publicLink, read) {
    const [result, setResult] = useState(null);
    const [attempt, setAttempt] = useState(0);

    useEffect(() => {
        if (!url) return;
        let revision = null;
        let pending;
        let timer;
        let suspended = false;

        async function check() {
            if (suspended || document.hidden || pending) return;
            const controller = pending = new AbortController();
            const { signal } = controller;
            try {
                const response = await fetch(url, {
                    signal, credentials: publicLink ? 'omit' : 'same-origin', cache: 'no-store', headers: revision ? { 'If-None-Match': revision } : undefined
                });
                if (signal.aborted || response.status === 304) return;
                if ([400, 401, 403, 404].includes(response.status)) {
                    revision = null;
                    setResult(previous => previous?.unavailable ? previous : { unavailable: true });
                    return;
                }
                if (!response.ok) throw new Error('Document request failed');
                const data = read(await response.json());
                if (signal.aborted) return;
                revision = response.headers.get('ETag');
                setResult(previous => previous?.data === data ? previous : { data });
            } catch {
                // A failed background check should not interrupt an open reader.
                if (!signal.aborted) setResult(previous => previous ? previous : { error: true });
            } finally {
                if (pending === controller) {
                    pending = undefined;
                    if (!suspended && !document.hidden) timer = window.setTimeout(check, POLL_INTERVAL);
                }
            }
        }

        function stop() {
            window.clearTimeout(timer);
            pending?.abort();
            pending = undefined;
        }
        function visibility() {
            if (document.hidden) stop();
            else { window.clearTimeout(timer); void check(); }
        }
        function suspend() { suspended = true; stop(); }
        function resume() { if (suspended) { suspended = false; visibility(); } }
        document.addEventListener('visibilitychange', visibility);
        window.addEventListener('pagehide', suspend);
        window.addEventListener('pageshow', resume);
        void check();
        return () => {
            suspend();
            document.removeEventListener('visibilitychange', visibility);
            window.removeEventListener('pagehide', suspend);
            window.removeEventListener('pageshow', resume);
        };
    }, [url, publicLink, read, attempt]);

    const retry = () => { setResult(null); setAttempt(value => value + 1); };
    return { result, retry };
}
