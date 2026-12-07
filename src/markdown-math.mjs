import { Lexer } from 'marked';

import { blockMath, inlineMath } from './markdown-math-syntax.mjs';

class MathLexer extends Lexer {
    inlineTokens(source, tokens) {
        const hooks = this.options.hooks;
        const previous = hooks.inlineMathSource;
        hooks.inlineMathSource = source;
        try { return super.inlineTokens(source, tokens); }
        finally { hooks.inlineMathSource = previous; }
    }
}

const mathHooks = {
    provideLexer() {
        return (source, options) => {
            const lexer = new MathLexer(options);
            return this.block ? lexer.lex(source) : lexer.inlineTokens(source);
        };
    },
    emStrongMask(masked) {
        const source = this.inlineMathSource;
        if (!source || !/[*_~]/.test(masked)) return masked;
        const delimiter = /\$+|\\[[(]/g;
        const fragments = [];
        let copied = 0;
        let match;
        while ((match = delimiter.exec(source))) {
            const index = match.index;
            // Marked masks code and link destinations; escaped punctuation pairs become ++.
            if (match[0][0] === '$' ? masked[index] !== '$' : !masked.startsWith('++', index)) continue;
            const formula = inlineMath(source.slice(index), []);
            if (!formula) continue;
            delimiter.lastIndex = index + formula.raw.length;
            fragments.push(masked.slice(copied, index), 'a'.repeat(formula.raw.length));
            copied = delimiter.lastIndex;
        }
        return copied ? fragments.join('') + masked.slice(copied) : masked;
    }
};

function createMathExtensions(escapeHtml) {
    const markup = ({ tex, display }, tag) => `<${tag} class="md-math" data-display="${display}">${escapeHtml(tex)}</${tag}>`;
    return [
        {
            name: 'blockMath', level: 'block', tokenizer: blockMath,
            // Let a display block immediately follow an ordinary text line.
            start(source) {
                const match = /\n(?:[ \t]*\n| {0,3}(\$\$|\\\[))/.exec(source);
                return match?.[1] ? match.index + 1 : -1;
            },
            renderer(token) { return `${markup(token, 'div')}\n`; }
        },
        {
            name: 'inlineMath', level: 'inline', tokenizer: inlineMath,
            start(source) { return source.search(/\$|\\[[(]/); },
            renderer(token) { return markup(token, 'span'); }
        }
    ];
}

export { createMathExtensions, mathHooks };
