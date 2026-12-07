import { EditorSelection, EditorState, Prec } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import { Decoration, Direction, keymap } from '@codemirror/view';

export const headingLevel = name => /^(?:ATX|Setext)Heading([1-6])$/.exec(name)?.[1];
const headingLines = Array.from({ length: 6 }, (_, index) =>
    Decoration.line({ class: `md-edit-heading md-edit-heading-${index + 1}` }));
const hidden = Decoration.replace({});
const muted = Decoration.mark({ class: 'md-edit-muted' });

function atxMarkup(node, state) {
    const [opening, closing] = node.getChildren('HeaderMark');
    const line = state.doc.lineAt(node.from);
    const start = opening.to + /^[\t ]*/.exec(state.sliceDoc(opening.to, line.to))[0].length;
    const end = closing ? closing.from - /[\t ]*$/.exec(state.sliceDoc(start, closing.from))[0].length : line.to;
    return { opening, closing, line, start, end };
}

export function decorateHeading(node, level, state, decorations, atomic) {
    const line = state.doc.lineAt(node.from);
    decorations.push(headingLines[level - 1].range(line.from));
    if (node.name.startsWith('Setext')) {
        const mark = node.getChild('HeaderMark');
        if (mark) decorations.push(muted.range(mark.from, mark.to));
        return;
    }
    const { opening, closing, start, end } = atxMarkup(node, state);
    // Keep freshly typed hashes visible until the heading has text or the caret leaves.
    if (start >= end && state.selection.ranges.some(range => range.head >= opening.from && range.head <= line.to)) return;
    const prefix = hidden.range(opening.from, start);
    decorations.push(prefix);
    atomic.push(prefix);
    if (closing && end < line.to) {
        const suffix = hidden.range(end, line.to);
        decorations.push(suffix);
        atomic.push(suffix);
    }
}

function headingAt(state, position) {
    const line = state.doc.lineAt(position);
    for (let node = syntaxTree(state).resolveInner(position, position === line.to ? -1 : 1); node; node = node.parent) {
        if (node.name.startsWith('ATXHeading')) return node;
    }
    // The cursor can sit before an indented heading, outside the syntax node.
    const offset = /^ {0,3}(?=#)/.exec(line.text)?.[0].length;
    if (offset !== undefined && position < line.from + offset) {
        const node = syntaxTree(state).resolve(line.from + offset, 1);
        if (node.name === 'HeaderMark' && node.parent.name.startsWith('ATXHeading')) return node.parent;
    }
    return null;
}

function visibleHeadingPosition(state, position) {
    const node = headingAt(state, position);
    if (!node) return position;
    const { opening, closing, start, end } = atxMarkup(node, state);
    if (start >= end) return position;
    if (position <= start && (position >= opening.from || node.parent.name === 'Document')) return start;
    return closing && position > end ? end : position;
}

function movePastMarker(view, isSource, forward) {
    const { state } = view;
    const { main, ranges } = state.selection;
    if (view.composing || isSource(state) || !main.empty || ranges.length !== 1) return false;
    if (view.textDirection !== Direction.LTR) return false;
    const node = headingAt(state, main.head);
    if (!node) return false;
    const { opening, closing, line, start, end } = atxMarkup(node, state);
    if (start >= end || (forward ? !closing || main.head !== end : main.head !== start)) return false;
    const from = node.parent.name === 'Document' ? line.from : opening.from;
    const anchor = forward ? Math.min(line.to + 1, state.doc.length) : Math.max(0, from - 1);
    view.dispatch({ selection: { anchor }, userEvent: 'select', scrollIntoView: true });
    return true;
}

function splitHeading(view, isSource) {
    const { state } = view;
    const { main, ranges } = state.selection;
    if (view.composing || isSource(state) || !main.empty || ranges.length !== 1) return false;
    const node = headingAt(state, main.head);
    if (node?.parent.name !== 'Document') return false;
    const { closing, line, start, end } = atxMarkup(node, state);
    if (start >= end) return false;
    if (main.head === start) {
        view.dispatch({ changes: { from: line.from, insert: '\n' }, selection: { anchor: start + 1 },
            userEvent: 'input', scrollIntoView: true });
    } else if (closing && main.head <= end) {
        const suffix = state.sliceDoc(end, line.to);
        const tail = state.sliceDoc(main.head, end);
        view.dispatch({ changes: { from: main.head, to: line.to, insert: suffix + '\n' + tail },
            selection: { anchor: main.head + suffix.length + 1 }, userEvent: 'input', scrollIntoView: true });
    } else return false;
    return true;
}

export function headingEditing(isSource) {
    return [
        EditorState.transactionFilter.of(transaction => {
            if (!transaction.selection || transaction.docChanged || isSource(transaction.startState)) return transaction;
            const selection = transaction.selection;
            const ranges = selection.ranges.map(range => {
                if (!range.empty) return range;
                const head = visibleHeadingPosition(transaction.startState, range.head);
                return head === range.head ? range : EditorSelection.cursor(head, range.assoc);
            });
            if (ranges.every((range, index) => range === selection.ranges[index])) return transaction;
            return [transaction, { selection: EditorSelection.create(ranges, selection.mainIndex) }];
        }),
        Prec.high(keymap.of([
            { key: 'ArrowLeft', run: view => movePastMarker(view, isSource, false) },
            { key: 'ArrowRight', run: view => movePastMarker(view, isSource, true) },
            { key: 'Enter', run: view => splitHeading(view, isSource) },
            {
                key: 'Backspace',
                run(view) {
                    const { state } = view;
                    const { main, ranges } = state.selection;
                    if (view.composing || isSource(state) || !main.empty || ranges.length !== 1) return false;
                    const node = headingAt(state, main.head);
                    if (!node) return false;
                    const { opening, closing, line, start, end } = atxMarkup(node, state);
                    if (main.head !== start || start >= end) return false;
                    const changes = [{ from: opening.from, to: start }];
                    if (closing) changes.push({ from: end, to: line.to });
                    view.dispatch({ changes, selection: { anchor: opening.from }, userEvent: 'delete.backward', scrollIntoView: true });
                    return true;
                }
            }
        ]))
    ];
}
