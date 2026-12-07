import { useEffect, useState } from 'react';
import { Icon } from '../Icon.jsx';

export default function ConflictPane({ disk, getDraft, t, close, adopt, overwrite }) {
    const [draft] = useState(getDraft);
    const [parts, setParts] = useState(null);
    useEffect(() => {
        let current = true;
        void import('diff').then(({ diffLines }) => {
            if (current) setParts(diffLines(disk, draft, { timeout: 100 }));
        }).catch(() => {});
        return () => { current = false; };
    }, [disk, draft]);
    const render = mode => parts ? parts.filter(part => !part[mode === 'disk' ? 'added' : 'removed']).map((part, index) =>
        <span key={index} className={part.removed ? 'diff-removed' : part.added ? 'diff-added' : undefined}>{part.value}</span>) : mode === 'disk' ? disk : draft;
    return <section className="md-editor-conflict" aria-label={t.compare}>
        <div><strong>{t.compare}</strong><button type="button" onClick={close} aria-label={t.cancel}><Icon name="close" size={16}/></button></div>
        <div className="md-editor-diff"><section><h3>{t.disk}</h3><pre>{render('disk')}</pre></section><section><h3>{t.draft}</h3><pre>{render('draft')}</pre></section></div>
        <div><button type="button" onClick={adopt}>{t.readDisk}</button><button type="button" onClick={overwrite}>{t.saveDraft}</button></div>
    </section>;
}
