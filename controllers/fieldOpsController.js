// Field operations for Field Executives and Field Managers: visit check-in /
// check-out, visit history, team monitoring, performance, daily reports,
// regional analytics and follow-up monitoring. All data is scoped server-side.

const { Op, fn, col, literal } = require('sequelize');
const {
    sequelize, Lead, LeadFollowup, User, Program, LeadSource
} = require('../models');
const FieldVisit = require('../models/FieldVisit');
const Plan = require('../models/FieldActivityPlan');
const OutreachInstitution = require('../models/OutreachInstitution');
const { FieldExpense, FieldTarget } = require('../models/platform');
const { handle, fail, parse, pagination, paged, z, v, todayIST } = require('../lib/http');
const { teamExecutives, teamExecutiveIds, executiveWhere, leadScope } = require('../lib/scope');
const { audit } = require('../services/auditService');
const ai = require('../services/ai');

const ORG_TYPES = ['SCHOOL', 'COLLEGE', 'COACHING_CENTRE', 'EDUCATION_FAIR', 'OTHER'];
const OUTCOMES = ['POSITIVE', 'FOLLOWUP_REQUIRED', 'NOT_INTERESTED', 'COMPLETED'];
const CLOSED = ['ADMITTED', 'LOST', 'NOT_INTERESTED'];

const pct = (a, b) => (b ? Number(((a / b) * 100).toFixed(1)) : 0);

const coords = {
    lat: z.coerce.number().min(-90).max(90).nullable().optional(),
    lng: z.coerce.number().min(-180).max(180).nullable().optional(),
    accuracy_m: z.coerce.number().int().min(0).max(100000).nullable().optional()
};

const visitIncludes = [
    { model: User, as: 'executive', attributes: ['id', 'name'] },
    { model: OutreachInstitution, as: 'outreachInstitution', attributes: ['id', 'name', 'city'] }
];

// ---------------------------------------------------------------- visits

exports.listVisits = handle(async (req, res) => {
    const q = parse(z.object({
        executive_id: v.id.optional(),
        from: v.dateOnly.optional(),
        to: v.dateOnly.optional(),
        outcome: z.enum(OUTCOMES).optional(),
        visit_status: z.enum(['CHECKED_IN', 'COMPLETED']).optional(),
        search: v.text(100).optional()
    }).passthrough(), req.query);

    const where = await executiveWhere(req, 'executive_id', q.executive_id);
    if (q.from || q.to) {
        where.visit_date = {
            ...(q.from ? { [Op.gte]: q.from } : {}),
            ...(q.to ? { [Op.lte]: q.to } : {})
        };
    }
    if (q.outcome) where.outcome = q.outcome;
    if (q.visit_status) where.visit_status = q.visit_status;
    if (q.search) {
        where[Op.or] = [
            { organization_name: { [Op.like]: `%${q.search}%` } },
            { city: { [Op.like]: `%${q.search}%` } }
        ];
    }

    const page = pagination(req.query);
    const { rows, count } = await FieldVisit.findAndCountAll({
        where,
        include: visitIncludes,
        order: [['visit_date', 'DESC'], ['id', 'DESC']],
        limit: page.limit,
        offset: page.offset,
        distinct: true
    });

    res.json(paged(rows, count, page));
});

exports.getVisit = handle(async (req, res) => {
    const where = await executiveWhere(req);
    const visit = await FieldVisit.findOne({
        where: { ...where, id: Number(req.params.id) || 0 },
        include: visitIncludes
    });
    if (!visit) fail('Visit not found', 404);

    const expenses = await FieldExpense.findAll({
        where: { institution_id: req.institutionId, field_visit_id: visit.id }
    });

    res.json({ success: true, data: visit, expenses });
});

