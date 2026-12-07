const { watch } = require('node:fs');
const path = require('node:path');

const MAX_STREAMS = 32;
const MAX_CACHED_HTML = 256 * 1024;
const CHECK_DELAY = 300;
const MIN_CHECK_INTERVAL = 1000;
const HEARTBEAT_INTERVAL = 15000;
const MAX_LIVE_BYTES = 1024 * 1024;

function createLivePreview(readRevision, watchDirectory = watch) {
    const directories = new Map();
    const pausedDirectories = new Set();
    const files = new Map();
    const clients = new Set();
    const queue = new Set();
    let heartbeat;
    let draining = false;
    let closed = false;
    const nameKey = name => process.platform === 'win32' ? name.toLowerCase() : name;
    const inDirectory = (parent, candidate) => {
        const relative = path.relative(parent, candidate);
        return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    };

    function schedule(file) {
        if (!file.clients.size || file.timer || queue.has(file)) return;
        if (file.reading) { file.checkAgain = true; return; }
        const delay = Math.max(CHECK_DELAY, file.nextCheck - Date.now());
        file.timer = setTimeout(() => {
            file.timer = undefined;
            queue.add(file);
            void drain();
        }, delay).unref();
    }

    // The queue can contain at most one check per watched file. One worker bounds
    // disk I/O when several active files are saved together.
    async function drain() {
        if (draining) return;
        draining = true;
        try {
            for (const file of queue) {
                queue.delete(file);
                file.reading = true;
                file.nextCheck = Date.now() + MIN_CHECK_INTERVAL;
                try {
                    const result = await readRevision(file.fullPath);
                    if (result === null) {
                        for (const client of file.clients) finish(client);
                    } else {
                        file.retried = false;
                        const { revision, empty } = result;
                        // An in-place save can temporarily leave a zero-byte file.
                        if (empty && revision !== file.revision && revision !== file.emptyCandidate) {
                            file.emptyCandidate = revision;
                            file.checkAgain = true;
                        } else {
                            file.emptyCandidate = undefined;
                            file.revision = revision;
                            for (const client of file.clients) sendRevision(client, revision);
                        }
                    }
                } catch {
                    file.emptyCandidate = undefined;
                    // A replace-on-save can briefly leave the path missing or locked.
                    if (!file.retried) { file.retried = true; file.checkAgain = true; }
                } finally {
                    file.reading = false;
                    if (file.checkAgain) { file.checkAgain = false; schedule(file); }
                }
            }
        } finally {
            draining = false;
        }
    }

    function release(client) {
        const { res, file } = client;
        if (!clients.delete(client)) return;
        res.off('close', client.cleanup);
        file.clients.delete(client);
        if (!clients.size) { clearInterval(heartbeat); heartbeat = undefined; }
        if (file.clients.size) return;
        clearTimeout(file.timer);
        queue.delete(file);
        files.delete(file.fullPath);
        file.cached = undefined;
        const { directory, name } = file;
        const matching = directory.files.get(name);
        matching.delete(file);
        if (!matching.size) directory.files.delete(name);
        if (directory.files.size) return;
        directories.delete(directory.path);
        directory.watcher.close();
    }

    function finish(client) {
        release(client);
        client.res.end();
    }

    function write(client, message) {
        // Drop slow connections before they can accumulate a queue of notifications.
        const { res } = client;
        if (client.isAllowed && !client.isAllowed()) { finish(client); return; }
        if (res.destroyed || res.writableEnded || !res.write(message)) {
            release(client);
            res.destroy();
        }
    }

    function sendRevision(client, revision) {
        if (client.revision === revision) return;
        client.revision = revision;
        write(client, `data: ${revision}\n\n`);
    }

    function getDirectory(parent) {
        if (directories.has(parent)) return directories.get(parent);
        const directory = { path: parent, files: new Map() };
        directory.watcher = watchDirectory(parent, { persistent: false }, (_event, filename) => {
            if (filename) {
                for (const file of directory.files.get(nameKey(filename)) || []) schedule(file);
            } else {
                for (const group of directory.files.values()) for (const file of group) schedule(file);
            }
        });
        const closeClients = () => {
            for (const group of directory.files.values()) {
                for (const file of group) for (const client of file.clients) finish(client);
            }
        };
        directory.watcher.on('error', closeClients);
        directory.watcher.on('close', closeClients);
        directories.set(parent, directory);
        return directory;
    }

    return {
        async withoutDirectoryWatchers(parent, action) {
            // Windows holds directory handles open while watching them.
            pausedDirectories.add(parent);
            try {
                const closing = [];
                for (const directory of directories.values()) {
                    if (!inDirectory(parent, directory.path)) continue;
                    closing.push(new Promise(resolve => directory.watcher.once('close', resolve)));
                    for (const group of directory.files.values()) {
                        for (const file of group) for (const client of file.clients) finish(client);
                    }
                }
                await Promise.all(closing);
                return await action();
            } finally { pausedDirectories.delete(parent); }
        },
        subscribe(fullPath, realPath, res, isAllowed) {
            if (closed || clients.size >= MAX_STREAMS || res.destroyed) return false;
            const parent = path.dirname(realPath);
            for (const paused of pausedDirectories) if (inDirectory(paused, parent)) return false;
            let file = files.get(fullPath);
            if (!file) {
                let directory;
                try { directory = getDirectory(parent); } catch { return false; }
                const name = nameKey(path.basename(realPath));
                file = { fullPath, directory, name, clients: new Set(), nextCheck: 0 };
                if (!directory.files.has(name)) directory.files.set(name, new Set());
                directory.files.get(name).add(file);
                files.set(fullPath, file);
            }
            const client = { res, file, isAllowed, cleanup: () => release(client) };
            file.clients.add(client);
            clients.add(client);
            res.once('close', client.cleanup);
            res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform' });
            res.flushHeaders();
            heartbeat ??= setInterval(() => {
                for (const subscriber of clients) write(subscriber, ': heartbeat\n\n');
            }, HEARTBEAT_INTERVAL).unref();
            if (file.revision) sendRevision(client, file.revision);
            schedule(file);
            return true;
        },
        render(fullPath, revision, render) {
            const file = files.get(fullPath);
            if (file?.cached?.revision === revision) return file.cached.html;
            const html = render();
            if (file) file.cached = html.length <= MAX_CACHED_HTML ? { revision, html } : undefined;
            return html;
        },
        close() {
            closed = true;
            for (const client of clients) finish(client);
        }
    };
}

module.exports = { createLivePreview, MAX_LIVE_BYTES };
