const express = require('express');
const { canManage, isLocalAction } = require('../document-management');
const { AssistantError } = require('./files');

function installAssistant(app, assistant, auth) {
    const router = express.Router();
    app.use('/api/assistant', router);
    router.use((req, res, next) => {
        res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
        const site = req.get('sec-fetch-site');
        const allowed = req.method === 'GET' || req.method === 'HEAD'
            ? canManage(req, auth) && (!site || site === 'same-origin') : isLocalAction(req, auth);
        if (req.path === '/status' && req.method === 'GET') return res.json({ enabled: !!assistant && allowed });
        if (!allowed) return res.status(403).json({ error: 'forbidden' });
        if (!assistant) return res.status(503).json({ error: 'unavailable' });
        next();
    });
    const post = limit => [(req, res, next) => {
        if (!req.is('application/json')) return res.status(415).json({ error: 'invalidRequest' });
        next();
    }, express.json({ limit, inflate: false })];
    const route = action => (req, res, next) => Promise.resolve().then(() => action(req, res)).catch(next);
    const json = (action, status = 200) => route(async (req, res) => res.status(status).json(await action(req)));
    router.get('/history', json(({ query }) => assistant.state(query.path, query.session, query.before, query.turn)));
    router.post('/history/clear', ...post('8kb'), json(({ body }) => assistant.clearChat(body.path, body.sessionId)));
    router.get('/sessions', json(({ query }) => assistant.listSessions(query.path, query.cursor)));
    router.post('/sessions/rename', ...post('8kb'), json(({ body }) => assistant.renameSession(body.path, body.sessionId, body.title)));
    router.post('/sessions', ...post('8kb'), json(({ body }) => assistant.newSession(body.path), 201));
    router.post('/sessions/delete', ...post('8kb'), json(({ body }) => assistant.deleteSession(body.path, body.sessionId)));
    router.post('/turns', ...post('17mb'), json(({ body }) => assistant.send(body), 202));
    router.post('/cancel', ...post('8kb'), json(({ body }) => assistant.cancel(body.path, body.sessionId, body.turnId)));
    router.get('/proposal', json(({ query }) => assistant.preview(query.path, query.session, query.turn)));
    router.post('/apply', ...post('8kb'), json(({ body }) => assistant.apply(body.path, body.sessionId, body.turnId)));
    router.get('/images/:id', route(async ({ query, params }, res) => {
        const image = await assistant.attachment(query.path, query.session, params.id);
        res.set('Cross-Origin-Resource-Policy', 'same-origin').type(image.mime).send(image.bytes);
    }));
    router.use((req, res) => res.status(404).json({ error: 'notFound' }));
    router.use((error, req, res, next) => {
        if (res.headersSent) return next(error);
        if (error instanceof AssistantError) return res.status(error.status).json({ error: error.code });
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return res.status(404).json({ error: 'notFound' });
        if (error.status === 413) return res.status(413).json({ error: 'imagesTooLarge' });
        if (error.status === 400 || error.status === 415) return res.status(error.status).json({ error: 'invalidRequest' });
        res.status(500).json({ error: 'storageFailed' });
    });
}

module.exports = { installAssistant };
