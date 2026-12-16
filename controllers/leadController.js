const { Op } = require('sequelize');

const {
    sequelize,
    Lead,
    LeadFollowup,
    LeadStatusHistory,
    User,
    Role,
    Branch,
    Program,
    AcademicSession,
    LeadSource
} = require('../models');

const STATUSES = [
    'NEW',
    'CONTACTED',
    'INTERESTED',
    'CAMPUS_VISIT',
    'APPLICATION',
    'ADMITTED',
    'NOT_INTERESTED',
    'LOST'
];

const PRIORITIES = ['HOT', 'WARM', 'COLD'];

const FOLLOWUP_TYPES = [
    'CALL', 'WHATSAPP', 'EMAIL',
    'MEETING', 'CAMPUS_VISIT', 'OTHER'
];

const MANAGEMENT = ['DIRECTOR', 'ADMISSION_HEAD'];

function fail(message, status = 400) {
    const error = new Error(message);
    error.status = status;
    throw error;
}

function isManager(req) {
    return MANAGEMENT.includes(req.user.role);
}

// Visibility rules live in lib/scope.js (counsellor: assigned; executive:
// created or field-owned; field manager: own team).
const {
    leadScope: scope,
    assertTeamMember
} = require('../lib/scope');

const { audit } = require('../services/auditService');


function normalizedPhone(value) {
    const digits = String(value || '').replace(/\D/g, '');
    return digits ? digits.slice(-10) : null;
}

// Possible duplicates inside the institution by normalized phone or email.
async function findDuplicates(institutionId, { phone, alternate_phone, email }, excludeId, transaction) {
    const phones = [phone, alternate_phone].map(normalizedPhone).filter(p => p && p.length >= 7);
    const or = [];
    if (phones.length) or.push({ phone_normalized: { [Op.in]: phones } });
    if (email) or.push({ email: String(email).trim().toLowerCase() });
    if (!or.length) return [];

    return Lead.findAll({
        where: {
            institution_id: institutionId,
            [Op.or]: or,
            ...(excludeId ? { id: { [Op.ne]: excludeId } } : {})
        },
        attributes: ['id', 'full_name', 'phone', 'email', 'status', 'created_by', 'assigned_to', 'createdAt'],
        limit: 5,
        transaction
    });
}
exports.findDuplicates = findDuplicates;

const includes = [
    { model: Program, as: 'program', attributes: ['id', 'name', 'code'] },
    { model: Branch, as: 'branch', attributes: ['id', 'name'] },
    { model: AcademicSession, as: 'session', attributes: ['id', 'name'] },
    { model: LeadSource, as: 'source', attributes: ['id', 'name'] },
    { model: User, as: 'counsellor', attributes: ['id', 'name'] },
    { model: User, as: 'creator', attributes: ['id', 'name'] },
    { model: User, as: 'fieldOwner', attributes: ['id', 'name'], required: false }
];

const handle = fn => async (req, res, next) => {
    try {
        await fn(req, res);
    } catch (error) {
        if ([400, 403, 404, 409].includes(error.status)) {
            return res.status(error.status).json({
                success: false,
                message: error.message,
                ...(error.duplicates ? { code: 'DUPLICATE_LEAD', duplicates: error.duplicates } : {})
            });
        }

        if (error.name === 'SequelizeValidationError') {
            return res.status(400).json({
                success: false,
                message: error.errors.map(e => e.message).join(', ')
            });
        }

        next(error);
    }
};

function text(value, max, required = false) {
    if (value == null || value === '') {
        if (required) fail('Required text field missing');
        return null;
    }

    if (typeof value !== 'string') {
        fail('Invalid text value');
    }

    const result = value.trim();

    if ((required && !result) || result.length > max) {
        fail('Invalid text length');
    }

    return result || null;
}

function parseDate(value) {
    if (value == null || value === '') return null;

    if (typeof value !== 'string') fail('Invalid date');

    const date = new Date(value);

    if (Number.isNaN(date.getTime())) {
        fail('Invalid date');
    }

    return date;
}

async function validRef(
    Model, value, institutionId, label,
    transaction, extra = {}
) {
    if (value == null) return null;

    const id = Number(value);

    if (!Number.isSafeInteger(id) || id < 1) {
        fail(`Invalid ${label}`);
    }

    const record = await Model.findOne({
        where: {
            id,
            institution_id: institutionId,
            is_active: true,
            ...extra
        },
        transaction
    });

    if (!record) fail(`Invalid ${label}`);

    return record;
}

