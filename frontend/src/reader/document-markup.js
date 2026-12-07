import { loadMath } from './load-math.js';
import { decodePath } from '../../../src/editor-contract.mjs';
import { DOCUMENT_HASH_PREFIX } from '../../../src/viewer-routes.mjs';

function imageSources(path, assets) {
    if (!assets?.size) return new Map();
    const folder = path.split('/').slice(0, -1);
    return new Map(Array.from(assets, ([relative, url]) => [
        '/assets/' + [...folder, ...relative.split('/').map(decodePath)].map(encodeURIComponent).join('/'), url
    ]));
}

function linkToLibrary(link) {
    link.setAttribute('href', `/${link.getAttribute('href')}`);
}

export function updateDocumentMarkup(entry, html, text, { path, assets, rewriteLink = path ? linkToLibrary : null } = {}) {
    if (entry.html === html && entry.assets === assets) return;
    const fragment = document.createElement('template');
    // Only use markup returned by the server's shared Markdown renderer.
    fragment.innerHTML = html;
    for (const table of fragment.content.querySelectorAll('table')) {
        const wrapper = document.createElement('div');
        wrapper.className = 'md-table-scroll';
        table.replaceWith(wrapper);
        wrapper.append(table);
    }
    if (rewriteLink) {
        for (const link of fragment.content.querySelectorAll(`a[href^="${DOCUMENT_HASH_PREFIX}"]`)) {
            rewriteLink(link);
        }
    }
    const localImages = imageSources(path, assets);
    const blocks = [...fragment.content.childNodes].filter(node => node.nodeType !== Node.TEXT_NODE || node.textContent.trim());
    const reusable = new Map();
    for (const block of entry.blocks) {
        let group = reusable.get(block.key);
        if (!group) reusable.set(block.key, group = { nodes: [], next: 0 });
        group.nodes.push(block.node);
    }
    const rendered = blocks.map(node => {
        if (node instanceof Element) {
            for (const image of node.matches('img') ? [node] : node.querySelectorAll('img')) {
                const source = localImages.get(image.getAttribute('src'));
                if (source) image.src = source;
                if (!image.closest('a')) {
                    image.tabIndex = 0;
                    image.setAttribute('role', 'button');
                    image.setAttribute('aria-label', image.alt || text.imagePreview);
                }
                image.decoding = 'async';
            }
        }
        const key = node.outerHTML ?? node.textContent;
        const group = reusable.get(key);
        return { key, node: group?.nodes[group.next++] ?? node };
    });
    const retained = new Set(rendered.map(block => block.node));
    for (const child of [...entry.node.childNodes]) {
        if (!retained.has(child)) child.remove();
    }
    let current = entry.node.firstChild;
    for (const { node } of rendered) {
        if (node === current) current = current.nextSibling;
        else entry.node.insertBefore(node, current);
    }
    Object.assign(entry, { blocks: rendered, html, assets });
    entry.ready = loadMath(entry.node, () => entry.html === html && entry.assets === assets);
}
