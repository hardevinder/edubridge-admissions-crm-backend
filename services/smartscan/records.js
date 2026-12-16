// Turns provider output / spreadsheet rows into reviewable scan_records:
// applies column mapping, normalises values, validates phones & emails,
// flags missing / unclear / unreadable cells and detects duplicates.
// Values are never invented: anything not read stays null.

const { Op } = require('sequelize');
const { Lead } = require('../../models');
const { ScanRecord } = require('../../models/platform');
const { FIELDS, MAX_LEN, autoMap } = require('../ai/fields');
const { maskIdentifiers } = require('../ai/privacy');

const REQUIRED = ['student_name', 'phone'];

function digits(value) {
    return String(value || '').replace(/\D/g, '');
}

function normalisePhone(value) {
    if (!value) return null;
    let d = digits(value);
    if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
    if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
    return d || null;
}

const validMobile = p => /^[6-9]\d{9}$/.test(p || '');
const validLandline = p => /^\d{10,11}$/.test(p || '') && !validMobile(p);
const validEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e || '');

function clean(field, value) {
    if (value == null) return null;
    let v = maskIdentifiers(String(value)).replace(/\s+/g, ' ').trim();
    if (!v || /^[-–—_.\s]+$/.test(v) || /^(n\/?a|nil|none)$/i.test(v)) return null;
    if (field === 'phone' || field === 'alternate_phone') v = normalisePhone(v);
    if (field === 'email') v = v.toLowerCase().replace(/\s/g, '');
    if (field === 'student_name' || field === 'father_name' || field === 'mother_name') {
        v = v.replace(/^(mr|mrs|ms|shri|smt|sh)\.?\s+/i, '');
        if (v === v.toUpperCase() || v === v.toLowerCase()) {
            v = v.toLowerCase().replace(/\b\p{L}/gu, c => c.toUpperCase());
        }
    }
    return v ? v.slice(0, MAX_LEN[field] || 500) : null;
}

// Validate a record's data -> { errors, warnings, missing }
function validate(data) {
    const errors = {};
    const warnings = {};
    const missing = REQUIRED.filter(f => !data[f]);

    if (data.phone) {
        if (!validMobile(data.phone) && !validLandline(data.phone)) errors.phone = 'Invalid phone number';
        else if (!validMobile(data.phone)) warnings.phone = 'Not a mobile number';
    }
    if (data.alternate_phone && !validMobile(data.alternate_phone) && !validLandline(data.alternate_phone)) {
        warnings.alternate_phone = 'Invalid alternate number';
    }
    if (data.alternate_phone && data.alternate_phone === data.phone) warnings.alternate_phone = 'Same as contact number';
    if (data.email && !validEmail(data.email)) errors.email = 'Invalid email address';
    if (data.student_name && data.student_name.length < 2) errors.student_name = 'Name too short';
    if (data.student_name && /\d/.test(data.student_name)) warnings.student_name = 'Name contains digits';
    for (const f of missing) errors[f] = 'Required';

    return { errors, warnings, missing, valid: !Object.keys(errors).length };
}

// mapping: { "<document header>": "<canonical field>|null" }
function applyMapping(cells, extra, mapping) {
    const data = Object.fromEntries(FIELDS.map(f => [f, cells?.[f] ?? null]));
    for (const item of extra || []) {
        const target = mapping?.[item.header] ?? autoMap(item.header);
        if (target && FIELDS.includes(target) && data[target] == null && item.value != null) {
            data[target] = item.value;
        }
    }
    return data;
}

function buildData(rawCells, extra, mapping) {
    const mapped = applyMapping(rawCells, extra, mapping);
    return Object.fromEntries(FIELDS.map(f => [f, clean(f, mapped[f])]));
}

// From an AI page result -> record rows (not yet saved)
function fromExtraction(job, pageNumber, output, mapping) {
    return output.records.map((r, index) => {
        const data = buildData(r.cells, r.extra, mapping);
        const unclear = r.unclear_fields.filter(f => data[f] != null);
        const unreadable = r.unreadable_fields;
        return {
            job_id: job.id,
            institution_id: job.institution_id,
            page_number: pageNumber,
            row_number: r.row_number ?? index + 1,
            raw: { cells: r.cells, extra: r.extra },
            data,
            original_data: data,
            flags: { unclear, unreadable },
            confidence: Object.fromEntries(FIELDS.filter(f => data[f] != null || unreadable.includes(f)).map(f => [
                f, unreadable.includes(f) ? 'unreadable' : unclear.includes(f) ? 'unclear' : 'clear'
            ]))
        };
    }).filter(r => Object.values(r.data).some(v => v != null) || r.flags.unreadable.length);
}

