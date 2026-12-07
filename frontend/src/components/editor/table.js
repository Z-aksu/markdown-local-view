import { WidgetType } from '@codemirror/view';
import { isolateHistory } from '@codemirror/commands';

function cellsFor(row, state, offset) {
    const { doc } = state;
    const delimiters = row.getChildren('TableDelimiter');
    const nodes = row.getChildren('TableCell');
    let nextCell = 0;
    const ends = delimiters.map(node => node.from);
    let start = row.from;
    if (ends.length && !doc.sliceString(start, ends[0]).trim()) start = ends.shift() + 1;
    if (!ends.length || doc.sliceString(ends.at(-1) + 1, row.to).trim()) ends.push(row.to);
    return ends.map(end => {
        const raw = doc.sliceString(start, end);
        const value = raw.trim();
        const from = start + (value ? raw.indexOf(value) : Number(raw.length > 0));
        start = end + 1;
        const node = nodes[nextCell]?.from === from ? nodes[nextCell++] : null;
        return { from: from - offset, to: from - offset + value.length, value, preview: node ? cellPreview(node, doc) : value };
    });
}

const inlineTags = { Emphasis: 'em', StrongEmphasis: 'strong', Strikethrough: 'del', InlineCode: 'code' };
const inlineMarks = new Set(['EmphasisMark', 'StrikethroughMark', 'CodeMark']);

function cellPreview(node, doc) {
    let text = node.from;
    const parts = [];
    for (let child = node.firstChild; child; child = child.nextSibling) {
        if (text < child.from) parts.push(doc.sliceString(text, child.from));
        text = child.to;
        if (inlineMarks.has(child.name)) continue;
        if (Object.hasOwn(inlineTags, child.name)) parts.push({ tag: inlineTags[child.name], children: cellPreview(child, doc) });
        else parts.push(doc.sliceString(child.from, child.to));
    }
    if (text < node.to) parts.push(doc.sliceString(text, node.to));
    return parts;
}

function fillPreview(element, content) {
    const append = part => {
        if (typeof part === 'string') return document.createTextNode(part.replace(/\\\|/g, '|'));
        const node = document.createElement(part.tag);
        node.append(...part.children.map(append));
        return node;
    };
    element.replaceChildren(...(Array.isArray(content) ? content : [content]).map(append));
}

function escapePipes(value) {
    return value.trim().replace(/(\\*)\|/g, (match, slashes) => slashes.length % 2 ? match : slashes + '\\|');
}

const tableState = new WeakMap();

export class TableWidget extends WidgetType {
    static fromNode(node, state, session, models, previousModels) {
        if (!/^ {0,3}$/.test(state.sliceDoc(state.doc.lineAt(node.from).from, node.from))) return null;
        const source = state.sliceDoc(node.from, node.to);
        if (!models.has(source)) {
            models.set(source, previousModels?.has(source) ? previousModels.get(source) : TableWidget.parse(node, state));
        }
        const model = models.get(source);
        return model && new TableWidget(model, node.from, node.to, session);
    }

    static parse(node, state) {
        const header = node.getChild('TableHeader');
        const rule = node.getChild('TableDelimiter');
        if (!header || !rule) return null;
        const rows = [header, ...node.getChildren('TableRow')].map(row => cellsFor(row, state, node.from));
        const columns = rows[0].length;
        if (!columns || rows.length * columns > 2400 || rows.some(row => row.length !== columns)) return null;
        const alignment = state.doc.sliceString(rule.from, rule.to).trim().replace(/^\||\|$/g, '').split('|').map(value => {
            value = value.trim();
            return value.endsWith(':') ? (value.startsWith(':') ? 'center' : 'right') : 'left';
        });
        return { rows, alignment, cells: rows.flat() };
    }

    constructor(model, from, to, session) {
        super();
        Object.assign(this, { ...model, from, to, session });
    }

    eq(other) {
        return this.from === other.from && this.to === other.to && (this.cells === other.cells || this.alignment.join() === other.alignment.join() &&
            this.rows.length === other.rows.length && this.rows[0].length === other.rows[0].length &&
            this.cells.every((cell, index) => cell.from === other.cells[index].from && cell.to === other.cells[index].to &&
                cell.value === other.cells[index].value));
    }

