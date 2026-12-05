const paths = {
    menu: 'M4 6h16M4 12h16M4 18h16', left: 'm14 6-6 6 6 6', right: 'm9 6 6 6-6 6', down: 'm6 9 6 6 6-6',
    rename: 'm14.5 6.5 3 3M4 20l4-.8L20 7.2a1.8 1.8 0 0 0-2.5-2.5L4.8 16Z',
    move: 'M20 13v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h4l2 2h7m-6 4h9m-4-4 4 4-4 4',
    history: 'M3 11a9 9 0 1 1 2 6m-2-11v5h5m4-3v4l3 2',
    'panel-left': 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm4 0v16',
    preview: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm10 0v16',
    outline: 'M4 5h16M8 10h12m-8 5h8M4 20h16',
    delete: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 10v7m4-7v7',
    search: 'M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14ZM15 15l5 5',
    close: 'm6 6 12 12M6 18 18 6', check: 'm5 12 4 4 10-10',
    send: 'M12 19V5m-6 6 6-6 6 6', stop: 'M6 6h12v12H6z',
    settings: 'M10 3h4l.6 2.4 1.3.8 2.4-.7 2 3.5-1.8 1.7v1.6l1.8 1.7-2 3.5-2.4-.7-1.3.8L14 20h-4l-.6-2.4-1.3-.8-2.4.7-2-3.5 1.8-1.7v-1.6L3.7 9l2-3.5 2.4.7 1.3-.8L10 3ZM15 11.5a3 3 0 1 0-6 0 3 3 0 0 0 6 0Z',
    logout: 'M10 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h5m4-12 4 4-4 4m-6-4h10',
    share: 'M12 15V3m-4 4 4-4 4 4M7 10H5.5A1.5 1.5 0 0 0 4 11.5v7A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5v-7a1.5 1.5 0 0 0-1.5-1.5H17',
    'external-link': 'M13 5h6v6m0-6-8 8m-1-7H6a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1v-4',
    copy: 'M7 16H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v2M11 8h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2Z',
    'close-all-tabs': 'M4 15.5V5a1 1 0 0 1 1-1h10.5M9 8h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1ZM12 12l4 4m0-4-4 4',
    book: 'M12 6C9 4 6 4 3 5v13c3-1 6-1 9 1 3-2 6-2 9-1V5c-3-1-6-1-9 1Zm0 0v13M6 8l3 .4M6 11l3 .4m6-3 3-.4m-3 3 3-.4'
};

const markdownMark = 'M5.9 15.3V8.7h1.5l2.1 2.7 2.1-2.7h1.5v6.6h-1.5v-4.2l-2.1 2.5-2.1-2.5v4.2ZM16.3 8.7h1.55v3.85h1.65l-2.42 2.85-2.43-2.85h1.65Z';

function MarkdownMark({ transform }) {
    return <path className="markdown-icon-mark" d={markdownMark} fill="currentColor" stroke="none" transform={transform}/>;
}

export function Icon({ name, size = 18, className }) {
    if (name === 'folder-new' || name === 'file-new') {
        return <DocumentIcon folder={name === 'folder-new'} create size={size} className={className}/>;
    }
    if (name === 'more-vertical') {
        return <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
            <circle cx="12" cy="5" r="1.75"/><circle cx="12" cy="12" r="1.75"/><circle cx="12" cy="19" r="1.75"/>
        </svg>;
    }
    return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
        {name === 'rotate' ? <><rect className="landscape-phone" x="8" y="4" width="8" height="16" rx="2"/><path d="M4 12a8 8 0 0 1 2-5.3M3 7l3-.3.3 3M20 12a8 8 0 0 1-2 5.3M21 17l-3 .3-.3-3"/></> : <path d={paths[name]}/>}
    </svg>;
}

export function TreeItemIcon({ folder, open }) {
    return <DocumentIcon folder={folder} open={open} className="tree-item-icon"/>;
}

function DocumentIcon({ folder, open, create, size = 18, className = '' }) {
    return <svg className={`document-icon ${folder ? 'document-folder-icon' : 'document-file-icon'} ${className}`} width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
        <g className="document-icon-shape" transform={create ? 'translate(-1.5 -1.5)' : undefined} stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" strokeLinejoin="round">
            {folder ? <>
                <path className="document-icon-base" d="M3.25 7a1.5 1.5 0 0 1 1.5-1.5h4.2l2 2h7.8a1.5 1.5 0 0 1 1.5 1.5v9.5H3.25Z"/>
                <path className="document-icon-detail" d={open
                    ? 'm3.25 18.5 2.6-7.2a1.2 1.2 0 0 1 1.13-.8h13.7a1 1 0 0 1 .94 1.33l-2.32 6.47a1.1 1.1 0 0 1-1.04.72H4.1a.9.9 0 0 1-.85-.52Z'
                    : 'M3.25 10.5h17v7a1.5 1.5 0 0 1-1.5 1.5h-14a1.5 1.5 0 0 1-1.5-1.5Z'}/>
            </> : <>
                <rect className="document-icon-base" x="3.75" y="3" width="16.5" height="18" rx="1.5"/>
                <MarkdownMark transform="translate(-.65 0)"/>
            </>}
        </g>
        {create && <g className="document-icon-add">
            <circle cx="19" cy="18.75" r="4.2" strokeWidth="1.2"/>
            <path d="M16.75 18.75h4.5M19 16.5V21" fill="none" strokeWidth="1.5" strokeLinecap="round"/>
        </g>}
    </svg>;
}
