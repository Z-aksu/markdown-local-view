const express = require('express');
const { createHash, createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const { validCredential } = require('./workspace-config');

const HOUR = 60 * 60 * 1000;
const SESSION_AGE = 12 * HOUR;
const REMEMBER_AGE = 30 * 24 * HOUR;
const ATTEMPT_WINDOW = 5 * 60 * 1000;
const MAX_ATTEMPTS = 10;
const MAX_SESSIONS = 512;
const MAX_LOGIN_ADDRESSES = 2048;
const digest = value => createHash('sha256').update(value).digest();
const nonce = () => randomBytes(24).toString('base64url');

function signature(key, ...values) {
    return createHmac('sha256', key).update(JSON.stringify(values)).digest('base64url');
}

function matchesSignature(token, expected) {
    return typeof token === 'string' && /^[\w-]{43}$/.test(token) &&
        timingSafeEqual(Buffer.from(token), Buffer.from(expected));
}

function cookie(req, name) {
    const prefix = `${name}=`;
    return req.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith(prefix))?.slice(prefix.length);
}

function authOrigin(req) {
    const site = req.get('sec-fetch-site');
    if (site && site !== 'same-origin') return null;
    const host = req.get('host');
    const origin = req.get('origin');
    if (origin === `https://${host}`) return 'https';
    if (!req.secure && origin === `http://${host}`) return 'http';
    return null;
}

function createAuthentication(config, key, rootPath) {
    const { username, password } = config;
    if (!validCredential(username) || !validCredential(password) || !Buffer.isBuffer(key) || key.length !== 32) {
        throw new Error('Authentication requires valid workspace credentials and a signing key.');
    }
    const usernameDigest = digest(username);
    const passwordDigest = digest(password);
    const rememberKey = signature(key, 'remember-key', username, password);
    const scope = signature(key, 'cookie-name', rootPath).slice(0, 16);
    const sessionName = `mdv_session_${scope}`;
    const rememberName = `mdv_remember_${scope}`;
    const rememberPath = '/api/auth';
    const sessions = new Map();
    const attempts = new Map();

    function isActive(req) {
        const id = cookie(req, sessionName);
        const expires = sessions.get(id);
        if (expires > Date.now()) return true;
        if (expires) sessions.delete(id);
        return false;
    }

    function isRemembered(req) {
        const value = cookie(req, rememberName);
        if (!value || value.length !== 90) return false;
        const [expires, id, signed] = value.split('.');
        return /^\d{13}$/.test(expires) && Number(expires) > Date.now() && /^[\w-]{32}$/.test(id) &&
            matchesSignature(signed, signature(rememberKey, 'remember', expires, id));
    }

    function requireLogin(req, res, next) {
        if (isActive(req)) return next();
        return res.set('Cache-Control', 'no-store').status(401).json({ error: 'Login required' });
    }

    function install(app) {
        app.get('/api/auth/status', (req, res) => res.set('Cache-Control', 'no-store').json({
            enabled: true, authenticated: isActive(req), ...(isRemembered(req) ? { rememberedUsername: username } : {})
        }));
        function requireAuthOrigin(req, res, next) {
            res.set('Cache-Control', 'no-store');
            const scheme = authOrigin(req);
            if (!scheme) return res.status(403).json({ error: 'Same-origin request required' });
            res.locals.cookieOptions = { httpOnly: true, sameSite: 'strict', secure: scheme === 'https' };
            return next();
        }
        app.post('/api/auth/login', requireAuthOrigin, express.json({ limit: '12kb' }), (req, res) => {
            const body = req.body || {};
            const now = Date.now();
            const address = req.socket.remoteAddress;
            for (const [ip, attempt] of attempts) if (attempt.until <= now) attempts.delete(ip);
            const attempt = attempts.get(address) || { count: 0, until: now + ATTEMPT_WINDOW };
            if (attempt.count >= MAX_ATTEMPTS || (!attempt.count && attempts.size >= MAX_LOGIN_ADDRESSES)) {
                return res.set('Retry-After', String(Math.ceil((attempt.until - now) / 1000)))
                    .status(429).json({ error: 'Too many login attempts' });
            }
            const correctUser = validCredential(body.username) && timingSafeEqual(digest(body.username), usernameDigest);
            const correctPassword = validCredential(body.password) && timingSafeEqual(digest(body.password), passwordDigest);
            const correct = correctUser && (body.useRemembered === true
                ? body.remember === true && isRemembered(req) : correctPassword);
            if (!correct) {
                attempt.count += 1;
                attempts.set(address, attempt);
                return res.status(401).json({ error: 'Invalid credentials' });
            }
            attempts.delete(address);
            for (const [id, expires] of sessions) if (expires <= now) sessions.delete(id);
            sessions.delete(cookie(req, sessionName));
            if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
            const id = nonce();
            sessions.set(id, now + SESSION_AGE);
            const options = res.locals.cookieOptions;
            res.cookie(sessionName, id, { ...options, path: '/' });
            if (body.remember === true) {
                const expires = String(now + REMEMBER_AGE);
                const id = nonce();
                res.cookie(rememberName, `${expires}.${id}.${signature(rememberKey, 'remember', expires, id)}`,
                    { ...options, path: rememberPath, maxAge: REMEMBER_AGE });
            } else res.clearCookie(rememberName, { ...options, path: rememberPath });
            return res.status(204).end();
        }, (error, req, res, next) => {
            if (error.status === 400 || error.status === 413 || error.status === 415) {
                return res.status(error.status).json({ error: 'Invalid login request' });
            }
            return next(error);
        });
        app.post('/api/auth/logout', requireAuthOrigin, (req, res) => {
            sessions.delete(cookie(req, sessionName));
            res.clearCookie(sessionName, { ...res.locals.cookieOptions, path: '/' });
            return res.status(204).end();
        });
        app.post('/api/auth/forget', requireAuthOrigin, (req, res) => {
            res.clearCookie(rememberName, { ...res.locals.cookieOptions, path: rememberPath });
            return res.status(204).end();
        });
    }
    return { install, isActive, requireLogin };
}

module.exports = { createAuthentication, matchesSignature, signature };
