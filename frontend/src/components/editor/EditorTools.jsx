import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../Icon.jsx';

const styles = [['italic'], ['strike'], ['inlineCode', 'code']];
const blocks = [['bullets'], ['numbers'], ['task'], ['quote']];
const insertions = [['link'], ['rule']];
const dimensions = [1, 2, 3, 4, 5, 6];

export default function EditorTools({ t, disabled, onFormat, onImage }) {
    const [open, setOpen] = useState(null);
    const [columns, setColumns] = useState(3);
    const [rows, setRows] = useState(2);
    const root = useRef(null);
    const trigger = useRef(null);
    const panel = useRef(null);
    const id = useId();
    const expanded = disabled ? null : open;

    useLayoutEffect(() => {
        if (disabled) setOpen(null);
        else if (expanded) panel.current?.querySelector('button, select')?.focus({ preventScroll: true });
    }, [disabled, expanded]);

    useEffect(() => {
        if (!expanded) return;
        const dismiss = event => { if (!root.current?.contains(event.target)) setOpen(null); };
        const resize = new ResizeObserver(() => {
            if (!trigger.current?.getClientRects().length) setOpen(null);
        });
        if (root.current) resize.observe(root.current);
        document.addEventListener('pointerdown', dismiss, true);
        document.addEventListener('focusin', dismiss);
        return () => {
            resize.disconnect();
            document.removeEventListener('pointerdown', dismiss, true);
            document.removeEventListener('focusin', dismiss);
        };
    }, [expanded]);

    function apply(command, value) {
        setOpen(null);
        onFormat(command, value);
    }

    const formatButton = ([command, icon = command], { label, overflow } = {}) => <button key={command} type="button"
        className={overflow ? 'md-editor-extra' : undefined} aria-label={t[command]} title={t[command]} disabled={disabled} onClick={() => apply(command)}>
        <Icon name={icon} size={17}/>{label && <span>{t[command]}</span>}
    </button>;

    function menuButton(menu, icon, className) {
        return <button type="button" className={className} aria-label={t[menu]} title={t[menu]} disabled={disabled}
            aria-expanded={expanded === menu} aria-controls={expanded === menu ? id : undefined} onClick={event => {
                trigger.current = event.currentTarget;
                setOpen(expanded === menu ? null : menu);
            }}>
            <Icon name={icon} size={17}/>{menu === 'heading' && <Icon name="down" size={10}/>}
        </button>;
    }

    return <div ref={root} className="md-editor-tools" role="group" aria-label={t.formatTools}
        onKeyDown={event => {
            if (!expanded || event.key !== 'Escape' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            setOpen(null);
            trigger.current?.focus({ preventScroll: true });
        }}>
        <div className="md-editor-tool-group">
            {menuButton('heading', 'heading')}
            {formatButton(['bold'])}
            {styles.map(tool => formatButton(tool, { overflow: true }))}
        </div>
        <div className="md-editor-tool-group md-editor-extra">
            {blocks.map(tool => formatButton(tool))}
        </div>
        <div className="md-editor-tool-group">
            {formatButton(['codeBlock', 'code-block'])}
            {menuButton('table', 'table')}
            {formatButton(insertions[0], { overflow: true })}
            <button type="button" className="md-editor-insert" disabled={disabled} aria-label={t.insert} title={t.insert}
                onClick={() => { setOpen(null); onImage(); }}><span className="md-editor-paperclip" aria-hidden="true"/></button>
            {formatButton(insertions[1], { overflow: true })}
        </div>
        {menuButton('moreTools', 'more', 'md-editor-more')}
        {expanded && <div id={id} ref={panel} className="md-editor-tool-panel" role="group" aria-label={t[expanded]}
            style={{ '--editor-tool-offset': `${trigger.current?.offsetLeft ?? 0}px` }}>
            {expanded === 'heading' && [0, 1, 2, 3, 4, 5, 6].map(level => <button key={level} type="button" onClick={() => apply('heading', level)}>
                <span aria-hidden="true">{level ? `H${level}` : '¶'}</span>{level ? t.headingLevel.replace('{level}', level) : t.paragraph}
            </button>)}
            {expanded === 'table' && <form onSubmit={event => { event.preventDefault(); apply('table', { columns, rows }); }}>
                <label htmlFor={`${id}-columns`}>{t.tableColumns}</label><select id={`${id}-columns`} value={columns} onChange={event => setColumns(Number(event.target.value))}>
                    {dimensions.slice(1).map(number => <option key={number}>{number}</option>)}
                </select>
                <label htmlFor={`${id}-rows`}>{t.tableRows}</label><select id={`${id}-rows`} value={rows} onChange={event => setRows(Number(event.target.value))}>
                    {dimensions.map(number => <option key={number}>{number}</option>)}
                </select>
                <button type="submit">{t.insertTable}</button>
            </form>}
            {expanded === 'moreTools' && [...styles, ...blocks, ...insertions].map(tool => formatButton(tool, { label: true }))}
        </div>}
    </div>;
}