exports.checkIn = handle(async (req, res) => {
    const body = parse(z.object({
        organization_name: v.text(200).min(1).optional(),
        organization_type: z.enum(ORG_TYPES).optional(),
        outreach_institution_id: v.id.nullable().optional(),
        plan_id: v.id.nullable().optional(),
        city: v.optText(100),
        contact_person: v.optText(150),
        contact_phone: v.optText(30),
        client_uuid: v.optText(64),
        ...coords
    }), req.body);

    if (body.client_uuid) {
        const existing = await FieldVisit.findOne({
            where: { institution_id: req.institutionId, client_uuid: body.client_uuid, executive_id: req.user.id }
        });
        if (existing) return res.json({ success: true, replayed: true, data: existing });
    }

    const open = await FieldVisit.findOne({
        where: { institution_id: req.institutionId, executive_id: req.user.id, visit_status: 'CHECKED_IN' }
    });
    if (open) fail(`Check out of "${open.organization_name}" first`, 409, 'VISIT_IN_PROGRESS');

    let organization = null;
    if (body.outreach_institution_id) {
        organization = await OutreachInstitution.findOne({
            where: { id: body.outreach_institution_id, institution_id: req.institutionId }
        });
        if (!organization) fail('Institution not found', 404);
    }

    let plan = null;
    if (body.plan_id) {
        plan = await Plan.findOne({
            where: { id: body.plan_id, institution_id: req.institutionId, executive_id: req.user.id }
        });
        if (!plan) fail('Planned activity not found', 404);
        if (['COMPLETED', 'CANCELLED'].includes(plan.status)) fail('Planned activity is already closed', 409);
    }

    const name = body.organization_name || organization?.name || plan?.organization_name;
    if (!name) fail('Organization name is required');

    const orgType = body.organization_type
        || (organization && ORG_TYPES.includes(organization.organization_type) ? organization.organization_type : null)
        || 'OTHER';

    const visit = await sequelize.transaction(async transaction => {
        const created = await FieldVisit.create({
            institution_id: req.institutionId,
            branch_id: req.user.branch_id,
            executive_id: req.user.id,
            organization_name: name,
            organization_type: orgType,
            city: body.city ?? organization?.city ?? plan?.city ?? null,
            contact_person: body.contact_person ?? organization?.contact_person ?? plan?.contact_person ?? null,
            contact_phone: body.contact_phone ?? organization?.phone ?? plan?.contact_phone ?? null,
            visit_date: todayIST(),
            students_interacted: 0,
            outcome: null,
            visit_status: 'CHECKED_IN',
            plan_id: plan?.id || null,
            outreach_institution_id: organization?.id || null,
            check_in_at: new Date(),
            check_in_lat: body.lat ?? null,
            check_in_lng: body.lng ?? null,
            check_in_accuracy_m: body.accuracy_m ?? null,
            client_uuid: body.client_uuid || null
        }, { transaction });

        if (plan && plan.status !== 'IN_PROGRESS') {
            await plan.update({ status: 'IN_PROGRESS', started_at: new Date() }, { transaction });
        }
        return created;
    });

    audit(req, 'visit.check_in', 'field_visit', visit.id, { location: body.lat != null });
    res.status(201).json({ success: true, message: 'Checked in', data: visit });
});

exports.checkOut = handle(async (req, res) => {
    const body = parse(z.object({
        outcome: z.enum(OUTCOMES),
        students_interacted: z.coerce.number().int().min(0).max(100000).default(0),
        remarks: v.optText(5000),
        next_visit_date: v.dateOnly.nullable().optional(),
        contact_person: v.optText(150),
        contact_phone: v.optText(30),
        enquiries_collected: z.coerce.number().int().min(0).max(10000).optional(),
        ...coords
    }), req.body);

    if (body.outcome === 'FOLLOWUP_REQUIRED' && !body.next_visit_date) {
        fail('Next visit date is required');
    }

    const visit = await FieldVisit.findOne({
        where: { id: Number(req.params.id) || 0, institution_id: req.institutionId, executive_id: req.user.id }
    });
    if (!visit) fail('Visit not found', 404);
    if (visit.visit_status === 'COMPLETED') {
        return res.json({ success: true, replayed: true, data: visit });
    }
    if (body.next_visit_date && body.next_visit_date < visit.visit_date) fail('Invalid next visit date');

    const now = new Date();
    const duration = visit.check_in_at
        ? Math.max(0, Math.round((now - new Date(visit.check_in_at)) / 60000))
        : null;

    await sequelize.transaction(async transaction => {
        await visit.update({
            visit_status: 'COMPLETED',
            outcome: body.outcome,
            students_interacted: body.students_interacted,
            remarks: body.remarks ?? visit.remarks,
            next_visit_date: body.next_visit_date || null,
            contact_person: body.contact_person ?? visit.contact_person,
            contact_phone: body.contact_phone ?? visit.contact_phone,
            check_out_at: now,
            check_out_lat: body.lat ?? null,
            check_out_lng: body.lng ?? null,
            duration_minutes: duration
        }, { transaction });

        if (visit.plan_id) {
            const plan = await Plan.findByPk(visit.plan_id, { transaction });
            if (plan && !['COMPLETED', 'CANCELLED'].includes(plan.status)) {
                await plan.update({
                    status: 'COMPLETED',
                    completed_at: now,
                    actual_enquiries: body.enquiries_collected ?? plan.actual_enquiries,
                    completion_remarks: body.remarks ?? plan.completion_remarks
                }, { transaction });
            }
        }
    });

    audit(req, 'visit.check_out', 'field_visit', visit.id, { duration_minutes: duration });
    res.json({ success: true, message: 'Visit completed', data: visit });
});

