'use strict';

const crypto = require('node:crypto');
const { TOTP_KEY_BUFFER } = require('./config');

// ============================================================================
// 1. HASH DE PALAVRAS-PASSE (SCRYPT + SALT CSPRNG + TIMING-SAFE COMPARE)
// ============================================================================
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 };
const KEY_LEN = 64;

function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(password, salt, KEY_LEN, SCRYPT_PARAMS).toString('hex');
    return `scrypt$${salt}$${derived}`;
}

function verifyPassword(password, storedHash) {
    if (!storedHash || typeof storedHash !== 'string') return false;
    const parts = storedHash.split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const [, salt, expectedHex] = parts;
    const derived = crypto.scryptSync(password, salt, KEY_LEN, SCRYPT_PARAMS);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
}

// ============================================================================
// 2. TOKENS, HASHES SHA-256 & ENCRIPTAÇÃO AES-256-GCM EM REPOUSO
// ============================================================================
function sha256Hex(value) {
    return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function randomToken(bytes = 32) {
    return crypto.randomBytes(bytes).toString('hex');
}

function randomNumericCode(digits = 6) {
    const max = 10 ** digits;
    const n = crypto.randomInt(0, max);
    return String(n).padStart(digits, '0');
}

function encryptSecret(plaintext) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', TOTP_KEY_BUFFER, iv);
    const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptSecret(payload) {
    if (!payload || typeof payload !== 'string') return null;
    const parts = payload.split(':');
    if (parts.length !== 3) return null;
    const iv = Buffer.from(parts[0], 'hex');
    const tag = Buffer.from(parts[1], 'hex');
    const data = Buffer.from(parts[2], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', TOTP_KEY_BUFFER, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
    return decrypted.toString('utf8');
}

// ============================================================================
// 3. AUTENTICAÇÃO DE 2 FATORES (TOTP RFC 6238 + BASE32 RFC 4648 + BACKUP CODES)
// ============================================================================
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buffer) {
    let bits = 0;
    let value = 0;
    let output = '';
    for (let i = 0; i < buffer.length; i++) {
        value = (value << 8) | buffer[i];
        bits += 8;
        while (bits >= 5) {
            output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    if (bits > 0) {
        output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
    }
    return output;
}

function base32Decode(input) {
    const cleaned = String(input).toUpperCase().replace(/=+$/, '').replace(/[\s-]/g, '');
    let bits = 0;
    let value = 0;
    const bytes = [];
    for (let i = 0; i < cleaned.length; i++) {
        const idx = BASE32_ALPHABET.indexOf(cleaned[i]);
        if (idx === -1) throw new Error('Segredo Base32 inválido');
        value = (value << 5) | idx;
        bits += 5;
        if (bits >= 8) {
            bytes.push((value >>> (bits - 8)) & 0xff);
            bits -= 8;
        }
    }
    return Buffer.from(bytes);
}

function generateTotpSecret() {
    return base32Encode(crypto.randomBytes(20));
}

function buildOtpAuthUri({ secret, email, issuer = 'Sobrosa Royal Casino' }) {
    const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(email)}`;
    return `otpauth://totp/${label}?secret=${encodeURIComponent(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

function generateHotp(secretBuffer, counter) {
    const buf = Buffer.alloc(8);
    let tmp = BigInt(counter);
    for (let i = 7; i >= 0; i--) {
        buf[i] = Number(tmp & 0xffn);
        tmp >>= 8n;
    }
    const hmac = crypto.createHmac('sha1', secretBuffer).update(buf).digest();
    const offset = hmac[hmac.length - 1] & 0x0f;
    const binary =
        ((hmac[offset] & 0x7f) << 24) |
        ((hmac[offset + 1] & 0xff) << 16) |
        ((hmac[offset + 2] & 0xff) << 8) |
        (hmac[offset + 3] & 0xff);
    return String(binary % 1000000).padStart(6, '0');
}

function generateTotpCode(secretBase32, timestampMs = Date.now()) {
    const secretBuffer = base32Decode(secretBase32);
    const step = Math.floor(timestampMs / 30000);
    return generateHotp(secretBuffer, step);
}

/**
 * Verifica código TOTP RFC 6238 com janela de tolerância ±1 passo (30s) e proteção anti-replay.
 * Retorna { valid: boolean, step: number | null }
 */
function verifyTotpCode(secretBase32, userCode, lastUsedStep = null, timestampMs = Date.now(), window = 1) {
    const normalized = String(userCode || '').trim().replace(/\s+/g, '');
    if (!/^\d{6}$/.test(normalized)) return { valid: false, step: null };

    const secretBuffer = base32Decode(secretBase32);
    const currentStep = Math.floor(timestampMs / 30000);
    const candidateBuf = Buffer.from(normalized, 'utf8');

    for (let offset = -window; offset <= window; offset++) {
        const step = currentStep + offset;
        if (lastUsedStep !== null && step <= lastUsedStep) {
            continue; // Proteção anti-replay: impede reutilização do mesmo código TOTP
        }
        const expected = Buffer.from(generateHotp(secretBuffer, step), 'utf8');
        if (crypto.timingSafeEqual(candidateBuf, expected)) {
            return { valid: true, step };
        }
    }
    return { valid: false, step: null };
}

function generateBackupCodes(count = 8) {
    const plainCodes = [];
    const hashes = [];
    for (let i = 0; i < count; i++) {
        const raw = crypto.randomBytes(4).toString('hex').toUpperCase();
        const formatted = `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
        plainCodes.push(formatted);
        hashes.push(sha256Hex(formatted));
    }
    return { plainCodes, hashes };
}

// ============================================================================
// 4. PROVABLY FAIR RNG (HMAC-SHA256 DETERMINÍSTICO E AUDITÁVEL)
// ============================================================================
function generateServerSeed() {
    const serverSeed = crypto.randomBytes(32).toString('hex');
    const serverSeedHash = sha256Hex(serverSeed);
    return { serverSeed, serverSeedHash };
}

function provablyFairFloats(serverSeed, clientSeed, nonce, count = 1) {
    const floats = [];
    let cursor = 0;
    while (floats.length < count) {
        const digest = crypto
            .createHmac('sha256', String(serverSeed))
            .update(`${clientSeed}:${nonce}:${cursor}`)
            .digest();
        for (let i = 0; i <= digest.length - 4 && floats.length < count; i += 4) {
            const uint32 = digest.readUInt32BE(i);
            floats.push(uint32 / 0x100000000);
        }
        cursor++;
    }
    return floats;
}

function computeCrashPoint(serverSeed, clientSeed, nonce) {
    const [r] = provablyFairFloats(serverSeed, clientSeed, nonce, 1);
    // Margem da casa transparente de 3% (RTP 97%)
    if (r < 0.03) return 1.00;
    const raw = 0.97 / (1 - r);
    return Math.min(1000.00, Math.max(1.01, Math.floor(raw * 100) / 100));
}

function computeMinesBoard(serverSeed, clientSeed, nonce, totalTiles, minesCount) {
    const indices = Array.from({ length: totalTiles }, (_, i) => i);
    const floats = provablyFairFloats(serverSeed, clientSeed, nonce, totalTiles);
    // Fisher-Yates determinístico
    for (let i = totalTiles - 1; i > 0; i--) {
        const j = Math.floor(floats[totalTiles - 1 - i] * (i + 1));
        const tmp = indices[i];
        indices[i] = indices[j];
        indices[j] = tmp;
    }
    const board = Array(totalTiles).fill(0);
    for (let m = 0; m < minesCount; m++) {
        board[indices[m]] = 1;
    }
    return board;
}

module.exports = {
    hashPassword,
    verifyPassword,
    sha256Hex,
    randomToken,
    randomNumericCode,
    encryptSecret,
    decryptSecret,
    generateTotpSecret,
    buildOtpAuthUri,
    generateTotpCode,
    verifyTotpCode,
    generateBackupCodes,
    generateServerSeed,
    provablyFairFloats,
    computeCrashPoint,
    computeMinesBoard
};
