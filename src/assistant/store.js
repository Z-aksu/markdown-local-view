const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const initSqlJs = require('sql.js');
const { directory, fail, readLimited } = require('./files');

let sql;
async function openStore(directory, checkLock = () => {}) {
    sql ||= initSqlJs();
    const SQL = await sql;
    const file = path.join(directory, 'assistant.sqlite');
    const read = () => readLimited(file, 128 * 1024 * 1024, 'databaseTooLarge').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
    });
    let db = new SQL.Database(await read());
    let tail = Promise.resolve();
    db.run(`
        CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, path TEXT UNIQUE NOT NULL, identity TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS document_identity ON documents (identity);
        CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, document_id TEXT NOT NULL, title TEXT NOT NULL, updated INTEGER NOT NULL, thread TEXT);
        CREATE INDEX IF NOT EXISTS session_document_history ON sessions (document_id, updated DESC, id DESC);
        CREATE TABLE IF NOT EXISTS turns (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, created INTEGER NOT NULL,
            prompt TEXT NOT NULL, attachments TEXT NOT NULL, status TEXT NOT NULL, reply TEXT, error TEXT, proposal TEXT, applied INTEGER, activity TEXT);
        CREATE INDEX IF NOT EXISTS turn_session ON turns (session_id, created);
        CREATE TABLE IF NOT EXISTS trash_documents (trash_id TEXT NOT NULL, document_id TEXT NOT NULL, PRIMARY KEY (trash_id, document_id));
    `);
    function all(query, params = []) {
        const stmt = db.prepare(query, params);
        const rows = [];
        try { while (stmt.step()) rows.push(stmt.getAsObject()); }
        finally { stmt.free(); }
        return rows;
    }
    const one = (query, params) => all(query, params)[0];
    const run = (query, params) => db.run(query, params);
    function change(action) {
        const operation = tail.then(async () => {
            checkLock();
            // SQL.js reopens the connection on export, so apply this for each change.
            db.run('PRAGMA secure_delete = ON');
            db.run('BEGIN');
            let result;
            try { result = action(); db.run('COMMIT'); }
            catch (error) { db.run('ROLLBACK'); throw error; }
            const temporary = path.join(directory, `assistant-${randomUUID()}.tmp`);
            try {
                const handle = await fs.open(temporary, 'wx', 0o600);
                try { await handle.writeFile(db.export()); await handle.sync(); }
                finally { await handle.close(); }
                checkLock();
                await fs.rename(temporary, file);
                return result;
            } catch (error) {
                await fs.unlink(temporary).catch(() => {});
                const persisted = await read();
                db.close();
                db = new SQL.Database(persisted);
                throw error;
            }
        });
        tail = operation.catch(() => {});
        return operation;
    }
    // Initialize a new file and make unfinished work from the previous process recoverable.
    await change(() => {
        run('DROP INDEX IF EXISTS session_document');
        if (!all('PRAGMA table_info(turns)').some(column => column.name === 'activity')) run('ALTER TABLE turns ADD COLUMN activity TEXT');
        run("UPDATE turns SET status = 'error', error = 'interrupted' WHERE status = 'running'");
    });
    return { all, one, run, change, idle: () => tail, close: () => db.close() };
}

async function lockStore(root, { create = true } = {}) {
    const data = await directory(root, ['.md', 'data'], create).catch(error => {
        if (!create && error.code === 'ENOENT') return null;
        throw error;
    });
    if (!data || (!create && !await fs.lstat(path.join(data, 'assistant.sqlite')).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
    }))) return null;
    let lockLost = false;
    const unlock = await require('proper-lockfile').lock(data, {
        lockfilePath: path.join(data, 'assistant.lock'), onCompromised: () => { lockLost = true; }
    });
    const check = () => { if (lockLost) fail(503, 'unavailable'); };
    try {
        const store = await openStore(data, check);
        return { store, check, async close() {
            await store.idle();
            store.close();
            await unlock().catch(() => {});
        } };
    } catch (error) { await unlock().catch(() => {}); throw error; }
}

module.exports = { lockStore };
