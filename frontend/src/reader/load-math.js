let mathModule;

// Both document previews and assistant replies load KaTeX only when needed.
export function loadMath(node, isCurrent = () => true) {
    if (!node.querySelector('.md-math:not([data-math-rendered])')) return null;
    mathModule ??= import('./math.js').catch(error => { mathModule = undefined; throw error; });
    return mathModule.then(module => {
        if (isCurrent()) module.renderMath(node);
    }).catch(() => {});
}
