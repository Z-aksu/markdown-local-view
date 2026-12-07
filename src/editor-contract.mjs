import { markdownExtensions } from './markdown-extensions.mjs';

export const MAX_EDITOR_DOCUMENT = 1024 * 1024;
export const MAX_EDITOR_FILES = 12;
export const MAX_EDITOR_FILE = 16 * 1024 * 1024;
export const MAX_EDITOR_UPLOAD = 32 * 1024 * 1024;

export const pendingResourcePattern = /images\/mdv-pending-[a-f0-9-]{36}\.[a-z0-9]{1,12}/g;
export const pendingResourcePaths = source => new Set(source.match(pendingResourcePattern) ?? []);
export const encodePathPart = name => encodeURIComponent(name).replace(/[()]/g, char => char === '(' ? '%28' : '%29');
export const decodePath = value => {
    try { return decodeURIComponent(value); } catch { return value; }
};
export const displayResourcePath = href => /^(?:https?:)?\/\//i.test(href) ? href : decodePath(href);

const webPage = /\.(?:html?|aspx?|php|jsp)$/i;
export const localFileReference = href => /^(?:file:|[a-z]:[\\/]|\\\\)/i.test(href);

export function attachmentPath(href) {
    const external = /^(?:https?:)?\/\//i.test(href);
    const localFile = localFileReference(href);
    if (!external && !localFile && /^[a-z][a-z\d+.-]*:/i.test(href)) return null;
    const path = decodePath(href.split(/[?#]/, 1)[0].replace(/^(?:https?:)?\/\/[^/]+/i, '')).replaceAll('\\', '/');
    const name = path.split('/').at(-1);
    if (!name || name === '.' || name === '..') return null;
    const extension = name.lastIndexOf('.');
    if (!localFile && extension > 0 && markdownExtensions.has(name.slice(extension).toLowerCase())) return null;
    if (external && (!/\.[a-z\d]{1,12}$/i.test(name) || webPage.test(name))) return null;
    return name;
}

const attachmentKinds = {
    pdf: 'pdf', doc: 'word', docx: 'word', odt: 'word', rtf: 'word',
    xls: 'sheet', xlsx: 'sheet', csv: 'sheet', tsv: 'sheet', ods: 'sheet',
    ppt: 'slides', pptx: 'slides', odp: 'slides',
    zip: 'archive', rar: 'archive', '7z': 'archive', gz: 'archive', tar: 'archive',
    mp3: 'audio', wav: 'audio', m4a: 'audio', flac: 'audio', ogg: 'audio',
    mp4: 'video', mov: 'video', webm: 'video', mkv: 'video', avi: 'video',
    json: 'code', js: 'code', ts: 'code', jsx: 'code', tsx: 'code', css: 'code', xml: 'code',
    yaml: 'code', yml: 'code', sql: 'code', py: 'code', java: 'code'
};

export function attachmentKind(value) {
    const name = value.split('/').at(-1);
    const extension = name.includes('.') ? name.split('.').at(-1).toLowerCase() : '';
    return Object.hasOwn(attachmentKinds, extension) ? attachmentKinds[extension] : 'file';
}

export const imageExtensions = Object.freeze({
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
    'image/bmp': 'bmp', 'image/avif': 'avif', 'image/svg+xml': 'svg', 'image/x-icon': 'ico',
    'image/vnd.microsoft.icon': 'ico', 'image/tiff': 'tiff', 'image/heic': 'heic', 'image/heif': 'heif'
});

const imageSuffixes = new Set([...Object.values(imageExtensions), 'jpeg', 'tif']);

export function resourceImageExtension(name, mime) {
    const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
    if (imageSuffixes.has(extension)) return extension;
    return Object.hasOwn(imageExtensions, mime) ? imageExtensions[mime] : '';
}

