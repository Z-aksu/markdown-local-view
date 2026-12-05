import { Compartment, EditorState, Prec } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { defaultHighlightStyle, forceParsing, syntaxHighlighting } from '@codemirror/language';
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import { liveMarkdown, setSourceMode } from './live.js';
import { resourceHistory } from './history.js';
import { projectPaths } from './resources.js';
import { blockKey } from '../../reader/document-position.js';

const sourceHighlighting = new Compartment();

export function createEditorState(doc, session) {
    return EditorState.create({ doc, extensions: [
        markdown({ extensions: GFM, completeHTMLTags: false, addKeymap: true }),
        history(), resourceHistory, EditorView.lineWrapping, sourceHighlighting.of([]),
        liveMarkdown(session),
        EditorView.contentAttributes.of({ 'aria-label': session.labels.label, spellcheck: 'false' }),
        EditorView.clipboardOutputFilter.of(value => projectPaths(value, session.savedResources)),
        keymap.of([
            { key: 'Mod-s', run: () => { void session.save(); return true; } },
            ...defaultKeymap, ...historyKeymap
        ]),
        Prec.high(EditorView.domEventHandlers({
            beforeinput(event) {
                if (event.inputType !== 'historyUndo' && event.inputType !== 'historyRedo') return false;
                session.runHistory(event.inputType === 'historyUndo' ? 'undo' : 'redo');
                return true;
            }
        })),
        EditorView.updateListener.of(update => session.observe?.(update))
    ] });
}

function matchReadingBlock(doc, position) {
    const blocks = position?.anchors.map(block => ({ ...block, distance: Infinity }));
    if (!blocks?.length) return null;
    const expectedOffset = position.progress * doc.length;
    for (let cursor = doc.iterLines(), from = 0; !cursor.next().done; from += cursor.value.length + 1) {
        const key = blockKey(cursor.value);
        const distance = Math.abs(from - expectedOffset);
        for (const block of blocks) {
            if (distance >= block.distance || key !== block.key) continue;
            Object.assign(block, { from, distance });
        }
    }
    return blocks.find(block => block.from !== undefined);
}

function afterMeasure(view) {
    return new Promise(resolve => view.requestMeasure({ read: () => {}, write: () => queueMicrotask(resolve) }));
}

async function decodeVisibleImages(view) {
    const viewport = view.scrollDOM.getBoundingClientRect();
    const images = [...view.contentDOM.querySelectorAll('.md-edit-image img:not([hidden])')].filter(image => {
        const bounds = image.getBoundingClientRect();
        return bounds.bottom >= viewport.top && bounds.top <= viewport.bottom;
    });
    if (!images.length) return;
    // Keep the reader visible during first-screen decoding, with a limit for slow images.
    let timer;
    try {
        await Promise.race([
            Promise.allSettled(images.map(image => image.decode())),
            new Promise(resolve => { timer = setTimeout(resolve, 250); })
        ]);
    } finally { clearTimeout(timer); }
}

export function mountEditorView({ state, parent, position, scroll, fallbackScroll, signal, onReady }) {
    const block = !scroll && matchReadingBlock(state.doc, position);
    const atBlock = block && EditorView.scrollIntoView(block.from, { y: 'start', yMargin: block.offset });
    const scrollTo = scroll || atBlock || undefined;
    state = state.update({ selection: block ? { anchor: block.from } : state.selection }).state;
    const view = new EditorView({ state, parent, scrollTo });
    if (atBlock) forceParsing(view, view.viewport.to, 30);
    void (async () => {
        await afterMeasure(view);
        if (signal.aborted) return;
        if (!scrollTo) {
            const scroller = view.scrollDOM;
            scroller.scrollTop = position ? position.progress * (scroller.scrollHeight - scroller.clientHeight) : fallbackScroll;
            if (scroller.scrollTop > 0) {
                const top = scroller.getBoundingClientRect().top - view.documentTop;
                view.dispatch({ selection: { anchor: view.lineBlockAtHeight(top + 8).from } });
            }
            await afterMeasure(view);
        }
        if (signal.aborted) return;
        await decodeVisibleImages(view);
        if (signal.aborted) return;
        if (atBlock) view.dispatch({ effects: atBlock });
        await afterMeasure(view);
        if (!signal.aborted) onReady(atBlock);
    })();
    return view;
}

export function setEditorMode(view, source) {
    view.dispatch({ effects: [setSourceMode.of(source), view.scrollSnapshot(),
        sourceHighlighting.reconfigure(source ? syntaxHighlighting(defaultHighlightStyle) : [])] });
    // Clamp a caret left in the heading markup when returning from source mode.
    if (!source) view.dispatch({ selection: view.state.selection });
    view.focus();
}
