const test = require('node:test');
const assert = require('node:assert/strict');

function browserWith(saved, hash = '') {
    const browser = new EventTarget();
    const values = new Map([['markdown-view.tabs.v1', JSON.stringify(saved)]]);
    const historyWrites = [];
    const writeHistory = method => (_state, _title, value) => {
        historyWrites.push({ method, value });
        const { pathname, search, hash } = new URL(value, `http://localhost${browser.location.pathname}${browser.location.search}`);
        Object.assign(browser.location, { pathname, search, hash });
    };
    return Object.assign(browser, {
        location: { pathname: '/', search: '', hash },
        history: { pushState: writeHistory('push'), replaceState: writeHistory('replace') },
        historyWrites, setTimeout, clearTimeout,
        localStorage: { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) }
    });
}
const response = html => ({ ok: true, json: async () => ({ html }) });
const tick = () => new Promise(resolve => setImmediate(resolve));
const savedFor = scrollTop => ({ activePath: 'guide.md', tabs: [{ path: 'guide.md', scrollTop }] });
const savedState = browser => JSON.parse(browser.localStorage.getItem('markdown-view.tabs.v1'));

for (const event of ['beforeunload', 'pagehide']) {
    test(`${event} synchronously captures the visible position`, async t => {
        const { createReader } = await import('../frontend/src/reader/session.mjs');
        const browser = browserWith(savedFor(1200));
        const reader = createReader(browser, async () => response('<p>Guide</p>'));
        t.after(() => reader.dispose());
        await tick();
        const tab = reader.snapshot().active;
        assert.equal(tab.scrollTop, 1200);
        reader.captureScroll(() => reader.saveScroll(tab, 0));
        browser.dispatchEvent(new Event(event));
        assert.deepEqual(savedState(browser), savedFor(0));
        assert.equal(browser.history.scrollRestoration, 'manual');
    });
}

test('navigation captures the outgoing position before showing any loading state', async t => {
    const { createReader } = await import('../frontend/src/reader/session.mjs');
    const browser = browserWith(savedFor(1200));
    const pending = new Promise(() => {});
    const reader = createReader(browser, url => url.endsWith('guide.md') ? Promise.resolve(response('<p>Guide</p>')) : pending);
    t.after(() => reader.dispose());
    await tick();
    const tab = reader.snapshot().active;
    const detach = reader.captureScroll(() => reader.saveScroll(tab, 950));
    reader.navigate('slow.md');
    detach();
    assert.equal(reader.snapshot().active.status, 'loading');
    browser.dispatchEvent(new Event('pagehide'));
    assert.deepEqual(savedState(browser), { activePath: 'slow.md', tabs: [{ path: 'guide.md', scrollTop: 950 }, { path: 'slow.md', scrollTop: 0 }] });
    reader.navigate('guide.md');
    assert.equal(reader.snapshot().active, tab);
    assert.equal(tab.scrollTop, 950);
});

test('refreshing repeatedly during a content request preserves the saved position', async () => {
    const { createReader } = await import('../frontend/src/reader/session.mjs');
    const browser = browserWith(savedFor(1600));
    for (let refresh = 0; refresh < 3; refresh++) {
        const reader = createReader(browser, () => new Promise(() => {}));
        assert.equal(reader.snapshot().active.status, 'loading');
        reader.dispose();
        assert.deepEqual(savedState(browser), savedFor(1600));
    }
});

test('legacy and reserved-character hash entries load without writing duplicate history', async t => {
    const { createReader, documentHash } = await import('../frontend/src/reader/session.mjs');
    const browser = browserWith(null, '#guide.md');
    const reader = createReader(browser, async () => response('<p>Guide</p>'));
    t.after(() => reader.dispose());
    reader.navigate('notes/数学 #?%.md', '第二节 #?');
    assert.equal(browser.location.hash, documentHash('notes/数学 #?%.md', '第二节 #?'));
    browser.location.hash = '#guide.md';
    browser.dispatchEvent(new Event('hashchange'));
    assert.equal(reader.snapshot().path, 'guide.md');
    assert.equal(reader.snapshot().anchor, null);
    assert.equal(browser.historyWrites.length, 1);
});

test('an open legacy editor migrates to an edit URL and keeps encoded paths and anchors', async t => {
    const { createReader } = await import('../frontend/src/reader/session.mjs');
    const { documentHash, editHref, readDocumentLocation } = await import('../src/viewer-routes.mjs');
    const path = 'notes/数学 #?%.md';
    const anchor = '第二节 #?';
    const browser = browserWith(null, documentHash(path, anchor));
    const legacyKey = 'markdown-view.editing-document.v1';
    const pageState = new Map([[legacyKey, path]]);
    browser.sessionStorage = { getItem: key => pageState.get(key), setItem: (key, value) => pageState.set(key, value) };
    const reader = createReader(browser, async () => response('<p>Guide</p>'));
    t.after(() => reader.dispose());
    const editUrl = editHref(path, anchor);
    assert.deepEqual(browser.historyWrites, [{ method: 'replace', value: editUrl }]);
    assert.equal(pageState.get(legacyKey), '');
    assert.deepEqual(readDocumentLocation(browser.location), { path, anchor, editing: true });
    assert.equal(reader.snapshot().editing, true);
    reader.navigate(path, 'next');
    assert.equal(browser.location.pathname + browser.location.hash, editHref(path, 'next'));
    reader.setEditing(false);
    assert.equal(browser.location.hash, documentHash(path, 'next'));
    assert.equal(browser.location.pathname, '/');
    assert.equal(browser.historyWrites.at(-1).method, 'replace');
});

