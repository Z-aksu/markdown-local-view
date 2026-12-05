import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Icon } from './components/Icon.jsx';
import { Sidebar } from './components/Sidebar.jsx';
import { Tabs } from './components/Tabs.jsx';
import { DocumentOutline } from './components/DocumentOutline.jsx';
import { ImagePreview, MarkdownPane } from './components/MarkdownPane.jsx';
import { PanelSeparator } from './components/PanelSeparator.jsx';
import { UnsavedDocumentDialog } from './components/UnsavedDocumentDialog.jsx';
import { useLandscape, useSidebar } from './reader/layout.js';
import { useDocumentEditing } from './reader/document-editing.js';
import { useEditorLayout } from './reader/editor-layout.js';
import { readDocumentPosition } from './reader/document-position.js';
import { useReaderPanels } from './reader/panels.js';
import { fileName, shareHref } from './reader/session.mjs';
import { useWorkspace } from './reader/workspace.js';

const Editor = lazy(() => import('./components/editor/MarkdownEditor.jsx'));
const MarkdownAssistant = memo(lazy(() => import('./components/assistant/MarkdownAssistant.jsx')));
const formModule = () => import('./components/LibraryDialogs.jsx');
const LibraryForm = lazy(() => formModule().then(module => ({ default: module.LibraryForm })));
const RecycleBin = lazy(() => formModule().then(module => ({ default: module.RecycleBin })));

