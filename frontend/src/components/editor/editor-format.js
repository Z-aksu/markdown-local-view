import { isolateHistory } from '@codemirror/commands';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { escapeResourceLabel } from './resources.js';

const inlineFormats = {
    bold: ['**', 'StrongEmphasis', 'EmphasisMark'], italic: ['*', 'Emphasis', 'EmphasisMark'],
    strike: ['~~', 'Strikethrough', 'StrikethroughMark'], inlineCode: ['`', 'InlineCode', 'CodeMark']
};
const listPattern = /^(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)(?:\[[ xX]\](?:[ \t]+|$))?/;
const headingPattern = /^#{1,6}(?:[ \t]+|$)/;
const quotePattern = /^>[ \t]?/;
const blockPrefix = /^[ \t]*(?:>[ \t]?)*(?:(?:#{1,6}|[-+*]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?/;
const sameLineFormat = {
    quote: prefix => prefix.startsWith('>'), task: prefix => /\[[ xX]\]/.test(prefix),
    bullets: prefix => /^[-+*]/.test(prefix) && !/\[/.test(prefix), numbers: prefix => /^\d/.test(prefix) && !/\[/.test(prefix)
};

const selection = (range, from, to = from) => range.anchor <= range.head ? { anchor: from, head: to } : { anchor: to, head: from };
const enclosing = (tree, position, matches, side = 1) => {
    for (let node = tree.resolveInner(position, side); node; node = node.parent) {
        if (matches(node)) return node;
    }
    return null;
};
function backticks(text) {
    let longest = 0;
    for (const match of text.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
    return longest;
}

function inlineMarks(tree, from, to, name, mark) {
    const node = enclosing(tree, from, node => node.name === name && node.to >= to);
    const marks = node?.getChildren(mark);
    return marks?.length >= 2 ? [marks[0], marks.at(-1)] : null;
}

function formatInlineLines(state, range, tree, marker, name, mark) {
    const lines = [];
    for (let position = range.from; position < range.to;) {
        const line = state.doc.lineAt(position);
        const end = Math.min(line.to, range.to);
        const text = state.sliceDoc(position, end);
        const prefix = position === line.from ? blockPrefix.exec(text)[0].length : 0;
        const content = text.slice(prefix);
        if (content.trim()) {
            const from = position + prefix + content.length - content.trimStart().length;
            const to = position + prefix + content.trimEnd().length;
            lines.push({ from, to, marks: inlineMarks(tree, from, to, name, mark) });
        }
        position = line.to + 1;
    }
    const edits = [];
    if (lines.every(({ marks }) => marks)) {
        const removed = new Set();
        for (const { marks: [first, last] } of lines) {
            if (removed.has(first.from)) continue;
            removed.add(first.from);
            edits.push({ from: first.from, to: first.to }, { from: last.from, to: last.to });
        }
    } else {
        for (const { from, to, marks } of lines) {
            if (!marks) edits.push({ from, insert: marker }, { from: to, insert: marker });
        }
    }
    const changes = state.changes(edits);
    return { changes, selection: selection(range, changes.mapPos(range.from, 1), changes.mapPos(range.to, -1)) };
}

function formatInline(state, range, command, placeholder, tree) {
    const [marker, name, mark] = inlineFormats[command];
    const marks = inlineMarks(tree, range.from, range.to, name, mark);
    if (marks) {
        const [first, last] = marks;
        const content = state.sliceDoc(first.to, last.from);
        const padding = command === 'inlineCode' && content.startsWith(' ') && content.endsWith(' ') && /[^ ]/.test(content) ? 1 : 0;
        const changes = state.changes([{ from: first.from, to: first.to + padding }, { from: last.from - padding, to: last.to }]);
        return { changes, selection: selection(range, changes.mapPos(range.from), changes.mapPos(range.to)) };
    }
    if (command !== 'inlineCode' && state.doc.lineAt(range.from).number !== state.doc.lineAt(range.to).number) {
        return formatInlineLines(state, range, tree, marker, name, mark);
    }
    const selected = state.sliceDoc(range.from, range.to);
    const trimmed = selected.trim();
    const text = trimmed || placeholder;
    const from = trimmed ? range.from + selected.length - selected.trimStart().length : range.to;
    const to = from + trimmed.length;
    const delimiter = command === 'inlineCode' ? '`'.repeat(backticks(text) + 1) : marker;
    const pad = command === 'inlineCode' && /^`|`$/.test(text) ? ' ' : '';
    const start = from + delimiter.length + pad.length;
    return { changes: { from, to, insert: delimiter + pad + text + pad + delimiter }, selection: selection(range, start, start + text.length) };
}

function formatLines(state, range, command, level, tree) {
    const { doc } = state;
    const first = doc.lineAt(range.from);
    const last = doc.lineAt(range.empty ? range.to : range.to - 1);
    const pattern = command === 'heading' ? headingPattern : command === 'quote' ? quotePattern : listPattern;
    const setext = command === 'heading' && enclosing(tree, first.to, node => /^SetextHeading[12]$/.test(node.name), -1);
    if (setext && last.number <= doc.lineAt(setext.to).number) {
        const marker = setext.getChild('HeaderMark');
        const underline = doc.lineAt(marker.from);
        const insert = level ? '#'.repeat(level) + ' ' : '';
        const changes = state.changes([{ from: underline.from - 1, to: underline.to }, { from: setext.from, insert }]);
        return { changes, selection: selection(range, changes.mapPos(range.from, 1), changes.mapPos(range.to, 1)) };
    }
    const lines = [];
    for (let number = first.number; number <= last.number; number++) {
        const line = doc.line(number);
        if (!line.text.trim() && first.number !== last.number) continue;
        const indent = /^[ \t]*/.exec(line.text)[0].length;
        const from = line.from + indent;
        const original = pattern.exec(line.text.slice(indent))?.[0] ?? '';
        lines.push({ line, from, original });
    }
    const remove = command === 'heading' ? level === 0 : lines.every(({ original }) => sameLineFormat[command](original));
    const changes = state.changes(lines.flatMap(({ line, from, original }, index) => {
        const prefixes = { heading: '#'.repeat(level) + ' ', quote: '> ', task: '- [ ] ', bullets: '- ', numbers: `${index + 1}. ` };
        const insert = remove ? '' : prefixes[command];
        const to = from + original.length;
        const edits = insert === original ? [] : [{ from, to, insert }];
        if (command === 'heading' && remove && original) {
            const closing = /[ \t]+#+[ \t]*$/.exec(state.sliceDoc(to, line.to));
            if (closing) edits.push({ from: to + closing.index, to: line.to });
        }
        return edits;
    }));
    return { changes, selection: selection(range, changes.mapPos(range.from, 1), changes.mapPos(range.to, 1)) };
}

function formatLink(state, range, placeholder) {
    const text = escapeResourceLabel(state.sliceDoc(range.from, range.to) || placeholder);
    return { changes: { from: range.from, to: range.to, insert: `[${text}](<>)` }, selection: { anchor: range.from + text.length + 4 } };
}

function blockPosition(state, range, command, tree) {
    if (command === 'codeBlock' && !range.empty) return { from: range.from, to: range.to };
    const line = state.doc.lineAt(range.empty ? range.to : range.to - 1);
    const block = enclosing(tree, line.to, node => /^(?:FencedCode|CodeBlock|Table)$/.test(node.name), -1) ??
        enclosing(tree, line.to, node => node.name === 'Paragraph', -1);
    if (range.empty && !block && !line.text.trim()) return { from: line.from, to: line.to };
    const position = Math.max(line.to, block?.to ?? line.to);
    return { from: position, to: position };
}

function formatBlock(state, range, command, value, t, tree) {
    const { from, to } = blockPosition(state, range, command, tree);
    const before = from ? '\n'.repeat(2 - /\n{0,2}$/.exec(state.sliceDoc(Math.max(0, from - 2), from))[0].length) : '';
    const after = '\n'.repeat(2 - /^\n{0,2}/.exec(state.sliceDoc(to, to + 2))[0].length);
    let markdown = '---';
    let codeSelection;
    if (command === 'codeBlock') {
        const content = state.sliceDoc(from, to);
        const fence = '`'.repeat(Math.max(3, backticks(content) + 1));
        markdown = `${fence}\n${content}\n${fence}`;
        const start = from + before.length + fence.length + 1;
        codeSelection = selection(range, start, start + content.length);
    } else if (command === 'table') {
        const { rows, columns } = value;
        const row = cells => `| ${cells.join(' | ')} |`;
        const header = row(Array.from({ length: columns }, (_, index) => `${t.tableColumn} ${index + 1}`));
        const rule = row(Array(columns).fill('---'));
        const body = row(Array(columns).fill(''));
        markdown = [header, rule, ...Array(rows).fill(body)].join('\n');
    }
    const insert = before + markdown + after;
    const anchor = from + insert.length + (after ? 0 : 1);
    return { changes: { from, to, insert }, selection: codeSelection ?? { anchor } };
}

export function applyMarkdownFormat(view, command, value, t) {
    const { state } = view;
    const range = state.selection.main;
    const tree = ensureSyntaxTree(state, Math.min(state.doc.length, range.to + 64), 20) ?? syntaxTree(state);
    let spec;
    if (Object.hasOwn(inlineFormats, command)) spec = formatInline(state, range, command, t.formatText, tree);
    else if (command === 'link') spec = formatLink(state, range, t.linkText);
    else if (command === 'heading' || Object.hasOwn(sameLineFormat, command)) spec = formatLines(state, range, command, value ?? 0, tree);
    else spec = formatBlock(state, range, command, value, t, tree);
    const changes = state.changes(spec.changes);
    if (!changes.empty) view.dispatch({ ...spec, changes, annotations: isolateHistory.of('full'), userEvent: 'input.format', scrollIntoView: true });
    view.focus();
}
