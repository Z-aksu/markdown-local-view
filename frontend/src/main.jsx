import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.jsx';
import { authAction, LoginScreen, loginStatus } from './components/LoginScreen.jsx';
import { SharedArticle } from './components/SharedArticle.jsx';
import { SharedFolder } from './components/SharedFolder.jsx';
import { createReader } from './reader/session.mjs';
import creationLabels from '../../src/creation-labels.json';
import trashLabels from '../../src/trash-labels.json';
import './reader.css';

const root = createRoot(document.getElementById('root'));
const embedded = JSON.parse(document.getElementById('viewer-messages').textContent);
let reader;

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
    if (/^\/share\/?$/i.test(window.location.pathname)) {
        const params = new URLSearchParams(window.location.search);
        root.render(params.has('folder')
            ? <SharedFolder folder={params.get('folder')} token={params.get('token')} text={text}/>
            : <SharedArticle path={params.get('path')} token={params.get('token')} text={text}/>);
        return;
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
    const status = await loginStatus();
    if (status.enabled) {
        root.render(<LibraryGate text={text} initialStatus={status}/>);
        return;
    }
    reader = createReader();
    root.render(<App reader={reader} text={text}/>);
}
function LibraryGate({ text, initialStatus }) {
    const [status, setStatus] = useState(initialStatus);
    const [libraryReader, setLibraryReader] = useState(null);
    const [logoutPending, setLogoutPending] = useState(false);
    const [logoutError, setLogoutError] = useState(false);
    const { authenticated } = status;
    useEffect(() => {
        if (!authenticated) return;
        let current = true;
        async function check() {
            const status = await loginStatus().catch(() => null);
            if (current && status?.enabled && !status.authenticated) setStatus(status);
        }
        const nextReader = createReader(window, async (...args) => {
            const response = await fetch(...args);
            if (response.status === 401) void check();
            return response;
        });
        setLibraryReader(nextReader);
        const heartbeat = window.setInterval(() => { if (!document.hidden) void check(); }, 30000);
        window.addEventListener('focus', check);
        window.addEventListener('pageshow', check);
        return () => {
            current = false;
            nextReader.dispose();
            window.clearInterval(heartbeat);
            window.removeEventListener('focus', check);
            window.removeEventListener('pageshow', check);
        };
    }, [authenticated]);

    async function logout() {
        setLogoutError(false);
        setLogoutPending(true);
        try {
            if (!(await authAction('logout')).ok) throw new Error('Logout failed');
            setLibraryReader(null);
            const known = await loginStatus().catch(() => null);
            setStatus({ authenticated: false, rememberedUsername: known?.rememberedUsername });
        } catch { setLogoutError(true); }
        finally { setLogoutPending(false); }
    }
    if (!authenticated) return <LoginScreen text={text} rememberedUsername={status.rememberedUsername}
        onLogin={() => { setLogoutError(false); setLibraryReader(null); setStatus({ authenticated: true }); }}/>;
    return libraryReader && <App reader={libraryReader} text={text} logout={logout} logoutPending={logoutPending} logoutError={logoutError}/>;
}
void bootstrap().catch(error => root.render(<main className="startup-error" role="alert">{error.message}</main>));
if (import.meta.hot) import.meta.hot.dispose(() => { root.unmount(); reader?.dispose(); });
