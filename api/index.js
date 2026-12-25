'use strict';

const { app } = require('../server/index');

module.exports = (req, res) => {
    // Garantir que o prefixo /api é preservado em qualquer invocação serverless do Vercel
    if (req.url && !req.url.startsWith('/api')) {
        req.url = `/api${req.url.startsWith('/') ? '' : '/'}${req.url}`;
    }
    return app(req, res);
};
