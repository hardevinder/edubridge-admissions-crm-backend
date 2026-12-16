// EduBridge SmartScan API: upload -> background extraction -> human review ->
// (approval) -> import. Nothing is written to leads until a person verifies
// records and explicitly imports them.

const { Op, fn, col } = require('sequelize');
const { sequelize, AcademicSession, LeadSource, User } = require('../models');
const OutreachInstitution = require('../models/OutreachInstitution');
const {
    ScanJob, ScanPage, ScanRecord, ScanTemplate, Document, ConsentRecord, SCAN_DOCUMENT_TYPES
} = require('../models/platform');
const { handle, fail, parse, pagination, paged, z, v } = require('../lib/http');
const { teamExecutiveIds, MANAGEMENT } = require('../lib/scope');
const storage = require('../services/storageService');
const images = require('../services/imageService');
const tabular = require('../services/tabularService');
const ai = require('../services/ai');
const { getSettings } = require('../services/aiSettingsService');
const recordsSvc = require('../services/smartscan/records');
const { importRecords, lookups } = require('../services/smartscan/importer');
const { FIELDS, LABELS, autoMap } = require('../services/ai/fields');
const { audit } = require('../services/auditService');
const { notify } = require('../services/notificationService');

const APPROVERS = ['FIELD_MANAGER', ...MANAGEMENT];
const DOC_PURPOSE = {
    REGISTER: 'REGISTER', ENQUIRY_FORM: 'ENQUIRY_FORM', ADMISSION_FORM: 'ADMISSION_FORM',
    STUDENT_LIST: 'STUDENT_LIST', BUSINESS_CARD: 'BUSINESS_CARD', CONTACT_SHEET: 'CONTACT_SHEET',
    IDENTITY: 'IDENTITY', CUSTOM: 'OTHER'
};

async function jobWhere(req) {
    const where = { institution_id: req.institutionId };
    if (MANAGEMENT.includes(req.user.role)) return where;
    if (req.user.role === 'FIELD_MANAGER') {
        where.created_by = { [Op.in]: [req.user.id, ...(await teamExecutiveIds(req.user))] };
    } else {
        where.created_by = req.user.id;
    }
    return where;
}

async function findJob(req, id = req.params.id) {
    const job = await ScanJob.findOne({ where: { ...(await jobWhere(req)), id: Number(id) || 0 } });
    if (!job) fail('Scan not found', 404);
    return job;
}

const canApprove = req => APPROVERS.includes(req.user.role);

async function approvalRequired(req) {
    if (canApprove(req)) return false;
    const settings = await getSettings(req.institutionId);
    return settings.features.IMPORT_APPROVAL !== false;
}

function jobJson(job, extra = {}) {
    const j = job.toJSON ? job.toJSON() : job;
    return {
        ...j,
        progress: j.total_pages ? Math.round((j.processed_pages / j.total_pages) * 100) : 0,
        ...extra
    };
}

// ------------------------------------------------------------------ options

exports.options = handle(async (req, res) => {
    const settings = await getSettings(req.institutionId);
    const [templates, sessions, sources, institutions] = await Promise.all([
        ScanTemplate.findAll({ where: { institution_id: req.institutionId, is_active: true }, order: [['name', 'ASC']] }),
        AcademicSession.findAll({ where: { institution_id: req.institutionId, is_active: true }, attributes: ['id', 'name'], order: [['start_date', 'DESC']] }),
        LeadSource.findAll({ where: { institution_id: req.institutionId, is_active: true }, attributes: ['id', 'name'], order: [['name', 'ASC']] }),
        OutreachInstitution.findAll({ where: { institution_id: req.institutionId, is_active: true }, attributes: ['id', 'name', 'city'], order: [['name', 'ASC']], limit: 500 })
    ]);
    res.json({
        success: true,
        data: {
            provider: ai.providerName(),
            fields: FIELDS.map(f => ({ key: f, label: LABELS[f] })),
            document_types: settings.allowed_document_types,
            features: settings.features,
            identity_scanning_enabled: settings.identity_scanning_enabled,
            import_requires_approval: await approvalRequired(req),
            can_approve: canApprove(req),
            quota: await ai.quotaStatus(req.institutionId),
            templates, sessions, sources, institutions
        }
    });
});

// ------------------------------------------------------------------ create

const createSchema = z.object({
    document_type: z.enum(SCAN_DOCUMENT_TYPES),
    title: v.optText(200),
    language_hint: z.enum(['en', 'hi', 'pa', 'mixed']).nullable().optional(),
    template_id: v.id.nullable().optional(),
    outreach_institution_id: v.id.nullable().optional(),
    academic_session_id: v.id.nullable().optional(),
    source_id: v.id.nullable().optional(),
    purpose_note: v.optText(500),
    client_uuid: v.optText(64),
    rotations: z.string().max(2000).optional(),
    authorization_confirmed: z.enum(['true', 'false']).optional()
});

