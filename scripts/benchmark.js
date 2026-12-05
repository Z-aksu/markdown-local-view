const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { createApp, getFileTree, renderMarkdown } = require('../src/server');

function mathDocument(sections) {
    return Array.from({ length: sections }, (_, i) =>
        `### Section ${i}\n\nText with $x_{${i}} \\implies y_{${i}}$ and $\\frac{1}{2}$.\n\n`
    ).join('');
}

function report(label, samples) {
    const ordered = [...samples].sort((a, b) => a - b);
    const median = ordered[Math.floor(ordered.length / 2)];
    console.log(`${label}: median ${median.toFixed(1)} ms [${samples.map(ms => ms.toFixed(1)).join(', ')}]`);
}

async function measure(action) {
    const start = performance.now();
    await action();
    return performance.now() - start;
}

async function browserBenchmark(root) {
    const { chromium } = require('playwright');
    await fs.writeFile(path.join(root, 'formula.md'), `# Formula benchmark\n\n${mathDocument(250)}`);
    await fs.writeFile(path.join(root, 'readme.md'), '# Small document\n');
    const server = createApp(root).listen(0, '127.0.0.1');
    const cold = [];
    const warm = [];
    let browser;
    try {
        await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
        const base = `http://127.0.0.1:${server.address().port}`;
        browser = await chromium.launch();
        console.log(`Chromium ${browser.version()}, desktop viewport 1280 x 800`);
        for (let run = 0; run < 3; run++) {
            const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
            try {
                // Measure in the browser, without locator polling or RPC time.
                await page.addInitScript(() => {
                    window.benchmarkWhenRendered = start => new Promise((resolve, reject) => {
                        const observer = new MutationObserver(check);
                        const timeout = setTimeout(() => {
                            observer.disconnect();
                            reject(new Error('Expected 500 formulas to render within 15 seconds'));
                        }, 15_000);
                        async function check() {
                            const article = document.getElementById('markdown-content');
                            if (article?.querySelectorAll('.katex').length !== 500) return;
                            observer.disconnect();
                            await document.fonts.ready;
                            await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
                            clearTimeout(timeout);
                            resolve(performance.now() - start);
                        }
                        observer.observe(document, { childList: true, subtree: true });
                        void check();
                    });
                    window.benchmarkCold = window.benchmarkWhenRendered(0);
                });
                await page.goto(`${base}/#file/formula.md`, { waitUntil: 'domcontentloaded' });
                cold.push(await page.evaluate(() => window.benchmarkCold));
                await page.getByRole('link', { name: 'readme.md', exact: true }).click();
                await page.getByRole('heading', { name: 'Small document' }).waitFor();
                const tab = page.getByRole('tab', { name: /formula\.md/ });
                warm.push(await tab.evaluate(element => {
                    const finished = window.benchmarkWhenRendered(performance.now());
                    element.click();
                    return finished;
                }));
            } finally {
                await page.close();
            }
        }
    } finally {
        try { await browser?.close(); }
        finally { if (server.listening) await new Promise(resolve => server.close(resolve)); }
    }
    report('Browser: cold navigation to 500 rendered formulas + fonts + 2 frames', cold);
    report('Browser: switch back to cached document + layout', warm);
}

async function main() {
    console.log(`${process.platform} ${process.arch}, ${os.cpus()[0]?.model}, Node ${process.version}`);
    for (const sections of [250, 1000, 3000]) {
        const source = mathDocument(sections);
        renderMarkdown(source, 'benchmark.md'); // One warmup per size.
        const samples = [];
        let html;
        for (let run = 0; run < 3; run++) {
            samples.push(await measure(() => { html = renderMarkdown(source, 'benchmark.md'); }));
            assert.equal([...html.matchAll(/class="md-math"/g)].length, sections * 2);
        }
        report(`Markdown: ${Buffer.byteLength(source)} bytes, ${sections * 2} formulas`, samples);
    }

    const temp = path.resolve(os.tmpdir());
    const prefix = 'markdown-view-benchmark-';
    const root = await fs.mkdtemp(path.join(temp, prefix));
    try {
        const treeRoot = path.join(root, 'tree');
        await fs.mkdir(treeRoot);
        for (let folder = 0; folder < 40; folder++) {
            const dir = path.join(treeRoot, `group-${folder}`);
            await fs.mkdir(dir);
            await Promise.all(Array.from({ length: 25 }, (_, i) => fs.writeFile(path.join(dir, `${i}.md`), '# Note')));
        }
        await getFileTree(treeRoot);
        const scans = [];
        for (let run = 0; run < 3; run++) {
            let tree;
            scans.push(await measure(async () => { tree = await getFileTree(treeRoot); }));
            assert.equal(tree.reduce((sum, dir) => sum + dir.children.length, 0), 1000);
        }
        report('Tree: scan 1000 Markdown files across 40 directories', scans);
        if (process.argv.includes('--browser')) await browserBenchmark(root);
    } finally {
        // Only delete the exact, freshly created child of the temp directory.
        assert.ok(path.dirname(path.resolve(root)) === temp && path.basename(root).startsWith(prefix));
        await fs.rm(root, { recursive: true, force: true });
    }
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
