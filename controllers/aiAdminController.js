// AI administration (usage, cost, quotas, feature toggles) and AI Insights
// (explainable, advisory prioritisation and alerts). Insights never use
// sensitive identity attributes and never change admission decisions.

const { Op, fn, col, literal } = require('sequelize');
const { sequelize, Lead, User, Institution } = require('../models');
const FieldVisit = require('../models/FieldVisit');
const { AiUsageLog, ScanJob, ScanPage, FieldExpense } = require('../models/platform');
const { handle, fail, parse, z, v, todayIST } = require('../lib/http');
const { leadScope, teamExecutives, teamExecutiveIds, MANAGEMENT } = require('../lib/scope');
const { getSettings, saveSettings, FEATURES } = require('../services/aiSettingsService');
const ai = require('../services/ai');
const { audit } = require('../services/auditService');

const CLOSED = ['ADMITTED', 'LOST', 'NOT_INTERESTED'];

function range(query) {
    const today = todayIST();
    const from = v.dateOnly.safeParse(query.from).success ? query.from : new Date(Date.now() - 29 * 86400000).toISOString().slice(0, 10);
    const to = v.dateOnly.safeParse(query.to).success ? query.to : today;
    return { from, to, start: new Date(`${from}T00:00:00+05:30`), end: new Date(`${to}T23:59:59+05:30`) };
}

async function institutionFilter(req) {
    if (req.user.role === 'SUPER_ADMIN') {
        return req.query.institution_id ? Number(req.query.institution_id) : null;
    }
    return req.institutionId;
}

// ------------------------------------------------------------------ dashboard

