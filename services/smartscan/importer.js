// Imports VERIFIED scan records into CRM leads. Only records a human marked
// VERIFIED are ever imported. Each lead carries client_uuid "scan-<record id>"
// (unique per institution), so retries can never create a second lead.

const { Op } = require('sequelize');
const {
    sequelize, Lead, LeadStatusHistory, Program, AcademicSession, LeadSource, User, Role
} = require('../../models');
const { ScanRecord } = require('../../models/platform');
const { validate } = require('./records');
const { LEAD_COLUMN } = require('../ai/fields');
const { audit } = require('../auditService');

const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9ऀ-੿]+/g, ' ').trim();

function matcher(items, fields) {
    return value => {
        const v = norm(value);
        if (!v) return null;
        const exact = items.find(i => fields.some(f => norm(i[f]) === v));
        if (exact) return exact;
        const partial = items.filter(i => fields.some(f => {
            const n = norm(i[f]);
            return n.length >= 2 && (n.includes(v) || v.includes(n));
        }));
        return partial.length === 1 ? partial[0] : null;
    };
}

async function lookups(institutionId) {
    const [programs, sessions, sources] = await Promise.all([
        Program.findAll({ where: { institution_id: institutionId, is_active: true }, attributes: ['id', 'name', 'code', 'branch_id'] }),
        AcademicSession.findAll({ where: { institution_id: institutionId, is_active: true }, attributes: ['id', 'name', 'start_date'], order: [['start_date', 'DESC']] }),
        LeadSource.findAll({ where: { institution_id: institutionId, is_active: true }, attributes: ['id', 'name'] })
    ]);
    return {
        sessions,
        program: matcher(programs, ['name', 'code']),
        session: matcher(sessions, ['name']),
        source: matcher(sources, ['name']),
        ids: {
            program: new Set(programs.map(p => p.id)),
            session: new Set(sessions.map(s => s.id)),
            source: new Set(sources.map(s => s.id))
        }
    };
}

function leadValues(data) {
    const values = {};
    for (const [field, column] of Object.entries(LEAD_COLUMN)) {
        if (data[field] != null && data[field] !== '') values[column] = data[field];
    }
    return values;
}