async function findLead(req, transaction) {
    const lead = await Lead.findOne({
        where: {
            ...scope(req),
            id: req.params.id
        },
        transaction,
        ...(transaction ? { lock: transaction.LOCK.UPDATE } : {})
    });

    if (!lead) fail('Lead not found', 404);

    return lead;
}

async function validCounsellor(id, institutionId, transaction) {
    const user = await User.findOne({
        where: {
            id,
            institution_id: institutionId,
            is_active: true
        },
        include: [{
            model: Role,
            as: 'role',
            where: { code: 'COUNSELLOR' },
            required: true
        }],
        transaction
    });

    if (!user) fail('Invalid counsellor');

    return user;
}

// GET ALL LEADS
exports.list = handle(async (req, res) => {

    const {
        search,
        status,
        priority,
        assigned_to,
        program_id
    } = req.query;

    const page = Math.max(
        1, Math.floor(Number(req.query.page) || 1)
    );

    const limit = Math.min(
        100,
        Math.max(1, Math.floor(Number(req.query.limit) || 20))
    );

    const where = scope(req);

    if (status) {
        if (!STATUSES.includes(status)) fail('Invalid status');
        where.status = status;
    }

    if (priority) {
        if (!PRIORITIES.includes(priority)) fail('Invalid priority');
        where.priority = priority;
    }

    if (assigned_to && (isManager(req) || req.user.role === 'FIELD_MANAGER')) {
        where.assigned_to = Number(assigned_to);
    }

    if (req.query.executive_id && ['FIELD_MANAGER', ...MANAGEMENT].includes(req.user.role)) {
        const executiveId = Number(req.query.executive_id);
        where[Op.and] = [
            ...(where[Op.and] || []),
            { [Op.or]: [{ created_by: executiveId }, { field_owner_id: executiveId }] }
        ];
    }

    if (req.query.followup === 'overdue') {
        where.next_followup_at = { [Op.lt]: new Date() };
    } else if (req.query.followup === 'today') {
        const start = new Date(); start.setHours(0, 0, 0, 0);
        const end = new Date(start.getTime() + 86400000);
        where.next_followup_at = { [Op.gte]: start, [Op.lt]: end };
    }

    if (req.query.updated_since) {
        const since = new Date(req.query.updated_since);
        if (Number.isNaN(since.getTime())) fail('Invalid updated_since');
        where.updatedAt = { [Op.gt]: since };
    }

    if (program_id) where.program_id = Number(program_id);

    if (search) {
        const value = text(search, 150, true);

        where[Op.or] = [
            { full_name: { [Op.like]: `%${value}%` } },
            { phone: { [Op.like]: `%${value}%` } },
            { email: { [Op.like]: `%${value}%` } },
            { city: { [Op.like]: `%${value}%` } }
        ];
    }

    const SORTABLE = {
        created_at: 'createdAt', updated_at: 'updatedAt', full_name: 'full_name',
        next_followup_at: 'next_followup_at', status: 'status', priority: 'priority'
    };
    let order = [['createdAt', 'DESC']];
    if (typeof req.query.sort === 'string' && req.query.sort) {
        const desc = req.query.sort.startsWith('-');
        const key = SORTABLE[req.query.sort.replace(/^-/, '')];
        if (key) order = [[key, desc ? 'DESC' : 'ASC'], ['id', 'DESC']];
    }

    const result = await Lead.findAndCountAll({
        where,
        include: includes,
        distinct: true,
        order,
        limit,
        offset: (page - 1) * limit
    });

    res.json({
        success: true,
        data: result.rows,
        pagination: {
            total: result.count,
            page,
            limit,
            totalPages: Math.ceil(result.count / limit)
        }
    });
});

