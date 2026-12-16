// Notifications, device registration, document access, VoiceEntry and the
// SmartSync offline synchronisation endpoints.

const { Op } = require('sequelize');
const { Lead, AcademicSession, Program, LeadSource, Branch } = require('../models');
const FieldVisit = require('../models/FieldVisit');
const Plan = require('../models/FieldActivityPlan');
const { Notification, DeviceToken, Document, FieldExpense, ScanJob } = require('../models/platform');
const { handle, fail, parse, pagination, paged, z, v } = require('../lib/http');
const { leadScope, executiveWhere, teamExecutiveIds, MANAGEMENT } = require('../lib/scope');
const storage = require('../services/storageService');
const ai = require('../services/ai');
const { lookups } = require('../services/smartscan/importer');
const { validate } = require('../services/smartscan/records');
const { maskIdentifiers } = require('../services/ai/privacy');
const { audit } = require('../services/auditService');

// ------------------------------------------------------------------ notifications

exports.listNotifications = handle(async (req, res) => {
    const where = { user_id: req.user.id };
    if (req.query.unread === 'true') where.read_at = null;
    if (req.query.since) {
        const since = new Date(req.query.since);
        if (!Number.isNaN(since.getTime())) where.created_at = { [Op.gt]: since };
    }
    const page = pagination(req.query, { limit: 30 });
    const [{ rows, count }, unread] = await Promise.all([
        Notification.findAndCountAll({ where, order: [['id', 'DESC']], limit: page.limit, offset: page.offset }),
        Notification.count({ where: { user_id: req.user.id, read_at: null } })
    ]);
    res.json({ ...paged(rows, count, page), unread });
});

exports.markRead = handle(async (req, res) => {
    const body = parse(z.object({ ids: z.array(v.id).max(500).optional(), all: z.boolean().optional() }), req.body);
    const where = { user_id: req.user.id, read_at: null };
    if (!body.all) {
        if (!body.ids?.length) fail('ids or all required');
        where.id = { [Op.in]: body.ids };
    }
    const [count] = await Notification.update({ read_at: new Date() }, { where });
    res.json({ success: true, data: { updated: count } });
});

exports.registerDevice = handle(async (req, res) => {
    const body = parse(z.object({
        token: z.string().min(10).max(512),
        platform: z.enum(['ANDROID', 'IOS', 'WEB']),
        app_version: v.optText(30)
    }), req.body);
    const existing = await DeviceToken.findOne({ where: { token: body.token } });
    if (existing) {
        await existing.update({ user_id: req.user.id, institution_id: req.institutionId, platform: body.platform, app_version: body.app_version || null, last_seen_at: new Date() });
    } else {
        await DeviceToken.create({ ...body, user_id: req.user.id, institution_id: req.institutionId, last_seen_at: new Date() });
    }
    res.json({ success: true, message: 'Device registered' });
});

exports.unregisterDevice = handle(async (req, res) => {
    const token = parse(z.object({ token: z.string().min(10).max(512) }), req.body).token;
    await DeviceToken.destroy({ where: { token, user_id: req.user.id } });
    res.json({ success: true, message: 'Device removed' });
});

// ------------------------------------------------------------------ documents

// Who may open a document: uploader, managers of the uploader's team,
// management; sensitive (identity) documents: uploader and management only.
async function canAccess(req, doc) {
    if (doc.institution_id !== req.institutionId) return false;
    if (doc.uploaded_by === req.user.id) return true;
    if (MANAGEMENT.includes(req.user.role)) return true;
    if (doc.sensitive) return false;
    if (req.user.role === 'FIELD_MANAGER') return (await teamExecutiveIds(req.user)).includes(doc.uploaded_by);
    if (doc.lead_id) return Boolean(await Lead.count({ where: { ...leadScope(req), id: doc.lead_id } }));
    return false;
}

async function sendDocument(res, doc) {
    const buffer = await storage.read(doc.storage_key);
    res.set({
        'Content-Type': doc.mime_type,
        'Content-Length': buffer.length,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': `inline; filename="document-${doc.id}${doc.mime_type === 'application/pdf' ? '.pdf' : ''}"`,
        'Cross-Origin-Resource-Policy': 'same-site'
    });
    res.end(buffer);
}

