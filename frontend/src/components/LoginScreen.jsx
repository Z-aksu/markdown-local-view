import { useState } from 'react';
import { Icon } from './Icon.jsx';

export async function loginStatus() {
    const response = await fetch('/api/auth/status', { cache: 'no-store' });
    if (!response.ok) throw new Error('Could not check login status');
    return response.json();
}

export function authAction(action, body) {
    return fetch(`/api/auth/${action}`, {
        method: 'POST', cache: 'no-store',
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})
    });
}

export function LoginScreen({ text, rememberedUsername, onLogin }) {
    const [saved, setSaved] = useState(rememberedUsername);
    const [username, setUsername] = useState(rememberedUsername ?? '');
    const [password, setPassword] = useState('');
    const [remember, setRemember] = useState(Boolean(rememberedUsername));
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const useRemembered = Boolean(saved && username === saved && remember && !password);

    async function submit(event) {
        event.preventDefault();
        if (busy) return;
        setBusy(true);
        setError('');
        try {
            const response = await authAction('login', { username, remember, ...(useRemembered ? { useRemembered } : { password }) });
            if (response.status === 429) setError(text.loginRateLimit);
            else if (response.status === 401) {
                if (useRemembered) { setSaved(undefined); setRemember(false); }
                setError(useRemembered ? text.loginSavedExpired : text.loginInvalid);
            } else if (!response.ok || !(await loginStatus()).authenticated) setError(text.loginUnavailable);
            else onLogin();
        } catch { setError(text.loginUnavailable); }
        finally { setBusy(false); }
    }

    async function forget() {
        setBusy(true);
        setError('');
        try {
            if (!(await authAction('forget')).ok) throw new Error('Forget failed');
            setSaved(undefined);
            setRemember(false);
            setUsername('');
            setPassword('');
        } catch { setError(text.loginUnavailable); }
        finally { setBusy(false); }
    }

    return <main className="login-screen">
        <section className="login-card" aria-labelledby="login-heading">
            <div className="login-mark"><Icon name="book" size={26}/></div>
            <h1 id="login-heading">{text.loginTitle}</h1>
            <p className="login-intro">{text.loginIntro}</p>
            <form method="post" onSubmit={submit} autoComplete="on" aria-busy={busy}>
                <label className="login-field">{text.loginUsername}
                    <input name="username" autoComplete="username" autoCapitalize="none" spellCheck={false}
                        required maxLength={1024} value={username} onChange={event => setUsername(event.target.value)}/>
                </label>
                <label className="login-field">{text.loginPassword}
                    <input name="password" type="password" autoComplete="current-password" required={!useRemembered}
                        maxLength={1024} value={password} onChange={event => setPassword(event.target.value)}
                        placeholder={useRemembered ? '••••••••••••' : undefined} aria-describedby={useRemembered ? 'saved-login-hint' : undefined}/>
                </label>
                <div className="login-options">
                    <label className="login-remember"><input type="checkbox" checked={remember} onChange={event => setRemember(event.target.checked)}/>{text.loginRemember}</label>
                    {saved && <button className="login-forget" type="button" disabled={busy} onClick={forget}>{text.loginForget}</button>}
                </div>
                {useRemembered && <p className="login-hint" id="saved-login-hint">{text.loginSavedHint}</p>}
                {error && <p className="login-error" role="alert">{error}</p>}
                <button className="login-submit" type="submit" disabled={busy}>{text.loginSubmit}</button>
            </form>
            <p className="login-config">{text.loginConfigHint} <code>.md/config.json</code></p>
        </section>
    </main>;
}
