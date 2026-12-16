// Private document storage. Files live outside any web root, encrypted with
// AES-256-GCM, and are only served through authenticated endpoints or short
// signed URLs. Deletion overwrites then unlinks (best effort on SSD/COW disks;
// see SECURITY_AND_PRIVACY.md).

const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const ROOT = () => path.resolve(process.env.STORAGE_DIR || path.join(__dirname, '..', 'storage'));

let warned = false;
function key() {
    const configured = process.env.DOCUMENT_ENCRYPTION_KEY;
    if (configured) {
        const buf = Buffer.from(configured, /^[0-9a-f]{64}$/i.test(configured) ? 'hex' : 'base64');
        if (buf.length !== 32) throw new Error('DOCUMENT_ENCRYPTION_KEY must be 32 bytes (hex or base64)');
        return buf;
    }
    if (process.env.NODE_ENV === 'production') {
        throw new Error('DOCUMENT_ENCRYPTION_KEY is required in production');
    }
    if (!warned) {
        console.warn('DOCUMENT_ENCRYPTION_KEY not set: using a development key derived from JWT_SECRET');
        warned = true;
    }
    return crypto.createHash('sha256').update(`edubridge-dev-docs:${process.env.JWT_SECRET || ''}`).digest();
}

function resolveKey(storageKey) {
    if (!/^[0-9]+\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.bin$/.test(storageKey)) throw new Error('Invalid storage key');
    const full = path.join(ROOT(), storageKey);
    if (!full.startsWith(ROOT() + path.sep)) throw new Error('Invalid storage path');
    return full;
}

async function save(buffer, institutionId) {
    const now = new Date();
    const storageKey = `${Number(institutionId)}/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${crypto.randomUUID()}.bin`;
    const full = resolveKey(storageKey);
    await fs.mkdir(path.dirname(full), { recursive: true, mode: 0o700 });

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
    const body = Buffer.concat([cipher.update(buffer), cipher.final()]);
    await fs.writeFile(full, Buffer.concat([Buffer.from('EBD1'), iv, cipher.getAuthTag(), body]), { mode: 0o600 });

    return { storageKey, sha256: crypto.createHash('sha256').update(buffer).digest('hex') };
}

async function read(storageKey) {
    const data = await fs.readFile(resolveKey(storageKey));
    if (data.subarray(0, 4).toString() !== 'EBD1') throw new Error('Unknown storage format');
    const iv = data.subarray(4, 16);
    const tag = data.subarray(16, 32);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data.subarray(32)), decipher.final()]);
}

async function remove(storageKey) {
    const full = resolveKey(storageKey);
    try {
        const { size } = await fs.stat(full);
        const handle = await fs.open(full, 'r+');
        await handle.write(crypto.randomBytes(Math.min(size, 64 * 1024 * 1024)), 0, undefined, 0);
        await handle.sync();
        await handle.close();
        await fs.unlink(full);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
}

// Signed, expiring access for <img> tags in the web review screen.
function signingKey() {
    return crypto.createHash('sha256').update(`doc-url:${process.env.JWT_SECRET || ''}`).digest();
}

function signUrl(documentId, userId, ttlSeconds = 300) {
    const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
    const sig = crypto.createHmac('sha256', signingKey()).update(`${documentId}.${userId}.${expires}`).digest('base64url');
    return `/api/documents/${documentId}/content?u=${userId}&e=${expires}&s=${sig}`;
}

function verifySignature(documentId, userId, expires, sig) {
    if (!sig || Number(expires) < Date.now() / 1000) return false;
    const expected = crypto.createHmac('sha256', signingKey()).update(`${documentId}.${userId}.${expires}`).digest();
    const given = Buffer.from(String(sig), 'base64url');
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

module.exports = { save, read, remove, signUrl, verifySignature };
