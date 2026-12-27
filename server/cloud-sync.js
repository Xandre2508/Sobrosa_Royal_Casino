'use strict';

const zlib = require('node:zlib');
const { CLOUD_STORAGE } = require('./config');
const { db } = require('./db');

const SNAPSHOT_KEY = 'sobrosa_sqlite_v1';
let localRevision = 0;
let pgPool = null;
let initialized = false;

function detectProvider() {
    if (CLOUD_STORAGE.postgresUrl) return 'postgres';
    if (CLOUD_STORAGE.redisUrl && CLOUD_STORAGE.redisToken) return 'upstash_redis';
    if (CLOUD_STORAGE.tursoUrl && CLOUD_STORAGE.tursoToken) return 'turso';
    return 'none';
}

const ACTIVE_PROVIDER = detectProvider();

// --- ADAPTER 1: POSTGRESQL (NEON / SUPABASE / VERCEL POSTGRES) ---
function getPgPool() {
    if (!pgPool) {
        const { Pool } = require('pg');
        const needsSsl = !CLOUD_STORAGE.postgresUrl.includes('localhost') && !CLOUD_STORAGE.postgresUrl.includes('127.0.0.1');
        pgPool = new Pool({
            connectionString: CLOUD_STORAGE.postgresUrl,
            max: 2,
            ssl: needsSsl ? { rejectUnauthorized: false } : false
        });
    }
    return pgPool;
}

async function pgEnsureTable() {
    if (initialized) return;
    const pool = getPgPool();
    await pool.query(`
        CREATE TABLE IF NOT EXISTS sobrosa_cloud_state (
            id TEXT PRIMARY KEY,
            revision BIGINT NOT NULL,
            payload_b64 TEXT NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    `);
    initialized = true;
}

async function pgGetMeta() {
    await pgEnsureTable();
    const res = await getPgPool().query('SELECT revision FROM sobrosa_cloud_state WHERE id = $1', [SNAPSHOT_KEY]);
    return res.rows[0] ? Number(res.rows[0].revision) : 0;
}

async function pgPull() {
    await pgEnsureTable();
    const res = await getPgPool().query('SELECT revision, payload_b64 FROM sobrosa_cloud_state WHERE id = $1', [SNAPSHOT_KEY]);
    if (!res.rows[0]) return null;
    return {
        revision: Number(res.rows[0].revision),
        payloadB64: res.rows[0].payload_b64
    };
}

async function pgPush(payloadB64) {
    await pgEnsureTable();
    const res = await getPgPool().query(
        `INSERT INTO sobrosa_cloud_state (id, revision, payload_b64, updated_at)
         VALUES ($1, 1, $2, NOW())
         ON CONFLICT (id) DO UPDATE
         SET revision = sobrosa_cloud_state.revision + 1,
             payload_b64 = EXCLUDED.payload_b64,
             updated_at = NOW()
         RETURNING revision`,
        [SNAPSHOT_KEY, payloadB64]
    );
    return Number(res.rows[0].revision);
}

// --- ADAPTER 2: UPSTASH REDIS / VERCEL KV (REST API) ---
async function redisCmd(commandArray) {
    const url = CLOUD_STORAGE.redisUrl.replace(/\/+$/, '');
    const res = await fetch(url, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${CLOUD_STORAGE.redisToken}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(commandArray)
    });
    if (!res.ok) throw new Error(`Upstash HTTP ${res.status}`);
    const data = await res.json();
    return data.result;
}

async function redisGetMeta() {
    const rev = await redisCmd(['GET', `${SNAPSHOT_KEY}:rev`]);
    return rev ? Number(rev) : 0;
}

async function redisPull() {
    const [rev, payloadB64] = await Promise.all([
        redisCmd(['GET', `${SNAPSHOT_KEY}:rev`]),
        redisCmd(['GET', `${SNAPSHOT_KEY}:data`])
    ]);
    if (!payloadB64) return null;
    return { revision: Number(rev || 1), payloadB64 };
}

async function redisPush(payloadB64) {
    await redisCmd(['SET', `${SNAPSHOT_KEY}:data`, payloadB64]);
    const newRev = await redisCmd(['INCR', `${SNAPSHOT_KEY}:rev`]);
    return Number(newRev);
}

// --- ADAPTER 3: TURSO LIBSQL (HTTP PIPELINE API) ---
function tursoHttpUrl() {
    return CLOUD_STORAGE.tursoUrl.replace(/^libsql:\/\//, 'https://').replace(/\/+$/, '') + '/v2/pipeline';
}

async function tursoExec(requests) {
    const res = await fetch(tursoHttpUrl(), {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${CLOUD_STORAGE.tursoToken}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            requests: [...requests.map((stmt) => ({ type: 'execute', stmt })), { type: 'close' }]
        })
    });
    if (!res.ok) throw new Error(`Turso HTTP ${res.status}`);
    return res.json();
}

