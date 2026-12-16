// Replays a request through this same Express app over a private loopback
// listener, forwarding the caller's bearer token. Used by /api/sync/push so
// every offline operation passes through the normal route guards,
// validation and business rules. A per-process secret marks these calls so
// the global rate limiter does not count them twice.

const http = require('http');
const crypto = require('crypto');

const SECRET = crypto.randomBytes(24).toString('hex');
let listener = null;

function ensureListener(app) {
    if (listener) return listener;
    listener = new Promise((resolve, reject) => {
        const server = http.createServer(app);
        server.listen(0, '127.0.0.1', () => {
            server.unref();
            resolve(server.address().port);
        });
        server.on('error', reject);
    });
    return listener;
}

async function internalRequest(app, req, method, path, body, idempotencyKey) {
    const port = await ensureListener(app);
    const payload = JSON.stringify(body || {});
    return new Promise(resolve => {
        const r = http.request({
            host: '127.0.0.1',
            port,
            method,
            path,
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
                Authorization: req.headers.authorization,
                'X-Internal-Request': SECRET,
                ...(idempotencyKey ? { 'Idempotency-Key': `sync-${idempotencyKey}` } : {})
            },
            timeout: 30000
        }, response => {
            let data = '';
            response.setEncoding('utf8');
            response.on('data', chunk => { data += chunk; });
            response.on('end', () => {
                let parsed = null;
                try { parsed = JSON.parse(data); } catch { /* non-JSON */ }
                resolve({ status: response.statusCode, body: parsed });
            });
        });
        r.on('timeout', () => r.destroy(new Error('timeout')));
        r.on('error', error => resolve({ status: 502, body: { message: error.message } }));
        r.end(payload);
    });
}

internalRequest.isInternal = req => req.headers['x-internal-request'] === SECRET;

module.exports = internalRequest;