async function importRecords(req, job, recordIds, options = {}) {
    const { duplicateAction = 'skip', defaults = {} } = options;
    const user = req.user;
    const L = await lookups(job.institution_id);

    for (const [key, set] of [['academic_session_id', 'session'], ['source_id', 'source'], ['program_id', 'program']]) {
        if (defaults[key] != null && !L.ids[set].has(Number(defaults[key]))) {
            const error = new Error(`Invalid ${key.replace('_id', '').replace('_', ' ')}`);
            error.status = 400;
            throw error;
        }
    }

    const creator = await User.findByPk(job.created_by, { include: [{ model: Role, as: 'role' }] });
    const creatorIsExecutive = creator?.role?.code === 'FIELD_EXECUTIVE';

    const records = await ScanRecord.findAll({
        where: { job_id: job.id, id: { [Op.in]: recordIds } },
        order: [['page_number', 'ASC'], ['row_number', 'ASC']]
    });

    const summary = { imported: 0, updated: 0, skipped: 0, failed: 0, already_imported: 0, not_verified: 0, errors: [] };

    for (const record of records) {
        if (['IMPORTED', 'UPDATED'].includes(record.status)) { summary.already_imported += 1; continue; }
        if (record.status !== 'VERIFIED') { summary.not_verified += 1; continue; }

        const data = record.data;
        const check = validate(data);
        if (!check.valid) {
            await record.update({ status: 'FAILED', import_error: Object.entries(check.errors).map(([f, m]) => `${f}: ${m}`).join('; ').slice(0, 500) });
            summary.failed += 1;
            summary.errors.push({ record_id: record.id, error: record.import_error });
            continue;
        }

        try {
            if (record.duplicate_lead_id) {
                if (duplicateAction !== 'update') {
                    await record.update({ status: 'SKIPPED', import_error: 'Duplicate skipped' });
                    summary.skipped += 1;
                    continue;
                }
                // Authorised update: fill only empty fields, never overwrite or change status.
                await sequelize.transaction(async transaction => {
                    const lead = await Lead.findOne({
                        where: { id: record.duplicate_lead_id, institution_id: job.institution_id },
                        transaction, lock: transaction.LOCK.UPDATE
                    });
                    if (!lead) throw Object.assign(new Error('Existing lead not found'), { status: 404 });
                    const fill = {};
                    for (const [column, value] of Object.entries(leadValues(data))) {
                        if (column !== 'phone' && (lead[column] == null || lead[column] === '')) fill[column] = value;
                    }
                    if (Object.keys(fill).length) await lead.update(fill, { transaction });
                    await LeadStatusHistory.create({
                        institution_id: job.institution_id, lead_id: lead.id, changed_by: user.id,
                        previous_status: lead.status, new_status: lead.status,
                        remarks: `Updated from SmartScan job #${job.id} (page ${record.page_number}, row ${record.row_number}): ${Object.keys(fill).join(', ') || 'no empty fields to fill'}`
                    }, { transaction });
                    await record.update({ status: 'UPDATED', lead_id: lead.id, imported_by: user.id, imported_at: new Date(), import_error: null }, { transaction });
                });
                summary.updated += 1;
                continue;
            }

            const session = L.session(data.admission_session)
                || (job.academic_session_id && { id: job.academic_session_id })
                || (defaults.academic_session_id && { id: Number(defaults.academic_session_id) })
                || L.sessions[0];
            if (!session) throw Object.assign(new Error('No active academic session configured'), { status: 400 });

            const program = L.program(data.interested_course)
                || (defaults.program_id ? { id: Number(defaults.program_id) } : null);
            const source = L.source(data.enquiry_source)
                || (job.source_id ? { id: job.source_id } : null)
                || (defaults.source_id ? { id: Number(defaults.source_id) } : null);

            const remarks = [
                data.remarks,
                data.interested_course && !program ? `Interested course (unmatched): ${data.interested_course}` : null,
                `Imported via SmartScan job #${job.id}, page ${record.page_number}, row ${record.row_number}`
            ].filter(Boolean).join('\n');

            const clientUuid = `scan-${record.id}`;
            await sequelize.transaction(async transaction => {
                let lead = await Lead.findOne({ where: { institution_id: job.institution_id, client_uuid: clientUuid }, transaction });
                if (!lead) {
                    lead = await Lead.create({
                        ...leadValues(data),
                        institution_id: job.institution_id,
                        branch_id: creator?.branch_id || null,
                        academic_session_id: session.id,
                        program_id: program?.id || null,
                        source_id: source?.id || null,
                        created_by: job.created_by,
                        field_owner_id: creatorIsExecutive ? job.created_by : (defaults.field_owner_id || null),
                        remarks,
                        status: 'NEW',
                        priority: 'WARM',
                        client_uuid: clientUuid,
                        scan_job_id: job.id,
                        scan_record_id: record.id
                    }, { transaction });
                    await LeadStatusHistory.create({
                        institution_id: job.institution_id, lead_id: lead.id, changed_by: user.id,
                        previous_status: null, new_status: 'NEW',
                        remarks: `Enquiry imported from SmartScan job #${job.id} by ${user.name}`
                    }, { transaction });
                }
                await record.update({ status: 'IMPORTED', lead_id: lead.id, imported_by: user.id, imported_at: new Date(), import_error: null }, { transaction });
            });
            summary.imported += 1;
        } catch (error) {
            const message = error.status ? error.message : 'Could not import this record';
            if (!error.status) console.error('SmartScan import error:', error.message);
            await record.update({ status: 'FAILED', import_error: message.slice(0, 500) });
            summary.failed += 1;
            summary.errors.push({ record_id: record.id, error: message });
        }
    }

    const counts = await ScanRecord.findAll({
        where: { job_id: job.id },
        attributes: ['status', [sequelize.fn('COUNT', sequelize.col('id')), 'n']],
        group: ['status'],
        raw: true
    });
    const by = Object.fromEntries(counts.map(c => [c.status, Number(c.n)]));
    const open = (by.PENDING || 0) + (by.VERIFIED || 0);
    await job.update({
        records_imported: (by.IMPORTED || 0) + (by.UPDATED || 0),
        status: open === 0 ? 'COMPLETED' : 'REVIEW',
        reviewed_by: user.id
    });

    audit(req, 'smartscan.import', 'scan_job', job.id, {
        imported: summary.imported, updated: summary.updated, skipped: summary.skipped,
        failed: summary.failed, duplicate_action: duplicateAction
    });

    return summary;
}

module.exports = { importRecords, lookups };