// CREATE LEAD
exports.create = handle(async (req, res) => {

    const body = req.body || {};
    const institutionId = req.institutionId;

    const clientUuid = text(body.client_uuid, 64);

    // Offline/mobile replay: the same client_uuid returns the original lead.
    if (clientUuid) {
        const existing = await Lead.findOne({
            where: { institution_id: institutionId, client_uuid: clientUuid, created_by: req.user.id }
        });
        if (existing) {
            return res.status(200).json({
                success: true,
                message: 'Lead already recorded',
                replayed: true,
                email_status: 'NOT_REQUESTED',
                data: existing
            });
        }
    }

    const result = await sequelize.transaction(async transaction => {

        const fullName = text(body.full_name, 150, true);
        const phone = text(body.phone, 30, true);

        if (!/^\+?[0-9\s()-]{7,20}$/.test(phone)) fail('Invalid mobile number');

        const email = text(body.email, 190);
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('Invalid email address');

        if (body.allow_duplicate !== true) {
            const duplicates = await findDuplicates(institutionId, {
                phone, alternate_phone: body.alternate_phone, email
            }, null, transaction);

            if (duplicates.length) {
                const error = new Error('Possible duplicate enquiry found');
                error.status = 409;
                error.duplicates = duplicates.map(d => ({ id: d.id, full_name: d.full_name, status: d.status }));
                throw error;
            }
        }

        let fieldOwner = null;
        if (req.user.role === 'FIELD_EXECUTIVE') fieldOwner = req.user.id;
        if (req.user.role === 'FIELD_MANAGER' && body.field_owner_id != null) {
            await assertTeamMember(req.user, body.field_owner_id);
            fieldOwner = Number(body.field_owner_id);
        }

        let customFields = null;
        if (body.custom_fields != null) {
            if (typeof body.custom_fields !== 'object' || Array.isArray(body.custom_fields) ||
                JSON.stringify(body.custom_fields).length > 4000) {
                fail('Invalid custom fields');
            }
            customFields = body.custom_fields;
        }

        const session = await validRef(
            AcademicSession,
            body.academic_session_id,
            institutionId,
            'academic session',
            transaction
        );

        if (!session) fail('Academic session required');

        const branch = await validRef(
            Branch,
            isManager(req)
                ? (body.branch_id ?? req.user.branch_id)
                : req.user.branch_id,
            institutionId,
            'branch',
            transaction
        );

        const program = await validRef(
            Program,
            body.program_id,
            institutionId,
            'program',
            transaction
        );

        if (
            program?.branch_id &&
            branch?.id !== program.branch_id
        ) {
            fail('Program does not belong to selected branch');
        }

        const source = await validRef(
            LeadSource,
            body.source_id,
            institutionId,
            'lead source',
            transaction
        );

        let assignedTo = null;

        if (req.user.role === 'COUNSELLOR') {
            assignedTo = req.user.id;
        }

        if (isManager(req) && body.assigned_to != null) {
            const counsellor = await validCounsellor(
                body.assigned_to, institutionId, transaction
            );

            assignedTo = counsellor.id;
        }

        const priority = body.priority || 'WARM';

        if (!PRIORITIES.includes(priority)) {
            fail('Invalid priority');
        }

        const lead = await Lead.create({
            institution_id: institutionId,
            branch_id: branch?.id || null,
            academic_session_id: session.id,
            program_id: program?.id || null,
            source_id: source?.id || null,
            assigned_to: assignedTo,
            created_by: req.user.id,
            full_name: fullName,
            phone,
            alternate_phone: text(body.alternate_phone, 30),
            email: text(body.email, 190),
            parent_name: text(body.parent_name, 150),
            city: text(body.city, 100),
            state: text(body.state, 100),
            previous_school: text(body.previous_school, 200),
            qualification: text(body.qualification, 100),
            remarks: text(body.remarks, 5000),
            mother_name: text(body.mother_name, 150),
            district: text(body.district, 100),
            address: text(body.address, 1000),
            custom_fields: customFields,
            field_owner_id: fieldOwner,
            client_uuid: clientUuid,
            next_followup_at: parseDate(body.next_followup_at),
            priority,
            status: 'NEW'
        }, { transaction });

        await LeadStatusHistory.create({
            institution_id: institutionId,
            lead_id: lead.id,
            changed_by: req.user.id,
            previous_status: null,
            new_status: 'NEW',
            remarks: 'Enquiry registered'
        }, { transaction });

        return lead;
    });

    audit(req, 'lead.create', 'lead', result.id, {
        duplicate_override: body.allow_duplicate === true
    });

    let emailStatus = 'NOT_REQUESTED';

    if (result.email) {
        try {
            const communication = await require(
                '../services/emailService'
            ).sendConfirmation(result, req.user.id);

            emailStatus = communication?.status || 'SKIPPED';

        } catch (error) {
            emailStatus = 'FAILED';
            console.error('Confirmation email could not be processed');
        }
    }

    res.status(201).json({
        success: true,
        message: 'Lead created successfully',
        email_status: emailStatus,
        data: result
    });
});