// Executive edits own completed visit report (e.g. voice report appended).
exports.updateVisit = handle(async (req, res) => {
    const body = parse(z.object({
        remarks: v.optText(5000),
        students_interacted: z.coerce.number().int().min(0).max(100000).optional(),
        outcome: z.enum(OUTCOMES).optional(),
        next_visit_date: v.dateOnly.nullable().optional(),
        contact_person: v.optText(150),
        contact_phone: v.optText(30)
    }), req.body);

    const visit = await FieldVisit.findOne({
        where: { id: Number(req.params.id) || 0, institution_id: req.institutionId, executive_id: req.user.id }
    });
    if (!visit) fail('Visit not found', 404);
    if ((body.outcome || visit.outcome) === 'FOLLOWUP_REQUIRED' &&
        !(body.next_visit_date ?? visit.next_visit_date)) {
        fail('Next visit date is required');
    }

    await visit.update(body);
    res.json({ success: true, message: 'Visit updated', data: visit });
});

exports.visitSummary = handle(async (req, res) => {
    const where = await executiveWhere(req);
    const visit = await FieldVisit.findOne({ where: { ...where, id: Number(req.params.id) || 0 } });
    if (!visit) fail('Visit not found', 404);
    if (!visit.remarks) fail('Add visit remarks before generating a summary');

    const summary = await ai.summarize(req, 'VISIT_SUMMARY', {
        kind: 'field visit report',
        facts: {
            organization: visit.organization_name,
            type: visit.organization_type,
            date: visit.visit_date,
            outcome: visit.outcome,
            students_interacted: visit.students_interacted,
            duration_minutes: visit.duration_minutes,
            next_visit_date: visit.next_visit_date
        },
        notes: visit.remarks
    });

    if (visit.executive_id === req.user.id) await visit.update({ ai_summary: summary.text });
    res.json({ success: true, data: { summary: summary.text, provider: summary.provider, advisory: true } });
});

// ---------------------------------------------------------------- team

