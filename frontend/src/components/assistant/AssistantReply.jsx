import { memo, useEffect, useMemo, useRef } from 'react';
import { Marked, Renderer } from 'marked';
import { createMathExtensions, mathHooks } from '../../../../src/markdown-math.mjs';
import { loadMath } from '../../reader/load-math.js';

const escapeHtml = value => value.replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[character]);

function safeLink(href) {
    try {
        const url = new URL(href);
        return ['https:', 'http:', 'mailto:'].includes(url.protocol) ? url.href : null;
    } catch {
        return null;
    }
}

const renderer = new Renderer();
// Treat model text as untrusted: don't execute HTML or fetch URLs just by rendering a reply.
renderer.html = ({ text }) => escapeHtml(text);
// Marked can mark text inside raw HTML regions as already escaped.
renderer.text = function (token) {
    return token.escaped ? escapeHtml(token.text) : Renderer.prototype.text.call(this, token);
};
renderer.link = function ({ href, title, tokens }) {
    const label = this.parser.parseInline(tokens);
    const url = safeLink(href);
    if (!url) return label;
    const tooltip = title ? ` title="${escapeHtml(title)}"` : '';
    return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer"${tooltip}>${label}</a>`;
};
renderer.image = function ({ text, tokens }) {
    return escapeHtml(tokens ? this.parser.parseInline(tokens, this.parser.textRenderer) : text);
};
renderer.table = function (token) {
    return `<div class="mda-table-scroll">${Renderer.prototype.table.call(this, token)}</div>`;
};

const markdown = new Marked({ gfm: true, breaks: true, extensions: createMathExtensions(escapeHtml), hooks: mathHooks });

export const AssistantReply = memo(function AssistantReply({ text }) {
    const reply = useRef(null);
    const markup = useMemo(() => {
        if (!text) return { __html: '' };
        try { return { __html: markdown.parse(text, { renderer }) }; }
        catch { return { __html: escapeHtml(text) }; }
    }, [text]);
    useEffect(() => {
        let current = true;
        loadMath(reply.current, () => current);
        return () => { current = false; };
    }, [markup]);
    return <div ref={reply} className="mda-markdown" dangerouslySetInnerHTML={markup}/>;
});