// Authenticated download (mobile uses this with its bearer token).
exports.documentContent = handle(async (req, res) => {
    const doc = await Document.findOne({ where: { id: Number(req.params.id) || 0 } });
    if (!doc || !(await canAccess(req, doc))) fail('Document not found', 404);
    audit(req, 'document.view', 'document', doc.id, { sensitive: doc.sensitive });
    await sendDocument(res, doc);
});

// Signed short-lived URL (web <img>): signature binds document, user and expiry.
exports.signedDocumentContent = handle(async (req, res) => {
    const id = Number(req.params.id) || 0;
    if (!storage.verifySignature(id, req.query.u, req.query.e, req.query.s)) fail('Link expired', 403);
    const doc = await Document.findOne({ where: { id } });
    if (!doc || doc.sensitive) fail('Document not found', 404);
    await sendDocument(res, doc);
});

exports.leadAttachments = handle(async (req, res) => {
    const lead = await Lead.findOne({ where: { ...leadScope(req), id: Number(req.params.leadId) || 0 }, attributes: ['id'] });
    if (!lead) fail('Lead not found', 404);
    const docs = await Document.findAll({
        where: { institution_id: req.institutionId, lead_id: lead.id, sensitive: false },
        attributes: ['id', 'purpose', 'original_name', 'mime_type', 'size_bytes', 'uploaded_by', 'created_at'],
        order: [['id', 'DESC']]
    });
    res.json({ success: true, data: docs.map(d => ({ ...d.toJSON(), url: storage.signUrl(d.id, req.user.id) })) });
});

exports.uploadLeadAttachment = handle(async (req, res) => {
    const lead = await Lead.findOne({ where: { ...leadScope(req), id: Number(req.params.leadId) || 0 }, attributes: ['id'] });
    if (!lead) fail('Lead not found', 404);
    const files = req.files || [];
    if (!files.length) fail('Attach a file');
    const out = [];
    for (const file of files) {
        const saved = await storage.save(file.buffer, req.institutionId);
        const doc = await Document.create({
            institution_id: req.institutionId, uploaded_by: req.user.id, purpose: 'ATTACHMENT',
            original_name: String(file.originalname || 'file').slice(0, 255), mime_type: file.detectedType,
            size_bytes: file.size, sha256: saved.sha256, storage_key: saved.storageKey,
            lead_id: lead.id, related_type: 'lead', related_id: lead.id
        });
        out.push({ id: doc.id, original_name: doc.original_name, url: storage.signUrl(doc.id, req.user.id) });
    }
    audit(req, 'lead.attachment_upload', 'lead', lead.id, { count: out.length });
    res.status(201).json({ success: true, data: out });
});

exports.deleteDocument = handle(async (req, res) => {
    const doc = await Document.findOne({ where: { id: Number(req.params.id) || 0, institution_id: req.institutionId } });
    if (!doc || (doc.uploaded_by !== req.user.id && !MANAGEMENT.includes(req.user.role))) fail('Document not found', 404);
    await storage.remove(doc.storage_key);
    await doc.update({ deleted_at: new Date() });
    audit(req, 'document.delete', 'document', doc.id);
    res.json({ success: true, message: 'Document deleted' });
});

// ------------------------------------------------------------------ VoiceEntry

const voiceKinds = ['ENQUIRY', 'VISIT_REPORT', 'FOLLOWUP_NOTE', 'DAILY_REPORT'];

// Text from on-device speech recognition (or typed) -> structured draft.
exports.voiceStructure = handle(async (req, res) => {
    const body = parse(z.object({
        kind: z.enum(voiceKinds).default('ENQUIRY'),
        text: z.string().trim().min(3).max(6000),
        language: z.enum(['en', 'hi', 'pa', 'mixed']).optional(),
        recording_consent: z.literal(true)
    }), req.body);
    // Never echo identity numbers back, even to the person who dictated them.
    body.text = maskIdentifiers(body.text);

    if (body.kind !== 'ENQUIRY') {
        const summary = await ai.summarize(req, 'VOICE_REPORT', {
            kind: { VISIT_REPORT: 'field visit report', FOLLOWUP_NOTE: 'follow-up note', DAILY_REPORT: 'daily activity report' }[body.kind],
            facts: {},
            notes: body.text
        });
        return res.json({ success: true, data: { kind: body.kind, transcript: body.text, summary: summary.text, provider: summary.provider, review_required: true } });
    }

    const { draft, provider } = await ai.structureEnquiry(req, body.text, { language: body.language });
    const L = await lookups(req.institutionId);
    const duplicates = draft.cells.phone || draft.cells.email
        ? await require('./leadController').findDuplicates(req.institutionId, { phone: draft.cells.phone, alternate_phone: draft.cells.alternate_phone, email: draft.cells.email })
        : [];

    res.json({
        success: true,
        data: {
            kind: body.kind,
            transcript: body.text,
            draft: draft.cells,
            followup_date: draft.followup_date,
            unclear_fields: draft.unclear_fields,
            notes: draft.notes,
            suggestions: {
                program: L.program(draft.cells.interested_course),
                academic_session: L.session(draft.cells.admission_session),
                source: L.source(draft.cells.enquiry_source)
            },
            validation: validate(draft.cells),
            duplicates: duplicates.map(d => ({ id: d.id, full_name: d.full_name, status: d.status })),
            provider,
            review_required: true
        }
    });
});

