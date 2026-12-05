import { StateEffect, StateField } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import { Decoration, EditorView, ViewPlugin, WidgetType } from '@codemirror/view';
import { pendingResourcePattern } from '../../../../src/editor-contract.mjs';
import { blockMath, inlineMath } from '../../../../src/markdown-math-syntax.mjs';
import { loadMath } from '../../reader/load-math.js';
import { TableWidget } from './table.js';
import { mapResource, refreshResources, resourceFrom, ResourceEditorHost, ResourceWidget, standaloneResource } from './resources.js';
import { decorateHeading, headingEditing, headingLevel } from './headings.js';
import { decorateBlockSyntax } from './block-presentation.js';
import { addBlockSpacing } from './block-spacing.js';

export const setSourceMode = StateEffect.define();
export const setOpenResource = StateEffect.define();
const composing = StateEffect.define();

export const sourceMode = StateField.define({
    create: () => false,
    update: (value, transaction) => {
        for (const effect of transaction.effects) if (effect.is(setSourceMode)) value = effect.value;
        return value;
    }
});

const openResource = StateField.define({
    create: () => null,
    update: (value, transaction) => {
        for (const effect of transaction.effects) {
            if (effect.is(setOpenResource)) return effect.value ? { item: effect.value, resource: effect.value.resource } : null;
        }
        if (!value || !transaction.docChanged) return value;
        const { resource, item } = value;
        if (transaction.changes.touchesRange(resource.from, resource.to)) return null;
        return { item, resource: mapResource(resource, transaction.changes) };
    }
});

export const currentResource = state => state.field(openResource)?.resource;

const composition = StateField.define({
    create: () => false,
    update: (value, transaction) => {
        for (const effect of transaction.effects) if (effect.is(composing)) value = effect.value;
        return value;
    }
});

class MathWidget extends WidgetType {
    constructor(formula) {
        super();
        this.formula = formula;
    }
    eq(other) { return this.formula.tex === other.formula.tex && this.formula.display === other.formula.display; }
    toDOM(view) {
        const wrapper = document.createElement(this.formula.display ? 'div' : 'span');
        wrapper.className = 'md-edit-math';
        const token = document.createElement('span');
        token.className = 'md-math';
        token.dataset.display = String(this.formula.display);
        token.textContent = this.formula.tex;
        wrapper.append(token);
        loadMath(wrapper, () => wrapper.isConnected)?.then(() => view.requestMeasure());
        return wrapper;
    }
}

class TaskWidget extends WidgetType {
    constructor(from, checked) {
        super();
        this.from = from;
        this.checked = checked;
    }
    eq(other) { return this.from === other.from && this.checked === other.checked; }
    toDOM(view) {
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = this.checked;
        input.setAttribute('aria-label', view.state.sliceDoc(this.from + 3, view.state.doc.lineAt(this.from).to).trim() || '[ ]');
        input.addEventListener('change', () => view.dispatch({
            changes: { from: this.from + 1, to: this.from + 2, insert: input.checked ? 'x' : ' ' }, userEvent: 'input.task'
        }));
        return input;
    }
}

const markedStyles = {
    StrongEmphasis: 'md-edit-strong', Emphasis: 'md-edit-emphasis', Strikethrough: 'md-edit-strike',
    InlineCode: 'md-edit-inline-code'
};
const delimiters = {
    StrongEmphasis: 'EmphasisMark', Emphasis: 'EmphasisMark', Strikethrough: 'StrikethroughMark', InlineCode: 'CodeMark'
};
const mute = Decoration.mark({ class: 'md-edit-muted' });
const hidden = Decoration.replace({});
const active = (state, from, to) => state.selection.ranges.some(range =>
    range.empty ? range.from > from && range.from < to : range.from < to && range.to > from);