// GET SINGLE LEAD
exports.getOne = handle(async (req, res) => {

    const lead = await Lead.findOne({
        where: {
            ...scope(req),
            id: req.params.id
        },
        include: includes
    });

    if (!lead) fail('Lead not found', 404);

    const followups = await LeadFollowup.findAll({
        where: {
            institution_id: req.institutionId,
            lead_id: lead.id
        },
        include: [{
            model: User,
            as: 'user',
            attributes: ['id', 'name']
        }],
        order: [['contacted_at', 'DESC']]
    });

    const history = await LeadStatusHistory.findAll({
        where: {
            institution_id: req.institutionId,
            lead_id: lead.id
        },
        include: [{
            model: User,
            as: 'changedBy',
            attributes: ['id', 'name']
        }],
        order: [['createdAt', 'DESC']]
    });

    res.json({
        success: true,
        data: lead,
        followups,
        history
    });
});

// UPDATE PERSONAL DETAILS (does not change assignment or admission state)
exports.updateDetails = handle(async (req, res) => {
    const fields = {
        full_name: 150, phone: 30, alternate_phone: 30,
        email: 190, parent_name: 150, city: 100, state: 100,
        previous_school: 200, qualification: 100,
        mother_name: 150, district: 100, address: 1000, remarks: 5000
    };
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        !Object.keys(body).length || Object.keys(body).some(key =>
            !Object.prototype.hasOwnProperty.call(fields, key))) {
        fail('Invalid enquiry details');
    }
    function normalizePhone(value) {
        if (!value) return null;
        const compact = value.replace(/[\s()-]/g, '');
        if (!/^\+?[0-9]{7,15}$/.test(compact)) fail('Invalid mobile number');
        return /^\+91[6-9][0-9]{9}$/.test(compact) ? compact.slice(3)
            : /^0[6-9][0-9]{9}$/.test(compact) ? compact.slice(1) : compact;
    }
    const result = await sequelize.transaction(async transaction => {
        const lead = await findLead(req, transaction);
        const changes = {};
        for (const key of Object.keys(body)) {
            let value = text(body[key], fields[key], ['full_name', 'phone'].includes(key));
            if (['phone', 'alternate_phone'].includes(key)) value = normalizePhone(value);
            if (key === 'email' && value && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
                fail('Invalid email address');
            }
            if (value !== lead.get(key)) changes[key] = value;
        }
        if (!Object.keys(changes).length) return lead;
        if (changes.phone) {
            const phone = changes.phone;
            const variants = /^[6-9][0-9]{9}$/.test(phone)
                ? [phone, `+91${phone}`, `0${phone}`, `91${phone}`] : [phone];
            const duplicate = await Lead.findOne({
                where: { institution_id: req.institutionId,
                    id: { [Op.ne]: lead.id }, phone: { [Op.in]: variants } },
                attributes: ['id'], transaction
            });
            if (duplicate) fail('Mobile number already exists in another enquiry', 409);
        }
        await lead.update(changes, { transaction });
        await LeadStatusHistory.create({
            institution_id: req.institutionId,
            lead_id: lead.id,
            changed_by: req.user.id,
            previous_status: lead.status,
            new_status: lead.status,
            remarks: `Enquiry details updated: ${Object.keys(changes).join(', ')}`
        }, { transaction });
        return lead;
    });
    res.json({ success: true, message: 'Enquiry details updated', data: result });
});

// RE-ASSIGN FIELD OWNER (Field Manager / management)
exports.assignFieldOwner = handle(async (req, res) => {
    const executiveId = Number((req.body || {}).field_owner_id);
    if (!Number.isSafeInteger(executiveId) || executiveId < 1) fail('Field executive required');

    if (req.user.role === 'FIELD_MANAGER') {
        await assertTeamMember(req.user, executiveId);
    } else {
        const executive = await User.findOne({
            where: { id: executiveId, institution_id: req.institutionId, is_active: true },
            include: [{ model: Role, as: 'role', where: { code: 'FIELD_EXECUTIVE' } }]
        });
        if (!executive) fail('Invalid field executive');
    }

    const previous = await sequelize.transaction(async transaction => {
        const lead = await findLead(req, transaction);
        const before = lead.field_owner_id;
        await lead.update({ field_owner_id: executiveId }, { transaction });
        await LeadStatusHistory.create({
            institution_id: req.institutionId,
            lead_id: lead.id,
            changed_by: req.user.id,
            previous_status: lead.status,
            new_status: lead.status,
            remarks: 'Field executive re-assigned'
        }, { transaction });
        return before;
    });

    audit(req, 'lead.reassign_field_owner', 'lead', req.params.id, { from: previous, to: executiveId });

    require('../services/notificationService').notify(executiveId, {
        institution_id: req.institutionId,
        type: 'LEAD_ASSIGNED',
        title: 'New enquiry assigned to you',
        body: 'A field manager assigned an enquiry to you.',
        data: { lead_id: Number(req.params.id) }
    }).catch(() => {});

    res.json({ success: true, message: 'Field executive assigned successfully' });
});

