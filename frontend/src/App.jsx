import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Icon } from './components/Icon.jsx';
import { Sidebar } from './components/Sidebar.jsx';
import { Tabs } from './components/Tabs.jsx';
import { DocumentOutline } from './components/DocumentOutline.jsx';
import { ImagePreview, MarkdownPane } from './components/MarkdownPane.jsx';
import { PanelSeparator } from './components/PanelSeparator.jsx';
import { useLandscape, useSidebar } from './reader/layout.js';
import { useReaderPanels } from './reader/panels.js';
import { shareHref } from './reader/session.mjs';
import { useWorkspace } from './reader/workspace.js';

const MarkdownAssistant = memo(lazy(() => import('./components/assistant/MarkdownAssistant.jsx')));
const formModule = () => import('./components/LibraryDialogs.jsx');
const LibraryForm = lazy(() => formModule().then(module => ({ default: module.LibraryForm })));
const RecycleBin = lazy(() => formModule().then(module => ({ default: module.RecycleBin })));

export function App({ reader, text, logout, logoutPending, logoutError }) {
    const model = useSyncExternalStore(reader.subscribe, reader.snapshot);
    const workspace = useWorkspace(reader, model.path, text);
    const content = useRef(null);
    const sidebar = useRef(null);
    const mobileButton = useRef(null);
    const landscapeButton = useRef(null);
    const layout = useSidebar();
    const assistantLauncher = useRef(null);
    const [assistantOpen, setAssistantOpen] = useState(false);
    const [assistantMaximized, setAssistantMaximized] = useState(false);
    const [closeSignal, setCloseSignal] = useState(0);
    const openAssistant = useCallback(() => {
        setCloseSignal(value => value + 1);
        setAssistantOpen(true);
    }, []);
    const toggleAssistantMaximized = useCallback(() => setAssistantMaximized(value => !value), []);
    const closeAssistant = useCallback(() => {
        setAssistantOpen(false);
        setAssistantMaximized(false);
        requestAnimationFrame(() => assistantLauncher.current?.focus({ preventScroll: true }));
    }, []);
    // Hide navigation only for this conversation view; keep the actual sidebar preference intact.
    const focusReading = assistantOpen && Boolean(model.active);
    const sidebarCollapsed = focusReading || layout.collapsed;
    const panels = useReaderPanels({ mobile: layout.mobile, collapsed: sidebarCollapsed, assistantOpen, assistantMaximized, closeAssistant,
        collapseSidebar: () => {
            layout.setCollapsed(true);
            requestAnimationFrame(() => document.getElementById('content-sidebar-toggle')?.focus({ preventScroll: true }));
        }
    });
    const [image, setImage] = useState(null);
    const [tabsOpen, setTabsOpen] = useState(false);
    const [outline, setOutline] = useState(null);
    const landscape = useLandscape({ ...layout, content, reader, text, button: landscapeButton, blocked: image || workspace.form || workspace.trash || tabsOpen });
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
    const collapseMobile = () => {
        layout.setCollapsed(true);
        mobileButton.current?.focus({ preventScroll: true });
    };
    const openFile = path => {
        reader.select(path);
        if (layout.mobile) collapseMobile();
    };
    useEffect(() => {
        if (!layout.mobile || sidebarCollapsed || workspace.form || workspace.trash || image || tabsOpen) return;
        const escape = event => {
            if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); collapseMobile(); }
        };
        document.addEventListener('keydown', escape);
        return () => document.removeEventListener('keydown', escape);
    }, [layout.mobile, sidebarCollapsed, layout.setCollapsed, workspace.form, workspace.trash, image, tabsOpen]);

    const closeAllTabs = () => {
        reader.closeAll();
        const focusTarget = layout.mobile ? mobileButton.current
            : document.getElementById(layout.collapsed ? 'content-sidebar-toggle' : 'sidebar-toggle');
        focusTarget?.focus({ preventScroll: true });
    };

    const rotationLabel = landscape.active ? text.exitLandscape : text.enterLandscape;
    const showOutline = outline && outline.tab === model.active && outline.headings.length > 0
        && !assistantMaximized && (!layout.mobile || !focusReading);
    const blockOutline = Boolean(image || workspace.form || workspace.trash || tabsOpen || (layout.mobile && !sidebarCollapsed));
    return <>
        <div className={`container${sidebarCollapsed ? ' sidebar-collapsed' : ''}${landscape.active ? ' landscape-reading' : ''}${animate ? '' : ' layout-starting'}${panels.resizing ? ' panels-resizing' : ''}${panels.docked ? ' assistant-docked' : ''}`}
            style={panels.style}>
            <Sidebar sidebar={sidebar} layout={{ ...layout, collapsed: sidebarCollapsed }} workspace={workspace} hideSearch={landscape.active} path={model.path} openFile={openFile} text={text}
                logout={logout} logoutPending={logoutPending}/>
            <PanelSeparator side="left" label={text.resizeSidebar} hint={text.releaseToCollapse} panel="sidebar" resize={panels.separator('left')}/>
            <div className="reading-area">
                <main className="content" ref={content}>
                    <div className="content-toolbar" hidden={focusReading}>
                        <button ref={mobileButton} id="mobile-menu-toggle" type="button" className="mobile-menu-toggle icon-button" aria-label={layout.collapsed ? text.openMenu : text.closeMenu}
                            aria-controls="sidebar" aria-expanded={!layout.collapsed} onClick={() => layout.setCollapsed(!layout.collapsed)}><Icon name="menu"/><span className="mobile-menu-label">{text.menu}</span></button>
                        <button id="content-sidebar-toggle" type="button" className="content-sidebar-toggle icon-button" aria-label={text.expandSidebar} aria-controls="sidebar" aria-expanded={!layout.collapsed}
                            onClick={() => { layout.setCollapsed(false); requestAnimationFrame(() => document.getElementById('sidebar-toggle')?.focus({ preventScroll: true })); }}><Icon name="right"/></button>
                        <Tabs model={model} reader={reader} text={text} closeSignal={closeSignal} onMenuChange={setTabsOpen} onCloseAll={closeAllTabs}/>
                        {model.active && <a className="share-document icon-button" href={logout ? `/api/share-link?${new URLSearchParams({ path: model.active.path })}` : shareHref(model.active.path)} target="_blank" rel="noopener noreferrer"
                            aria-label={text.shareDocument} title={text.shareDocument}>
                            <Icon name="share"/><span className="share-document-label">{text.share}</span>
                        </a>}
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
                    <MarkdownPane documentState={model} reader={reader} content={content} text={text} showImage={setImage} onOutlineChange={setOutline}/>
                </main>
                {showOutline && <DocumentOutline key={model.path} headings={outline.headings} jump={outline.jump} mobile={layout.mobile}
                    blocked={blockOutline}/>}
            </div>
            {panels.docked && <PanelSeparator side="right" label={text.resizeAssistant} hint={text.releaseToCollapse}
                panel="mda-panel" resize={panels.separator('right')}/>}
            {logout && <Suspense fallback={null}>
                <MarkdownAssistant path={model.active?.status === 'ready' ? model.active.path : null} launcher={assistantLauncher}
                    open={assistantOpen} onOpen={openAssistant} onClose={closeAssistant} docked={panels.docked} focusReading={focusReading}
                    maximized={assistantMaximized} onToggleMaximized={toggleAssistantMaximized}/>
            </Suspense>}
        </div>
        <div className={`sidebar-backdrop${sidebarCollapsed ? '' : ' visible'}`} id="sidebar-backdrop" aria-hidden={true} onClick={collapseMobile}/>
        <ImagePreview image={image} close={closeImage} text={text}/>
        <Suspense fallback={null}>
            {workspace.form && <LibraryForm key={`${workspace.form.action}:${workspace.form.type}:${workspace.form.path}`} form={workspace.form} workspace={workspace} text={text}/>}
            {workspace.trash && <RecycleBin workspace={workspace} text={text}/>}
        </Suspense>
        {logoutError && <div className="logout-error library-status error" role="alert">{text.logoutError}</div>}
        <div className={`library-status${workspace.status?.error ? ' error' : ''}`} id="library-status" role="status" aria-live="polite">{workspace.status?.message}</div>
    </>;
}
