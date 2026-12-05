import katex from 'katex';
import 'katex/dist/katex.min.css';
import './math.css';

export function renderMath(container) {
    for (const token of container.querySelectorAll('.md-math:not([data-math-rendered])')) {
        const source = token.textContent;
        try {
            katex.render(source, token, { displayMode: token.dataset.display === 'true', throwOnError: false, strict: 'ignore', trust: false });
        } catch {
            token.textContent = source;
        }
        token.dataset.mathRendered = '';
    }
}
