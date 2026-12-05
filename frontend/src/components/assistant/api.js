export const limits = { count: 6, image: 4 * 1024 * 1024, total: 12 * 1024 * 1024 };
const prefix = '/api/assistant';
export const query = (path, session, extra = {}) => new URLSearchParams({ path, ...(session ? { session } : {}), ...extra });
export const attachmentUrl = (path, session, id) => `${prefix}/images/${encodeURIComponent(id)}?${query(path, session)}`;
export async function api(route, body, signal) {
    const response = await fetch(prefix + route, { signal, cache: 'no-store', ...(body === undefined ? {} : {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    }) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'unavailable');
    return data;
}
export function readImage(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve({ name: file.name, data: reader.result.split(',')[1] });
        reader.onerror = () => reject(new Error('invalidImage'));
        reader.readAsDataURL(file);
    });
}