async function validateRefs(req, body) {
    if (body.template_id && !(await ScanTemplate.count({ where: { id: body.template_id, institution_id: req.institutionId } }))) fail('Invalid template');
    if (body.outreach_institution_id && !(await OutreachInstitution.count({ where: { id: body.outreach_institution_id, institution_id: req.institutionId } }))) fail('Invalid institution');
    if (body.academic_session_id && !(await AcademicSession.count({ where: { id: body.academic_session_id, institution_id: req.institutionId } }))) fail('Invalid academic session');
    if (body.source_id && !(await LeadSource.count({ where: { id: body.source_id, institution_id: req.institutionId } }))) fail('Invalid source');
}

async function storeDocument(req, buffer, mime, name, purpose, extra = {}) {
    const settings = await getSettings(req.institutionId);
    const days = purpose === 'IDENTITY' ? settings.identity_retention_days : settings.document_retention_days;
    const saved = await storage.save(buffer, req.institutionId);
    return Document.create({
        institution_id: req.institutionId,
        uploaded_by: req.user.id,
        purpose,
        original_name: name ? String(name).slice(0, 255) : null,
        mime_type: mime,
        size_bytes: buffer.length,
        sha256: saved.sha256,
        storage_key: saved.storageKey,
        retention_until: new Date(Date.now() + days * 86400000),
        sensitive: purpose === 'IDENTITY',
        ...extra
    });
}