// ASSIGN COUNSELLOR
exports.assign = handle(async (req, res) => {

    const { assigned_to } = req.body || {};

    if (!assigned_to) fail('Counsellor required');

    await sequelize.transaction(async transaction => {

        const lead = await findLead(req, transaction);

        const counsellor = await validCounsellor(
            assigned_to,
            req.institutionId,
            transaction
        );

        await lead.update({
            assigned_to: counsellor.id
        }, { transaction });
    });

    audit(req, 'lead.assign_counsellor', 'lead', req.params.id, { to: Number(assigned_to) });

    res.json({
        success: true,
        message: 'Counsellor assigned successfully'
    });
});

// UPDATE STATUS
exports.updateStatus = handle(async (req, res) => {

    const { status, remarks } = req.body || {};

    if (!STATUSES.includes(status)) {
        fail('Invalid status');
    }

    await sequelize.transaction(async transaction => {

        const lead = await findLead(req, transaction);
        const previous = lead.status;

        if (previous === status) return;

        if (
            (status === 'ADMITTED' || previous === 'ADMITTED') &&
            !isManager(req)
        ) {
            fail('Admission Head or Director approval required', 403);
        }

        await lead.update({
            status,
            ...(
                ['ADMITTED', 'LOST', 'NOT_INTERESTED'].includes(status)
                    ? { next_followup_at: null }
                    : {}
            )
        }, { transaction });

        await LeadStatusHistory.create({
            institution_id: req.institutionId,
            lead_id: lead.id,
            changed_by: req.user.id,
            previous_status: previous,
            new_status: status,
            remarks: text(remarks, 5000)
        }, { transaction });
    });

    audit(req, 'lead.status', 'lead', req.params.id, { status });

    res.json({
        success: true,
        message: 'Lead status updated'
    });
});

// UPDATE PRIORITY
exports.updatePriority = handle(async (req, res) => {

    const { priority } = req.body || {};

    if (!PRIORITIES.includes(priority)) {
        fail('Invalid priority');
    }

    await sequelize.transaction(async transaction => {
        const lead = await findLead(req, transaction);

        await lead.update({ priority }, { transaction });
    });

    res.json({
        success: true,
        message: 'Priority updated'
    });
});

// ADD FOLLOW-UP
exports.addFollowup = handle(async (req, res) => {

    const {
        type,
        remarks,
        outcome,
        next_followup_at
    } = req.body || {};

    if (!FOLLOWUP_TYPES.includes(type)) {
        fail('Invalid follow-up type');
    }

    const notes = text(remarks, 5000, true);
    const nextDate = parseDate(next_followup_at);

    const followup = await sequelize.transaction(async transaction => {

        const lead = await findLead(req, transaction);

        if (['ADMITTED', 'LOST', 'NOT_INTERESTED'].includes(lead.status)) {
            fail('Reopen the lead before adding a follow-up', 409);
        }

        const now = new Date();

        const record = await LeadFollowup.create({
            institution_id: req.institutionId,
            lead_id: lead.id,
            user_id: req.user.id,
            type,
            remarks: notes,
            outcome: text(outcome, 150),
            next_followup_at: nextDate,
            contacted_at: now
        }, { transaction });

        await lead.update({
            last_contacted_at: now,
            next_followup_at: nextDate
        }, { transaction });

        return record;
    });

    res.status(201).json({
        success: true,
        message: 'Follow-up recorded successfully',
        data: followup
    });
});

// PENDING AND UPCOMING FOLLOW-UPS
exports.pendingFollowups = handle(async (req, res) => {

    const where = {
        ...scope(req),
        next_followup_at: {
            [Op.ne]: null
        },
        status: {
            [Op.notIn]: ['ADMITTED', 'LOST', 'NOT_INTERESTED']
        }
    };

    if (req.query.overdue === 'true') {
        where.next_followup_at = {
            [Op.lt]: new Date()
        };
    }

    const leads = await Lead.findAll({
        where,
        include: includes,
        order: [['next_followup_at', 'ASC']],
        limit: 100
    });

    res.json({
        success: true,
        data: leads
    });
});