// From spreadsheet rows -> record rows
function fromTable(job, headers, rows, mapping) {
    return rows.map((row, index) => {
        const cells = Object.fromEntries(FIELDS.map(f => [f, null]));
        const extra = [];
        for (const header of headers) {
            const target = mapping?.[header] !== undefined ? mapping[header] : autoMap(header);
            if (target && FIELDS.includes(target) && cells[target] == null) cells[target] = row[header] || null;
            else extra.push({ header, value: row[header] || null });
        }
        const data = Object.fromEntries(FIELDS.map(f => [f, clean(f, cells[f])]));
        return {
            job_id: job.id,
            institution_id: job.institution_id,
            page_number: 1,
            row_number: index + 2,
            raw: { row },
            data,
            original_data: data,
            flags: { unclear: [], unreadable: [] },
            confidence: null
        };
    }).filter(r => Object.values(r.data).some(v => v != null));
}

// Duplicate detection against CRM leads and earlier rows in the same job.
async function markDuplicates(institutionId, records) {
    const phones = [...new Set(records.flatMap(r => [r.data.phone, r.data.alternate_phone]).filter(Boolean).map(p => p.slice(-10)))];
    const emails = [...new Set(records.map(r => r.data.email).filter(Boolean))];
    const or = [];
    if (phones.length) or.push({ phone_normalized: { [Op.in]: phones } });
    if (emails.length) or.push({ email: { [Op.in]: emails } });

    const existing = or.length ? await Lead.findAll({
        where: { institution_id: institutionId, [Op.or]: or },
        attributes: ['id', 'phone_normalized', 'email', 'full_name']
    }) : [];

    const byPhone = new Map(existing.filter(l => l.phone_normalized).map(l => [l.phone_normalized, l]));
    const byEmail = new Map(existing.filter(l => l.email).map(l => [l.email.toLowerCase(), l]));
    const seen = new Map();

    for (const r of records) {
        r.duplicate_lead_id = null;
        r.duplicate_reason = null;
        r.duplicate_record_id = null;
        const phone = r.data.phone ? r.data.phone.slice(-10) : null;
        const lead = (phone && byPhone.get(phone)) || (r.data.email && byEmail.get(r.data.email));
        if (lead) {
            r.duplicate_lead_id = lead.id;
            r.duplicate_reason = phone && byPhone.get(phone) ? 'PHONE_MATCH' : 'EMAIL_MATCH';
            continue;
        }
        const key = phone || r.data.email;
        if (key && seen.has(key)) {
            r.duplicate_reason = 'DUPLICATE_IN_BATCH';
            r.duplicate_record_id = seen.get(key).id || null;
        } else if (key) {
            seen.set(key, r);
        }
    }
    return records;
}

function finalise(record) {
    const v = validate(record.data);
    record.validation = v;
    record.flags = { ...(record.flags || {}), missing: v.missing };
    return record;
}

// Recompute validation + duplicates for every record in a job.
async function revalidateJob(job) {
    const records = await ScanRecord.findAll({
        where: { job_id: job.id, status: { [Op.in]: ['PENDING', 'VERIFIED', 'FAILED'] } },
        order: [['page_number', 'ASC'], ['row_number', 'ASC'], ['id', 'ASC']]
    });
    const plain = records.map(r => ({ id: r.id, data: r.data, flags: r.flags }));
    await markDuplicates(job.institution_id, plain);
    for (let i = 0; i < records.length; i += 1) {
        const p = finalise(plain[i]);
        await records[i].update({
            validation: p.validation,
            flags: p.flags,
            duplicate_lead_id: p.duplicate_lead_id,
            duplicate_reason: p.duplicate_reason,
            duplicate_record_id: p.duplicate_record_id
        });
    }
    const duplicates = plain.filter(p => p.duplicate_reason).length;
    await job.update({ records_duplicate: duplicates });
    return records.length;
}

module.exports = {
    REQUIRED, normalisePhone, validMobile, validEmail, clean, validate, applyMapping,
    fromExtraction, fromTable, markDuplicates, finalise, revalidateJob
};
