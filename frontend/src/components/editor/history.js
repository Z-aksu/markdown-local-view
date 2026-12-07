import { StateEffect } from '@codemirror/state';
import { invertedEffects, redo, undo } from '@codemirror/commands';

// Save assigns final destinations to imported files. Treat that rewrite as part of
// the import, even when the user made other edits before pressing Save.
export const finalizedResources = StateEffect.define();
const isFinalization = transaction => transaction.effects.some(effect => effect.is(finalizedResources));

export const resourceHistory = invertedEffects.of(transaction =>
    isFinalization(transaction) ? [finalizedResources.of(null)] : []);

export function historyDirection(event) {
    if (event.isComposing || event.keyCode === 229 || event.altKey || !(event.ctrlKey || event.metaKey)) return null;
    const key = event.key.toLowerCase();
    if (key === 'z') return event.shiftKey ? 'redo' : 'undo';
    return key === 'y' ? 'redo' : null;
}

export function runDocumentHistory(view, direction) {
    const forward = direction === 'redo';
    const command = forward ? redo : undo;
    const transactions = [];
    let state = view.state;
    let hasUserEdit = false;
    for (;;) {
        let next;
        if (!command({ state, dispatch: transaction => { next = transaction; } })) break;
        if (!isFinalization(next)) {
            if (hasUserEdit) break;
            hasUserEdit = true;
        }
        transactions.push(next);
        state = next.state;
        if (hasUserEdit && !forward) break;
    }
    if (transactions.length) view.dispatch(transactions);
    return hasUserEdit;
}

