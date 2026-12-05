const { performance } = require('node:perf_hooks');

const stages = new Set(['waiting', 'reasoning', 'working', 'responding', 'finalizing', 'retrying']);
const MAX_STEPS = 16;
const MAX_SUMMARIES = 4;
const MAX_SUMMARY_LENGTH = 1500;

function createProgress() {
    const started = performance.now();
    const steps = [];
    const summaries = new Map();
    let finished = null;
    const elapsed = () => Math.floor(performance.now() - started);
    const stage = name => {
        if (finished !== null || !stages.has(name) || name === steps.at(-1)?.stage) return;
        if (steps.length === MAX_STEPS) steps.splice(1, 1); // Keep the initial wait and latest actual transitions.
        steps.push({ stage: name, elapsedMs: elapsed() });
    };
    stage('waiting');
    return {
        stage,
        summary(id, text) {
            if (finished !== null || typeof id !== 'string' || !id || id.length > 128 || typeof text !== 'string') return;
            const trimmed = text.trim();
            if (!trimmed) return;
            const bounded = trimmed.length > MAX_SUMMARY_LENGTH
                ? trimmed.slice(0, MAX_SUMMARY_LENGTH - 1).replace(/[\uD800-\uDBFF]$/, '') + '\u2026' : trimmed;
            if (!summaries.has(id) && summaries.size === MAX_SUMMARIES) summaries.delete(summaries.keys().next().value);
            summaries.set(id, bounded);
        },
        finish() { finished ??= elapsed(); },
        snapshot() {
            return { elapsedMs: finished ?? elapsed(), steps: [...steps],
                summaries: [...summaries].map(([id, text]) => ({ id, text })) };
        }
    };
}

module.exports = { createProgress };