    toDOM(view) {
        const root = document.createElement('div');
        root.className = 'md-edit-table-block md-table-scroll';
        const table = document.createElement('table');
        const head = table.createTHead();
        const body = table.createTBody();
        const inputs = [];
        const previews = [];
        const indexes = new WeakMap();
        const labels = this.session.labels;
        for (const [rowIndex, cells] of this.rows.entries()) {
            const row = (rowIndex ? body : head).insertRow();
            for (const [column, cell] of cells.entries()) {
                const td = document.createElement(rowIndex ? 'td' : 'th');
                if (!rowIndex) td.scope = 'col';
                const input = document.createElement('textarea');
                input.rows = 1;
                input.className = 'md-edit-table-cell';
                input.setAttribute('aria-label', labels.cell.replace('{row}', rowIndex + 1).replace('{column}', column + 1));
                input.style.textAlign = this.alignment[column] || 'left';
                input.value = cell.value;
                const preview = document.createElement('div');
                preview.className = 'md-edit-cell-preview';
                preview.setAttribute('aria-hidden', 'true');
                preview.style.textAlign = input.style.textAlign;
                fillPreview(preview, cell.preview);
                td.append(input, preview);
                row.append(td);
                indexes.set(input, inputs.length);
                inputs.push(input);
                previews.push(preview);
            }
        }
        root.append(table);
        tableState.set(root, { widget: this, inputs, previews });
        const change = (input, isolate = false) => {
            const data = tableState.get(root);
            const index = indexes.get(input);
            const cell = data.widget.cells[index];
            if (!cell) return;
            const value = escapePipes(input.value.replace(/[\r\n]+/g, ' '));
            if (cell.value !== value) {
                const offset = data.widget.from;
                view.dispatch({ changes: { from: offset + cell.from, to: offset + cell.to, insert: value },
                    userEvent: 'input.table', annotations: isolate ? isolateHistory.of('full') : undefined });
            }
        };
        root.addEventListener('compositionend', event => change(event.target));
        root.addEventListener('input', event => { if (!event.isComposing) change(event.target); });
        root.addEventListener('focusout', event => {
            const data = tableState.get(root);
            const index = indexes.get(event.target);
            if (index !== undefined) event.target.value = data.widget.cells[index].value;
        });
        root.addEventListener('keydown', event => {
            if (event.isComposing || event.keyCode === 229) return;
            const { widget } = tableState.get(root);
            const index = indexes.get(event.target);
            if (index === undefined) return;
            const key = event.key.toLowerCase();
            const mod = event.metaKey || event.ctrlKey;
            if (mod && key === 's') {
                event.preventDefault();
                change(event.target);
                widget.session.save();
            } else if (event.key === 'Tab' || event.key === 'Enter' || event.key === 'Escape') {
                event.preventDefault();
                change(event.target);
                const current = tableState.get(root);
                const next = event.key === 'Escape' ? null : current.inputs[index + (event.shiftKey ? -1 : 1)];
                if (next) { next.focus(); next.select(); }
                else {
                    const source = view.state.doc;
                    const pos = event.shiftKey ? Math.max(0, current.widget.from - 1) : Math.min(source.length, current.widget.to + 1);
                    view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
                    view.focus();
                }
            }
        });
        root.addEventListener('paste', event => {
            const input = event.target;
            if (!(input instanceof HTMLTextAreaElement)) return;
            const value = event.clipboardData?.getData('text/plain');
            if (!value || !/[\r\n\t]/.test(value)) return;
            event.preventDefault();
            input.setRangeText(value.replace(/[\r\n\t]+/g, ' '), input.selectionStart, input.selectionEnd, 'end');
            change(input, true);
        });
        return root;
    }

    updateDOM(root) {
        const previous = tableState.get(root);
        if (!previous || previous.widget.rows.length !== this.rows.length ||
            previous.widget.rows[0].length !== this.rows[0].length) return false;
        if (previous.widget.cells === this.cells) {
            previous.widget = this;
            return true;
        }
        const active = root.ownerDocument.activeElement;
        const columns = this.rows[0].length;
        previous.inputs.forEach((input, index) => {
            const cell = this.cells[index];
            const preview = previous.previews[index];
            const column = index % columns;
            if (this.alignment[column] !== previous.widget.alignment[column]) {
                input.style.textAlign = preview.style.textAlign = this.alignment[column] || 'left';
            }
            if (previous.widget.cells[index].value === cell.value) return;
            if (active !== input || escapePipes(input.value.replace(/[\r\n]+/g, ' ')) !== cell.value) input.value = cell.value;
            fillPreview(preview, cell.preview);
        });
        previous.widget = this;
        return true;
    }
}

