import { Decoration } from '@codemirror/view';
import { headingLevel } from './headings.js';

const adjacent = [
    Decoration.line({ class: 'md-edit-block-start' }),
    Decoration.line({ class: 'md-edit-block-start md-edit-section-start' })
];
const separator = [
    Decoration.line({ class: 'md-edit-separator' }),
    Decoration.line({ class: 'md-edit-separator md-edit-section-separator' })
];

export function addBlockSpacing(doc, tree, visible, decorateLine) {
    let next = tree.resolve(visible.from, 1);
    while (next.parent && next.parent.name !== 'Document') next = next.parent;
    if (!next.parent) next = tree.topNode.childAfter(visible.from);
    let previous = next?.prevSibling;
    for (; next && next.from <= visible.to; previous = next, next = next.nextSibling) {
        const first = doc.lineAt(next.from);
        if (!previous) continue;
        const gap = first.number - doc.lineAt(previous.to - 1).number - 1;
        const heading = Number(Boolean(headingLevel(next.name)));
        if (gap === 0) decorateLine(adjacent[heading], first.from);
        // Give the paragraph separator its usual height and leave extra lines at full height.
        else if (gap > 0 && first.number > doc.lineAt(visible.from).number) {
            decorateLine(separator[heading], doc.line(first.number - 1).from);
        }
    }
}
