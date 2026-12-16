// Append-only audit trail. Never stores raw personal data: callers pass ids
// and minimal metadata. Failures are logged, never thrown to the request.

const { AuditLog } = require('../models/platform');

function audit(req, action, entityType, entityId, metadata) {
    return AuditLog.create({
        institution_id: req?.user?.institution_id ?? null,
        user_id: req?.user?.id ?? null,
        action,
        entity_type: entityType || null,
        entity_id: entityId != null ? String(entityId) : null,
        metadata: metadata || null,
        ip: req?.ip ? String(req.ip).slice(0, 64) : null
    }).catch(error => {
        console.error('Audit log write failed:', error.message);
    });
}

module.exports = { audit };
