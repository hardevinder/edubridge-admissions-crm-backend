// Field expenses (submit -> manager approve/reject) and field targets.

const { Op, fn, col } = require('sequelize');
const { sequelize, User } = require('../models');
const FieldVisit = require('../models/FieldVisit');
const { FieldExpense, FieldTarget, Document, EXPENSE_CATEGORIES, TARGET_METRICS } = require('../models/platform');
const { handle, fail, parse, pagination, paged, z, v, todayIST } = require('../lib/http');
const { executiveWhere, teamExecutiveIds, MANAGEMENT } = require('../lib/scope');
const { targetProgress } = require('./fieldOpsController');
const storage = require('../services/storageService');
const { audit } = require('../services/auditService');
const { notify } = require('../services/notificationService');

const APPROVERS = ['FIELD_MANAGER', ...MANAGEMENT];
const money = z.coerce.number().positive().max(1000000).transform(n => Math.round(n * 100) / 100);

// ------------------------------------------------------------------ expenses

const expenseSchema = z.object({
    expense_date: v.dateOnly,
    category: z.enum(EXPENSE_CATEGORIES),
    amount: money,
    distance_km: z.coerce.number().min(0).max(5000).nullable().optional(),
    description: v.optText(1000),
    field_visit_id: v.id.nullable().optional(),
    receipt_document_id: v.id.nullable().optional(),
    status: z.enum(['DRAFT', 'SUBMITTED']).default('SUBMITTED'),
    client_uuid: v.optText(64)
});

async function checkRefs(req, body) {
    if (body.expense_date > todayIST()) fail('Expense date cannot be in the future');
    if (body.field_visit_id && !(await FieldVisit.count({ where: { id: body.field_visit_id, institution_id: req.institutionId, executive_id: req.user.id } }))) {
        fail('Visit not found');
    }
    if (body.receipt_document_id && !(await Document.count({ where: { id: body.receipt_document_id, institution_id: req.institutionId, uploaded_by: req.user.id } }))) {
        fail('Receipt not found');
    }
}

exports.listExpenses = handle(async (req, res) => {
    const q = parse(z.object({
        status: z.enum(['DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED']).optional(),
        executive_id: v.id.optional(),
        from: v.dateOnly.optional(),
        to: v.dateOnly.optional(),
        mine: z.enum(['true', 'false']).optional()
    }).passthrough(), req.query);

    let where;
    if (q.mine === 'true' || req.user.role === 'FIELD_EXECUTIVE') {
        where = { institution_id: req.institutionId, executive_id: req.user.id };
    } else {
        where = await executiveWhere(req, 'executive_id', q.executive_id);
        // Managers also see their own claims alongside the team's.
        if (req.user.role === 'FIELD_MANAGER' && !q.executive_id) {
            where.executive_id = { [Op.in]: [req.user.id, ...(await teamExecutiveIds(req.user))] };
        }
        // Others' drafts are private.
        where[Op.or] = [{ status: { [Op.ne]: 'DRAFT' } }, { executive_id: req.user.id }];
    }
    if (q.status) where.status = q.status;
    if (q.from || q.to) {
        where.expense_date = { ...(q.from ? { [Op.gte]: q.from } : {}), ...(q.to ? { [Op.lte]: q.to } : {}) };
    }

    const page = pagination(req.query);
    const [{ rows, count }, totals] = await Promise.all([
        FieldExpense.findAndCountAll({
            where,
            include: [
                { model: User, as: 'executive', attributes: ['id', 'name'] },
                { model: User, as: 'reviewer', attributes: ['id', 'name'] },
                { model: FieldVisit, as: 'visit', attributes: ['id', 'organization_name', 'visit_date'] }
            ],
            order: [['expense_date', 'DESC'], ['id', 'DESC']],
            limit: page.limit,
            offset: page.offset
        }),
        FieldExpense.findAll({ where, attributes: ['status', [fn('SUM', col('amount')), 'total'], [fn('COUNT', col('field_expenses.id')), 'n']], group: ['status'], raw: true })
    ]);

    res.json({
        ...paged(rows, count, page),
        totals: Object.fromEntries(totals.map(t => [t.status, { amount: Number(t.total), count: Number(t.n) }]))
    });
});

exports.createExpense = handle(async (req, res) => {
    const body = parse(expenseSchema, req.body);
    if (body.client_uuid) {
        const existing = await FieldExpense.findOne({ where: { institution_id: req.institutionId, client_uuid: body.client_uuid, executive_id: req.user.id } });
        if (existing) return res.json({ success: true, replayed: true, data: existing });
    }
    await checkRefs(req, body);
    const row = await FieldExpense.create({
        ...body,
        institution_id: req.institutionId,
        branch_id: req.user.branch_id,
        executive_id: req.user.id
    });
    audit(req, 'expense.create', 'field_expense', row.id, { amount: row.amount, status: row.status });
    res.status(201).json({ success: true, message: 'Expense saved', data: row });
});

