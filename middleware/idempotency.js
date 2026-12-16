// Idempotency-Key support for mutating requests (mobile offline replays).
// - same key + same body  -> the stored response is replayed
// - same key + other body -> 422
// - same key still running -> 409
// Keys are scoped per user and pruned after IDEMPOTENCY_TTL_HOURS (default 72).

const crypto = require('crypto');
const { Op } = require('sequelize');
const { IdempotencyKey } = require('../models/platform');

const TTL_HOURS = Number(process.env.IDEMPOTENCY_TTL_HOURS || 72);

module.exports = async function idempotency(req, res, next) {
    const key = req.headers['idempotency-key'];
    if (req.idempotencyHandled) return next();
    req.idempotencyHandled = true;
    if (!key || !['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method) || !req.user) return next();

    if (typeof key !== 'string' || !/^[A-Za-z0-9_.:-]{8,100}$/.test(key)) {
        return res.status(400).json({ success: false, message: 'Invalid Idempotency-Key' });
    }

    const path = req.originalUrl.split('?')[0].slice(0, 255);
    const requestHash = crypto.createHash('sha256')
        .update(`${req.method} ${path} ${JSON.stringify(req.body || {})}`)
        .digest('hex');

    try {
        const [record, created] = await IdempotencyKey.findOrCreate({
            where: { user_id: req.user.id, idem_key: key },
            defaults: { user_id: req.user.id, idem_key: key, method: req.method, path, request_hash: requestHash }
        });

        if (!created) {
            if (record.request_hash !== requestHash) {
                return res.status(422).json({ success: false, message: 'Idempotency-Key reused with a different request' });
            }
            if (record.status_code == null) {
                return res.status(409).json({ success: false, message: 'Request is already being processed' });
            }
            res.set('Idempotent-Replayed', 'true');
            return res.status(record.status_code).json(record.response);
        }

        const json = res.json.bind(res);
        res.json = body => {
            // Only successful results are cached; failures may be retried.
            if (res.statusCode < 400) {
                record.update({ status_code: res.statusCode, response: body }).catch(() => {});
            } else {
                record.destroy().catch(() => {});
            }
            return json(body);
        };

        // Opportunistic pruning (cheap, indexed on created_at).
        if (Math.random() < 0.01) {
            IdempotencyKey.destroy({
                where: { created_at: { [Op.lt]: new Date(Date.now() - TTL_HOURS * 3600000) } }
            }).catch(() => {});
        }

        next();
    } catch (error) {
        next(error);
    }
};
