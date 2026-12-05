import { Lexer } from 'marked';

// Markdown owns code spans, fences, links and container blocks. Recognize math
// as lexer tokens, so neither a pre-pass nor the browser reinterprets prose.
const SINGLE_DOLLAR = /(?:\\[^\n]|[^\\$\n])*\$/y;
const DOUBLE_DOLLAR = /(?:\\[^\n]|\$(?!\$)|[^\\$\n])*\$\$/y;
const PARENS = /(?:\\(?!\))[^\n]|[^\\\n])*\\\)/y;
const BRACKETS = /(?:\\(?!\])[^\n]|[^\\\n])*\\\]/y;

function inlineMath(source, tokens) {
    let pattern;
    let open;
    if (source[0] === '$') {
        const previous = tokens.at(-1);
        // Do not reinterpret the second half of a rejected dollar run.
        if (previous?.type === 'text' && previous.raw.endsWith('$')) return;
        open = source.startsWith('$$') ? '$$' : '$';
        if (source[open.length] === '$' || !source[open.length]) return;
        if (open === '$' && /\s/.test(source[1])) return;
        pattern = open === '$' ? SINGLE_DOLLAR : DOUBLE_DOLLAR;
    } else if (source.startsWith('\\(')) {
        open = '\\(';
        pattern = PARENS;
    } else if (source.startsWith('\\[')) {
        open = '\\[';
        pattern = BRACKETS;
    } else return;

    pattern.lastIndex = open.length;
    if (!pattern.test(source)) return;
    const end = pattern.lastIndex;
    const tex = source.slice(open.length, end - open.length);
    if (!tex.trim()) return;
    if (open === '$') {
        // Preserve standalone prices followed by prose punctuation, even
        // when the next formula starts without an intervening space.
        const amountInProse = /^\d[\d.,]*(?:[\uFF0C\u3002\uFF1B\uFF01\uFF1F\u3001\uFF1A]|[)\]}](?:[,.;:!?]|\s|$))/u;
        if (/\s$/.test(tex) || /[\d$]/.test(source[end] || '') || amountInProse.test(tex)) return;
    }
    return { type: 'inlineMath', raw: source.slice(0, end), tex, display: open === '$$' || open === '\\[' };
}

function blockMath(source) {
    const opener = /^ {0,3}(\$\$|\\\[)(?!\$)/.exec(source);
    if (!opener) return;
    const open = opener[1];
    const close = open === '$$' ? '$$' : '\\]';
    // An unmatched delimiter must not swallow a new paragraph, code fence or
    // display block. A backslash and its following character are consumed once.
    const boundary = open === '$$'
        ? /\n(?:[ \t]*\n| {0,3}(?:`{3,}|~{3,}))|\$\$|\\[^\n]/g
        : /\n(?:[ \t]*\n| {0,3}(?:`{3,}|~{3,}))|\\[^\n]/g;
    boundary.lastIndex = opener[0].length;
    let match;
    while ((match = boundary.exec(source))) {
        if (match[0][0] === '\n' || (open !== close && match[0] === open)) return;
        if (match[0] !== close) continue;
        const trailing = /[ \t]*(?:\n|$)/y;
        trailing.lastIndex = boundary.lastIndex;
        if (!trailing.test(source)) return;
        const tex = source.slice(opener[0].length, match.index).trim();
        if (!tex) return;
        return { type: 'blockMath', raw: source.slice(0, trailing.lastIndex), tex, display: true };
    }
}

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
