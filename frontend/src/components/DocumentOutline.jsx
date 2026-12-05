import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from './Icon.jsx';

const outlineLabels = {
    en: { title: 'Document outline', close: 'Close outline', untitled: 'Untitled section' },
    zh: { title: '文档大纲', close: '收起大纲', untitled: '无标题章节' }
};

export function DocumentOutline({ headings, jump, mobile, blocked }) {
    const labels = outlineLabels[document.documentElement.lang === 'zh-CN' ? 'zh' : 'en'];
    const [expanded, setExpanded] = useState(false);
    const open = expanded && !blocked;
    const id = useId();
    const trigger = useRef(null);
    const panel = useRef(null);

    useLayoutEffect(() => {
        if (blocked) setExpanded(false);
        else if (open && !panel.current.contains(document.activeElement)) {
            panel.current.querySelector('.outline-heading')?.focus({ preventScroll: true });
        }
    }, [blocked, open, headings, mobile]);

    useEffect(() => {
        if (!open) return;
        const dismissOutside = event => {
            if (!panel.current?.contains(event.target) && !trigger.current?.contains(event.target)) setExpanded(false);
        };
        document.addEventListener('pointerdown', dismissOutside, true);
        document.addEventListener('focusin', dismissOutside);
        return () => {
            document.removeEventListener('pointerdown', dismissOutside, true);
            document.removeEventListener('focusin', dismissOutside);
        };
    }, [open]);

    function close() {
        setExpanded(false);
        trigger.current?.focus({ preventScroll: true });
    }

    function onKeyDown(event) {
        if (!open || event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
        event.preventDefault();
        close();
    }

    return <>
        <button ref={trigger} type="button" className="outline-edge"
            aria-expanded={open} aria-controls={id} aria-label={labels.title} title={labels.title}
            disabled={blocked} onClick={() => open ? close() : setExpanded(true)} onKeyDown={onKeyDown}>
            <Icon name="outline" size={16}/>
        </button>
        <nav id={id} ref={panel} hidden={!open} className="document-outline" aria-label={labels.title} onKeyDown={onKeyDown}>
            {open && <>
                <div className="outline-header">
                    <span>{labels.title}</span>
                    <button type="button" className="outline-close icon-button" aria-label={labels.close} title={labels.close} onClick={close}>
                        <Icon name="close" size={17}/>
                    </button>
                </div>
                <ul className="outline-list">
                    {headings.map(({ element, label, depth }) => <li key={element.id} style={{ '--outline-depth': depth }}>
                        <button type="button" className="outline-heading" onClick={() => { setExpanded(false); jump(element); }}>
                            <span>{label || labels.untitled}</span>
                        </button>
                    </li>)}
                </ul>
            </>}
        </nav>
    </>;
}