exports.dashboard = handle(async (req, res) => {
    const { from, to, start, end } = range(req.query);
    const institutionId = await institutionFilter(req);
    const inst = institutionId ? { institution_id: institutionId } : {};

    // Field managers see their team only.
    let userFilter = {};
    if (req.user.role === 'FIELD_MANAGER') {
        userFilter = { created_by: { [Op.in]: [req.user.id, ...(await teamExecutiveIds(req.user))] } };
    }
    const usageUserFilter = userFilter.created_by ? { user_id: userFilter.created_by } : {};

    const jobWhere = { ...inst, ...userFilter, created_at: { [Op.between]: [start, end] } };
    const usageWhere = { ...inst, ...usageUserFilter, created_at: { [Op.between]: [start, end] } };

    const [jobs, failedJobs, usage, byInstitution, byUser, daily, monthly, recentFailures] = await Promise.all([
        ScanJob.findOne({
            where: jobWhere,
            attributes: [
                [fn('COUNT', col('id')), 'documents'],
                [fn('COALESCE', fn('SUM', col('processed_pages')), 0), 'pages'],
                [fn('COALESCE', fn('SUM', col('records_extracted')), 0), 'extracted'],
                [fn('COALESCE', fn('SUM', col('records_imported')), 0), 'imported'],
                [fn('COALESCE', fn('SUM', col('records_duplicate')), 0), 'duplicates'],
                [fn('COALESCE', fn('SUM', col('records_corrected')), 0), 'corrections'],
                [fn('COALESCE', fn('SUM', col('processing_ms')), 0), 'processing_ms'],
                [fn('COALESCE', fn('SUM', col('est_cost_usd')), 0), 'job_cost']
            ],
            raw: true
        }),
        ScanJob.count({ where: { ...jobWhere, status: 'FAILED' } }),
        AiUsageLog.findOne({
            where: usageWhere,
            attributes: [
                [fn('COUNT', col('id')), 'requests'],
                [fn('COALESCE', fn('SUM', col('est_cost_usd')), 0), 'cost'],
                [fn('COALESCE', fn('SUM', col('input_tokens')), 0), 'input_tokens'],
                [fn('COALESCE', fn('SUM', col('output_tokens')), 0), 'output_tokens'],
                [fn('SUM', literal('success = 0')), 'failures'],
                [fn('AVG', col('duration_ms')), 'avg_ms']
            ],
            raw: true
        }),
        req.user.role === 'SUPER_ADMIN' ? AiUsageLog.findAll({
            where: usageWhere,
            include: [{ model: Institution, as: 'institution', attributes: [] }],
            attributes: ['institution_id', [col('institution.name'), 'name'], [fn('COUNT', col('ai_usage_logs.id')), 'requests'], [fn('SUM', col('pages')), 'pages'], [fn('SUM', col('est_cost_usd')), 'cost']],
            group: ['institution_id', 'institution.name'],
            raw: true
        }) : [],
        AiUsageLog.findAll({
            where: usageWhere,
            include: [{ model: User, as: 'user', attributes: [] }],
            attributes: ['user_id', [col('user.name'), 'name'], [fn('COUNT', col('ai_usage_logs.id')), 'requests'], [fn('SUM', col('pages')), 'pages'], [fn('SUM', col('est_cost_usd')), 'cost']],
            group: ['user_id', 'user.name'],
            order: [[literal('requests'), 'DESC']],
            limit: 50,
            raw: true
        }),
        sequelize.query(
            `SELECT DATE(CONVERT_TZ(created_at, '+00:00', '+05:30')) AS day, COUNT(*) AS requests, SUM(pages) AS pages,
                    SUM(est_cost_usd) AS cost, SUM(success = 0) AS failures
             FROM ai_usage_logs WHERE created_at BETWEEN :start AND :end
             ${institutionId ? 'AND institution_id = :inst' : ''}
             ${usageUserFilter.user_id ? 'AND user_id IN (:users)' : ''}
             GROUP BY day ORDER BY day`,
            { replacements: { start, end, inst: institutionId, users: usageUserFilter.user_id?.[Op.in] || [] }, type: sequelize.QueryTypes.SELECT }
        ),
        sequelize.query(
            `SELECT DATE_FORMAT(CONVERT_TZ(created_at, '+00:00', '+05:30'), '%Y-%m') AS month, COUNT(*) AS requests, SUM(pages) AS pages, SUM(est_cost_usd) AS cost
             FROM ai_usage_logs WHERE created_at >= :since
             ${institutionId ? 'AND institution_id = :inst' : ''}
             ${usageUserFilter.user_id ? 'AND user_id IN (:users)' : ''}
             GROUP BY month ORDER BY month`,
            { replacements: { since: new Date(Date.now() - 365 * 86400000), inst: institutionId, users: usageUserFilter.user_id?.[Op.in] || [] }, type: sequelize.QueryTypes.SELECT }
        ),
        ScanJob.findAll({
            where: { ...inst, ...userFilter, status: 'FAILED' },
            include: [{ model: User, as: 'creator', attributes: ['id', 'name'] }],
            attributes: ['id', 'title', 'document_type', 'error_message', 'created_at', 'total_pages', 'processed_pages'],
            order: [['id', 'DESC']],
            limit: 20
        })
    ]);

    const pages = Number(jobs.pages);
    res.json({
        success: true,
        period: { from, to },
        provider: ai.providerName(),
        data: {
            totals: {
                documents_processed: Number(jobs.documents),
                pages_scanned: pages,
                records_extracted: Number(jobs.extracted),
                records_imported: Number(jobs.imported),
                duplicates_detected: Number(jobs.duplicates),
                manual_corrections: Number(jobs.corrections),
                failed_jobs: failedJobs,
                avg_processing_ms_per_page: pages ? Math.round(Number(jobs.processing_ms) / pages) : 0,
                ai_requests: Number(usage.requests),
                ai_failures: Number(usage.failures || 0),
                avg_request_ms: Math.round(Number(usage.avg_ms || 0)),
                input_tokens: Number(usage.input_tokens),
                output_tokens: Number(usage.output_tokens),
                estimated_cost_usd: Number(Number(usage.cost).toFixed(4)),
                correction_rate: Number(jobs.extracted) ? Number((Number(jobs.corrections) / Number(jobs.extracted)).toFixed(2)) : 0
            },
            by_institution: byInstitution.map(r => ({ ...r, requests: Number(r.requests), pages: Number(r.pages || 0), cost: Number(r.cost || 0) })),
            by_user: byUser.map(r => ({ ...r, requests: Number(r.requests), pages: Number(r.pages || 0), cost: Number(r.cost || 0) })),
            daily: daily.map(r => ({ day: r.day, requests: Number(r.requests), pages: Number(r.pages || 0), cost: Number(r.cost || 0), failures: Number(r.failures || 0) })),
            monthly: monthly.map(r => ({ month: r.month, requests: Number(r.requests), pages: Number(r.pages || 0), cost: Number(r.cost || 0) })),
            quota: institutionId ? await ai.quotaStatus(institutionId) : null,
            recent_failures: recentFailures,
            cost_note: 'Costs are estimates from configured per-token rates (AI_COST_* variables), not provider invoices.'
        }
    });
});