async function tursoEnsureTable() {
    if (initialized) return;
    await tursoExec([
        {
            sql: 'CREATE TABLE IF NOT EXISTS sobrosa_cloud_state (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, payload_b64 TEXT NOT NULL)'
        }
    ]);
    initialized = true;
}

async function tursoGetMeta() {
    await tursoEnsureTable();
    const out = await tursoExec([
        { sql: 'SELECT revision FROM sobrosa_cloud_state WHERE id = ?', args: [{ type: 'text', value: SNAPSHOT_KEY }] }
    ]);
    const rows = out.results?.[0]?.response?.result?.rows;
    return rows?.[0]?.[0]?.value ? Number(rows[0][0].value) : 0;
}

async function tursoPull() {
    await tursoEnsureTable();
    const out = await tursoExec([
        {
            sql: 'SELECT revision, payload_b64 FROM sobrosa_cloud_state WHERE id = ?',
            args: [{ type: 'text', value: SNAPSHOT_KEY }]
        }
    ]);
    const rows = out.results?.[0]?.response?.result?.rows;
    if (!rows?.[0]) return null;
    return {
        revision: Number(rows[0][0].value),
        payloadB64: rows[0][1].value
    };
}

async function tursoPush(payloadB64) {
    await tursoEnsureTable();
    const current = await tursoGetMeta();
    const nextRev = current + 1;
    await tursoExec([
        {
            sql: `INSERT INTO sobrosa_cloud_state (id, revision, payload_b64)
                  VALUES (?, ?, ?)
                  ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, payload_b64 = excluded.payload_b64`,
            args: [
                { type: 'text', value: SNAPSHOT_KEY },
                { type: 'integer', value: String(nextRev) },
                { type: 'text', value: payloadB64 }
            ]
        }
    ]);
    return nextRev;
}

// --- ORQUESTRAÇÃO DE SINCRONIZAÇÃO ---
async function pullFromCloudIfNeeded() {
    if (ACTIVE_PROVIDER === 'none') return;
    try {
        const remoteRev = ACTIVE_PROVIDER === 'postgres'
            ? await pgGetMeta()
            : ACTIVE_PROVIDER === 'upstash_redis'
                ? await redisGetMeta()
                : await tursoGetMeta();

        if (remoteRev > localRevision) {
            const snap = ACTIVE_PROVIDER === 'postgres'
                ? await pgPull()
                : ACTIVE_PROVIDER === 'upstash_redis'
                    ? await redisPull()
                    : await tursoPull();

            if (snap && snap.payloadB64) {
                const rawSqlite = zlib.gunzipSync(Buffer.from(snap.payloadB64, 'base64'));
                db.replaceWithBuffer(rawSqlite);
                localRevision = snap.revision;
            }
        }
    } catch (err) {
        console.error('[CLOUD SYNC PULL ERROR]', err.message);
    }
}

async function pushToCloud() {
    if (ACTIVE_PROVIDER === 'none') return;
    try {
        const rawSqlite = db.exportSnapshotBuffer();
        const payloadB64 = zlib.gzipSync(rawSqlite, { level: 6 }).toString('base64');
        const newRev = ACTIVE_PROVIDER === 'postgres'
            ? await pgPush(payloadB64)
            : ACTIVE_PROVIDER === 'upstash_redis'
                ? await redisPush(payloadB64)
                : await tursoPush(payloadB64);
        localRevision = newRev;
    } catch (err) {
        console.error('[CLOUD SYNC PUSH ERROR]', err.message);
    }
}

function cloudSyncMiddleware(req, res, next) {
    if (ACTIVE_PROVIDER === 'none') {
        return next();
    }

    pullFromCloudIfNeeded()
        .then(() => {
            const shouldPushOnFinish =
                !['GET', 'HEAD', 'OPTIONS'].includes(req.method) ||
                req.originalUrl.startsWith('/api/auth/verify-email') ||
                req.originalUrl.startsWith('/api/games/crash/');

            if (shouldPushOnFinish) {
                const origJson = res.json.bind(res);
                res.json = function (body) {
                    pushToCloud().finally(() => origJson(body));
                    return res;
                };
                const origRedirect = res.redirect.bind(res);
                res.redirect = function (...args) {
                    pushToCloud().finally(() => origRedirect(...args));
                };
            }
            next();
        })
        .catch((err) => {
            console.error('[CLOUD SYNC MIDDLEWARE WARN]', err.message);
            next();
        });
}

function getCloudSyncStatus() {
    return {
        connected: ACTIVE_PROVIDER !== 'none',
        provider: ACTIVE_PROVIDER,
        revision: localRevision
    };
}

module.exports = {
    cloudSyncMiddleware,
    getCloudSyncStatus,
    pullFromCloudIfNeeded,
    pushToCloud
};
