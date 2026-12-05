import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { RestrictToHorizontalAxis } from '@dnd-kit/abstract/modifiers';
import { Accessibility, PointerActivationConstraints, PointerSensor } from '@dnd-kit/dom';
import { DragDropProvider } from '@dnd-kit/react';
import { isSortable, useSortable } from '@dnd-kit/react/sortable';
import { fileName, itemLabel } from '../reader/session.mjs';
import { Icon } from './Icon.jsx';

const tabSensors = [PointerSensor.configure({
    activationConstraints: event => event.pointerType === 'touch'
        ? [new PointerActivationConstraints.Delay({ value: 250, tolerance: 5 })]
        : [new PointerActivationConstraints.Distance({ value: 5 })]
})];
const horizontalDrag = [RestrictToHorizontalAxis];
// Keep tab semantics and Shift+Arrow shortcuts instead of the default Space-to-lift instructions.
const tabDragPlugins = defaults => defaults.filter(plugin => plugin !== Accessibility);

function DocumentTab({ tab, index, active, sortable, reader, text, openContext }) {
    const { ref, isDragSource } = useSortable({ id: tab.path, index, disabled: !sortable });
    const name = fileName(tab.path);
    return <div ref={ref} className={`tab${active ? ' active' : ''}`} data-path={tab.path} role="tab"
        data-sortable={sortable || undefined} data-dragging={isDragSource || undefined}
        tabIndex={active ? 0 : -1} aria-selected={active} aria-haspopup="menu"
        aria-keyshortcuts={`Shift+F10 ContextMenu${sortable ? ' Shift+ArrowLeft Shift+ArrowRight' : ''}`}
        title={tab.path} onClick={() => reader.select(tab.path)} onContextMenu={event => openContext(event, tab.path)} onKeyDown={event => {
            if (event.target !== event.currentTarget) return;
            if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                openContext(event, tab.path, true);
            } else if (['Enter', ' '].includes(event.key)) {
                event.preventDefault();
                reader.select(tab.path);
            }
        }}>
        <span className="tab-title">{name}</span>
        <button className="tab-close" type="button" aria-label={itemLabel(text, 'closeDocument', name)}
            onClick={event => { event.stopPropagation(); reader.close(tab.path); }}><Icon name="close" size={14}/></button>
    </div>;
}