exports.failedPages = handle(async (req, res) => {
    const institutionId = await institutionFilter(req);
    const where = { status: 'FAILED' };
    const jobs = await ScanJob.findAll({ where: institutionId ? { institution_id: institutionId } : {}, attributes: ['id'], order: [['id', 'DESC']], limit: 500 });
    const pages = await ScanPage.findAll({
        where: { ...where, job_id: { [Op.in]: jobs.map(j => j.id) } },
        attributes: ['id', 'job_id', 'page_number', 'error_message', 'updated_at'],
        order: [['id', 'DESC']],
        limit: 100
    });
    res.json({ success: true, data: pages });
});

// ------------------------------------------------------------------ settings

exports.getSettings = handle(async (req, res) => {
    const institutionId = req.user.role === 'SUPER_ADMIN' ? Number(req.query.institution_id) : req.institutionId;
    if (!institutionId) fail('institution_id required');
    res.json({
        success: true,
        data: await getSettings(institutionId),
        meta: { features: [...FEATURES, 'IMPORT_APPROVAL'], identity_allowed_by_server: process.env.IDENTITY_SCANNING_ALLOWED === 'true', provider: ai.providerName() }
    });
});

exports.saveSettings = handle(async (req, res) => {
    const institutionId = req.user.role === 'SUPER_ADMIN' ? Number(req.body?.institution_id) : req.institutionId;
    if (!institutionId) fail('institution_id required');
    const body = parse(z.object({
        features: z.partialRecord(z.enum([...FEATURES, 'IMPORT_APPROVAL']), z.boolean()).optional(),
        allowed_document_types: z.array(z.enum(['REGISTER', 'ENQUIRY_FORM', 'ADMISSION_FORM', 'STUDENT_LIST', 'BUSINESS_CARD', 'CONTACT_SHEET', 'CUSTOM'])).optional(),
        identity_scanning_enabled: z.boolean().optional(),
        identity_approval_reference: v.optText(255),
        monthly_page_limit: z.coerce.number().int().min(0).max(1000000).optional(),
        monthly_cost_limit_usd: z.coerce.number().min(0).max(100000).optional(),
        daily_request_limit: z.coerce.number().int().min(0).max(1000000).optional(),
        document_retention_days: z.coerce.number().int().min(1).max(3650).optional(),
        identity_retention_days: z.coerce.number().int().min(1).max(90).optional(),
        institution_id: z.any().optional()
    }), req.body);
    delete body.institution_id;

    if (body.identity_scanning_enabled && !body.identity_approval_reference) {
        const current = await getSettings(institutionId);
        if (!current.identity_approval_reference) {
            fail('Record the compliance approval reference before enabling identity capture', 400, 'APPROVAL_REFERENCE_REQUIRED');
        }
    }
    const current = await getSettings(institutionId);
    if (body.features) body.features = { ...current.features, ...body.features };

    const saved = await saveSettings(institutionId, body, req.user.id);
    audit(req, 'ai.settings_update', 'ai_settings', institutionId, { changed: Object.keys(body) });
    res.json({ success: true, message: 'AI settings saved', data: saved });
});

// ------------------------------------------------------------------ insights

// Explainable, rule-based priority score. Inputs are CRM workflow signals
// only (stage, priority, follow-up timing, engagement recency, completeness).
function scoreLead(lead, now = Date.now()) {
    const reasons = [];
    let score = 0;
    const add = (points, reason) => { score += points; reasons.push({ points, reason }); };

    if (lead.priority === 'HOT') add(25, 'Marked HOT by the team');
    else if (lead.priority === 'WARM') add(10, 'Marked WARM');

    const stage = { NEW: 5, CONTACTED: 10, INTERESTED: 20, CAMPUS_VISIT: 25, APPLICATION: 30 }[lead.status] || 0;
    if (stage) add(stage, `Stage: ${lead.status.replace('_', ' ').toLowerCase()}`);

    if (lead.next_followup_at) {
        const diffH = (new Date(lead.next_followup_at).getTime() - now) / 3600000;
        if (diffH < 0) add(Math.min(30, 10 + Math.round(-diffH / 24) * 2), `Follow-up overdue by ${Math.max(1, Math.round(-diffH / 24))} day(s)`);
        else if (diffH < 24) add(15, 'Follow-up due within 24 hours');
    } else if (!CLOSED.includes(lead.status)) {
        add(8, 'No follow-up scheduled');
    }

    const lastTouch = lead.last_contacted_at || lead.created_at;
    const idleDays = Math.floor((now - new Date(lastTouch).getTime()) / 86400000);
    if (idleDays >= 14) add(10, `No contact for ${idleDays} days`);
    else if (idleDays <= 2 && lead.status !== 'NEW') add(5, 'Recently engaged');

    if ((now - new Date(lead.created_at).getTime()) / 86400000 <= 3 && lead.status === 'NEW') add(12, 'New enquiry: first contact pending');
    if (lead.program_id) add(3, 'Course of interest known');

    return { score: Math.min(100, score), reasons };
}

