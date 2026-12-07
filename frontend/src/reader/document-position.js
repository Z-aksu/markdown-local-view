const maxAnchors = 4;
const keyLength = 80;

export function blockKey(text) {
    return text.replace(/^\s*\d+[.)]\s+/, '').replace(/\]\([^\n]*?\)/g, ']')
        .replace(/[^\p{L}\p{N}]/gu, '').slice(0, keyLength);
}

function firstLine(element) {
    if (element instanceof HTMLImageElement) return element.alt;
    if (element.matches('table, .md-table-scroll')) return element.querySelector('th, td')?.textContent ?? '';
    // A rendered hard break has no newline in textContent.
    const end = element.querySelector('br, ul, ol');
    let text = element.textContent;
    if (end) {
        const range = document.createRange();
        range.selectNodeContents(element);
        range.setEndBefore(end);
        text = range.toString();
    }
    return text.trim().split('\n', 1)[0] || element.querySelector('img')?.alt || '';
}

function* readingBlocks(article) {
    for (const block of article?.children ?? []) {
        if (block.classList.contains('md-blank-lines')) continue;
        if (block.matches('ul, ol')) yield* block.querySelectorAll('li');
        else {
            const image = block.matches('p') && block.children.length === 1 && !block.textContent.trim() && block.firstElementChild.matches('img');
            yield image ? block.firstElementChild : block;
        }
    }
}

export function captureDocumentPosition(scroll, blocks) {
    const scrollTop = scroll.scrollTop;
    const progress = scrollTop / Math.max(1, scroll.scrollHeight - scroll.clientHeight);
    const anchors = [];
    if (scrollTop > 0) {
        const viewport = scroll.getBoundingClientRect();
        for (const block of blocks) {
            const bounds = block.getBoundingClientRect();
            if (bounds.bottom <= viewport.top) continue;
            if (bounds.top >= viewport.bottom || anchors.length === maxAnchors) break;
            const key = blockKey(firstLine(block));
            if (key) anchors.push({ key, offset: bounds.top - viewport.top });
        }
    }
    return { scrollTop, progress, anchors };
}

export function readDocumentPosition(scroll) {
    if (!scroll || scroll.inert) return null;
    return captureDocumentPosition(scroll, readingBlocks(scroll.querySelector('.markdown-document')));
}

export function restoreDocumentPosition(scroll, article, position) {
    const extent = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
    const expected = position.progress * extent;
    if (!position.anchors.length) { scroll.scrollTop = expected; return; }
    const top = scroll.getBoundingClientRect().top - scroll.scrollTop;
    const matches = position.anchors.map(anchor => ({ ...anchor, distance: Infinity }));
    for (const element of readingBlocks(article)) {
        const key = blockKey(firstLine(element));
        for (const anchor of matches) {
            if (key !== anchor.key) continue;
            const block = element.getBoundingClientRect();
            const target = block.top - top - Math.max(anchor.offset, 1 - block.height);
            const distance = Math.abs(target - expected);
            if (distance < anchor.distance) Object.assign(anchor, { target, distance });
        }
    }
    scroll.scrollTop = matches.find(anchor => anchor.target !== undefined)?.target ?? expected;
}