exports.updateExpense = handle(async (req, res) => {
    const row = await FieldExpense.findOne({ where: { id: Number(req.params.id) || 0, institution_id: req.institutionId, executive_id: req.user.id } });
    if (!row) fail('Expense not found', 404);
    if (row.status === 'APPROVED') fail('Approved expenses cannot be changed', 409);
    const body = parse(expenseSchema.partial(), req.body);
    await checkRefs(req, { ...row.toJSON(), ...body });
    // Editing a rejected claim re-submits it.
    const status = body.status || (row.status === 'REJECTED' ? 'SUBMITTED' : row.status);
    await row.update({ ...body, status, ...(status === 'SUBMITTED' ? { reviewed_by: null, reviewed_at: null } : {}) });
    res.json({ success: true, message: 'Expense updated', data: row });
});

exports.deleteExpense = handle(async (req, res) => {
    const row = await FieldExpense.findOne({ where: { id: Number(req.params.id) || 0, institution_id: req.institutionId, executive_id: req.user.id } });
    if (!row) fail('Expense not found', 404);
    if (!['DRAFT', 'REJECTED', 'SUBMITTED'].includes(row.status)) fail('Approved expenses cannot be deleted', 409);
    await row.destroy();
    audit(req, 'expense.delete', 'field_expense', row.id);
    res.json({ success: true, message: 'Expense deleted' });
});

exports.reviewExpense = handle(async (req, res) => {
    if (!APPROVERS.includes(req.user.role)) fail('Access denied', 403);
    const body = parse(z.object({
        decision: z.enum(['APPROVED', 'REJECTED']),
        remarks: v.optText(1000)
    }), req.body);
    if (body.decision === 'REJECTED' && !body.remarks) fail('Add a reason for rejecting');

    const own = await FieldExpense.count({ where: { id: Number(req.params.id) || 0, institution_id: req.institutionId, executive_id: req.user.id } });
    if (own) fail('You cannot approve your own expense', 403);
    const where = await executiveWhere(req);
    const row = await FieldExpense.findOne({ where: { ...where, id: Number(req.params.id) || 0 } });
    if (!row) fail('Expense not found', 404);
    if (row.status !== 'SUBMITTED') fail('Only submitted expenses can be reviewed', 409);

    await row.update({ status: body.decision, reviewed_by: req.user.id, reviewed_at: new Date(), review_remarks: body.remarks || null });
    audit(req, `expense.${body.decision.toLowerCase()}`, 'field_expense', row.id, { amount: row.amount });
    notify(row.executive_id, {
        institution_id: req.institutionId,
        type: 'EXPENSE_REVIEWED',
        title: `Expense ${body.decision === 'APPROVED' ? 'approved' : 'rejected'}`,
        body: `₹${row.amount} (${row.category.toLowerCase()}) on ${row.expense_date}${body.remarks ? `: ${body.remarks}` : ''}`,
        data: { expense_id: row.id }
    }).catch(() => {});
    res.json({ success: true, message: `Expense ${body.decision.toLowerCase()}`, data: row });
});

exports.bulkReview = handle(async (req, res) => {
    if (!APPROVERS.includes(req.user.role)) fail('Access denied', 403);
    const body = parse(z.object({ ids: z.array(v.id).min(1).max(200), decision: z.enum(['APPROVED', 'REJECTED']), remarks: v.optText(1000) }), req.body);
    if (body.decision === 'REJECTED' && !body.remarks) fail('Add a reason for rejecting');
    const where = await executiveWhere(req);
    const rows = await FieldExpense.findAll({ where: { ...where, id: { [Op.in]: body.ids }, status: 'SUBMITTED', executive_id: { ...(where.executive_id || {}), [Op.ne]: req.user.id } } });
    await sequelize.transaction(async transaction => {
        for (const row of rows) {
            await row.update({ status: body.decision, reviewed_by: req.user.id, reviewed_at: new Date(), review_remarks: body.remarks || null }, { transaction });
        }
    });
    audit(req, 'expense.bulk_review', 'field_expense', null, { ids: rows.map(r => r.id), decision: body.decision });
    for (const row of rows) {
        notify(row.executive_id, { institution_id: req.institutionId, type: 'EXPENSE_REVIEWED', title: `Expense ${body.decision.toLowerCase()}`, body: `₹${row.amount} on ${row.expense_date}`, data: { expense_id: row.id } }).catch(() => {});
    }
    res.json({ success: true, message: `${rows.length} expense(s) ${body.decision.toLowerCase()}` });
});

