export function PanelSeparator({ side, label, hint, panel, resize, blocked }) {
    const { active, hintY, controls } = resize;
    return <div id={side === 'left' ? 'drag-resizer' : 'assistant-resizer'} className={`resizer resizer--${side}`}
        data-resizing={active ? '' : undefined} data-collapse-ready={hintY === null ? undefined : ''}
        role="separator" aria-label={label} aria-controls={panel} aria-orientation="vertical" tabIndex={0} inert={blocked}
        aria-valuetext={hintY === null ? undefined : hint} {...controls}>
        {hintY !== null && <span className="resizer-hint" style={{ '--hint-y': `${hintY}px` }} aria-hidden="true">{hint}</span>}
    </div>;
}