async function executiveStats(institutionId, ids, from, to) {
    if (!ids.length) return {};
    const range = { [Op.gte]: `${from} 00:00:00`, [Op.lte]: `${to} 23:59:59` };

    const [leads, admissions, visits, followups, expenses] = await Promise.all([
        Lead.findAll({
            where: { institution_id: institutionId, created_by: { [Op.in]: ids }, created_at: range },
            attributes: ['created_by', [fn('COUNT', col('id')), 'n']],
            group: ['created_by'], raw: true
        }),
        Lead.findAll({
            where: {
                institution_id: institutionId,
                status: 'ADMITTED',
                [Op.or]: [{ created_by: { [Op.in]: ids } }, { field_owner_id: { [Op.in]: ids } }]
            },
            attributes: [[literal('COALESCE(field_owner_id, created_by)'), 'uid'], [fn('COUNT', col('id')), 'n']],
            group: [literal('COALESCE(field_owner_id, created_by)')], raw: true
        }),
        FieldVisit.findAll({
            where: { institution_id: institutionId, executive_id: { [Op.in]: ids }, visit_date: { [Op.between]: [from, to] } },
            attributes: ['executive_id', [fn('COUNT', col('id')), 'n'],
                [fn('SUM', col('students_interacted')), 'students'],
                [fn('SUM', col('duration_minutes')), 'minutes']],
            group: ['executive_id'], raw: true
        }),
        LeadFollowup.findAll({
            where: { institution_id: institutionId, user_id: { [Op.in]: ids }, contacted_at: range },
            attributes: ['user_id', [fn('COUNT', col('id')), 'n']],
            group: ['user_id'], raw: true
        }),
        FieldExpense.findAll({
            where: { institution_id: institutionId, executive_id: { [Op.in]: ids }, expense_date: { [Op.between]: [from, to] }, status: { [Op.ne]: 'REJECTED' } },
            attributes: ['executive_id', [fn('SUM', col('amount')), 'total']],
            group: ['executive_id'], raw: true
        })
    ]);

    const out = {};
    for (const id of ids) {
        out[id] = { enquiries: 0, admissions: 0, visits: 0, students_interacted: 0, field_minutes: 0, followups: 0, expenses: 0 };
    }
    leads.forEach(r => { out[r.created_by].enquiries = Number(r.n); });
    admissions.forEach(r => { if (out[r.uid]) out[r.uid].admissions = Number(r.n); });
    visits.forEach(r => {
        Object.assign(out[r.executive_id], {
            visits: Number(r.n),
            students_interacted: Number(r.students || 0),
            field_minutes: Number(r.minutes || 0)
        });
    });
    followups.forEach(r => { out[r.user_id].followups = Number(r.n); });
    expenses.forEach(r => { out[r.executive_id].expenses = Number(r.total || 0); });
    return out;
}

function period(query) {
    const today = todayIST();
    const from = v.dateOnly.safeParse(query.from).success ? query.from : `${today.slice(0, 8)}01`;
    const to = v.dateOnly.safeParse(query.to).success ? query.to : today;
    if (from > to) fail('Invalid period');
    return { from, to };
}

exports.team = handle(async (req, res) => {
    const { from, to } = period(req.query);
    const executives = await teamExecutives(req.user, { activeOnly: req.query.include_inactive !== 'true' });
    const ids = executives.map(e => e.id);
    const today = todayIST();

    const [stats, todayStats, active] = await Promise.all([
        executiveStats(req.institutionId, ids, from, to),
        executiveStats(req.institutionId, ids, today, today),
        ids.length ? FieldVisit.findAll({
            where: { institution_id: req.institutionId, executive_id: { [Op.in]: ids }, visit_status: 'CHECKED_IN' },
            attributes: ['id', 'executive_id', 'organization_name', 'check_in_at']
        }) : []
    ]);

    res.json({
        success: true,
        period: { from, to },
        data: executives.map(e => {
            const s = stats[e.id];
            return {
                id: e.id,
                name: e.name,
                email: e.email,
                phone: e.phone,
                is_active: e.is_active,
                last_login: e.last_login,
                ...s,
                conversion_rate: pct(s.admissions, s.enquiries),
                today: todayStats[e.id],
                active_visit: active.find(a => a.executive_id === e.id) || null
            };
        })
    });
});