// Recorded audio -> server transcription (needs a configured provider).
exports.voiceTranscribe = handle(async (req, res) => {
    const file = (req.files || [])[0];
    if (!file) fail('Attach an audio recording');
    if (req.body?.recording_consent !== 'true') fail('Recording consent is required', 400, 'CONSENT_REQUIRED');
    const seconds = Number(req.body?.duration_seconds || 0);
    if (seconds > 600) fail('Recordings must be under 10 minutes');
    const language = ['en', 'hi', 'pa'].includes(req.body?.language) ? req.body.language : undefined;
    // Audio is not stored: it is transcribed in memory and discarded.
    const result = await ai.transcribe(req, { buffer: file.buffer, mime: file.detectedType, language, seconds });
    res.json({ success: true, data: { transcript: result.text, provider: result.provider } });
});

// ------------------------------------------------------------------ SmartSync

// Reference data the mobile app caches for offline forms.
exports.syncBootstrap = handle(async (req, res) => {
    const [sessions, programs, sources, branches] = await Promise.all([
        AcademicSession.findAll({ where: { institution_id: req.institutionId, is_active: true }, attributes: ['id', 'name'], order: [['start_date', 'DESC']] }),
        Program.findAll({ where: { institution_id: req.institutionId, is_active: true }, attributes: ['id', 'name', 'code', 'branch_id'], order: [['name', 'ASC']] }),
        LeadSource.findAll({ where: { institution_id: req.institutionId, is_active: true }, attributes: ['id', 'name'], order: [['name', 'ASC']] }),
        Branch.findAll({ where: { institution_id: req.institutionId, is_active: true }, attributes: ['id', 'name'] })
    ]);
    res.json({ success: true, server_time: new Date().toISOString(), data: { sessions, programs, sources, branches } });
});

// Incremental pull of the user's working set. Student data is limited to
// what the field role needs (no remarks history beyond the lead itself).
exports.syncPull = handle(async (req, res) => {
    const since = req.query.since ? new Date(req.query.since) : null;
    if (since && Number.isNaN(since.getTime())) fail('Invalid since');
    const changed = since ? { updated_at: { [Op.gt]: since } } : {};
    const serverTime = new Date();
    const limit = Math.min(Number(req.query.limit) || 500, 1000);

    const leadWhere = { ...leadScope(req), ...changed };
    if (!since) leadWhere.status = { [Op.notIn]: ['ADMITTED', 'LOST', 'NOT_INTERESTED'] };

    const visitWhere = { ...(await executiveWhere(req)), ...changed };
    const planWhere = { ...(await executiveWhere(req)), ...changed };
    if (!since) {
        const from = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
        visitWhere.visit_date = { [Op.gte]: from };
        planWhere.activity_date = { [Op.gte]: from };
    }

    const [leads, visits, plans, expenses] = await Promise.all([
        Lead.findAll({
            where: leadWhere,
            attributes: ['id', 'full_name', 'phone', 'alternate_phone', 'email', 'parent_name', 'mother_name', 'city', 'district', 'state', 'previous_school', 'qualification', 'remarks', 'status', 'priority', 'program_id', 'source_id', 'academic_session_id', 'next_followup_at', 'last_contacted_at', 'created_by', 'field_owner_id', 'client_uuid', 'created_at', 'updated_at'],
            order: [['updated_at', 'ASC']],
            limit
        }),
        FieldVisit.findAll({ where: visitWhere, order: [['updated_at', 'ASC']], limit }),
        Plan.findAll({ where: planWhere, order: [['updated_at', 'ASC']], limit }),
        FieldExpense.findAll({ where: { institution_id: req.institutionId, executive_id: req.user.id, ...changed }, order: [['updated_at', 'ASC']], limit })
    ]);

    const more = [leads, visits, plans, expenses].some(list => list.length === limit);
    res.json({
        success: true,
        server_time: serverTime.toISOString(),
        has_more: more,
        data: { leads, visits, plans, expenses }
    });
});