function nextAction(lead, now = Date.now()) {
    if (lead.status === 'NEW') return 'Call to introduce programmes and confirm interest';
    if (lead.next_followup_at && new Date(lead.next_followup_at).getTime() < now) return 'Complete the overdue follow-up';
    if (lead.status === 'INTERESTED') return 'Invite for a campus visit';
    if (lead.status === 'CAMPUS_VISIT') return 'Help start the application';
    if (lead.status === 'APPLICATION') return 'Check pending documents with the admission office';
    if (!lead.next_followup_at) return 'Schedule the next follow-up';
    return 'Follow up as scheduled';
}

exports.prioritizedLeads = handle(async (req, res) => {
    const leads = await Lead.findAll({
        where: { ...leadScope(req), status: { [Op.notIn]: CLOSED } },
        attributes: ['id', 'full_name', 'phone', 'city', 'status', 'priority', 'program_id', 'next_followup_at', 'last_contacted_at', 'created_at', 'created_by', 'field_owner_id'],
        order: [['updated_at', 'DESC']],
        limit: 1000
    });
    const now = Date.now();
    const ranked = leads.map(l => ({ lead: l, ...scoreLead(l, now), next_action: nextAction(l, now) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, Math.min(Number(req.query.limit) || 25, 100));
    res.json({
        success: true,
        advisory: true,
        method: 'Rule-based score from workflow signals (stage, priority, follow-up timing, recency). No personal or identity attributes are used.',
        data: ranked
    });
});

exports.insightsSummary = handle(async (req, res) => {
    const scope = leadScope(req);
    const now = new Date();
    const open = { ...scope, status: { [Op.notIn]: CLOSED } };

    const [overdue, dueToday, stale, newUncontacted, duplicateGroups, weekly] = await Promise.all([
        Lead.count({ where: { ...open, next_followup_at: { [Op.lt]: now } } }),
        Lead.count({ where: { ...open, next_followup_at: { [Op.between]: [now, new Date(now.getTime() + 86400000)] } } }),
        Lead.findAll({
            where: { ...open, updated_at: { [Op.lt]: new Date(now.getTime() - 14 * 86400000) } },
            attributes: ['id', 'full_name', 'status', 'updated_at'], order: [['updated_at', 'ASC']], limit: 20
        }),
        Lead.count({ where: { ...open, status: 'NEW', created_at: { [Op.lt]: new Date(now.getTime() - 2 * 86400000) } } }),
        Lead.findAll({
            where: { ...scope, phone_normalized: { [Op.ne]: null } },
            attributes: ['phone_normalized', [fn('COUNT', col('id')), 'n'], [fn('GROUP_CONCAT', col('id')), 'ids']],
            group: ['phone_normalized'],
            having: literal('COUNT(id) > 1'),
            limit: 50,
            raw: true
        }),
        Lead.findAll({
            where: { ...scope, created_at: { [Op.gte]: new Date(now.getTime() - 84 * 86400000) } },
            attributes: [[fn('YEARWEEK', col('created_at'), 3), 'week'], [fn('COUNT', col('id')), 'enquiries'], [fn('SUM', literal("status = 'ADMITTED'")), 'admissions']],
            group: [fn('YEARWEEK', col('created_at'), 3)],
            order: [[fn('YEARWEEK', col('created_at'), 3), 'ASC']],
            raw: true
        })
    ]);

    const alerts = [];
    if (overdue) alerts.push({ level: overdue > 20 ? 'high' : 'medium', type: 'OVERDUE_FOLLOWUPS', message: `${overdue} follow-up(s) are overdue` });
    if (newUncontacted) alerts.push({ level: 'medium', type: 'UNCONTACTED', message: `${newUncontacted} new enquiries not contacted for 2+ days` });
    if (stale.length) alerts.push({ level: 'low', type: 'STALE', message: `${stale.length}+ open enquiries have had no update for 14 days` });
    if (duplicateGroups.length) alerts.push({ level: 'low', type: 'DUPLICATES', message: `${duplicateGroups.length} phone number(s) appear on more than one enquiry` });

    if (['FIELD_MANAGER', ...MANAGEMENT].includes(req.user.role)) {
        const team = await teamExecutives(req.user);
        const ids = team.map(t => t.id);
        if (ids.length) {
            const since = new Date(now.getTime() - 3 * 86400000).toISOString().slice(0, 10);
            const active = await FieldVisit.findAll({ where: { institution_id: req.institutionId, executive_id: { [Op.in]: ids }, visit_date: { [Op.gte]: since } }, attributes: ['executive_id'], group: ['executive_id'], raw: true });
            const activeIds = new Set(active.map(a => a.executive_id));
            const idle = team.filter(t => !activeIds.has(t.id));
            if (idle.length) alerts.push({ level: 'medium', type: 'NO_VISITS', message: `${idle.length} executive(s) logged no visits in 3 days: ${idle.slice(0, 5).map(t => t.name).join(', ')}` });
            const pendingExpenses = await FieldExpense.count({ where: { institution_id: req.institutionId, executive_id: { [Op.in]: ids }, status: 'SUBMITTED' } });
            if (pendingExpenses) alerts.push({ level: 'low', type: 'EXPENSES_PENDING', message: `${pendingExpenses} expense claim(s) await approval` });
            const pendingScans = await ScanJob.count({ where: { institution_id: req.institutionId, created_by: { [Op.in]: ids }, approval_status: 'PENDING' } });
            if (pendingScans) alerts.push({ level: 'medium', type: 'SCANS_PENDING', message: `${pendingScans} scanned register(s) await import approval` });
        }
    }

    res.json({
        success: true,
        advisory: true,
        data: {
            followups: { overdue, due_24h: dueToday },
            stale_enquiries: stale,
            new_uncontacted: newUncontacted,
            duplicate_groups: duplicateGroups.map(g => ({ count: Number(g.n), lead_ids: String(g.ids).split(',').map(Number) })),
            weekly_trend: weekly.map(w => ({ week: String(w.week), enquiries: Number(w.enquiries), admissions: Number(w.admissions || 0) })),
            alerts
        }
    });
});

exports.teamSummary = handle(async (req, res) => {
    const period = parse(z.object({ from: v.dateOnly.optional(), to: v.dateOnly.optional() }), req.body);
    const { from, to } = range(period);
    const team = await teamExecutives(req.user);
    const ids = team.map(t => t.id);
    if (!ids.length) fail('No executives in your team');

    const [rows] = await sequelize.query(
        `SELECT u.name,
            (SELECT COUNT(*) FROM leads l WHERE l.institution_id = :inst AND l.created_by = u.id AND l.created_at BETWEEN :s AND :e) AS enquiries,
            (SELECT COUNT(*) FROM leads l WHERE l.institution_id = :inst AND COALESCE(l.field_owner_id, l.created_by) = u.id AND l.status = 'ADMITTED') AS admissions,
            (SELECT COUNT(*) FROM field_visits f WHERE f.institution_id = :inst AND f.executive_id = u.id AND f.visit_date BETWEEN :from AND :to) AS visits,
            (SELECT COUNT(*) FROM leads l WHERE l.institution_id = :inst AND COALESCE(l.field_owner_id, l.created_by) = u.id
                AND l.status NOT IN ('ADMITTED','LOST','NOT_INTERESTED') AND l.next_followup_at < NOW()) AS overdue_followups
         FROM users u WHERE u.id IN (:ids)`,
        { replacements: { inst: req.institutionId, s: new Date(`${from}T00:00:00+05:30`), e: new Date(`${to}T23:59:59+05:30`), from, to, ids } }
    );

    const summary = await ai.summarize(req, 'TEAM_SUMMARY', {
        kind: 'field team performance',
        facts: { period: `${from} to ${to}`, executives: rows.map(r => ({ name: r.name, enquiries: Number(r.enquiries), admissions: Number(r.admissions), visits: Number(r.visits), overdue_followups: Number(r.overdue_followups) })) },
        notes: ''
    });
    res.json({ success: true, advisory: true, data: { summary: summary.text, provider: summary.provider, period: { from, to }, stats: rows } });
});

exports.scoreLead = scoreLead;
