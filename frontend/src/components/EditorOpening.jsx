import { fileName } from '../reader/session.mjs';

export function EditorOpening({ path, failed, onRetry, onExit, text }) {
    const chinese = document.documentElement.lang === 'zh-CN';
    const loading = chinese ? '正在打开编辑器…' : 'Opening editor…';
    const exit = chinese ? '退出编辑' : 'Exit editing';
    return <div className="library-viewer editor-opening">
        <div className="content-toolbar">
            <span className="editing-document-name" title={path}>{fileName(path)}</span>
            {onExit && <button type="button" className="icon-button document-edit-button" onClick={onExit}>{exit}</button>}
        </div>
        <main className={failed ? 'error-state' : 'loading-state'} role={failed ? 'alert' : 'status'}>
            {failed ? <>{text.loadContentError}<button type="button" className="retry-button" onClick={onRetry}>{text.retry}</button></>
                : <><span className="loading-spinner" aria-hidden="true"/>{loading}</>}
        </main>
    </div>;
}