// Receipt upload (image/PDF) -> encrypted document id for an expense.
exports.uploadReceipt = handle(async (req, res) => {
    const file = (req.files || [])[0];
    if (!file) fail('Attach a receipt');
    const saved = await storage.save(file.buffer, req.institutionId);
    const doc = await Document.create({
        institution_id: req.institutionId, uploaded_by: req.user.id, purpose: 'RECEIPT',
        original_name: String(file.originalname || 'receipt').slice(0, 255), mime_type: file.detectedType,
        size_bytes: file.size, sha256: saved.sha256, storage_key: saved.storageKey,
        related_type: 'field_expense'
    });
    res.status(201).json({ success: true, data: { id: doc.id, url: storage.signUrl(doc.id, req.user.id) } });
});

// ------------------------------------------------------------------ targets

const targetSchema = z.object({
    executive_id: v.id.nullable().optional(),
    metric: z.enum(TARGET_METRICS),
    period_start: v.dateOnly,
    period_end: v.dateOnly,
    target_value: z.coerce.number().int().min(1).max(1000000),
    notes: v.optText(500)
}).refine(b => b.period_start <= b.period_end, 'Period end must be after start');

async function assertTargetScope(req, executiveId) {
    if (!executiveId) return;
    const ids = req.user.role === 'FIELD_MANAGER'
        ? await teamExecutiveIds(req.user)
        : (await User.findAll({ where: { institution_id: req.institutionId }, include: [{ association: 'role', where: { code: 'FIELD_EXECUTIVE' }, attributes: [] }], attributes: ['id'] })).map(u => u.id);
    if (!ids.includes(executiveId)) fail('Executive is not in your team', 403);
}

exports.listTargets = handle(async (req, res) => {
    const where = { institution_id: req.institutionId };
    if (req.user.role === 'FIELD_EXECUTIVE') {
        where[Op.or] = [{ executive_id: req.user.id }, { executive_id: null }];
    } else if (req.user.role === 'FIELD_MANAGER') {
        where[Op.or] = [{ executive_id: { [Op.in]: [-1, ...(await teamExecutiveIds(req.user))] } }, { executive_id: null }];
    }
    if (req.query.active === 'true') {
        const today = todayIST();
        where.period_start = { [Op.lte]: today };
        where.period_end = { [Op.gte]: today };
    }
    const rows = await FieldTarget.findAll({
        where,
        include: [{ model: User, as: 'executive', attributes: ['id', 'name'] }],
        order: [['period_end', 'DESC'], ['id', 'DESC']],
        limit: 200
    });
    const ids = req.user.role === 'FIELD_EXECUTIVE' ? [req.user.id] : await teamExecutiveIds(req.user);
    const progress = await targetProgress(req.institutionId, ids, req.user.role === 'FIELD_EXECUTIVE' ? req.user.id : null);
    res.json({ success: true, data: rows, progress });
});

exports.createTarget = handle(async (req, res) => {
    const body = parse(targetSchema, req.body);
    await assertTargetScope(req, body.executive_id);
    const row = await FieldTarget.create({ ...body, executive_id: body.executive_id || null, institution_id: req.institutionId, set_by: req.user.id });
    audit(req, 'target.create', 'field_target', row.id, { metric: row.metric, value: row.target_value });
    if (row.executive_id) {
        notify(row.executive_id, { institution_id: req.institutionId, type: 'TARGET_SET', title: 'New target assigned', body: `${row.target_value} ${row.metric.toLowerCase()} between ${row.period_start} and ${row.period_end}`, data: { target_id: row.id } }).catch(() => {});
    }
    res.status(201).json({ success: true, message: 'Target saved', data: row });
});

exports.updateTarget = handle(async (req, res) => {
    const row = await FieldTarget.findOne({ where: { id: Number(req.params.id) || 0, institution_id: req.institutionId } });
    if (!row) fail('Target not found', 404);
    await assertTargetScope(req, row.executive_id);
    const body = parse(targetSchema, { ...row.toJSON(), ...req.body });
    await assertTargetScope(req, body.executive_id);
    await row.update({ ...body, executive_id: body.executive_id || null });
    audit(req, 'target.update', 'field_target', row.id);
    res.json({ success: true, message: 'Target updated', data: row });
});

exports.deleteTarget = handle(async (req, res) => {
    const row = await FieldTarget.findOne({ where: { id: Number(req.params.id) || 0, institution_id: req.institutionId } });
    if (!row) fail('Target not found', 404);
    await assertTargetScope(req, row.executive_id);
    await row.destroy();
    audit(req, 'target.delete', 'field_target', row.id);
    res.json({ success: true, message: 'Target removed' });
});