exports.performance = handle(async (req, res) => {
    const { from, to } = period(req.query);
    let executiveId = req.user.id;

    if (req.user.role !== 'FIELD_EXECUTIVE' && req.query.executive_id) {
        executiveId = Number(req.query.executive_id);
        const ids = req.user.role === 'FIELD_MANAGER'
            ? await teamExecutiveIds(req.user)
            : (await teamExecutives({ ...req.user, role: 'DIRECTOR', branch_id: null }, { activeOnly: false })).map(u => u.id);
        if (!ids.includes(executiveId)) fail('Executive not found', 404);
    }

    const scopeIds = req.user.role === 'FIELD_MANAGER' && !req.query.executive_id
        ? await teamExecutiveIds(req.user)
        : [executiveId];

    const stats = await executiveStats(req.institutionId, scopeIds, from, to);
    const totals = Object.values(stats).reduce((acc, s) => {
        for (const [k, val] of Object.entries(s)) acc[k] = (acc[k] || 0) + val;
        return acc;
    }, {});

    const ownerSql = `(created_by IN (${scopeIds.map(Number).join(',') || '-1'}) OR field_owner_id IN (${scopeIds.map(Number).join(',') || '-1'}))`;
    const [trend] = await sequelize.query(
        `SELECT DATE(CONVERT_TZ(created_at, '+00:00', '+05:30')) AS day, COUNT(*) AS enquiries,
                SUM(status = 'ADMITTED') AS admissions
         FROM leads WHERE institution_id = ? AND ${ownerSql}
           AND created_at BETWEEN ? AND ?
         GROUP BY day ORDER BY day`,
        { replacements: [req.institutionId, `${from} 00:00:00`, `${to} 23:59:59`] }
    );
    const [statusMix] = await sequelize.query(
        `SELECT status, COUNT(*) AS n FROM leads WHERE institution_id = ? AND ${ownerSql} GROUP BY status`,
        { replacements: [req.institutionId] }
    );
    const [pending] = await sequelize.query(
        `SELECT SUM(next_followup_at < NOW()) AS overdue,
                SUM(next_followup_at >= NOW() AND next_followup_at < NOW() + INTERVAL 1 DAY) AS due_24h
         FROM leads WHERE institution_id = ? AND ${ownerSql}
           AND status NOT IN ('ADMITTED','LOST','NOT_INTERESTED') AND next_followup_at IS NOT NULL`,
        { replacements: [req.institutionId] }
    );

    const targets = await targetProgress(req.institutionId, scopeIds, req.user.role === 'FIELD_EXECUTIVE' || req.query.executive_id ? executiveId : null);

    res.json({
        success: true,
        period: { from, to },
        data: {
            totals: { ...totals, conversion_rate: pct(totals.admissions || 0, totals.enquiries || 0) },
            trend: trend.map(r => ({ day: r.day, enquiries: Number(r.enquiries), admissions: Number(r.admissions) })),
            status_mix: statusMix.map(r => ({ status: r.status, count: Number(r.n) })),
            followups: { overdue: Number(pending[0]?.overdue || 0), due_24h: Number(pending[0]?.due_24h || 0) },
            targets
        }
    });
});

// Progress for targets that overlap today.
async function targetProgress(institutionId, ids, executiveId) {
    const today = todayIST();
    const where = {
        institution_id: institutionId,
        period_start: { [Op.lte]: today },
        period_end: { [Op.gte]: today },
        [Op.or]: [
            { executive_id: executiveId ? executiveId : { [Op.in]: ids.length ? ids : [-1] } },
            { executive_id: null }
        ]
    };

    const targets = await FieldTarget.findAll({ where, include: [{ model: User, as: 'executive', attributes: ['id', 'name'] }] });

    const results = [];
    for (const t of targets) {
        const who = t.executive_id ? [t.executive_id] : ids;
        const stats = await executiveStats(institutionId, who, t.period_start, t.period_end);
        const key = { ENQUIRIES: 'enquiries', VISITS: 'visits', ADMISSIONS: 'admissions' }[t.metric];
        const achieved = Object.values(stats).reduce((sum, s) => sum + s[key], 0);
        results.push({
            id: t.id,
            metric: t.metric,
            scope: t.executive_id ? 'INDIVIDUAL' : 'TEAM',
            executive: t.executive,
            period_start: t.period_start,
            period_end: t.period_end,
            target_value: t.target_value,
            achieved,
            progress: pct(achieved, t.target_value)
        });
    }
    return results;
}
exports.targetProgress = targetProgress;

// ---------------------------------------------------------------- reports

