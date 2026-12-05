import { Decoration } from '@codemirror/view';
import { headingLevel } from './headings.js';

const adjacent = [
    Decoration.line({ class: 'md-edit-block-start' }),
    Decoration.line({ class: 'md-edit-block-start md-edit-section-start' })
];
const collapsed = Decoration.line({ class: 'md-edit-separator', attributes: { style: '--md-separator-height: 0px' } });

export function addBlockSpacing(doc, tree, visible, decorateLine, source = false) {
    let next = tree.resolve(visible.from, 1);
    while (next.parent && next.parent.name !== 'Document') next = next.parent;
    if (!next.parent) next = tree.topNode.childAfter(visible.from);
    let previous = next?.prevSibling;
    for (; next && next.from <= visible.to; previous = next, next = next.nextSibling) {
        const first = doc.lineAt(next.from);
        const last = previous && doc.lineAt(previous.to - 1);
        const gap = first.number - (last?.number ?? 0) - 1;
        if (gap < 0) continue;
        const heading = Boolean(headingLevel(next.name));
        if (!gap) {
            if (previous && !source) decorateLine(adjacent[Number(heading)], first.from);
            continue;
        }
        const height = previous ? `calc(var(--markdown-${heading ? 'section' : 'block'}-gap) / ${gap})` : '0px';
        const separator = previous ? Decoration.line({ class: 'md-edit-separator', attributes: { style: `--md-separator-height: ${height}` } }) : collapsed;
        const from = Math.max(first.number - gap, doc.lineAt(visible.from).number);
        for (let number = from; number < first.number; number++) decorateLine(separator, doc.line(number).from);
    }
    // Trailing blank lines use the same visual gutter as the end of the reader.
    if (!next && previous && tree.length === doc.length) {
        const from = Math.max(doc.lineAt(previous.to - 1).number + 1, doc.lineAt(visible.from).number);
        const to = doc.lineAt(visible.to).number;
        for (let number = from; number <= to; number++) {
            const line = doc.line(number);
            if (!line.text.trim()) decorateLine(collapsed, line.from);
        }
    }
}