export function App({ reader, text, logout, logoutPending, logoutError }) {
    const model = useSyncExternalStore(reader.subscribe, reader.snapshot);
    const workspace = useWorkspace(reader, model.path, text);
    const content = useRef(null);
    const editorToolbar = useRef(null);
    const topToolbar = useRef(null);
    const editButton = useRef(null);
    const viewport = useRef(null);
    const canEditHere = Boolean(workspace.capability.edit && model.active?.status === 'ready' &&
        /\.(?:md|markdown|mdown|mkdn|mkd|mdwn)$/i.test(model.path));
    const { edit, startEditing, finishEditing, confirmLeave, prompt, saving, decide } = useDocumentEditing(reader, model.path, canEditHere);
    const [visibleEditor, setVisibleEditor] = useState(null);
    const [draft, setDraft] = useState(null);
    const activeEdit = edit?.path === model.path ? edit : null;
    const mountEditor = activeEdit && model.active?.status === 'ready';
    const showEditor = mountEditor && visibleEditor === activeEdit;
    const getEditPosition = useCallback(() => readDocumentPosition(content.current), []);
    const publishDraft = useCallback((session, value) => setDraft(value ? { session, ...value } : null), []);

    useLayoutEffect(() => {
        if (activeEdit) return;
        if (visibleEditor) setVisibleEditor(null);
        if (draft) setDraft(null);
    }, [activeEdit, draft, visibleEditor]);

    const sidebar = useRef(null);
    const fileButton = useRef(null);
    const landscapeButton = useRef(null);
    const layout = useSidebar();
    const assistantLauncher = useRef(null);
    const [assistantOpen, setAssistantOpen] = useState(false);
    const [assistantMaximized, setAssistantMaximized] = useState(false);
    const [drawerOpen, setDrawerOpen] = useState(false);
    const [closeSignal, setCloseSignal] = useState(0);
    const readingPosition = useRef(null);
    const readingScrollOnEdit = useRef(null);
    const rememberReadingPosition = useCallback(() => {
        const scroll = content.current;
        const article = scroll?.querySelector('.markdown-document');
        if (!scroll?.scrollTop || !article) return;
        // Keep the same block in view when opening or closing a panel reflows the article.
        const top = scroll.getBoundingClientRect().top;
        for (const element of article.children) {
            const bounds = element.getBoundingClientRect();
            if (bounds.bottom <= top) continue;
            readingPosition.current = { tab: reader.snapshot().active, element, offset: bounds.top - top };
            break;
        }
    }, [reader]);
    const editorLayout = useEditorLayout(viewport, showEditor ? activeEdit : null, rememberReadingPosition);
    const { split: splitEditor, sideBySide } = editorLayout;
    const draftPreview = showEditor && draft?.session === activeEdit ? draft : undefined;
    const revealEditor = useCallback(session => {
        rememberReadingPosition();
        readingScrollOnEdit.current = { scrollTop: content.current.scrollTop };
        setVisibleEditor(session);
    }, [rememberReadingPosition]);
    useLayoutEffect(() => {
        const position = readingPosition.current;
        readingPosition.current = null;
        if (!position || position.tab !== model.active || !position.element.isConnected) return;
        const scroll = content.current;
        const block = position.element.getBoundingClientRect();
        const offset = Math.max(position.offset, -block.height);
        scroll.scrollTop += block.top - scroll.getBoundingClientRect().top - offset;
    });
    useLayoutEffect(() => {
        if (splitEditor) return;
        const entry = readingScrollOnEdit.current;
        readingScrollOnEdit.current = null;
        const scroll = content.current;
        // Width changes can round the restored block offset slightly differently on each round trip.
        if (entry?.returning && model.active && Math.abs(scroll.scrollTop - entry.scrollTop) <= 3) {
            scroll.scrollTop = entry.scrollTop;
            reader.saveScroll(model.active, scroll.scrollTop);
        }
    }, [splitEditor, model.active, reader]);
    const closeAssistant = useCallback((restoreFocus = true) => {
        rememberReadingPosition();
        setAssistantOpen(false);
        setAssistantMaximized(false);
        if (restoreFocus) requestAnimationFrame(() => assistantLauncher.current?.focus({ preventScroll: true }));
    }, [rememberReadingPosition]);
    const panels = useReaderPanels({ mobile: layout.mobile, collapsed: layout.collapsed || splitEditor, assistantOpen: assistantMaximized, assistantMaximized, closeAssistant,
        collapseSidebar: () => {
            rememberReadingPosition();
            layout.setCollapsed(true);
            fileButton.current?.focus({ preventScroll: true });
        }
    });
    const sidebarDrawer = panels.drawer || splitEditor;
    const sidebarCollapsed = splitEditor || (panels.drawer && !layout.mobile ? !drawerOpen : layout.collapsed);
    const drawerVisible = sidebarDrawer && !sidebarCollapsed;
    const conversationView = panels.single || assistantMaximized;
    useEffect(() => { if (!panels.drawer || layout.mobile) setDrawerOpen(false); }, [panels.drawer, layout.mobile]);
    const [image, setImage] = useState(null);
    const [tabsOpen, setTabsOpen] = useState(false);
    const [outline, setOutline] = useState(null);
    const landscape = useLandscape({ ...layout, content, reader, text, button: landscapeButton, blocked: image || prompt || workspace.form || workspace.trash || tabsOpen || drawerVisible });
    const [animate, setAnimate] = useState(false);
    useEffect(() => {
        const frame = requestAnimationFrame(() => setAnimate(true));
        return () => cancelAnimationFrame(frame);
    }, []);
    useEffect(() => {
        // Idle-warm the small dialog chunk only in editable workspaces.
        if (!workspace.capability.create) return;
        const preload = () => { void formModule().catch(() => {}); };
        if (window.requestIdleCallback) {
            const job = requestIdleCallback(preload, { timeout: 1500 });
            return () => cancelIdleCallback(job);
        }
        const timer = setTimeout(preload, 800);
        return () => clearTimeout(timer);
    }, [workspace.capability.create]);
    const previousImage = useRef(null);
    useLayoutEffect(() => {
        if (image) previousImage.current = image;
        else if (previousImage.current) {
            previousImage.current.focus({ preventScroll: true });
            previousImage.current = null;
        }
    }, [image]);
    const closeImage = useCallback(() => setImage(null), []);
    const closeDrawer = useCallback((focus = true) => {
        if (layout.mobile) layout.setCollapsed(true);
        else setDrawerOpen(false);
        if (focus) fileButton.current?.focus({ preventScroll: true });
    }, [layout.mobile, layout.setCollapsed]);
    const toggleSidebar = () => {
        if (drawerVisible) { closeDrawer(); return; }
        setCloseSignal(value => value + 1);
        if (sidebarDrawer) {
            if (layout.mobile) layout.setCollapsed(false);
            else setDrawerOpen(true);
            requestAnimationFrame(() => sidebar.current?.querySelector('.sidebar-toggle')?.focus({ preventScroll: true }));
        } else {
            rememberReadingPosition();
            layout.setCollapsed(!layout.collapsed);
        }
    };
    const openAssistant = () => {
        rememberReadingPosition();
        if (drawerVisible) closeDrawer(false);
        setCloseSignal(value => value + 1);
        setAssistantOpen(true);
    };
    const toggleAssistantMaximized = () => {
        rememberReadingPosition();
        if (drawerVisible) closeDrawer(false);
        setAssistantMaximized(value => !value);
    };
    const openFile = path => {
        reader.select(path);
        if (drawerVisible) closeDrawer();
    };
    const shareDocument = path => {
        const href = logout ? `/api/share-link?${new URLSearchParams({ path })}` : shareHref(path);
        window.open(href, '_blank', 'noopener,noreferrer');
    };
    const copyDocumentPath = workspace.capability.copyPath ? workspace.copyDocumentPath : undefined;
    useEffect(() => {
        if (!drawerVisible || workspace.form || workspace.trash || image || tabsOpen || prompt) return;
        const escape = event => {
            if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing) { event.preventDefault(); closeDrawer(); }
        };
        document.addEventListener('keydown', escape);
        return () => document.removeEventListener('keydown', escape);
    }, [drawerVisible, closeDrawer, workspace.form, workspace.trash, image, tabsOpen, prompt]);

    const closeAllTabs = () => {
        reader.closeAll();
        fileButton.current?.focus({ preventScroll: true });
    };

    const rotationLabel = landscape.active ? text.exitLandscape : text.enterLandscape;
    const showOutline = !showEditor && !conversationView && outline && outline.tab === model.active && outline.headings.length > 0;
    const blockOutline = Boolean(image || workspace.form || workspace.trash || tabsOpen || drawerVisible);
    const sidebarLabel = sidebarDrawer ? (sidebarCollapsed ? text.openMenu : text.closeMenu)
        : (sidebarCollapsed ? text.expandSidebar : text.collapseSidebar);
    const chinese = document.documentElement.lang === 'zh-CN';
    const readingLabel = text.readingMode ?? (chinese ? '阅读模式' : 'Reading mode');
    const editLabel = text.editAction ?? (chinese ? '编辑' : 'Edit');
    return <>
        <div className="library-viewer">
            <div className="content-toolbar" ref={topToolbar} inert={assistantMaximized}>
                {!splitEditor && <button ref={fileButton} id="file-sidebar-toggle" type="button" className="file-sidebar-toggle icon-button" aria-label={sidebarLabel}
                    aria-controls="sidebar" aria-expanded={!sidebarCollapsed} title={sidebarLabel} onClick={toggleSidebar}>
                    <Icon name="panel-left"/><span>{text.files ?? text.menu}</span>
                </button>}
                <Tabs model={model} reader={reader} text={text} closeSignal={closeSignal} onMenuChange={setTabsOpen} onCloseAll={closeAllTabs} hidden={splitEditor}
                    compact={panels.single} copyDocumentPath={copyDocumentPath} shareDocument={shareDocument}
                    onSelect={path => { if (drawerVisible) closeDrawer(false); reader.select(path); }}/>
                {splitEditor && <span className="editing-document-name" title={model.path}>{fileName(model.path)}</span>}
                <button ref={landscapeButton} id="landscape-toggle" className="landscape-toggle icon-button" type="button" aria-label={rotationLabel} title={rotationLabel}
                    aria-pressed={landscape.active} aria-busy={landscape.busy} disabled={landscape.busy && !landscape.active}
                    aria-describedby={landscape.hint ? 'landscape-hint-text' : undefined} onClick={() => { setCloseSignal(value => value + 1); void landscape.toggle(); }}>
                    <Icon name="rotate" size={20}/><span className="landscape-toggle-label">{landscape.active ? text.exit : text.landscape}</span>
                </button>
                <div className="landscape-hint" id="landscape-hint" hidden={!landscape.hint}>
                    <span id="landscape-hint-text" role="status" aria-live="polite" aria-atomic="true">{landscape.hint}</span>
                    <button className="landscape-hint-close icon-button" id="landscape-hint-close" type="button" aria-label={text.dismissRotation} onClick={landscape.dismiss}>×</button>
                </div>
            </div>
            <div className={`container${sidebarCollapsed ? ' sidebar-collapsed' : ''}${landscape.active ? ' landscape-reading' : ''}${animate ? '' : ' layout-starting'}${panels.resizing ? ' panels-resizing' : ''}${assistantOpen ? ' assistant-open' : ''}${sidebarDrawer ? ' sidebar-drawer' : ''}${conversationView ? ' assistant-only' : ''}`}
                data-editing={splitEditor || undefined}
                style={panels.style}>
                <Sidebar sidebar={sidebar} collapsed={sidebarCollapsed} closeDrawer={sidebarDrawer ? () => closeDrawer() : undefined}
                    workspace={workspace} hideSearch={landscape.active} path={model.path} openFile={openFile} text={text}
                    copyDocumentPath={copyDocumentPath} shareDocument={shareDocument} logout={logout} logoutPending={logoutPending}/>
                {!sidebarDrawer && <PanelSeparator side="left" label={text.resizeSidebar} hint={text.releaseToCollapse} panel="sidebar" resize={panels.separator('left')}/>}
                <div className="reading-area" data-editable={canEditHere || undefined} inert={conversationView || drawerVisible}>
                    {canEditHere && <div className="document-actions" ref={editorToolbar}>
                        {!showEditor && <span className="document-mode-label"><Icon name="book" size={15}/>{readingLabel}</span>}
                    </div>}
                    <div className="document-viewport" ref={viewport} data-split={splitEditor ? (sideBySide ? 'side-by-side' : 'stacked') : undefined}
                        style={{ '--editor-pane-width': `${editorLayout.left}px` }}>
                        <main id="document-preview" className="content" ref={content} tabIndex={splitEditor ? 0 : undefined}
                            aria-label={splitEditor ? text.documentPreview : undefined}>
                            <MarkdownPane documentState={model} reader={reader} content={content} text={text} showImage={setImage} onOutlineChange={setOutline}
                                draft={draftPreview} previewing={splitEditor} editBlank={canEditHere && !showEditor ? startEditing : undefined} editing={Boolean(mountEditor)}/>
                            {splitEditor && draftPreview?.failed && <div className="document-preview-error" role="status">{text.previewFailed}</div>}
                        </main>
                        {splitEditor && !sideBySide && <div className="document-stacked-preview-label" aria-hidden="true">{text.documentPreview}</div>}
                        {splitEditor && sideBySide && <div className="document-preview-divider" role="separator" aria-label={text.resizePreview}
                            aria-orientation="vertical" aria-controls="document-preview" tabIndex={0} {...editorLayout.separator}/>}
                        {canEditHere && !showEditor && <button ref={editButton} type="button" className="icon-button document-floating-action"
                            aria-label={text.editDocument} title={text.editDocument} aria-busy={Boolean(mountEditor)} aria-disabled={Boolean(mountEditor)}
                            onClick={() => { if (!mountEditor) startEditing(model.path); }}>
                            <Icon name="rename" size={18}/><span>{editLabel}</span>
                        </button>}
                        {mountEditor && <section className="md-editor-stage" data-visible={Boolean(showEditor)}
                            inert={!showEditor}>
                            <Suspense fallback={null}>
                                <Editor key={model.path} session={activeEdit} tab={model.active} reader={reader} visible={showEditor} toolbar={editorToolbar}
                                    viewport={viewport} topToolbar={topToolbar} publishDraft={publishDraft} previewLabel={sideBySide ? text.documentPreview : undefined}
                                    getEditPosition={getEditPosition} onReady={revealEditor} confirmLeave={confirmLeave} onClose={() => {
                                        rememberReadingPosition();
                                        if (readingScrollOnEdit.current) readingScrollOnEdit.current.returning = true;
                                        finishEditing();
                                        requestAnimationFrame(() => editButton.current?.focus({ preventScroll: true }));
                                    }}/>
                            </Suspense>
                        </section>}
                        {showOutline && <DocumentOutline key={model.path} headings={outline.headings} jump={outline.jump} mobile={layout.mobile}
                            blocked={blockOutline}/>}
                    </div>
                </div>
                {logout && <Suspense fallback={null}>
                    <MarkdownAssistant path={model.active?.status === 'ready' ? model.active.path : null} documentPath={model.path}
                        documentStatus={model.active?.status} launcher={assistantLauncher}
                        open={assistantOpen} onOpen={openAssistant}
                        onClose={closeAssistant} blocked={Boolean(drawerVisible || image || prompt || workspace.form || workspace.trash)}
                        maximized={assistantMaximized} onToggleMaximized={toggleAssistantMaximized}/>
                </Suspense>}
                {sidebarDrawer && <div className={`sidebar-backdrop${drawerVisible ? ' visible' : ''}`} id="sidebar-backdrop"
                    aria-hidden={true} onClick={() => closeDrawer()}/>}
            </div>
        </div>
        {prompt && <UnsavedDocumentDialog path={prompt} text={text} saving={saving} decide={decide}/>}
        <ImagePreview image={image} close={closeImage} text={text}/>
        <Suspense fallback={null}>
            {workspace.form && <LibraryForm key={`${workspace.form.action}:${workspace.form.type}:${workspace.form.path}`} form={workspace.form} workspace={workspace} text={text}/>}
            {workspace.trash && <RecycleBin workspace={workspace} text={text}/>}
        </Suspense>
        {logoutError && <div className="logout-error library-status error" role="alert">{text.logoutError}</div>}
        <div className={`library-status${workspace.status?.error ? ' error' : ''}`} id="library-status" role="status" aria-live="polite">{workspace.status?.message}</div>
    </>;
}