export function Tabs({ model, reader, text, closeSignal, onMenuChange, onCloseAll }) {
    const strip = useRef(null);
    const toggle = useRef(null);
    const menu = useRef(null);
    const contextMenu = useRef(null);
    const focusAfterClose = useRef(null);
    const sorting = useRef(false);
    const sortFocus = useRef(null);
    const [overflow, setOverflow] = useState(false);
    const [open, setOpen] = useState(false);
    const [context, setContext] = useState(null);
    const { tabs, path } = model;
    const contextIndex = context ? tabs.findIndex(tab => tab.path === context.path) : -1;
    const contextVisible = contextIndex >= 0;
    // A running backend can still supply messages from before the latest viewer build.
    const chinese = document.documentElement.lang === 'zh-CN';
    const closeAllLabel = text.closeAllTabs || (chinese ? '关闭全部页签' : 'Close all tabs');
    const reveal = useRef(false);
    const close = (focus = false) => { setOpen(false); if (focus) toggle.current?.focus({ preventScroll: true }); };

    useLayoutEffect(() => {
        if (sorting.current) return;
        if (sortFocus.current) {
            sortFocus.current.focus();
            sortFocus.current = null;
            return;
        }
        const element = strip.current;
        const active = element.querySelector('.tab.active');
        if (active) {
            const visible = element.getBoundingClientRect();
            const bounds = active.getBoundingClientRect();
            if (bounds.left < visible.left) element.scrollLeft += bounds.left - visible.left;
            else if (bounds.right > visible.right) element.scrollLeft += bounds.right - visible.right;
        }
        if (focusAfterClose.current) {
            (active ?? focusAfterClose.current).focus({ preventScroll: true });
            focusAfterClose.current = null;
        }
    }, [tabs, path, overflow]);
    useLayoutEffect(() => {
        const element = strip.current;
        const measure = () => {
            // dnd-kit puts a temporary placeholder in the strip during a drag.
            if (sorting.current) return;
            const children = [...element.children];
            const width = children.length ? children.at(-1).getBoundingClientRect().right - children[0].getBoundingClientRect().left : 0;
            const style = getComputedStyle(element);
            const required = width + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
            const overflowControl = toggle.current.parentElement;
            const available = element.clientWidth + (overflowControl.hidden ? 0 : overflowControl.offsetWidth);
            const needsOverflow = required > available + 1;
            if (!needsOverflow && overflowControl.contains(document.activeElement)) {
                element.querySelector('.tab.active')?.focus({ preventScroll: true });
            }
            setOverflow(needsOverflow);
        };
        const observer = new ResizeObserver(measure);
        observer.observe(element.parentElement);
        observer.observe(element);
        measure();
        return () => observer.disconnect();
    }, [tabs]);
    useEffect(() => { if (!overflow) close(); }, [overflow]);
    useEffect(() => { if (closeSignal) { close(); setContext(null); } }, [closeSignal]);
    useEffect(() => { if (!contextVisible) setContext(null); }, [contextVisible]);
    useLayoutEffect(() => {
        onMenuChange(open || contextVisible);
        if (open && reveal.current) { menu.current.querySelector('.tabs-overflow-item')?.focus(); reveal.current = false; }
    }, [open, contextVisible, onMenuChange]);
    useLayoutEffect(() => {
        if (!contextVisible) return;
        const element = contextMenu.current;
        const { width, height } = element.getBoundingClientRect();
        const edge = 8;
        element.style.left = `${Math.max(edge, Math.min(context.x, innerWidth - width - edge))}px`;
        element.style.top = `${Math.max(edge, Math.min(context.y, innerHeight - height - edge))}px`;
        element.querySelector('button:enabled')?.focus({ preventScroll: true });
        const outside = event => { if (!element.contains(event.target)) setContext(null); };
        const resize = () => { setContext(null); context.trigger.focus({ preventScroll: true }); };
        document.addEventListener('pointerdown', outside);
        window.addEventListener('resize', resize);
        return () => { document.removeEventListener('pointerdown', outside); window.removeEventListener('resize', resize); };
    }, [context, contextVisible]);
    useEffect(() => {
        if (!open) return;
        const outside = event => { if (!toggle.current.parentElement.contains(event.target)) close(); };
        const escape = event => {
            if (event.key === 'Escape') { event.preventDefault(); close(true); }
        };
        document.addEventListener('pointerdown', outside);
        document.addEventListener('keydown', escape, true);
        return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape, true); };
    }, [open]);

    function openContext(event, tabPath, keyboard = false) {
        event.preventDefault();
        if (sorting.current) return;
        const trigger = event.currentTarget;
        const bounds = keyboard ? trigger.getBoundingClientRect() : null;
        close();
        setContext({ trigger, path: tabPath, x: bounds?.left ?? event.clientX, y: bounds?.bottom ?? event.clientY });
    }
    function contextKeys(event) {
        if (event.key === 'Escape' || event.key === 'Tab') {
            if (event.key === 'Escape') event.preventDefault();
            setContext(null);
            context.trigger.focus({ preventScroll: true });
        } else listKeys(event, 'button:enabled');
    }
    function closeFromContext(scope) {
        setContext(null);
        if (scope === 'all') onCloseAll();
        else {
            focusAfterClose.current = context.trigger;
            reader.closeRelated(context.path, scope);
        }
    }

    function sortWithKeys(event) {
        if (sorting.current) return;
        const { key, target } = event;
        if (event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey && target.matches('.tab') &&
            (key === 'ArrowLeft' || key === 'ArrowRight')) {
            event.preventDefault();
            const index = tabs.findIndex(tab => tab.path === target.dataset.path);
            const next = index + (key === 'ArrowLeft' ? -1 : 1);
            if (index >= 0 && next >= 0 && next < tabs.length) {
                sortFocus.current = target;
                reader.reorder(target.dataset.path, next);
            }
            return;
        }
        listKeys(event, '.tab');
    }
    function endDrag(event) {
        sorting.current = false;
        const { source } = event.operation;
        if (event.canceled || !isSortable(source) || source.initialIndex === source.index) return;
        reader.reorder(source.id, source.index);
    }
    function listKeys(event, selector) {
        const keys = selector === '.tab' ? ['ArrowLeft', 'ArrowRight', 'Home', 'End'] : ['ArrowUp', 'ArrowDown', 'Home', 'End'];
        if (!keys.includes(event.key)) return;
        const items = [...event.currentTarget.querySelectorAll(selector)];
        const item = event.target.closest(selector) ?? event.target.closest('.tabs-overflow-row')?.querySelector(selector);
        const index = items.indexOf(item);
        if (index < 0 || !items.length) return;
        event.preventDefault();
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === keys[0] ? -1 : 1) + items.length) % items.length;
        items[next].focus();
    }
    function closeFromList(event, tabPath) {
        const row = event.currentTarget.closest('.tabs-overflow-row');
        const adjacent = row.nextElementSibling ?? row.previousElementSibling;
        if (!adjacent) {
            close();
            onCloseAll();
            return;
        }
        adjacent.querySelector('.tabs-overflow-item').focus({ preventScroll: true });
        reader.close(tabPath);
    }

    return <>
        <DragDropProvider sensors={tabSensors} modifiers={horizontalDrag} plugins={tabDragPlugins}
            onDragStart={() => { sorting.current = true; }} onDragEnd={endDrag}>
            <div id="tabs" ref={strip} className="tabs" role="tablist" aria-label={text.openDocuments} onKeyDown={sortWithKeys}>
                {tabs.map((tab, index) => <DocumentTab key={tab.path} tab={tab} index={index} active={path === tab.path}
                    sortable={tabs.length > 1} reader={reader} text={text} openContext={openContext}/>)}
            </div>
        </DragDropProvider>
        <div className="tabs-overflow" id="tabs-overflow" hidden={!overflow}>
            <button ref={toggle} className="tabs-overflow-toggle icon-button" id="tabs-overflow-toggle" type="button" aria-label={text.openTabs}
                aria-controls="tabs-overflow-panel" aria-expanded={open && overflow} title={text.openTabs} onClick={event => {
                    if (open) close(); else { reveal.current = event.detail === 0; setOpen(true); }
                }} onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); if (open) menu.current.querySelector('.tabs-overflow-item')?.focus(); else { reveal.current = true; setOpen(true); } } }}>
                <Icon name="down"/>
            </button>
            <div ref={menu} className="tabs-overflow-panel" id="tabs-overflow-panel" aria-labelledby="tabs-overflow-toggle" hidden={!open || !overflow} onBlur={event => {
                    if (!toggle.current.parentElement.contains(event.relatedTarget)) close();
                }}>
                <div className="tabs-overflow-heading">
                    <span>{text.openTabs}</span>
                    <div className="tabs-overflow-actions">
                        <span id="tabs-overflow-count">{tabs.length}</span>
                        <button className="icon-button tabs-close-all" type="button" aria-label={closeAllLabel} onClick={() => {
                            close();
                            onCloseAll();
                        }}><Icon name="close-all-tabs" size={19}/></button>
                        <span className="tabs-close-all-tooltip" aria-hidden="true">{closeAllLabel}</span>
                    </div>
                </div>
                {open && <ul className="tabs-overflow-list" id="tabs-overflow-list" onKeyDown={event => listKeys(event, '.tabs-overflow-item')}>
                    {tabs.map(tab => <li className="tabs-overflow-row" key={tab.path}>
                        <button className="tabs-overflow-item" type="button" data-path={tab.path} title={tab.path}
                            aria-current={tab.path === path ? 'page' : undefined} onClick={() => { close(true); reader.select(tab.path); }}>
                            <span className="tabs-overflow-check">{tab.path === path && <Icon name="check" size={16}/>}</span>
                            <span className="tabs-overflow-label">
                                <span className="tabs-overflow-title" title={fileName(tab.path)}>{fileName(tab.path)}</span>
                                <span className="tabs-overflow-path">{tab.path}</span>
                            </span>
                        </button>
                        <button className="icon-button tabs-overflow-row-close" type="button" aria-label={itemLabel(text, 'closeDocument', fileName(tab.path))}
                            onClick={event => closeFromList(event, tab.path)}><Icon name="close" size={14}/></button>
                    </li>)}
                </ul>}
            </div>
        </div>
        {contextVisible && createPortal(<div ref={contextMenu} className="tab-context-menu library-menu" role="menu"
            aria-label={itemLabel(text, 'actionsFor', fileName(context.path))} onKeyDown={contextKeys}
            onContextMenu={event => event.preventDefault()} onBlur={event => {
                if (!event.currentTarget.contains(event.relatedTarget)) setContext(null);
            }}>
            {[
                ['left', text.closeTabsLeft ?? (chinese ? '关闭左侧页签' : 'Close tabs to the left'), contextIndex === 0],
                ['right', text.closeTabsRight ?? (chinese ? '关闭右侧页签' : 'Close tabs to the right'), contextIndex === tabs.length - 1],
                ['others', text.closeOtherTabs ?? (chinese ? '关闭其他页签' : 'Close other tabs'), tabs.length === 1],
                ['all', closeAllLabel, false]
            ].map(([scope, label, disabled]) => <button className="library-menu-item" key={scope} type="button"
                role="menuitem" tabIndex={-1} disabled={disabled} onClick={() => closeFromContext(scope)}>{label}</button>)}
        </div>, document.body)}
    </>;
}