async function dailyReportData(req, date, executiveId) {
    const ids = executiveId ? [executiveId] : await teamExecutiveIds(req.user);
    const idList = ids.length ? ids : [-1];
    const range = { [Op.between]: [new Date(`${date}T00:00:00+05:30`), new Date(`${date}T23:59:59+05:30`)] };

    const [plans, visits, enquiries, followups, expenses] = await Promise.all([
        Plan.findAll({
            where: { institution_id: req.institutionId, executive_id: { [Op.in]: idList }, activity_date: date },
            include: [{ model: User, as: 'executive', attributes: ['id', 'name'] }],
            order: [['start_time', 'ASC']]
        }),
        FieldVisit.findAll({
            where: { institution_id: req.institutionId, executive_id: { [Op.in]: idList }, visit_date: date },
            include: [{ model: User, as: 'executive', attributes: ['id', 'name'] }],
            order: [['check_in_at', 'ASC'], ['id', 'ASC']]
        }),
        Lead.findAll({
            where: { institution_id: req.institutionId, created_by: { [Op.in]: idList }, created_at: range },
            attributes: ['id', 'full_name', 'city', 'status', 'priority', 'created_by', 'created_at'],
            include: [{ model: Program, as: 'program', attributes: ['name'] }],
            order: [['created_at', 'ASC']]
        }),
        LeadFollowup.findAll({
            where: { institution_id: req.institutionId, user_id: { [Op.in]: idList }, contacted_at: range },
            attributes: ['id', 'lead_id', 'type', 'outcome', 'remarks', 'contacted_at', 'user_id']
        }),
        FieldExpense.findAll({
            where: { institution_id: req.institutionId, executive_id: { [Op.in]: idList }, expense_date: date }
        })
    ]);

    return {
        date,
        summary: {
            planned_activities: plans.length,
            completed_activities: plans.filter(p => p.status === 'COMPLETED').length,
            visits: visits.length,
            students_interacted: visits.reduce((s, x) => s + Number(x.students_interacted || 0), 0),
            field_minutes: visits.reduce((s, x) => s + Number(x.duration_minutes || 0), 0),
            enquiries: enquiries.length,
            followups: followups.length,
            expenses: expenses.filter(e => e.status !== 'REJECTED').reduce((s, e) => s + Number(e.amount), 0)
        },
        plans,
        visits,
        enquiries,
        followups,
        expenses
    };
}

exports.dailyReport = handle(async (req, res) => {
    const date = v.dateOnly.safeParse(req.query.date).success ? req.query.date : todayIST();
    let executiveId = req.user.role === 'FIELD_EXECUTIVE' ? req.user.id : null;
    if (executiveId == null && req.query.executive_id) {
        executiveId = Number(req.query.executive_id);
        if (req.user.role === 'FIELD_MANAGER' && !(await teamExecutiveIds(req.user)).includes(executiveId)) {
            fail('Executive not found', 404);
        }
    }
    res.json({ success: true, data: await dailyReportData(req, date, executiveId) });
});

exports.dailyReportSummary = handle(async (req, res) => {
    const date = v.dateOnly.safeParse(req.body?.date).success ? req.body.date : todayIST();
    const executiveId = req.user.role === 'FIELD_EXECUTIVE' ? req.user.id
        : (req.body?.executive_id ? Number(req.body.executive_id) : null);
    if (req.user.role === 'FIELD_MANAGER' && executiveId &&
        !(await teamExecutiveIds(req.user)).includes(executiveId)) fail('Executive not found', 404);

    const report = await dailyReportData(req, date, executiveId);
    const notes = typeof req.body?.notes === 'string' ? req.body.notes.slice(0, 4000) : '';

    // Aggregates and organisation names only: no student personal data.
    const summary = await ai.summarize(req, executiveId ? 'DAILY_SUMMARY' : 'TEAM_SUMMARY', {
        kind: executiveId ? 'field executive daily activity report' : 'field team daily activity report',
        facts: {
            date,
            ...report.summary,
            visits: report.visits.map(x => ({
                organization: x.organization_name, outcome: x.outcome,
                minutes: x.duration_minutes, students: x.students_interacted,
                executive: x.executive?.name
            })),
            enquiry_status_mix: report.enquiries.reduce((acc, l) => ({ ...acc, [l.status]: (acc[l.status] || 0) + 1 }), {})
        },
        notes
    });

    res.json({ success: true, data: { summary: summary.text, provider: summary.provider, advisory: true, report: report.summary } });
});

// ---------------------------------------------------------------- analytics

