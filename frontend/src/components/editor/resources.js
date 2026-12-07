import { StateEffect } from '@codemirror/state';
import { WidgetType } from '@codemirror/view';
import { attachmentKind, attachmentPath, decodePath, displayResourcePath, encodePathPart, localFileReference,
    pendingResourcePattern } from '../../../../src/editor-contract.mjs';

export const refreshResources = StateEffect.define();

export function projectPaths(source, replacements) {
    return replacements.size ? source.replaceAll(pendingResourcePattern, key => replacements.get(key) ?? key) : source;
}

export const pathShown = resource => resource.unresolved ? '' : resource.pending ? 'images/' + resource.pending.name
    : displayResourcePath(resource.url);

export function mapResource(resource, changes) {
    const from = changes.mapPos(resource.from, 1);
    const to = changes.mapPos(resource.to, -1);
    return { ...resource, from, to, labelFrom: changes.mapPos(resource.labelFrom, 1), labelTo: changes.mapPos(resource.labelTo, -1),
        urlFrom: changes.mapPos(resource.urlFrom, 1), urlTo: changes.mapPos(resource.urlTo, -1) };
}

export function resourceUrl(documentPath, url) {
    if (localFileReference(url)) return null;
    if (/^(?:https?:)?\/\//i.test(url)) return url;
    if (/^[a-z][a-z\d+.-]*:/i.test(url) || !url) return null;
    const [, pathname, suffix] = /^([^?#]*)([\s\S]*)$/.exec(url);
    if (!pathname) return null;
    const parts = pathname.startsWith('/') ? [] : documentPath.split('/').slice(0, -1);
    for (const part of decodePath(pathname).replaceAll('\\', '/').split('/')) {
        if (!part || part === '.') continue;
        if (part === '..') { if (!parts.pop()) return null; }
        else parts.push(part);
    }
    if (!parts.length || parts[0] === '.md') return null;
    return '/assets/' + parts.map(encodePathPart).join('/') + suffix;
}

export const escapeResourceLabel = label => label.replace(/[\\[\]*_~]/g, character => '\\' + character).replace(/[\r\n]/g, ' ');
export const formatImage = (label, path) => '![' + escapeResourceLabel(label) + '](' + path + ')';
export function formatResourcePath(raw) {
    const value = raw.trim();
    if (/^(?:(?:https?|file):)?\/\//i.test(value)) {
        return value.replace(/[ \t<>()\\]/g, encodePathPart);
    }
    const parts = value.replaceAll('\\', '/').split('/');
    if (/^[a-z]:$/i.test(parts[0])) return parts[0] + '/' + parts.slice(1).map(encodePathPart).join('/');
    if (value.startsWith('\\\\')) return 'file:' + parts.map(encodePathPart).join('/');
    return parts.map(encodePathPart).join('/');
}

function unescapePunctuation(text) {
    return text.replace(/\\([!-/:-@[-\x60{-~])/g, '$1');
}

export function resourceFrom(node, state, session) {
    const { doc } = state;
    const urlNode = node.getChild('URL');
    if (!urlNode || doc.lineAt(node.from).number !== doc.lineAt(node.to).number) return null;
    const originalUrl = unescapePunctuation(doc.sliceString(urlNode.from, urlNode.to).replace(/^<|>$/g, ''));
    const url = session.savedResources?.get(originalUrl) ?? originalUrl;
    const image = node.name === 'Image';
    const unresolved = !image && state.sliceDoc(urlNode.from, urlNode.to) === '<>';
    const attachment = !image && attachmentPath(url);
    if (!image && !attachment && !unresolved) return null;
    const marks = node.getChildren('LinkMark');
    const end = marks.find(mark => doc.sliceString(mark.from, mark.to) === ']');
    if (!end || !marks[0] || end.from < marks[0].to) return null;
    const labelFrom = marks[0].to;
    const labelTo = end.from;
    const label = unescapePunctuation(doc.sliceString(labelFrom, labelTo));
    const pending = session.files.get(url);
    const source = (pending ?? session.detachedFiles?.get(url))?.preview ?? resourceUrl(session.path, url);
    if (!source && !pending && !attachment && !unresolved) return null;
    return { image, label, url, source, pending, attachment, unresolved, from: node.from, to: node.to,
        urlFrom: urlNode.from, urlTo: urlNode.to, labelFrom, labelTo };
}

export class ResourceWidget extends WidgetType {
    constructor(resource, session, expanded, block = false) {
        super();
        this.resource = resource;
        this.session = session;
        this.expanded = expanded;
        this.block = block;
    }

    get estimatedHeight() {
        return this.block ? this.session.imageSizes?.get(this.resource.source)?.blockHeight ?? -1 : -1;
    }

    eq(other) {
        const a = this.resource, b = other.resource;
        return a.from === b.from && a.to === b.to && a.label === b.label && a.url === b.url && a.source === b.source &&
            a.unresolved === b.unresolved && this.expanded === other.expanded && this.block === other.block;
    }

    toDOM() {
        const { resource, session } = this;
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.resourcePreview = '';
        button.addEventListener('mousedown', event => {
            if (event.button === 0) event.preventDefault();
        });
        if (resource.image) {
            const image = document.createElement('img');
            image.decoding = 'async';
            const missing = document.createElement('span');
            missing.hidden = true;
            image.addEventListener('error', () => {
                image.hidden = true;
                missing.hidden = false;
                session.view?.requestMeasure();
            });
            image.addEventListener('load', () => {
                const source = image.getAttribute('src');
                session.imageSizes ??= new Map();
                session.imageSizes.set(source, { width: image.naturalWidth, height: image.naturalHeight,
                    blockHeight: button.getBoundingClientRect().height });
                session.view?.requestMeasure();
            });
            button.append(image, missing);
        } else {
            button.append(document.createElement('span'));
        }
        this.updateDOM(button);
        return button;
    }

    updateDOM(button, _view, previous) {
        const { resource, session } = this;
        if (previous && previous.resource.image !== resource.image) return false;
        const label = resource.label || decodePath(resource.url.split('/').at(-1));
        button.setAttribute('aria-label', (resource.image ? session.labels.editImage : session.labels.editAttachment).replace('{name}', label));
        button.setAttribute('aria-expanded', String(this.expanded));
        button.onclick = () => session.openResource(resource);
        if (resource.image) {
            button.className = this.block ? 'md-edit-image md-edit-image-block' : 'md-edit-image';
            const [image, missing] = button.children;
            image.alt = resource.label;
            missing.textContent = session.labels.resourceUnavailable + ' · ' + label;
            if (image.getAttribute('src') !== resource.source) {
                image.hidden = false;
                missing.hidden = true;
                const size = session.imageSizes?.get(resource.source);
                if (size) {
                    image.width = size.width;
                    image.height = size.height;
                } else {
                    image.removeAttribute('width');
                    image.removeAttribute('height');
                }
                image.src = resource.source;
            }
        } else {
            const kind = attachmentKind(resource.attachment ?? resource.label);
            button.className = 'md-attachment md-attachment--' + kind;
            button.firstChild.textContent = label;
            button.toggleAttribute('data-unresolved-resource', resource.unresolved);
            button.title = resource.unresolved ? session.labels.pathNeeded : '';
        }
        return true;
    }
}

export class ResourceEditorHost extends WidgetType {
    constructor(item, session) {
        super();
        this.item = item;
        this.session = session;
    }
    eq(other) { return this.item === other.item; }
    toDOM() {
        const host = document.createElement('div');
        host.className = 'md-resource-inline-host';
        // The view owns widget layout. React supplies the controls once the widget is connected.
        queueMicrotask(() => {
            if (host.isConnected) this.session.mountResourceHost?.(this.item, host);
        });
        return host;
    }
    destroy(host) {
        queueMicrotask(() => this.session.unmountResourceHost?.(host));
    }
}

export function standaloneResource(state, resource) {
    const line = state.doc.lineAt(resource.from);
    return !state.sliceDoc(line.from, resource.from).trim() && !state.sliceDoc(resource.to, line.to).trim();
}
