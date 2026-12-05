import { Decoration, WidgetType } from '@codemirror/view';

const hidden = Decoration.replace({});
const quote = Decoration.line({ class: 'md-edit-quote' });
const rule = Decoration.line({ class: 'md-edit-rule' });
const code = Decoration.line({ class: 'md-edit-code-line' });
const firstCode = Decoration.line({ class: 'md-edit-code-line md-edit-code-start' });
const lastCode = Decoration.line({ class: 'md-edit-code-line md-edit-code-end' });
const singleCode = Decoration.line({ class: 'md-edit-code-line md-edit-code-start md-edit-code-end' });

class ListMarker extends WidgetType {
    constructor(label) { super(); this.label = label; }
    eq(other) { return this.label === other.label; }
    toDOM(view) {
        const marker = view.dom.ownerDocument.createElement('span');
        marker.textContent = this.label;
        marker.className = 'md-edit-list-marker';
        return marker;
    }
    ignoreEvent() { return false; }
}

function listDepth(list) {
    let depth = 0;
    for (let parent = list.parent; parent; parent = parent.parent) {
        if (parent.name === 'BulletList' || parent.name === 'OrderedList') depth++;
    }
    return depth;
}

function markerLabel(state, node, ordinals, depth) {
    const list = node.parent.parent;
    if (list.name === 'OrderedList') {
        if (!ordinals.has(node.from)) {
            const first = list.getChild('ListItem')?.getChild('ListMark');
            let number = first ? Number.parseInt(state.sliceDoc(first.from, first.to), 10) : 1;
            for (let item = list.firstChild; item; item = item.nextSibling) {
                const mark = item.name === 'ListItem' && item.getChild('ListMark');
                if (mark) ordinals.set(mark.from, number++);
            }
        }
        return `${ordinals.get(node.from) ?? 1}.`;
    }
    return ['•', '◦', '▪'][Math.min(depth, 2)];
}

function decorateListItem(node, state, visible, range, decorateLine, active, ordinals) {
    const marker = node.getChild('ListMark');
    if (!marker) return;
    const depth = listDepth(node.parent);
    const indent = { style: `--md-list-depth: ${depth + 1}` };
    const line = state.doc.lineAt(marker.from);
    const end = marker.to + /^[\t ]*/.exec(state.sliceDoc(marker.to, line.to))[0].length;
    const first = Decoration.line({ class: node.prevSibling ? 'md-edit-list-line md-edit-list-sibling' : 'md-edit-list-line', attributes: indent });
    const continuation = Decoration.line({ class: 'md-edit-list-line', attributes: indent });
    if (line.to >= visible.from && line.from <= visible.to) {
        decorateLine(first, line.from);
        if (end < line.to && !active(state, line.from, end)) {
            range(Decoration.replace({ widget: new ListMarker(markerLabel(state, marker, ordinals, depth)) }), line.from, end);
        }
    }
    for (const paragraph of node.getChildren('Paragraph')) {
        const from = Math.max(line.number + 1, state.doc.lineAt(Math.max(paragraph.from, visible.from)).number);
        const to = state.doc.lineAt(Math.min(paragraph.to, visible.to)).number;
        for (let number = from; number <= to; number++) {
            const next = state.doc.line(number);
            decorateLine(continuation, next.from);
            const whitespace = /^[\t ]+/.exec(next.text)?.[0];
            if (whitespace && !active(state, next.from, next.from + whitespace.length)) range(hidden, next.from, next.from + whitespace.length);
        }
    }
}

export function decorateBlockSyntax(node, state, visible, range, decorateLine, active, ordinals) {
    const { name, from, to } = node;
    const line = state.doc.lineAt(from);
    if (name === 'ListItem') {
        decorateListItem(node, state, visible, range, decorateLine, active, ordinals);
    } else if (name === 'QuoteMark') {
        const end = state.sliceDoc(to, Math.min(line.to, to + 1)) === ' ' ? to + 1 : to;
        if (!active(state, from, end)) range(hidden, from, end);
    } else if (name === 'HorizontalRule') {
        if (!state.selection.ranges.some(selection => selection.from <= to && selection.to >= from)) {
            decorateLine(rule, line.from);
            range(hidden, from, to);
        }
    } else if (name === 'Blockquote' || name === 'FencedCode' || name === 'CodeBlock') {
        const last = state.doc.lineAt(to).number;
        const firstVisible = state.doc.lineAt(Math.max(visible.from, from)).number;
        const lastVisible = state.doc.lineAt(Math.min(visible.to, to)).number;
        for (let number = firstVisible; number <= lastVisible; number++) {
            const decoration = name === 'Blockquote' ? quote : number === line.number && number === last ? singleCode :
                number === line.number ? firstCode : number === last ? lastCode : code;
            decorateLine(decoration, state.doc.line(number).from);
        }
    } else if ((name === 'CodeMark' || name === 'CodeInfo') && node.parent?.name === 'FencedCode') {
        if (!state.selection.ranges.some(selection => selection.from <= line.to && selection.to >= line.from)) range(hidden, from, to);
    }
}
