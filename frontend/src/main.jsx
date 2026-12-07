import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Route, Routes, useLocation, useNavigate } from 'react-router';
import { EditorOpening } from './components/EditorOpening.jsx';
import { authAction, LoginScreen, loginStatus } from './components/LoginScreen.jsx';
import { SharedArticle } from './components/SharedArticle.jsx';
import { SharedFolder } from './components/SharedFolder.jsx';
import { createReader } from './reader/session.mjs';
import { EDIT_PATH_PREFIX, SHARE_PATH, readDocumentLocation, readShareRoute } from '../../src/viewer-routes.mjs';
import creationLabels from '../../src/creation-labels.json';
import trashLabels from '../../src/trash-labels.json';
import './reader.css';

const root = createRoot(document.getElementById('root'));
const embedded = JSON.parse(document.getElementById('viewer-messages').textContent);

async function bootstrap() {
    let text = embedded;
    if (!text) {
        const response = await fetch('/api/viewer-config');
        if (!response.ok) throw new Error('Start the Markdown View backend before opening Vite.');
        const { language, messages } = await response.json();
        document.documentElement.lang = language;
        document.title = messages.pageTitle;
        text = messages;
    }
    // The server can pick up a rebuilt frontend before it reloads its localized strings.
    if (!text.createDestination || !text.startBlankDocument) {
        const locale = document.documentElement.lang === 'zh-CN' ? 1 : 0;
        text = { ...text, ...Object.fromEntries(Object.entries(creationLabels).map(([key, pair]) => [key, pair[locale]])) };
    }
    if (!text.emptyTrash) {
        const locale = document.documentElement.lang === 'zh-CN' ? 1 : 0;
        text = { ...text, ...Object.fromEntries(Object.entries(trashLabels).map(([key, pair]) => [key, pair[locale]])) };
    }
    root.render(<BrowserRouter><Routes>
        <Route element={<LibraryGate text={text}/>}>
            <Route index/>
            <Route path="/index.html"/>
            <Route path={`${EDIT_PATH_PREFIX}*`}/>
        </Route>
        <Route path={SHARE_PATH} element={<SharePage text={text}/>}/>
    </Routes></BrowserRouter>);
}
function SharePage({ text }) {
    const share = readShareRoute(useLocation());
    return share.type === 'folder' ? <SharedFolder folder={share.folder} token={share.token} text={text}/>
        : <SharedArticle path={share.path} token={share.token} text={text}/>;
}
function LibraryGate({ text }) {
    const location = useLocation();
    const navigate = useNavigate();
    const navigateRef = useRef(navigate);
    const [status, setStatus] = useState(null);
    const [startupError, setStartupError] = useState(null);
    const [library, setLibrary] = useState(null);
    const [logoutPending, setLogoutPending] = useState(false);
    const [logoutError, setLogoutError] = useState(false);
    const enabled = status?.enabled;
    const allowed = Boolean(status && (!enabled || status.authenticated));
    useLayoutEffect(() => { navigateRef.current = navigate; }, [navigate]);
    useEffect(() => {
        let active = true;
        loginStatus().then(value => { if (active) setStatus(value); })
            .catch(error => { if (active) setStartupError(error.message); });
        return () => { active = false; };
    }, []);
    useEffect(() => {
        if (!allowed) return;
        let current = true;
        let reader;
        let heartbeat;
        async function check() {
            const status = await loginStatus().catch(() => null);
            if (current && status?.enabled && !status.authenticated) setStatus(status);
        }
        void import('./App.jsx').then(({ App: View }) => {
            if (!current) return;
            reader = createReader(window, enabled ? async (...args) => {
                const response = await fetch(...args);
                if (response.status === 401) void check();
                return response;
            } : fetch, (href, replace) => navigateRef.current(href, { replace }));
            setLibrary({ View, reader });
            if (!enabled) return;
            heartbeat = window.setInterval(() => { if (!document.hidden) void check(); }, 30000);
            window.addEventListener('focus', check);
            window.addEventListener('pageshow', check);
        }).catch(() => { if (current) setStartupError(text.loadLibraryError ?? text.loadContentError); });
        return () => {
            current = false;
            reader?.dispose();
            window.clearInterval(heartbeat);
            window.removeEventListener('focus', check);
            window.removeEventListener('pageshow', check);
        };
    }, [allowed, enabled, text]);
    useLayoutEffect(() => { library?.reader.syncLocation(); }, [location, library]);

    async function logout() {
        setLogoutError(false);
        setLogoutPending(true);
        try {
            if (!(await authAction('logout')).ok) throw new Error('Logout failed');
            setLibrary(null);
            const known = await loginStatus().catch(() => null);
            setStatus({ enabled: true, authenticated: false, rememberedUsername: known?.rememberedUsername });
        } catch { setLogoutError(true); }
        finally { setLogoutPending(false); }
    }
    if (startupError) return <main className="startup-error">
        <p role="alert">{startupError}</p>
        <button className="retry-button" type="button" onClick={() => window.location.reload()}>{text.retry}</button>
    </main>;
    if (enabled && !allowed) return <LoginScreen text={text} rememberedUsername={status.rememberedUsername}
        onLogin={() => { setLogoutError(false); setLibrary(null); setStatus({ enabled: true, authenticated: true }); }}/>;
    if (library) {
        const { View, reader } = library;
        return <View reader={reader} text={text} logout={enabled ? logout : undefined} logoutPending={logoutPending} logoutError={logoutError}/>;
    }
    const { path, editing } = readDocumentLocation(location);
    return editing ? <EditorOpening path={path} text={text}/> : <div className="container startup-shell">
        <aside className="sidebar" aria-hidden="true"/>
        <main className="content"><div className="loading-state" role="status"><span className="loading-spinner" aria-hidden="true"/>{text.loading}</div></main>
    </div>;
}
void bootstrap().catch(error => root.render(<main className="startup-error" role="alert">{error.message}</main>));
if (import.meta.hot) import.meta.hot.dispose(() => root.unmount());