function mathAtPositions(line, state, tree, decorations) {
    const candidates = /\\[([]|\${1,2}(?!\$)/g;
    let match;
    while ((match = candidates.exec(line.text))) {
        const index = match.index;
        let escapes = 0;
        while (index - escapes > 0 && line.text[index - escapes - 1] === '\\') escapes++;
        if (escapes % 2 || line.text[index - 1] === '$') continue;
        const from = line.from + index;
        let node = tree.resolveInner(from, 1);
        while (node && !['FencedCode', 'CodeBlock', 'InlineCode', 'Link', 'Image', 'HTMLBlock', 'HTMLTag'].includes(node.name)) node = node.parent;
        if (node) continue;
        const formula = inlineMath(line.text.slice(index), []);
        if (!formula) continue;
        const to = from + formula.raw.length;
        candidates.lastIndex = index + formula.raw.length;
        if ((formula.display && !line.text.slice(0, index).trim()) || active(state, from, to)) continue;
        decorations.push(Decoration.replace({ widget: new MathWidget({ ...formula, display: false }) }).range(from, to));
    }
}

class SavedPathWidget extends WidgetType {
    constructor(path) { super(); this.path = path; }
    eq(other) { return this.path === other.path; }
    toDOM() {
        const span = document.createElement('span');
        span.textContent = this.path;
        span.className = 'md-source-saved-path';
        return span;
    }
    ignoreEvent() { return false; }
}

function savedPathDecorations(view, session) {
    if (!session.savedResources?.size) return Decoration.none;
    const { state } = view;
    const ranges = [];
    let scannedTo = -1;
    for (const visible of view.visibleRanges) {
        const from = Math.max(scannedTo, state.doc.lineAt(visible.from).from);
        const to = state.doc.lineAt(visible.to).to;
        if (to <= from) continue;
        for (const match of state.sliceDoc(from, to).matchAll(pendingResourcePattern)) {
            const start = from + match.index;
            const end = start + match[0].length;
            const path = session.savedResources.get(match[0]);
            if (path && !active(state, start, end)) {
                ranges.push(Decoration.replace({ widget: new SavedPathWidget(path) }).range(start, end));
            }
        }
        scannedTo = to;
    }
    return Decoration.set(ranges);
}

function inlineDecorations(view, session, ordinals) {
    const { state } = view;
    const tree = syntaxTree(state);
    if (state.field(sourceMode)) {
        const lines = new Map();
        for (const visible of view.visibleRanges) {
            addBlockSpacing(state.doc, tree, visible, (decoration, from) => lines.set(from, decoration.range(from)), true);
        }
        return { decorations: savedPathDecorations(view, session).update({ add: [...lines.values()], sort: true }), atomic: Decoration.none };
    }
    const expanded = currentResource(state);
    const decorations = [];
    const atomic = [];
    const seen = new Set();
    const scannedLines = new Set();
    const decoratedLines = new Map();
    const decorateLine = (decoration, from) => {
        if (!decoratedLines.has(decoration)) decoratedLines.set(decoration, new Set());
        const positions = decoratedLines.get(decoration);
        if (positions.has(from)) return;
        positions.add(from);
        decorations.push(decoration.range(from));
    };
    const mark = (className, from, to) => {
        if (from < to) decorations.push(Decoration.mark({ class: className }).range(from, to));
    };
    const range = (decoration, from, to) => {
        if (from < to) decorations.push(decoration.range(from, to));
    };
    for (const visible of view.visibleRanges) {
        addBlockSpacing(state.doc, tree, visible, decorateLine);
        tree.iterate({ from: visible.from, to: visible.to, enter(ref) {
            const { name, from, to, node } = ref;
            if (name === 'Blockquote' || name === 'FencedCode' || name === 'CodeBlock') {
                decorateBlockSyntax(node, state, visible, range, decorateLine, active, ordinals);
                return;
            }
            const key = name + ':' + from;
            if (seen.has(key)) return;
            seen.add(key);
            const line = state.doc.lineAt(from);
            const heading = headingLevel(name);
            if (heading) {
                decorateHeading(node, heading, state, decorations, atomic);
            } else if (Object.hasOwn(markedStyles, name)) {
                const parts = node.getChildren(delimiters[name]);
                if (parts.length >= 2) {
                    mark(markedStyles[name], parts[0].to, parts.at(-1).from);
                    for (const part of parts) range(active(state, from, to) ? mute : hidden, part.from, part.to);
                }
            } else if (name === 'Image' || name === 'Link') {
                const resource = resourceFrom(node, state, session);
                if (resource) {
                    if (resource.image && node.parent?.name === 'Paragraph' && node.parent.parent?.name === 'Document' &&
                        standaloneResource(state, resource)) return false;
                    const isOpen = expanded?.from === from && expanded.to === to;
                    if (isOpen || !active(state, from, to)) {
                        range(Decoration.replace({ widget: new ResourceWidget(resource, session, isOpen) }), from, to);
                    }
                    return false;
                }
                if (name === 'Link') {
                    const parts = node.getChildren('LinkMark');
                    const end = parts.find(part => state.sliceDoc(part.from, part.to) === ']');
                    if (parts[0] && end) {
                        mark('md-edit-link', parts[0].to, end.from);
                        if (!active(state, from, to) && state.doc.lineAt(to).number === line.number) {
                            range(hidden, from, parts[0].to);
                            range(hidden, end.from, to);
                        }
                    }
                }
            } else if (name === 'TaskMarker' && !active(state, from, to)) {
                range(Decoration.replace({ widget: new TaskWidget(from, /x/i.test(state.sliceDoc(from, to))) }), from, to);
            } else if (name === 'ListItem' || name === 'QuoteMark' || name === 'HorizontalRule' || name === 'CodeMark' || name === 'CodeInfo') {
                decorateBlockSyntax(node, state, visible, range, decorateLine, active, ordinals);
            }
        } });
        const last = state.doc.lineAt(visible.to).number;
        for (let number = state.doc.lineAt(visible.from).number; number <= last; number++) {
            if (scannedLines.has(number)) continue;
            scannedLines.add(number);
            const line = state.doc.line(number);
            if (line.text.includes('$') || line.text.includes('\\')) mathAtPositions(line, state, tree, decorations);
        }
    }
    return { decorations: Decoration.set(decorations, true), atomic: Decoration.set(atomic, true) };
}

function buildBlockIndex(state, session, previousModels) {
    const ranges = [];
    const tableModels = new Map();
    for (let node = syntaxTree(state).topNode.firstChild; node; node = node.nextSibling) {
        if (node.name === 'Table') {
            const widget = TableWidget.fromNode(node, state, session, tableModels, previousModels);
            if (widget) ranges.push(Decoration.replace({ widget, block: true }).range(node.from, node.to));
        } else if (node.name === 'Paragraph') {
            const line = state.doc.lineAt(node.from);
            if (/^(?: {0,3})(?:\$\$|\\\[)/.test(line.text)) {
                const formula = blockMath(state.doc.sliceString(line.from, node.to));
                if (formula) {
                    const to = line.from + formula.raw.replace(/\n$/, '').length;
                    ranges.push(Decoration.replace({ widget: new MathWidget(formula), block: true }).range(line.from, to));
                    continue;
                }
            }
            for (let child = node.firstChild; child; child = child.nextSibling) {
                if (child.name !== 'Image') continue;
                const resource = resourceFrom(child, state, session);
                if (!resource || !standaloneResource(state, resource)) continue;
                // Keep tall standalone images in the height map even when their Markdown line starts offscreen.
                const imageLine = state.doc.lineAt(resource.from);
                const widget = new ResourceWidget(resource, session, false, true);
                ranges.push(Decoration.replace({ widget, block: true }).range(imageLine.from, imageLine.to));
            }
        }
    }
    return { index: Decoration.set(ranges, true), tableModels };
}

function blockOverrides(state, index) {
    const opened = currentResource(state);
    const overrides = new Map();
    const visit = (from, to, value) => {
        const widget = value.widget;
        const resource = widget instanceof ResourceWidget ? widget.resource : null;
        if (resource && opened?.from === resource.from && opened.to === resource.to) {
            overrides.set(from, { original: value.range(from, to), replacement: Decoration.replace({ block: true,
                widget: new ResourceWidget(resource, widget.session, true, true) }).range(from, to) });
        } else if (active(state, resource?.from ?? from, resource?.to ?? to)) {
            overrides.set(from, { original: value.range(from, to) });
        }
    };
    for (const selection of state.selection.ranges) index.between(selection.from, selection.to, visit);
    if (opened) index.between(opened.from, opened.to, visit);
    return overrides;
}

function updateBlocks(state, { index, tableModels }, previous) {
    const overrides = blockOverrides(state, index);
    const before = previous?.overrides ?? new Map();
    const changes = new Map();
    for (const [from, old] of before) {
        if (!overrides.has(from)) changes.set(from, old.original);
    }
    for (const [from, next] of overrides) {
        const old = before.get(from);
        if (!old || Boolean(old.replacement) !== Boolean(next.replacement)) changes.set(from, next.replacement);
    }
    let decorations = previous?.decorations ?? index;
    if (changes.size) {
        let filterFrom = Infinity, filterTo = -1;
        const add = [];
        for (const [from, range] of changes) {
            filterFrom = Math.min(filterFrom, from);
            filterTo = Math.max(filterTo, from);
            if (range) add.push(range);
        }
        decorations = decorations.update({ filterFrom, filterTo, filter: from => !changes.has(from), add, sort: true });
    }
    return { index, tableModels, overrides, decorations };
}

export function liveMarkdown(session) {
    const blocks = StateField.define({
        create: state => updateBlocks(state, buildBlockIndex(state, session)),
        update: (value, transaction) => {
            const state = transaction.state;
            if (state.field(sourceMode)) return { decorations: Decoration.none, tableModels: value.tableModels };
            if (state.field(composition)) return { decorations: value.decorations.map(transaction.changes), tableModels: value.tableModels };
            if (!value.index || transaction.docChanged || syntaxTree(state) !== syntaxTree(transaction.startState) ||
                transaction.effects.some(effect => effect.is(refreshResources))) return updateBlocks(state, buildBlockIndex(state, session, value.tableModels));
            if (transaction.selection || currentResource(state) !== currentResource(transaction.startState)) return updateBlocks(state, value, value);
            return value;
        },
        provide: field => EditorView.decorations.from(field, value => value.decorations)
    });
    const resourceEditor = EditorView.decorations.compute(['doc', sourceMode, openResource], state => {
        const opened = state.field(openResource);
        if (!opened || state.field(sourceMode)) return Decoration.none;
        const line = state.doc.lineAt(opened.resource.from);
        const aboveImage = opened.resource.image && standaloneResource(state, opened.resource);
        const widget = new ResourceEditorHost(opened.item, session);
        return Decoration.set(Decoration.widget({ widget, block: true, side: aboveImage ? -1 : 1 }).range(aboveImage ? line.from : line.to));
    });
    const inline = ViewPlugin.fromClass(class {
        constructor(view) {
            this.ordinals = new Map();
            this.layers = inlineDecorations(view, session, this.ordinals);
        }
        update(update) {
            const treeChanged = syntaxTree(update.state) !== syntaxTree(update.startState);
            if (treeChanged || update.docChanged) this.ordinals.clear();
            if (update.state.field(composition)) {
                this.layers = { decorations: this.layers.decorations.map(update.changes), atomic: this.layers.atomic.map(update.changes) };
            } else if (update.docChanged || update.selectionSet || update.viewportChanged ||
                treeChanged ||
                update.transactions.some(transaction => transaction.effects.some(effect =>
                    effect.is(refreshResources) || effect.is(setOpenResource) || effect.is(setSourceMode) || effect.is(composing)))) {
                this.layers = inlineDecorations(update.view, session, this.ordinals);
            }
        }
    }, { decorations: plugin => plugin.layers.decorations });
    return [
        sourceMode, openResource, composition, blocks, resourceEditor, inline,
        headingEditing(state => state.field(sourceMode)),
        EditorView.atomicRanges.of(view => view.plugin(inline)?.layers.atomic ?? Decoration.none),
        EditorView.editorAttributes.compute([sourceMode], state => ({ class: state.field(sourceMode) ? 'md-source-view' : 'md-live-view' })),
        EditorView.domEventHandlers({
            compositionstart: (event, view) => { if (event.target === view.contentDOM) view.dispatch({ effects: composing.of(true) }); },
            compositionend: (event, view) => {
                if (event.target !== view.contentDOM) return;
                setTimeout(() => { if (session.view === view) view.dispatch({ effects: composing.of(false) }); }, 0);
            }
        })
    ];
}