test('an aborted request that still resolves cannot replace the reopened tab', async t => {
    const { createReader } = await import('../frontend/src/reader/session.mjs');
    const browser = browserWith(null);
    const pending = [];
    const reader = createReader(browser, (_url, { signal }) => new Promise(resolve => pending.push({ signal, resolve })));
    t.after(() => reader.dispose());
    reader.navigate('guide.md');
    reader.close('guide.md');
    assert.equal(pending[0].signal.aborted, true);
    reader.navigate('guide.md');
    pending[1].resolve(response('new'));
    await tick();
    pending[0].resolve(response('old'));
    await tick();
    assert.equal(reader.snapshot().active.html, 'new');
});

test('reordering keeps the active tab, reading positions and browser history', async t => {
    const { createReader, documentHash } = await import('../frontend/src/reader/session.mjs');
    const tabs = ['a.md', 'b.md', 'c.md'].map((path, index) => ({ path, scrollTop: 100 + index }));
    const browser = browserWith({ activePath: 'b.md', tabs }, documentHash('b.md', 'heading'));
    const reader = createReader(browser, async () => response('<p>Document</p>'));
    t.after(() => reader.dispose());
    await tick();
    const { active } = reader.snapshot();
    const [a, b, c] = reader.snapshot().tabs;
    reader.reorder('a.md', 2);
    assert.deepEqual(reader.snapshot().tabs, [b, c, a]);
    assert.equal(reader.snapshot().active, active);
    assert.equal(reader.snapshot().anchor, 'heading');
    assert.deepEqual(browser.historyWrites, []);
    const reordered = reader.snapshot();
    for (const [path, index] of [['a.md', 2], ['missing.md', 1], ['b.md', -1], ['b.md', 3], ['b.md', 1.5]]) {
        reader.reorder(path, index);
        assert.equal(reader.snapshot(), reordered);
    }
    browser.dispatchEvent(new Event('pagehide'));
    assert.deepEqual(savedState(browser), { activePath: 'b.md', tabs: [tabs[1], tabs[2], tabs[0]] });
});

test('closing a batch aborts removed requests and navigates directly to the anchor tab', async t => {
    const { createReader, documentHash } = await import('../frontend/src/reader/session.mjs');
    const tabs = ['a.md', 'b.md', 'c.md', 'd.md'].map((path, index) => ({ path, scrollTop: 100 + index }));
    const browser = browserWith({ activePath: 'd.md', tabs }, documentHash('d.md', 'heading'));
    const requested = [];
    const reader = createReader(browser, (url, { signal }) => {
        requested.push({ path: new URL(url, 'http://localhost').searchParams.get('path'), signal });
        return new Promise(() => {});
    });
    t.after(() => reader.dispose());
    const snapshots = [];
    reader.subscribe(() => snapshots.push(reader.snapshot().path));

    reader.closeRelated('b.md', 'left');
    assert.deepEqual(snapshots, ['d.md']);
    assert.equal(reader.snapshot().anchor, 'heading');
    assert.equal(requested[0].signal.aborted, false);
    assert.deepEqual(browser.historyWrites, []);
    reader.closeRelated('b.md', 'right');
    assert.deepEqual(snapshots, ['d.md', 'b.md']);
    assert.equal(requested[0].signal.aborted, true);
    assert.deepEqual(requested.map(item => item.path), ['d.md', 'b.md']);
    assert.deepEqual(browser.historyWrites, [{ method: 'push', value: documentHash('b.md') }]);
    browser.dispatchEvent(new Event('pagehide'));
    assert.deepEqual(savedState(browser), { activePath: 'b.md', tabs: [tabs[1]] });
});

test('a reloading page restores its own reading session after another page saves', async t => {
    const { createReader } = await import('../frontend/src/reader/session.mjs');
    const storage = () => {
        const values = new Map();
        return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
    };
    const first = browserWith(savedFor(0), '#guide.md');
    const second = browserWith(null, '#guide.md');
    second.localStorage = first.localStorage;
    first.sessionStorage = storage();
    second.sessionStorage = storage();
    const load = async () => response('<p>Guide</p>');
    const firstReader = createReader(first, load);
    const secondReader = createReader(second, load);
    t.after(() => { firstReader.dispose(); secondReader.dispose(); });
    await tick();

    firstReader.navigate('extra.md');
    firstReader.navigate('guide.md');
    firstReader.saveScroll(firstReader.snapshot().active, 320);
    first.dispatchEvent(new Event('pagehide'));
    secondReader.saveScroll(secondReader.snapshot().active, 900);
    second.dispatchEvent(new Event('pagehide'));
    assert.deepEqual(savedState(first), savedFor(900));

    const reloaded = createReader(first, load);
    t.after(() => reloaded.dispose());
    assert.equal(reloaded.snapshot().active.scrollTop, 320);
    assert.deepEqual(reloaded.snapshot().tabs.map(tab => tab.path), ['guide.md', 'extra.md']);
});