exports.createJob = handle(async (req, res) => {
    const body = parse(createSchema, req.body);
    const files = req.files || [];
    if (!files.length) fail('Add at least one page or file');

    if (body.document_type === 'IDENTITY') {
        fail('Identity documents are processed on the device only. Use the identity capture flow.', 400, 'IDENTITY_ON_DEVICE_ONLY');
    }
    if (body.document_type === 'REGISTER' && body.authorization_confirmed !== 'true') {
        fail('Confirm that the institution authorised sharing this register', 400, 'AUTHORIZATION_REQUIRED');
    }

    if (body.client_uuid) {
        const existing = await ScanJob.findOne({ where: { institution_id: req.institutionId, client_uuid: body.client_uuid, created_by: req.user.id } });
        if (existing) return res.json({ success: true, replayed: true, data: jobJson(existing) });
    }

    await validateRefs(req, body);

    const tabularFiles = files.filter(f => ['text/csv', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'].includes(f.detectedType));
    if (tabularFiles.length && tabularFiles.length !== files.length) fail('Upload spreadsheets separately from images/PDFs');
    if (tabularFiles.length > 1) fail('Upload one spreadsheet at a time');

    const settings = await getSettings(req.institutionId);

    // ---- spreadsheet path: no AI, straight to review ----
    if (tabularFiles.length) {
        if (!settings.features.TABULAR_IMPORT) fail('Spreadsheet import is disabled', 403);
        const file = tabularFiles[0];
        const table = await tabular.readTable(file.buffer, file.detectedType);
        const mapping = Object.fromEntries(table.headers.map(h => [h, autoMap(h)]));

        const job = await sequelize.transaction(async transaction => {
            const created = await ScanJob.create({
                institution_id: req.institutionId,
                created_by: req.user.id,
                document_type: 'STUDENT_LIST',
                status: 'REVIEW',
                title: body.title || file.originalname,
                outreach_institution_id: body.outreach_institution_id || null,
                academic_session_id: body.academic_session_id || null,
                source_id: body.source_id || null,
                purpose_note: body.purpose_note || null,
                total_pages: 1,
                processed_pages: 1,
                provider: 'tabular',
                detected_columns: table.headers.map(h => ({ header: h, mapped_field: mapping[h] })),
                column_mapping: mapping,
                started_at: new Date(),
                finished_at: new Date(),
                client_uuid: body.client_uuid || null
            }, { transaction });
            const doc = await storeDocument(req, file.buffer, file.detectedType, file.originalname, 'STUDENT_LIST', { related_type: 'scan_job', related_id: created.id });
            await ScanPage.create({ job_id: created.id, document_id: doc.id, page_number: 1, status: 'DONE' }, { transaction });
            const rows = recordsSvc.fromTable(created, table.headers, table.rows, mapping);
            await recordsSvc.markDuplicates(req.institutionId, rows);
            rows.forEach(recordsSvc.finalise);
            for (let i = 0; i < rows.length; i += 500) {
                await ScanRecord.bulkCreate(rows.slice(i, i + 500), { transaction });
            }
            await created.update({
                records_extracted: rows.length,
                records_duplicate: rows.filter(r => r.duplicate_reason).length
            }, { transaction });
            return created;
        });

        audit(req, 'smartscan.create', 'scan_job', job.id, { type: 'STUDENT_LIST', rows: job.records_extracted, provider: 'tabular' });
        return res.status(201).json({ success: true, data: jobJson(job) });
    }

    // ---- image / PDF path: queue for AI ----
    let rotations = [];
    if (body.rotations) {
        try { rotations = JSON.parse(body.rotations); } catch { fail('Invalid rotations'); }
        if (!Array.isArray(rotations)) fail('Invalid rotations');
    }

    const pages = [];
    for (const [index, file] of files.entries()) {
        if (file.detectedType === 'application/pdf') {
            for (const pdfPage of await images.splitPdf(file.buffer)) {
                pages.push({ buffer: pdfPage, mime: 'application/pdf', name: file.originalname, quality: null });
            }
        } else {
            const quality = await images.quality(file.buffer).catch(() => null);
            if (!quality) fail(`Could not read image ${String(file.originalname).slice(0, 60)}`);
            const prepared = await images.prepare(file.buffer, { rotate: rotations[index] || 0 });
            pages.push({ ...prepared, name: file.originalname, quality });
        }
    }
    const maxPages = Number(process.env.SMARTSCAN_MAX_PAGES_PER_JOB || 60);
    if (pages.length > maxPages) fail(`At most ${maxPages} pages per scan`);

    await ai.assertAllowed(req.institutionId, 'SMARTSCAN', { pages: pages.length, documentType: body.document_type });

    const job = await ScanJob.create({
        institution_id: req.institutionId,
        created_by: req.user.id,
        document_type: body.document_type,
        status: 'QUEUED',
        title: body.title || null,
        template_id: body.template_id || null,
        outreach_institution_id: body.outreach_institution_id || null,
        academic_session_id: body.academic_session_id || null,
        source_id: body.source_id || null,
        language_hint: body.language_hint || null,
        purpose_note: body.purpose_note || null,
        total_pages: 0,
        provider: ai.providerName(),
        client_uuid: body.client_uuid || null
    });

    try {
        for (const [i, page] of pages.entries()) {
            const doc = await storeDocument(req, page.buffer, page.mime, page.name, DOC_PURPOSE[body.document_type], { related_type: 'scan_job', related_id: job.id });
            await ScanPage.create({ job_id: job.id, document_id: doc.id, page_number: i + 1, quality: page.quality });
        }
        // Setting total_pages last makes the job visible to the worker.
        await job.update({ total_pages: pages.length });
    } catch (error) {
        await job.update({ status: 'FAILED', error_message: 'Upload could not be stored' });
        throw error;
    }

    audit(req, 'smartscan.create', 'scan_job', job.id, { type: body.document_type, pages: pages.length });

    const warnings = pages.map((p, i) => ({ page: i + 1, warnings: p.quality?.warnings || [] })).filter(p => p.warnings.length);
    res.status(201).json({ success: true, data: jobJson(job), quality_warnings: warnings });
});

// Quality pre-check without creating a job (mobile/web capture screens).
exports.checkQuality = handle(async (req, res) => {
    const files = req.files || [];
    if (!files.length) fail('No image supplied');
    const results = [];
    for (const file of files) {
        if (!file.detectedType.startsWith('image/')) { results.push({ name: file.originalname, warnings: [], skipped: true }); continue; }
        results.push({ name: file.originalname, ...(await images.quality(file.buffer)) });
    }
    res.json({ success: true, data: results });
});

// ------------------------------------------------------------------ read

exports.listJobs = handle(async (req, res) => {
    const q = parse(z.object({
        status: z.enum(['QUEUED', 'PROCESSING', 'REVIEW', 'IMPORTING', 'COMPLETED', 'FAILED', 'CANCELLED']).optional(),
        approval_status: z.enum(['NOT_REQUESTED', 'PENDING', 'APPROVED', 'REJECTED']).optional(),
        document_type: z.enum(SCAN_DOCUMENT_TYPES).optional(),
        created_by: v.id.optional()
    }).passthrough(), req.query);

    const where = await jobWhere(req);
    if (q.status) where.status = q.status;
    if (q.approval_status) where.approval_status = q.approval_status;
    if (q.document_type) where.document_type = q.document_type;
    if (q.created_by && req.user.role !== 'FIELD_EXECUTIVE') {
        if (where.created_by?.[Op.in] && !where.created_by[Op.in].includes(q.created_by)) where.created_by = -1;
        else where.created_by = q.created_by;
    }

    const page = pagination(req.query);
    const { rows, count } = await ScanJob.findAndCountAll({
        where,
        include: [
            { model: User, as: 'creator', attributes: ['id', 'name'] },
            { model: OutreachInstitution, as: 'outreachInstitution', attributes: ['id', 'name'] }
        ],
        order: [['id', 'DESC']],
        limit: page.limit,
        offset: page.offset
    });
    res.json(paged(rows.map(r => jobJson(r)), count, page));
});

exports.getJob = handle(async (req, res) => {
    const job = await findJob(req);
    const [pages, statusCounts, creator] = await Promise.all([
        ScanPage.findAll({ where: { job_id: job.id }, order: [['page_number', 'ASC']], attributes: ['id', 'page_number', 'status', 'quality', 'error_message', 'processing_ms', 'document_id', 'result'] }),
        ScanRecord.findAll({ where: { job_id: job.id }, attributes: ['status', [fn('COUNT', col('id')), 'n']], group: ['status'], raw: true }),
        User.findByPk(job.created_by, { attributes: ['id', 'name'] })
    ]);
    const counts = Object.fromEntries(statusCounts.map(c => [c.status, Number(c.n)]));
    res.json({
        success: true,
        data: jobJson(job, {
            creator,
            record_counts: counts,
            can_approve: canApprove(req),
            import_requires_approval: await approvalRequired(req),
            pages: pages.map(p => ({
                ...p.toJSON(),
                image_url: storage.signUrl(p.document_id, req.user.id),
                notes: p.result?.document?.notes || null
            }))
        })
    });
});

exports.listRecords = handle(async (req, res) => {
    const job = await findJob(req);
    const q = parse(z.object({
        status: z.enum(['PENDING', 'VERIFIED', 'IMPORTED', 'UPDATED', 'SKIPPED', 'FAILED']).optional(),
        filter: z.enum(['issues', 'duplicates', 'unclear', 'invalid', 'missing']).optional(),
        page_number: z.coerce.number().int().positive().optional()
    }).passthrough(), req.query);

    const where = { job_id: job.id };
    if (q.status) where.status = q.status;
    if (q.page_number) where.page_number = q.page_number;
    if (q.filter === 'duplicates') where.duplicate_reason = { [Op.ne]: null };

    const page = pagination(req.query, { limit: 50, max: 500 });
    let { rows, count } = await ScanRecord.findAndCountAll({
        where,
        order: [['page_number', 'ASC'], ['row_number', 'ASC'], ['id', 'ASC']],
        limit: q.filter && q.filter !== 'duplicates' ? 5000 : page.limit,
        offset: q.filter && q.filter !== 'duplicates' ? 0 : page.offset
    });

    if (q.filter && q.filter !== 'duplicates') {
        const test = {
            issues: r => !r.validation?.valid || r.duplicate_reason || r.flags?.unclear?.length || r.flags?.unreadable?.length,
            unclear: r => r.flags?.unclear?.length || r.flags?.unreadable?.length,
            invalid: r => !r.validation?.valid,
            missing: r => r.flags?.missing?.length
        }[q.filter];
        const filtered = rows.filter(test);
        count = filtered.length;
        rows = filtered.slice(page.offset, page.offset + page.limit);
    }
    res.json(paged(rows, count, page));
});

// ------------------------------------------------------------------ edit

const editable = j => ['REVIEW', 'COMPLETED'].includes(j.status) && j.approval_status !== 'PENDING';

const dataSchema = z.object(Object.fromEntries(FIELDS.map(f => [f, z.union([z.string().max(2000), z.null()]).optional()]))).strict();

exports.updateRecord = handle(async (req, res) => {
    const job = await findJob(req);
    if (!editable(job)) fail('This scan cannot be edited now', 409);
    const body = parse(z.object({
        data: dataSchema.optional(),
        status: z.enum(['PENDING', 'VERIFIED', 'SKIPPED']).optional()
    }), req.body);

    const record = await ScanRecord.findOne({ where: { id: Number(req.params.recordId) || 0, job_id: job.id } });
    if (!record) fail('Record not found', 404);
    if (['IMPORTED', 'UPDATED'].includes(record.status)) fail('Imported records cannot be edited', 409);

    const updates = {};
    if (body.data) {
        const next = { ...record.data };
        let changed = 0;
        for (const [field, value] of Object.entries(body.data)) {
            const cleaned = recordsSvc.clean(field, value);
            if (cleaned !== next[field]) { next[field] = cleaned; changed += 1; }
        }
        if (changed) {
            Object.assign(updates, { data: next, corrections: record.corrections + changed, edited_by: req.user.id, edited_at: new Date() });
            const flags = { ...(record.flags || {}) };
            flags.unclear = (flags.unclear || []).filter(f => !(f in body.data));
            flags.unreadable = (flags.unreadable || []).filter(f => !(f in body.data));
            updates.flags = flags;
            updates.confidence = record.confidence
                ? { ...record.confidence, ...Object.fromEntries(Object.keys(body.data).map(f => [f, 'corrected'])) }
                : record.confidence;
        }
    }
    if (body.status) {
        updates.status = body.status;
        if (body.status === 'VERIFIED') {
            const check = recordsSvc.validate(updates.data || record.data);
            if (!check.valid) fail(`Fix errors before verifying: ${Object.entries(check.errors).map(([f, m]) => `${LABELS[f] || f} ${m.toLowerCase()}`).join(', ')}`, 422);
        }
    }
    if (record.status === 'FAILED' && !body.status) updates.status = 'PENDING';

    await record.update(updates);
    if (updates.data) {
        await recordsSvc.revalidateJob(job);
        await record.reload();
        const corrected = await ScanRecord.sum('corrections', { where: { job_id: job.id } });
        await job.update({ records_corrected: corrected || 0 });
    }
    res.json({ success: true, data: record });
});

exports.bulkUpdate = handle(async (req, res) => {
    const job = await findJob(req);
    if (!editable(job)) fail('This scan cannot be edited now', 409);
    const body = parse(z.object({
        record_ids: z.array(v.id).min(1).max(5000).optional(),
        all: z.boolean().optional(),
        status: z.enum(['PENDING', 'VERIFIED', 'SKIPPED']).optional(),
        set: dataSchema.optional()
    }).refine(b => b.record_ids || b.all, 'record_ids or all required')
        .refine(b => b.status || b.set, 'status or set required'), req.body);

    const where = { job_id: job.id, status: { [Op.in]: ['PENDING', 'VERIFIED', 'SKIPPED', 'FAILED'] } };
    if (!body.all) where.id = { [Op.in]: body.record_ids };
    // "Verify all" must not silently restore records the reviewer skipped.
    else if (body.status === 'VERIFIED') where.status = 'PENDING';
    const rows = await ScanRecord.findAll({ where });

    let changed = 0;
    const rejected = [];
    const needsReview = [];
    await sequelize.transaction(async transaction => {
        for (const record of rows) {
            const updates = {};
            if (body.set) {
                const data = { ...record.data };
                let n = 0;
                for (const [field, value] of Object.entries(body.set)) {
                    const cleaned = recordsSvc.clean(field, value);
                    if (cleaned !== data[field]) { data[field] = cleaned; n += 1; }
                }
                if (n) Object.assign(updates, { data, corrections: record.corrections + n, edited_by: req.user.id, edited_at: new Date() });
            }
            if (body.status) {
                const unclearLeft = [...(record.flags?.unclear || []), ...(record.flags?.unreadable || [])]
                    .filter(f => !(body.set && f in body.set));
                if (body.status === 'VERIFIED' && !recordsSvc.validate(updates.data || record.data).valid) {
                    rejected.push(record.id);
                } else if (body.status === 'VERIFIED' && unclearLeft.length) {
                    // Values the AI could not read clearly must be checked one
                    // record at a time, never verified in bulk.
                    needsReview.push(record.id);
                } else {
                    updates.status = body.status;
                }
            }
            if (Object.keys(updates).length) {
                await record.update(updates, { transaction });
                changed += 1;
            }
        }
    });
    if (body.set) await recordsSvc.revalidateJob(job);

    res.json({
        success: true,
        message: `${changed} record(s) updated${rejected.length ? `, ${rejected.length} not verified because of errors` : ''}${needsReview.length ? `, ${needsReview.length} with unclear values left for individual review` : ''}`,
        data: { updated: changed, not_verified: rejected, needs_review: needsReview }
    });
});

// Re-map document columns to CRM fields and rebuild unedited records.
exports.updateMapping = handle(async (req, res) => {
    const job = await findJob(req);
    if (!editable(job)) fail('This scan cannot be edited now', 409);
    const body = parse(z.object({
        mapping: z.record(z.string().max(100), z.union([z.enum(FIELDS), z.null()]))
    }), req.body);

    const records = await ScanRecord.findAll({ where: { job_id: job.id, status: { [Op.in]: ['PENDING', 'FAILED'] }, corrections: 0 } });
    for (const record of records) {
        let data;
        if (record.raw?.row) {
            const cells = Object.fromEntries(FIELDS.map(f => [f, null]));
            for (const [header, value] of Object.entries(record.raw.row)) {
                const target = body.mapping[header] !== undefined ? body.mapping[header] : autoMap(header);
                if (target && cells[target] == null) cells[target] = value || null;
            }
            data = Object.fromEntries(FIELDS.map(f => [f, recordsSvc.clean(f, cells[f])]));
        } else {
            data = Object.fromEntries(Object.entries(recordsSvc.applyMapping(record.raw?.cells, record.raw?.extra, body.mapping)).map(([f, val]) => [f, recordsSvc.clean(f, val)]));
        }
        await record.update({ data, original_data: data });
    }
    await job.update({
        column_mapping: body.mapping,
        detected_columns: (job.detected_columns || []).map(c => ({ ...c, mapped_field: body.mapping[c.header] !== undefined ? body.mapping[c.header] : c.mapped_field }))
    });
    await recordsSvc.revalidateJob(job);
    res.json({ success: true, message: `Mapping applied to ${records.length} unedited record(s)` });
});

// ------------------------------------------------------------------ approval & import

const importBase = z.object({
    record_ids: z.array(v.id).min(1).max(5000).optional(),
    all_verified: z.boolean().optional(),
    duplicate_action: z.enum(['skip', 'update']).default('skip'),
    confirm_update: z.boolean().optional(),
    defaults: z.object({
        academic_session_id: v.id.nullable().optional(),
        source_id: v.id.nullable().optional(),
        program_id: v.id.nullable().optional(),
        field_owner_id: v.id.nullable().optional()
    }).optional()
});
const importSchema = importBase.refine(b => b.record_ids || b.all_verified, 'record_ids or all_verified required');

async function runImport(req, job, body) {
    if (body.duplicate_action === 'update') {
        if (!canApprove(req)) fail('Only managers can update existing enquiries from a scan', 403);
        if (body.confirm_update !== true) fail('Confirm updating existing enquiries', 400, 'CONFIRM_UPDATE_REQUIRED');
    }
    if (body.defaults?.field_owner_id && req.user.role === 'FIELD_MANAGER' &&
        !(await teamExecutiveIds(req.user)).includes(body.defaults.field_owner_id)) {
        fail('Executive is not in your team', 403);
    }
    const ids = body.record_ids || (await ScanRecord.findAll({ where: { job_id: job.id, status: 'VERIFIED' }, attributes: ['id'] })).map(r => r.id);
    if (!ids.length) fail('No verified records to import');

    await job.update({ status: 'IMPORTING' });
    try {
        return await importRecords(req, job, ids, { duplicateAction: body.duplicate_action, defaults: body.defaults || {} });
    } catch (error) {
        await job.update({ status: 'REVIEW' });
        throw error;
    }
}

exports.importJob = handle(async (req, res) => {
    const job = await findJob(req);
    const body = parse(importSchema, req.body);
    if (!['REVIEW', 'COMPLETED'].includes(job.status)) fail('This scan is not ready for import', 409);
    if (job.approval_status === 'PENDING') fail('This scan is awaiting manager approval', 409);
    if (await approvalRequired(req)) {
        fail('Imports need manager approval. Submit the verified records for approval.', 403, 'APPROVAL_REQUIRED');
    }
    const summary = await runImport(req, job, body);
    await job.reload();
    res.json({ success: true, message: `${summary.imported} imported, ${summary.updated} updated, ${summary.skipped} skipped, ${summary.failed} failed`, data: { summary, job: jobJson(job) } });
});

exports.submitForApproval = handle(async (req, res) => {
    const job = await findJob(req);
    if (job.created_by !== req.user.id) fail('Only the person who scanned can submit it', 403);
    if (job.status !== 'REVIEW') fail('This scan is not in review', 409);
    const verified = await ScanRecord.count({ where: { job_id: job.id, status: 'VERIFIED' } });
    if (!verified) fail('Verify at least one record first');

    await job.update({ approval_status: 'PENDING', approval_requested_at: new Date(), approval_remarks: null });
    audit(req, 'smartscan.submit_approval', 'scan_job', job.id, { verified });

    const managers = await User.findAll({
        where: { institution_id: req.institutionId, is_active: true, ...(req.user.branch_id ? { [Op.or]: [{ branch_id: req.user.branch_id }, { branch_id: null }] } : {}) },
        include: [{ association: 'role', where: { code: 'FIELD_MANAGER' }, attributes: [] }],
        attributes: ['id']
    });
    for (const m of managers) {
        notify(m.id, {
            institution_id: req.institutionId,
            type: 'SCAN_APPROVAL',
            title: 'Scan import awaiting approval',
            body: `${req.user.name} submitted ${verified} verified record(s) for import.`,
            data: { scan_job_id: job.id },
            dedupe_key: `scan-approval:${job.id}:${job.approval_requested_at.getTime()}`
        }).catch(() => {});
    }
    res.json({ success: true, message: 'Submitted for approval', data: jobJson(job) });
});

exports.decideApproval = handle(async (req, res) => {
    if (!canApprove(req)) fail('Access denied', 403);
    const job = await findJob(req);
    const body = parse(importBase.extend({
        decision: z.enum(['APPROVE', 'REJECT']),
        remarks: v.optText(1000)
    }), req.body);

    if (job.approval_status !== 'PENDING') fail('No pending approval for this scan', 409);

    if (body.decision === 'REJECT') {
        if (!body.remarks) fail('Add remarks when rejecting');
        await job.update({ approval_status: 'REJECTED', approved_by: req.user.id, approved_at: new Date(), approval_remarks: body.remarks });
        audit(req, 'smartscan.reject', 'scan_job', job.id);
        notify(job.created_by, {
            institution_id: req.institutionId, type: 'SCAN_REJECTED', title: 'Scan import returned',
            body: body.remarks, data: { scan_job_id: job.id }
        }).catch(() => {});
        return res.json({ success: true, message: 'Returned to executive', data: jobJson(job) });
    }

    await job.update({ approval_status: 'APPROVED', approved_by: req.user.id, approved_at: new Date(), approval_remarks: body.remarks || null });
    const summary = await runImport(req, job, { ...body, all_verified: body.record_ids ? undefined : true });
    audit(req, 'smartscan.approve', 'scan_job', job.id, { imported: summary.imported });
    notify(job.created_by, {
        institution_id: req.institutionId, type: 'SCAN_APPROVED', title: 'Scan import approved',
        body: `${summary.imported} enquiries created.`, data: { scan_job_id: job.id }
    }).catch(() => {});
    await job.reload();
    res.json({ success: true, message: `Approved: ${summary.imported} imported, ${summary.skipped} skipped, ${summary.failed} failed`, data: { summary, job: jobJson(job) } });
});

// ------------------------------------------------------------------ lifecycle

exports.cancelJob = handle(async (req, res) => {
    const job = await findJob(req);
    if (['COMPLETED', 'CANCELLED', 'FAILED'].includes(job.status)) fail('This scan has already finished', 409);
    if (job.status === 'QUEUED') await job.update({ status: 'CANCELLED', cancel_requested: true, finished_at: new Date() });
    else await job.update({ cancel_requested: true });
    if (job.status === 'REVIEW') await job.update({ status: 'CANCELLED' });
    audit(req, 'smartscan.cancel', 'scan_job', job.id);
    res.json({ success: true, message: 'Cancellation requested', data: jobJson(job) });
});

exports.retryJob = handle(async (req, res) => {
    const job = await findJob(req);
    if (!['FAILED', 'REVIEW', 'CANCELLED'].includes(job.status)) fail('Only failed or partially failed scans can be retried', 409);
    const failed = await ScanPage.count({ where: { job_id: job.id, status: { [Op.in]: ['FAILED', 'PENDING'] } } });
    if (!failed) fail('No pages need processing', 409);
    await ai.assertAllowed(req.institutionId, 'SMARTSCAN', { pages: failed, documentType: job.document_type });
    await job.update({ status: 'QUEUED', cancel_requested: false, error_message: null, attempts: 0 });
    audit(req, 'smartscan.retry', 'scan_job', job.id, { pages: failed });
    res.json({ success: true, message: `${failed} page(s) queued again`, data: jobJson(job) });
});

exports.deleteJob = handle(async (req, res) => {
    const job = await findJob(req);
    if (job.created_by !== req.user.id && !canApprove(req)) fail('Access denied', 403);
    if (['PROCESSING', 'IMPORTING'].includes(job.status)) fail('Wait for processing to finish or cancel first', 409);

    const pages = await ScanPage.findAll({ where: { job_id: job.id } });
    const docs = await Document.findAll({ where: { id: { [Op.in]: pages.map(p => p.document_id) } } });
    for (const doc of docs) {
        await storage.remove(doc.storage_key);
        await doc.update({ deleted_at: new Date() });
    }
    // Keep the job row + imported provenance; drop unimported extracted data.
    await ScanRecord.destroy({ where: { job_id: job.id, status: { [Op.notIn]: ['IMPORTED', 'UPDATED'] } } });
    await job.update({ status: job.status === 'COMPLETED' ? 'COMPLETED' : 'CANCELLED', cancel_requested: true });
    audit(req, 'smartscan.delete_documents', 'scan_job', job.id, { documents: docs.length });
    res.json({ success: true, message: 'Scan documents deleted' });
});

// ------------------------------------------------------------------ templates

exports.listTemplates = handle(async (req, res) => {
    const rows = await ScanTemplate.findAll({
        where: { institution_id: req.institutionId, is_active: true },
        order: [['name', 'ASC']]
    });
    res.json({ success: true, data: rows });
});

const templateSchema = z.object({
    name: v.text(150).min(2),
    document_type: z.enum(SCAN_DOCUMENT_TYPES).default('REGISTER'),
    outreach_institution_id: v.id.nullable().optional(),
    column_mapping: z.record(z.string().max(100), z.union([z.enum(FIELDS), z.null()]))
});

exports.createTemplate = handle(async (req, res) => {
    const body = parse(templateSchema, req.body);
    await validateRefs(req, body);
    const row = await ScanTemplate.create({ ...body, institution_id: req.institutionId, created_by: req.user.id });
    res.status(201).json({ success: true, data: row });
});

exports.saveJobAsTemplate = handle(async (req, res) => {
    const job = await findJob(req);
    const name = parse(z.object({ name: v.text(150).min(2) }), req.body).name;
    const mapping = job.column_mapping || Object.fromEntries((job.detected_columns || []).map(c => [c.header, c.mapped_field]));
    if (!Object.keys(mapping).length) fail('This scan has no detected columns');
    const row = await ScanTemplate.create({
        institution_id: req.institutionId, name, document_type: job.document_type,
        outreach_institution_id: job.outreach_institution_id, column_mapping: mapping, created_by: req.user.id
    });
    res.status(201).json({ success: true, data: row });
});

exports.deleteTemplate = handle(async (req, res) => {
    const row = await ScanTemplate.findOne({ where: { id: Number(req.params.id) || 0, institution_id: req.institutionId } });
    if (!row) fail('Template not found', 404);
    if (row.created_by !== req.user.id && !canApprove(req)) fail('Access denied', 403);
    await row.update({ is_active: false });
    res.json({ success: true, message: 'Template removed' });
});

// ------------------------------------------------------------------ single form

// Synchronous scan of a single enquiry form / business card -> draft for the
// enquiry form. Nothing is saved as a lead here.
exports.scanForm = handle(async (req, res) => {
    const body = parse(z.object({
        document_type: z.enum(['ENQUIRY_FORM', 'ADMISSION_FORM', 'BUSINESS_CARD', 'CONTACT_SHEET', 'CUSTOM']).default('ENQUIRY_FORM'),
        language_hint: z.enum(['en', 'hi', 'pa', 'mixed']).nullable().optional()
    }), req.body);
    const files = (req.files || []).slice(0, 4);
    if (!files.length) fail('Add a photo of the form');

    await ai.assertAllowed(req.institutionId, 'SMARTSCAN', { pages: files.length, documentType: body.document_type });

    const job = await ScanJob.create({
        institution_id: req.institutionId, created_by: req.user.id, document_type: body.document_type,
        status: 'PROCESSING', total_pages: files.length, provider: ai.providerName(), started_at: new Date(),
        title: 'Single form scan', language_hint: body.language_hint || null
    });

    const started = Date.now();
    const merged = Object.fromEntries(FIELDS.map(f => [f, null]));
    const unclear = new Set();
    const warnings = [];
    let cost = 0;
    try {
        for (const [i, file] of files.entries()) {
            const isPdf = file.detectedType === 'application/pdf';
            const quality = isPdf ? null : await images.quality(file.buffer);
            if (quality?.warnings.length) warnings.push({ page: i + 1, warnings: quality.warnings });
            const prepared = isPdf ? { buffer: file.buffer, mime: 'application/pdf' } : await images.prepare(file.buffer);
            const doc = await storeDocument(req, prepared.buffer, prepared.mime, file.originalname, DOC_PURPOSE[body.document_type], { related_type: 'scan_job', related_id: job.id });
            await ScanPage.create({ job_id: job.id, document_id: doc.id, page_number: i + 1, quality, status: 'PROCESSING' });

            const result = await ai.extractPage(
                { institution_id: req.institutionId, user_id: req.user.id, job_id: job.id },
                { page: prepared, documentType: body.document_type, languageHint: body.language_hint, signal: AbortSignal.timeout(90000) }
            );
            cost += result.cost || 0;
            const rows = recordsSvc.fromExtraction(job, i + 1, result.output, null);
            for (const r of rows) {
                for (const f of FIELDS) if (merged[f] == null && r.data[f] != null) merged[f] = r.data[f];
                r.flags.unclear.forEach(f => unclear.add(f));
                r.flags.unreadable.forEach(f => unclear.add(f));
            }
            await ScanPage.update({ status: 'DONE', result: { document: result.output.document } }, { where: { job_id: job.id, page_number: i + 1 } });
        }
    } catch (error) {
        await job.update({ status: 'FAILED', error_message: String(error.message).slice(0, 1000), finished_at: new Date() });
        throw error;
    }

    const record = recordsSvc.finalise({ data: merged, flags: { unclear: [...unclear], unreadable: [] } });
    await recordsSvc.markDuplicates(req.institutionId, [record]);
    await ScanRecord.create({ job_id: job.id, institution_id: req.institutionId, page_number: 1, row_number: 1, data: merged, original_data: merged, flags: record.flags, validation: record.validation, duplicate_lead_id: record.duplicate_lead_id, duplicate_reason: record.duplicate_reason });
    await job.update({
        status: 'COMPLETED', processed_pages: files.length, records_extracted: 1, finished_at: new Date(),
        processing_ms: Date.now() - started, est_cost_usd: cost, records_duplicate: record.duplicate_lead_id ? 1 : 0
    });

    const L = await lookups(req.institutionId);
    res.json({
        success: true,
        data: {
            scan_job_id: job.id,
            provider: job.provider,
            draft: merged,
            suggestions: {
                program: L.program(merged.interested_course),
                academic_session: L.session(merged.admission_session),
                source: L.source(merged.enquiry_source)
            },
            unclear_fields: [...unclear],
            validation: record.validation,
            duplicate_lead_id: record.duplicate_lead_id,
            quality_warnings: warnings,
            review_required: true
        }
    });
});

// ------------------------------------------------------------------ identity (on-device OCR only)

// Receives text that the mobile app recognised ON THE DEVICE, already masked.
// Images of identity documents are never uploaded or sent to an AI provider.
exports.identityDraft = handle(async (req, res) => {
    const settings = await getSettings(req.institutionId);
    if (!settings.identity_scanning_enabled) fail('Identity document capture is disabled for your institution', 403, 'IDENTITY_DISABLED');

    const body = parse(z.object({
        document_kind: z.enum(['AADHAAR', 'DRIVING_LICENCE']),
        purpose: z.enum(['ADMISSION_VERIFICATION', 'SCHOLARSHIP', 'HOSTEL', 'OTHER_APPROVED']),
        purpose_detail: v.optText(300),
        masked_text: z.string().max(4000),
        consent: z.object({
            method: z.enum(['SIGNED_FORM', 'VERBAL', 'DIGITAL']),
            subject_name: v.text(150).min(2),
            subject_is_minor: z.boolean(),
            guardian_name: v.optText(150),
            statement_confirmed: z.literal(true)
        })
    }), req.body);

    if (body.consent.subject_is_minor && !body.consent.guardian_name) fail('Guardian consent is required for a minor', 400, 'GUARDIAN_CONSENT_REQUIRED');
    if (/\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/.test(body.masked_text.replace(/X{4}[\s-]?X{4}[\s-]?\d{4}/gi, ''))) {
        fail('Unmasked identity numbers are not accepted', 400, 'UNMASKED_IDENTIFIER');
    }

    const consent = await ConsentRecord.create({
        institution_id: req.institutionId, collected_by: req.user.id,
        purpose: `IDENTITY_${body.purpose}`.slice(0, 60),
        subject_name: body.consent.subject_name, guardian_name: body.consent.guardian_name || null,
        subject_is_minor: body.consent.subject_is_minor, method: body.consent.method,
        statement: body.purpose_detail || null, granted_at: new Date()
    });

    // Minimal parse of masked text: name, DOB/year, masked number (last 4 only).
    const lines = body.masked_text.split(/\n+/).map(l => l.trim()).filter(Boolean);
    const last4 = (body.masked_text.match(/X{4}[\s-]?X{4}[\s-]?(\d{4})/i) || [])[1] || null;
    const dob = (body.masked_text.match(/\b(\d{2}[/-]\d{2}[/-]\d{4})\b/) || [])[1] || null;
    const name = lines.find(l => /^[A-Z][a-z]+(\s[A-Z][a-z]+){1,3}$/.test(l)) || null;

    audit(req, 'identity.draft', 'consent_record', consent.id, { kind: body.document_kind, purpose: body.purpose });
    res.json({
        success: true,
        data: {
            consent_id: consent.id,
            draft: { student_name: name, date_of_birth: dob, identity_last4: last4, document_kind: body.document_kind },
            notice: 'Extracted on device. This is not an official identity verification.'
        }
    });
});
