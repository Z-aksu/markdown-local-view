import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { readStorage, writeStorage } from './session.mjs';

const hasChanges = edit => Boolean(edit?.dirty || edit?.activeResource?.dirty);
const editingKey = 'markdown-view.editing-document.v1';
const pageStorage = () => window.sessionStorage;
const rememberEditor = path => writeStorage(editingKey, path, pageStorage);

export function useDocumentEditing(reader, path, canEdit) {
    const [edit, setEdit] = useState(null);
    const [prompt, setPrompt] = useState(null);
    const [saving, setSaving] = useState(false);
    const active = useRef(null);
    const pending = useRef(null);
    const [resumePath, setResumePath] = useState(() => readStorage(editingKey, pageStorage));

    const release = useCallback(session => {
        if (!session || active.current !== session) return;
        active.current = null;
        rememberEditor('');
        session.dispose?.();
        setEdit(null);
    }, []);

    const startEditing = useCallback(path => {
        if (active.current) return;
        const session = { path, files: new Map() };
        active.current = session;
        rememberEditor(path);
        setEdit(session);
    }, []);

    useLayoutEffect(() => {
        if (!resumePath) return;
        if (resumePath !== path) {
            rememberEditor('');
            setResumePath(null);
        } else if (canEdit) {
            setResumePath(null);
            startEditing(path);
        }
    }, [resumePath, path, canEdit, startEditing]);

    function finishEditing() {
        if (!edit) return;
        release(edit);
        reader.refreshActive();
    }

    const resolvePrompt = useCallback((change, proceed) => {
        if (pending.current !== change) return;
        pending.current = null;
        setPrompt(null);
        setSaving(false);
        const { session } = change;
        if (active.current !== session || reader.snapshot().path !== session.path) return;
        if (proceed) {
            change.proceed();
            if (reader.snapshot().path !== session.path) {
                release(session);
                return;
            }
        } else change.cancel?.();
        requestAnimationFrame(() => {
            if (active.current !== session) return;
            const input = session.resourceHost?.querySelector('input');
            if (input) input.focus({ preventScroll: true });
            else session.view?.focus();
        });
    }, [reader, release]);

    async function decide(choice) {
        const change = pending.current;
        if (!change || change.saving) return;
        if (choice !== 'save') {
            resolvePrompt(change, choice === 'discard');
            return;
        }
        change.saving = true;
        setSaving(true);
        const saved = await change.session.save?.();
        resolvePrompt(change, saved && !hasChanges(change.session));
    }

    const confirmLeave = useCallback((proceed, cancel) => {
        const session = active.current;
        if (!session || session.path !== reader.snapshot().path) return true;
        if (pending.current) {
            Object.assign(pending.current, { proceed, cancel });
            return false;
        }
        if (!session.saving && !hasChanges(session)) return true;
        const change = { session, proceed, cancel, saving: Boolean(session.saving) };
        pending.current = change;
        setPrompt(session.path);
        setSaving(change.saving);
        if (session.saving) void session.saving.then(saved => {
            if (pending.current !== change) return;
            if (!saved || !hasChanges(session)) resolvePrompt(change, saved);
            else {
                change.saving = false;
                setSaving(false);
            }
        });
        return false;
    }, [reader, resolvePrompt]);

    useLayoutEffect(() => reader.guardDocumentChange((proceed, cancel) => {
        if (!confirmLeave(proceed, cancel)) return false;
        release(active.current);
        return true;
    }), [reader, confirmLeave, release]);

    useEffect(() => {
        const stopProtecting = reader.protectDraftTabs(path => {
            const session = active.current;
            return session?.path === path && (hasChanges(session) || Boolean(session.saving));
        });
        function onMutation(event) {
            const session = active.current;
            const { action, result } = event.detail;
            const from = action === 'delete' ? result.path : result.previousPath;
            if (!session || !from || (session.path !== from &&
                (result.type !== 'directory' || !session.path.startsWith(from + '/')))) return;
            if (pending.current) resolvePrompt(pending.current, false);
            if (action === 'delete') release(session);
            else if (action === 'rename' || action === 'move') {
                session.path = result.path + session.path.slice(from.length);
                rememberEditor(session.path);
            }
        }
        function protectDraft(event) {
            if (!hasChanges(active.current) && !active.current?.saving) return;
            event.preventDefault();
            event.returnValue = true;
        }
        window.addEventListener('md-view:document-mutation', onMutation);
        window.addEventListener('beforeunload', protectDraft);
        return () => {
            stopProtecting();
            window.removeEventListener('md-view:document-mutation', onMutation);
            window.removeEventListener('beforeunload', protectDraft);
            pending.current = null;
            active.current?.dispose?.();
        };
    }, [reader, release, resolvePrompt]);

    return { edit, startEditing, finishEditing, confirmLeave, prompt, saving, decide };
}
