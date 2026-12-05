const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const CONFIG_DIR = '.md';
const DEFAULT_AGENT = Object.freeze({ enabled: true, baseUrl: 'https://api.ai-bro.net', apiKey: '', model: 'gpt-6.2-astra' });
const DEFAULT_CONFIG = Object.freeze({
    language: 'en',
    ignoreFolders: Object.freeze(['images']),
    editor: Object.freeze({ app: 'typora' }),
    agent: DEFAULT_AGENT
});

function isConfigPath(relativePath) {
    return relativePath.split(/[/\\]/)[0].toLowerCase() === CONFIG_DIR;
}

function checkKeys(value, keys, name) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} must be an object.`);
    for (const key of Object.keys(value)) {
        if (!keys.includes(key)) throw new Error(`Unknown setting: ${name}.${key}.`);
    }
}

function withCredentials(config) {
    return {
        ...config,
        username: config.username ?? `reader-${randomBytes(6).toString('hex')}`,
        password: config.password ?? randomBytes(24).toString('base64url')
    };
}

function validCredential(value) {
    return typeof value === 'string' && !!value.trim() && !/[\x00-\x1f\x7f]/.test(value) && Buffer.byteLength(value) <= 1024;
}

function parseConfig(text, requireLogin, agentDefaults) {
    const data = JSON.parse(text.replace(/^\uFEFF/, ''));
    checkKeys(data, [...Object.keys(DEFAULT_CONFIG), 'username', 'password', 'mode', 'fileManagement'], 'config');
    if (Object.hasOwn(data, 'mode') && !['view', 'edit'].includes(data.mode)) {
        throw new Error('Legacy mode must be "view" or "edit".');
    }
    const { fileManagement = {}, editor = {} } = data;
    checkKeys(fileManagement, ['create', 'rename', 'delete'], 'fileManagement');
    checkKeys(editor, ['enabled', 'app'], 'editor');
    if ([...Object.values(fileManagement), ...(Object.hasOwn(editor, 'enabled') ? [editor.enabled] : [])]
        .some(value => typeof value !== 'boolean')) {
        throw new Error('create, rename, delete and enabled must be true or false.');
    }
    const app = Object.hasOwn(editor, 'app') ? editor.app : DEFAULT_CONFIG.editor.app;
    if (!['typora', 'vscode', 'custom'].includes(app)) throw new Error('editor.app must be "typora", "vscode" or "custom".');
    const legacy = Object.hasOwn(data, 'mode') || Object.hasOwn(data, 'fileManagement') || Object.hasOwn(editor, 'enabled');
    const language = Object.hasOwn(data, 'language') ? data.language : DEFAULT_CONFIG.language;
    if (!['en', 'zh-CN'].includes(language)) throw new Error('language must be "en" or "zh-CN".');
    const ignoreFolders = Object.hasOwn(data, 'ignoreFolders') ? data.ignoreFolders : DEFAULT_CONFIG.ignoreFolders;
    if (!Array.isArray(ignoreFolders) || ignoreFolders.some(name =>
        typeof name !== 'string' || !name.trim() || name === '.' || name === '..' || /[/\\\x00-\x1f]/.test(name))) {
        throw new Error('ignoreFolders must be an array of folder names without paths.');
    }
    const storedAgent = Object.hasOwn(data, 'agent') ? data.agent : {};
    checkKeys(storedAgent, Object.keys(DEFAULT_AGENT), 'agent');
    const agent = { ...agentDefaults, ...storedAgent };
    if (typeof agent.enabled !== 'boolean') throw new Error('agent.enabled must be true or false.');
    for (const key of ['baseUrl', 'apiKey', 'model']) {
        if (typeof agent[key] !== 'string' || (agent[key] !== '' && !validCredential(agent[key]))) {
            throw new Error(`agent.${key} must be a single-line string of up to 1024 bytes.`);
        }
    }
    const config = { language, ignoreFolders, editor: { app }, agent };
    for (const key of ['username', 'password']) {
        if (!Object.hasOwn(data, key)) continue;
        if (!validCredential(data[key])) throw new Error(`${key} must be a non-empty string of up to 1024 bytes.`);
        config[key] = data[key];
    }
    if (requireLogin) Object.assign(config, withCredentials(config));
    const needsRewrite = legacy || !Object.hasOwn(editor, 'app') || Object.keys(config).some(key => !Object.hasOwn(data, key)) ||
        Object.keys(DEFAULT_AGENT).some(key => !Object.hasOwn(storedAgent, key));
    return { config, needsRewrite };
}

function formatConfig(config) {
    return `${JSON.stringify(config, null, 2)}\n`;
}

function sameEntry(a, b) {
    return a.dev === b.dev && a.ino === b.ino;
}

async function checkConfigDir(configDir, original) {
    const directory = await fs.lstat(configDir);
    if (!directory.isDirectory() || directory.isSymbolicLink() || (original && !sameEntry(directory, original))) {
        throw new Error('.md must be a real directory and must not change during startup.');
    }
    return directory;
}

async function persistConfig(configPath, config, directory, configFile, requireLogin) {
    const configDir = path.dirname(configPath);
    await checkConfigDir(configDir, directory);
    // Write beside the original first so a failed write leaves the original JSON intact.
    const temporaryPath = path.join(configDir, `config-${randomUUID()}.tmp`);
    const temporaryFile = await fs.open(temporaryPath, 'wx', requireLogin ? 0o600 : configFile.mode & 0o777);
    try {
        try { await temporaryFile.writeFile(formatConfig(config)); } finally { await temporaryFile.close(); }
        await checkConfigDir(configDir, directory);
        const current = await fs.lstat(configPath);
        if (!current.isFile() || !sameEntry(current, configFile) || current.size !== configFile.size ||
            current.mtimeMs !== configFile.mtimeMs || current.ctimeMs !== configFile.ctimeMs) {
            throw new Error('config.json changed during startup.');
        }
        await fs.rename(temporaryPath, configPath);
    } catch (error) {
        await fs.unlink(temporaryPath).catch(() => {});
        throw error;
    }
}

async function loadWorkspaceConfig(root, warn = console.warn, { requireLogin = false, initialAgentKey } = {}) {
    const configDir = path.join(root, CONFIG_DIR);
    const configPath = path.join(configDir, 'config.json');
    const agentDefaults = validCredential(initialAgentKey) ? { ...DEFAULT_AGENT, apiKey: initialAgentKey.trim() } : DEFAULT_AGENT;
    const defaults = { ...DEFAULT_CONFIG, agent: agentDefaults };
    try {
        const directory = await checkConfigDir(configDir).catch(async error => {
            if (error.code !== 'ENOENT') throw error;
            try { await fs.mkdir(configDir); } catch (error) { if (error.code !== 'EEXIST') throw error; }
            return checkConfigDir(configDir);
        });
        const configFile = await fs.lstat(configPath).catch(async error => {
            if (error.code !== 'ENOENT') throw error;
            try {
                await fs.writeFile(configPath, formatConfig(requireLogin ? withCredentials(defaults) : defaults), { flag: 'wx', mode: 0o600 });
            } catch (error) {
                if (error.code !== 'EEXIST') throw error;
            }
            return fs.lstat(configPath);
        });
        if (!configFile.isFile() || configFile.isSymbolicLink() || configFile.nlink !== 1 || configFile.size > 64 * 1024) {
            throw new Error('config.json must be a regular file no larger than 64 KB.');
        }
        const { config, needsRewrite } = parseConfig(await fs.readFile(configPath, 'utf8'), requireLogin, agentDefaults);
        if (needsRewrite) {
            try {
                await persistConfig(configPath, config, directory, configFile, requireLogin);
            } catch (error) {
                if (requireLogin) throw error;
                warn(`Could not update ${configPath}; using the loaded settings: ${error.message}`);
            }
        }
        return config;
    } catch (error) {
        if (requireLogin) throw new Error(`Could not load or update ${configPath}. Check the JSON settings and file permissions.`);
        warn(`Using defaults; could not load ${configPath}: ${error.message}`);
        return DEFAULT_CONFIG;
    }
}

// Store independently of credentials so a password change does not break shared links.
async function loadSigningKey(root) {
    const directory = path.join(root, CONFIG_DIR);
    const original = await checkConfigDir(directory);
    const keyPath = path.join(directory, 'signing-key');
    const entry = await fs.lstat(keyPath).catch(async error => {
        if (error.code !== 'ENOENT') throw error;
        await checkConfigDir(directory, original);
        try { await fs.writeFile(keyPath, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 }); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        return fs.lstat(keyPath);
    });
    if (!entry.isFile() || entry.isSymbolicLink() || entry.size !== 64) throw new Error(`Invalid key file: ${keyPath}`);
    const key = await fs.readFile(keyPath, 'utf8');
    await checkConfigDir(directory, original);
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error(`Invalid key file: ${keyPath}`);
    return Buffer.from(key, 'hex');
}

module.exports = { DEFAULT_CONFIG, DEFAULT_AGENT, isConfigPath, loadSigningKey, loadWorkspaceConfig, validCredential };
