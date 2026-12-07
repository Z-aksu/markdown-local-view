export const DOCUMENT_HASH_PREFIX = '#file/';
export const EDIT_PATH_PREFIX = '/edit/';
export const SHARE_PATH = '/share';
export const ARTICLE_SHARE_REQUEST = '/api/share-link';
export const FOLDER_SHARE_REQUEST = '/api/share-folder-link';
const editSuffix = '?mode=edit';

const decode = value => {
    try { return decodeURIComponent(value); } catch { return value; }
};
const anchorHash = anchor => anchor === null ? '' : `#${encodeURIComponent(anchor)}`;

export function readHash(hash) {
    if (!hash.startsWith(DOCUMENT_HASH_PREFIX)) return { path: decode(hash.slice(1)), anchor: null, editing: false };
    const index = hash.indexOf('#', DOCUMENT_HASH_PREFIX.length);
    const route = hash.slice(DOCUMENT_HASH_PREFIX.length, index < 0 ? undefined : index);
    const editing = route.endsWith(editSuffix);
    const path = decode(editing ? route.slice(0, -editSuffix.length) : route);
    return { path, anchor: index < 0 ? null : decode(hash.slice(index + 1)), editing: Boolean(path && editing) };
}

export function documentHash(path, anchor = null, editing = false) {
    if (!path) return '#';
    return `${DOCUMENT_HASH_PREFIX}${encodeURIComponent(path)}${editing ? editSuffix : ''}${anchorHash(anchor)}`;
}

export const isEditPath = (pathname = '/') => pathname.startsWith(EDIT_PATH_PREFIX);

export function editHref(path, anchor = null) {
    return `${EDIT_PATH_PREFIX}${path.split('/').map(encodeURIComponent).join('/')}${anchorHash(anchor)}`;
}

export function readDocumentLocation({ pathname, hash = '' }) {
    if (!isEditPath(pathname)) return readHash(hash);
    const path = decode(pathname.slice(EDIT_PATH_PREFIX.length));
    return { path, anchor: hash ? decode(hash.slice(1)) : null, editing: Boolean(path) };
}

export const isSharePath = pathname => pathname.replace(/\/$/, '').toLowerCase() === SHARE_PATH;

export function readShareRoute({ pathname, search }) {
    if (!isSharePath(pathname)) return null;
    const params = new URLSearchParams(search);
    const token = params.get('token');
    return params.has('folder') ? { type: 'folder', folder: params.get('folder'), token }
        : { type: 'article', path: params.get('path'), token };
}

export function shareHref({ path, folder, token, anchor = null }) {
    const params = new URLSearchParams(folder === undefined ? { path } : { folder });
    if (token !== undefined && token !== null) params.set('token', token);
    return `${SHARE_PATH}?${params}${anchorHash(anchor)}`;
}

export function shareRequestHref(path, type = 'article') {
    const endpoint = type === 'folder' ? FOLDER_SHARE_REQUEST : ARTICLE_SHARE_REQUEST;
    return `${endpoint}?${new URLSearchParams({ path })}`;
}