// Batched offline operations. Each op: { op_id, entity, action, payload,
// base_updated_at? }. Ops are replayed against the regular endpoints'
// logic through an internal request so validation and permissions are
// identical. Duplicates are prevented by client_uuid / Idempotency keys;
// updates whose base_updated_at is older than the server copy are returned
// as conflicts (server wins, client decides).
exports.syncPush = handle(async (req, res) => {
    const body = parse(z.object({
        operations: z.array(z.object({
            op_id: z.string().min(8).max(64),
            entity: z.enum(['lead', 'followup', 'visit_checkin', 'visit_checkout', 'expense', 'lead_status', 'lead_update']),
            action: z.enum(['create', 'update']).default('create'),
            target_id: z.union([v.id, z.string().max(64)]).nullable().optional(),
            base_updated_at: z.string().max(40).nullable().optional(),
            payload: z.record(z.string(), z.any())
        })).min(1).max(50)
    }), req.body);

    const app = req.app;
    const results = [];

    for (const op of body.operations) {
        // Conflict check for updates to leads.
        if (['lead_update', 'lead_status'].includes(op.entity) && op.base_updated_at && op.target_id) {
            const lead = await Lead.findOne({ where: { ...leadScope(req), id: Number(op.target_id) || 0 }, attributes: ['id', 'updatedAt', 'status', 'full_name', 'phone', 'city', 'remarks', 'next_followup_at'] });
            if (lead && new Date(lead.updatedAt) > new Date(op.base_updated_at)) {
                results.push({ op_id: op.op_id, status: 'conflict', server: lead });
                continue;
            }
        }

        const route = {
            lead: ['POST', '/api/leads', { ...op.payload, client_uuid: op.payload.client_uuid || op.op_id }],
            followup: ['POST', `/api/leads/${Number(op.target_id) || 0}/followups`, op.payload],
            lead_status: ['PATCH', `/api/leads/${Number(op.target_id) || 0}/status`, op.payload],
            lead_update: ['PATCH', `/api/leads/${Number(op.target_id) || 0}/details`, op.payload],
            visit_checkin: ['POST', '/api/field/visits/check-in', { ...op.payload, client_uuid: op.payload.client_uuid || op.op_id }],
            visit_checkout: ['POST', `/api/field/visits/${Number(op.target_id) || 0}/check-out`, op.payload],
            expense: ['POST', '/api/expenses', { ...op.payload, client_uuid: op.payload.client_uuid || op.op_id }]
        }[op.entity];

        const result = await require('../lib/internalRequest')(app, req, route[0], route[1], route[2], op.op_id);
        results.push({
            op_id: op.op_id,
            status: result.status < 300 ? 'applied' : result.status === 409 ? 'conflict' : 'rejected',
            http_status: result.status,
            data: result.body?.data ?? null,
            message: result.body?.message ?? null,
            ...(result.body?.duplicates ? { duplicates: result.body.duplicates } : {})
        });
    }

    audit(req, 'sync.push', 'sync', null, {
        ops: results.length,
        applied: results.filter(r => r.status === 'applied').length,
        conflicts: results.filter(r => r.status === 'conflict').length
    });
    res.json({ success: true, server_time: new Date().toISOString(), results });
});

// Small counts for the mobile home screen badges.
exports.syncStatus = handle(async (req, res) => {
    const [unread, processing, review] = await Promise.all([
        Notification.count({ where: { user_id: req.user.id, read_at: null } }),
        ScanJob.count({ where: { institution_id: req.institutionId, created_by: req.user.id, status: { [Op.in]: ['QUEUED', 'PROCESSING'] } } }),
        ScanJob.count({ where: { institution_id: req.institutionId, created_by: req.user.id, status: 'REVIEW' } })
    ]);
    res.json({ success: true, server_time: new Date().toISOString(), data: { unread_notifications: unread, scans_processing: processing, scans_in_review: review } });
});