exports.regionalAnalytics = handle(async (req, res) => {
    const { from, to } = period(req.query);
    const ids = await teamExecutiveIds(req.user);
    const scope = leadScope(req);
    const base = { ...scope, created_at: { [Op.between]: [`${from} 00:00:00`, `${to} 23:59:59`] } };
    const admitted = [fn('SUM', literal("status = 'ADMITTED'")), 'admissions'];

    const [byCity, byDistrict, bySource, byProgram] = await Promise.all([
        Lead.findAll({ where: base, attributes: [[fn('COALESCE', col('city'), 'Unknown'), 'region'], [fn('COUNT', col('leads.id')), 'enquiries'], admitted], group: [fn('COALESCE', col('city'), 'Unknown')], raw: true }),
        Lead.findAll({ where: base, attributes: [[fn('COALESCE', col('district'), 'Unknown'), 'region'], [fn('COUNT', col('leads.id')), 'enquiries'], admitted], group: [fn('COALESCE', col('district'), 'Unknown')], raw: true }),
        Lead.findAll({ where: base, include: [{ model: LeadSource, as: 'source', attributes: [] }], attributes: [[fn('COALESCE', col('source.name'), 'Unspecified'), 'name'], [fn('COUNT', col('leads.id')), 'enquiries'], admitted], group: [fn('COALESCE', col('source.name'), 'Unspecified')], raw: true }),
        Lead.findAll({ where: base, include: [{ model: Program, as: 'program', attributes: [] }], attributes: [[fn('COALESCE', col('program.name'), 'Unspecified'), 'name'], [fn('COUNT', col('leads.id')), 'enquiries'], admitted], group: [fn('COALESCE', col('program.name'), 'Unspecified')], raw: true })
    ]);

    const visits = await FieldVisit.findAll({
        where: { institution_id: req.institutionId, executive_id: { [Op.in]: ids.length ? ids : [-1] }, visit_date: { [Op.between]: [from, to] } },
        attributes: [[fn('COALESCE', col('city'), 'Unknown'), 'region'], [fn('COUNT', col('id')), 'visits']],
        group: [fn('COALESCE', col('city'), 'Unknown')], raw: true
    });

    const shape = rows => rows.map(r => ({
        ...r,
        enquiries: Number(r.enquiries),
        admissions: Number(r.admissions || 0),
        conversion_rate: pct(Number(r.admissions || 0), Number(r.enquiries))
    })).sort((a, b) => b.enquiries - a.enquiries);

    const visitMap = Object.fromEntries(visits.map(r => [r.region, Number(r.visits)]));

    res.json({
        success: true,
        period: { from, to },
        data: {
            by_city: shape(byCity).map(r => ({ ...r, visits: visitMap[r.region] || 0 })),
            by_district: shape(byDistrict),
            by_source: shape(bySource),
            by_program: shape(byProgram)
        }
    });
});

exports.followupMonitor = handle(async (req, res) => {
    const scope = leadScope(req);
    const now = new Date();
    const tomorrow = new Date(now.getTime() + 86400000);
    const open = { ...scope, status: { [Op.notIn]: CLOSED }, next_followup_at: { [Op.ne]: null } };

    const [overdue, upcoming, stale] = await Promise.all([
        Lead.findAll({
            where: { ...open, next_followup_at: { [Op.lt]: now } },
            attributes: ['id', 'full_name', 'phone', 'status', 'priority', 'next_followup_at', 'created_by', 'field_owner_id'],
            include: [{ model: User, as: 'creator', attributes: ['id', 'name'] }, { model: User, as: 'fieldOwner', attributes: ['id', 'name'] }],
            order: [['next_followup_at', 'ASC']], limit: 200
        }),
        Lead.findAll({
            where: { ...open, next_followup_at: { [Op.between]: [now, tomorrow] } },
            attributes: ['id', 'full_name', 'phone', 'status', 'priority', 'next_followup_at', 'created_by', 'field_owner_id'],
            include: [{ model: User, as: 'creator', attributes: ['id', 'name'] }, { model: User, as: 'fieldOwner', attributes: ['id', 'name'] }],
            order: [['next_followup_at', 'ASC']], limit: 200
        }),
        Lead.count({
            where: {
                ...scope,
                status: { [Op.notIn]: CLOSED },
                updated_at: { [Op.lt]: new Date(now.getTime() - 14 * 86400000) }
            }
        })
    ]);

    const byExecutive = {};
    for (const lead of overdue) {
        const owner = lead.fieldOwner || lead.creator;
        const key = owner?.id || 0;
        byExecutive[key] = byExecutive[key] || { executive: owner, overdue: 0 };
        byExecutive[key].overdue += 1;
    }

    res.json({
        success: true,
        data: {
            overdue,
            upcoming,
            stale_count: stale,
            by_executive: Object.values(byExecutive).sort((a, b) => b.overdue - a.overdue)
        }
    });
});
