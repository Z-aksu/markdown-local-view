const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { promisify } = require('node:util');

const { actionMessage } = require('./viewer-locale');

const runFile = promisify(execFile);

class EditorResolutionError extends Error {
    constructor(messageKey) {
        super(actionMessage('en', messageKey));
        this.messageKey = messageKey;
    }
}

async function findRegisteredEditor(filename, isVSCode) {
    const systemRoot = process.env.SystemRoot || process.env.windir;
    if (!systemRoot || !path.isAbsolute(systemRoot)) return [];
    const reg = path.join(systemRoot, 'System32', 'reg.exe');
    const keys = [[`Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${filename}`, false]];
    if (isVSCode) keys.push([`Software\\Classes\\Applications\\${filename}\\shell\\open\\command`, true]);
    const entries = await Promise.all(['HKCU', 'HKLM'].flatMap(hive => keys.flatMap(([key, isCommand]) =>
        ['', '/reg:32', '/reg:64'].map(async view => {
            try {
                const { stdout } = await runFile(reg, ['query', `${hive}\\${key}`, '/ve', ...(view ? [view] : [])], {
                    windowsHide: true, timeout: 2000
                });
                const value = stdout.match(/\bREG_(?:EXPAND_)?SZ[ \t]+([^\r\n]+)/)?.[1].trim();
                // Read only the quoted executable from a file association, never its command arguments.
                const executable = isCommand ? value?.match(/^"([^"]+)"(?:\s|$)/)?.[1] : value?.replace(/^"(.*)"$/, '$1');
                return executable?.replace(/%([^%]+)%/g, (match, name) => process.env[name] ?? match);
            } catch (_) { return null; }
        })
    )));
    return entries.filter(file => file && (!isVSCode || path.basename(file).toLowerCase() === filename.toLowerCase()));
}

async function isExecutable(file) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) return false;
    if (process.platform === 'win32' && (!/^[a-z]:[/\\]/i.test(file) || !/\.exe$/i.test(file))) return false;
    try {
        if (!(await fs.stat(file)).isFile()) return false;
        if (process.platform !== 'win32') await fs.access(file, constants.X_OK);
        return true;
    } catch (_) { return false; }
}

function isInside(directory, candidate) {
    const relative = path.relative(directory, candidate);
    return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

async function resolveEditor(override, app, workspaceRoot = process.cwd()) {
    if (override !== undefined) {
        if (!(await isExecutable(override))) throw new EditorResolutionError('invalidEditorPath');
        return path.normalize(override);
    }

    if (app === 'custom') throw new EditorResolutionError('missingCustomEditorPath');

    const isVSCode = app === 'vscode';
    const windows = process.platform === 'win32';
    const command = isVSCode ? 'code' : 'typora';
    const filename = windows ? (isVSCode ? 'Code.exe' : 'Typora.exe') : command;
    let candidates;
    if (windows) {
        const installFolder = isVSCode ? 'Microsoft VS Code' : 'Typora';
        const localFolders = isVSCode ? [`Programs/${installFolder}`] : ['Programs/Typora', 'Typora'];
        candidates = [
            ...await findRegisteredEditor(filename, isVSCode),
            ...[process.env.ProgramW6432, process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
                .filter(Boolean).map(dir => path.join(dir, installFolder, filename)),
            ...(process.env.LOCALAPPDATA ? localFolders.map(dir => path.join(process.env.LOCALAPPDATA, dir, filename)) : [])
        ];
    } else if (process.platform === 'darwin') {
        const bundleExecutable = isVSCode ? 'Visual Studio Code.app/Contents/Resources/app/bin/code' : 'Typora.app/Contents/MacOS/Typora';
        candidates = [path.join('/Applications', bundleExecutable), path.join(os.homedir(), 'Applications', bundleExecutable)];
    } else {
        candidates = [path.join('/usr/bin', command), path.join('/usr/local/bin', command)];
    }
    for (const candidate of new Set(candidates)) {
        if (await isExecutable(candidate)) return path.normalize(candidate);
    }

    const cwd = process.cwd();
    const pathCandidates = new Set();
    for (const entry of (process.env.PATH || '').split(path.delimiter)) {
        const dir = entry.replace(/^"(.*)"$/, '$1');
        if (!path.isAbsolute(dir) || path.relative(cwd, dir) === '') continue;
        pathCandidates.add(path.join(dir, filename));
        // VS Code exposes bin/code.cmd on Windows, but we launch the GUI executable directly.
        if (windows && isVSCode && path.basename(dir).toLowerCase() === 'bin') {
            pathCandidates.add(path.join(dir, '..', filename));
        }
    }
    const realWorkspace = isVSCode ? await fs.realpath(workspaceRoot).catch(() => workspaceRoot) : null;
    const realCwd = isVSCode ? await fs.realpath(cwd).catch(() => cwd) : null;
    for (const candidate of pathCandidates) {
        if (isVSCode && (isInside(workspaceRoot, candidate) || path.relative(cwd, path.dirname(candidate)) === '')) continue;
        if (!(await isExecutable(candidate))) continue;
        if (isVSCode) {
            // Do not discover executable files inside the document library, even via a linked PATH directory.
            const real = await fs.realpath(candidate).catch(() => null);
            if (!real || isInside(realWorkspace, real) || path.relative(realCwd, path.dirname(real)) === '') continue;
        }
        return path.normalize(candidate);
    }
    throw new EditorResolutionError(isVSCode ? 'missingVSCode' : 'missingTypora');
}

function launchEditor(executable, documentPath) {
    return new Promise((resolve, reject) => {
        const child = spawn(executable, [documentPath], {
            shell: false, cwd: path.dirname(executable), detached: true, stdio: 'ignore'
        });
        child.once('error', reject);
        child.once('spawn', () => { child.unref(); resolve(); });
    });
}

module.exports = { resolveEditor, launchEditor };
