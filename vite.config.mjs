import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

const backend = process.env.MD_VIEW_BACKEND || 'http://127.0.0.1:51221';
export default defineConfig({
    root: fileURLToPath(new URL('./frontend/', import.meta.url)),
    plugins: [react()],
    publicDir: false,
    server: { host: '127.0.0.1', strictPort: true, proxy: { '/api': backend, '/assets': backend } },
    build: { outDir: '../dist', emptyOutDir: true, assetsDir: '_viewer', license: { fileName: 'LICENSES.md' } }
});
