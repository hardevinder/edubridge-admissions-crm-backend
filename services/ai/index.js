// EduBridge AI gateway: provider selection, feature toggles, quotas, usage and
// cost tracking, schema validation and masking. Controllers and workers call
// only this module, never a provider directly.

const { Op, fn, col } = require('sequelize');
const { AiUsageLog } = require('../../models/platform');
const { getSettings } = require('../aiSettingsService');
const schemas = require('./schemas');
const prompts = require('./prompts');
const { maskIdentifiers, maskDeep } = require('./privacy');
const { FIELDS } = require('./fields');
const { todayIST } = require('../../lib/http');

const PROVIDERS = {
    openai: () => require('./providers/openai'),
    mock: () => require('./providers/mock')
};

function aiError(message, status, code) {
    const error = new Error(message);
    error.status = status;
    error.code = code;
    return error;
}

function providerName() {
    const configured = (process.env.AI_PROVIDER || '').toLowerCase();
    if (configured) return configured;
    // Development defaults to the free mock so no paid calls happen by accident.
    return process.env.NODE_ENV === 'production' ? 'disabled' : 'mock';
}

function provider() {
    const name = providerName();
    if (name === 'disabled') throw aiError('AI processing is not configured on this server', 503, 'AI_NOT_CONFIGURED');
    if (name === 'mock' && process.env.NODE_ENV === 'production') {
        throw aiError('Mock AI provider cannot run in production', 503, 'AI_NOT_CONFIGURED');
    }
    if (!PROVIDERS[name]) throw aiError(`Unknown AI provider "${name}"`, 503, 'AI_NOT_CONFIGURED');
    return PROVIDERS[name]();
}

// Cost estimate in USD. Rates are configuration, not hard-coded truth:
// set them from your provider's current price list.
function estimateCost({ input_tokens = 0, output_tokens = 0, audio_seconds = 0 }, name = providerName()) {
    if (name !== 'openai') return 0;
    const inRate = Number(process.env.AI_COST_INPUT_PER_1M_USD || 0.4);
    const outRate = Number(process.env.AI_COST_OUTPUT_PER_1M_USD || 1.6);
    const audioRate = Number(process.env.AI_COST_AUDIO_PER_MIN_USD || 0.006);
    return Number((input_tokens / 1e6 * inRate + output_tokens / 1e6 * outRate + audio_seconds / 60 * audioRate).toFixed(5));
}

async function usageSince(institutionId, since) {
    const row = await AiUsageLog.findOne({
        where: { institution_id: institutionId, created_at: { [Op.gte]: since } },
        attributes: [
            [fn('COUNT', col('id')), 'requests'],
            [fn('COALESCE', fn('SUM', col('pages')), 0), 'pages'],
            [fn('COALESCE', fn('SUM', col('est_cost_usd')), 0), 'cost']
        ],
        raw: true
    });
    return { requests: Number(row?.requests || 0), pages: Number(row?.pages || 0), cost: Number(row?.cost || 0) };
}

function monthStart() {
    const today = todayIST();
    return new Date(`${today.slice(0, 8)}01T00:00:00+05:30`);
}

async function quotaStatus(institutionId) {
    const settings = await getSettings(institutionId);
    const [month, day] = await Promise.all([
        usageSince(institutionId, monthStart()),
        usageSince(institutionId, new Date(`${todayIST()}T00:00:00+05:30`))
    ]);
    return {
        month,
        day,
        limits: {
            monthly_page_limit: settings.monthly_page_limit,
            monthly_cost_limit_usd: settings.monthly_cost_limit_usd,
            daily_request_limit: settings.daily_request_limit
        },
        remaining: {
            pages: Math.max(0, settings.monthly_page_limit - month.pages),
            cost_usd: Math.max(0, Number((settings.monthly_cost_limit_usd - month.cost).toFixed(4))),
            requests_today: Math.max(0, settings.daily_request_limit - day.requests)
        }
    };
}

async function assertAllowed(institutionId, feature, { pages = 0, documentType } = {}) {
    const settings = await getSettings(institutionId);
    if (!settings.features[feature]) {
        throw aiError('This AI feature is disabled for your institution', 403, 'AI_FEATURE_DISABLED');
    }
    if (documentType && !settings.allowed_document_types.includes(documentType)) {
        throw aiError('This document type is not enabled for AI processing', 403, 'AI_DOCUMENT_TYPE_DISABLED');
    }
    const q = await quotaStatus(institutionId);
    if (q.remaining.requests_today <= 0) throw aiError('Daily AI request limit reached', 429, 'AI_QUOTA_EXCEEDED');
    if (pages && q.remaining.pages < pages) throw aiError('Monthly AI page limit reached', 429, 'AI_QUOTA_EXCEEDED');
    if (providerName() === 'openai' && q.remaining.cost_usd <= 0) {
        throw aiError('Monthly AI cost limit reached', 429, 'AI_QUOTA_EXCEEDED');
    }
    return settings;
}

async function logUsage(ctx, feature, { model, usage = {}, pages = 0, audio_seconds = 0, duration_ms, success = true, error_code } = {}) {
    const est = estimateCost({ ...usage, audio_seconds });
    await AiUsageLog.create({
        institution_id: ctx.institution_id ?? null,
        user_id: ctx.user_id ?? null,
        feature,
        provider: providerName(),
        model: model || null,
        input_tokens: usage.input_tokens || 0,
        output_tokens: usage.output_tokens || 0,
        pages,
        audio_seconds,
        est_cost_usd: est,
        duration_ms: duration_ms ?? null,
        success,
        error_code: error_code || null,
        job_id: ctx.job_id ?? null
    }).catch(error => console.error('AI usage log failed:', error.message));
    return est;
}

const ctxOf = req => ({ institution_id: req.institutionId ?? req.user?.institution_id, user_id: req.user?.id });

async function tracked(ctx, feature, meta, call) {
    const started = Date.now();
    try {
        const result = await call();
        const cost = await logUsage(ctx, feature, {
            ...meta, model: result.model, usage: result.usage, duration_ms: Date.now() - started
        });
        return { ...result, cost, provider: providerName() };
    } catch (error) {
        await logUsage(ctx, feature, {
            ...meta, duration_ms: Date.now() - started, success: false,
            error_code: String(error.code || error.name || 'ERROR').slice(0, 60)
        });
        if (error.status && error.status < 500) throw error;
        if (error.code === 'AI_NOT_CONFIGURED') throw error;
        throw aiError(`AI provider error: ${String(error.message).slice(0, 200)}`, 502, error.code || 'AI_PROVIDER_ERROR');
    }
}

// --------------------------------------------------------------- public API

// One page -> validated extraction. ctx: { institution_id, user_id, job_id }
async function extractPage(ctx, { page, documentType, languageHint, mappingHint, signal }) {
    const p = provider();
    const result = await tracked(ctx, 'SMARTSCAN', { pages: 1 }, () => p.extractPage({
        system: prompts.extractionPrompt({ documentType, languageHint, mappingHint }),
        page,
        schema: schemas.extractionJsonSchema,
        signal
    }));

    const parsed = schemas.extraction.safeParse(result.output);
    if (!parsed.success) {
        throw aiError('AI output failed schema validation', 502, 'AI_SCHEMA_INVALID');
    }

    const output = maskDeep(parsed.data);
    for (const r of output.records) {
        r.unclear_fields = r.unclear_fields.filter(f => FIELDS.includes(f));
        r.unreadable_fields = r.unreadable_fields.filter(f => FIELDS.includes(f));
    }
    return { output, model: result.model, cost: result.cost, provider: result.provider, usage: result.usage };
}

async function structureEnquiry(req, text, { language } = {}) {
    const ctx = ctxOf(req);
    await assertAllowed(ctx.institution_id, 'VOICE_ENTRY');
    const p = provider();
    const masked = maskIdentifiers(String(text).slice(0, 6000));
    const result = await tracked(ctx, 'VOICE_ENTRY', {}, () => p.structureText({
        system: prompts.enquiryDraftPrompt({ today: todayIST(), language }),
        text: masked,
        schema: schemas.enquiryDraftJsonSchema
    }));
    const parsed = schemas.enquiryDraft.safeParse(result.output);
    if (!parsed.success) throw aiError('AI output failed schema validation', 502, 'AI_SCHEMA_INVALID');
    const draft = maskDeep(parsed.data);
    if (draft.followup_date && !/^\d{4}-\d{2}-\d{2}$/.test(draft.followup_date)) draft.followup_date = null;
    draft.unclear_fields = draft.unclear_fields.filter(f => FIELDS.includes(f));
    return { draft, provider: result.provider, model: result.model };
}

async function summarize(req, feature, payload) {
    const ctx = ctxOf(req);
    let p;
    try {
        await assertAllowed(ctx.institution_id, 'AI_SUMMARIES');
        p = provider();
    } catch (error) {
        if (error.code !== 'AI_NOT_CONFIGURED') throw error;
        // No provider: deterministic rule-based summary so the workflow still works.
        const result = await require('./providers/mock').summarize({ payload });
        return { text: result.text, provider: 'rules' };
    }
    const safe = maskDeep(payload);
    const result = await tracked(ctx, feature, {}, () => p.summarize({ system: prompts.summaryPrompt(payload.kind), payload: safe }));
    return { text: maskIdentifiers(result.text).slice(0, 2000), provider: result.provider };
}

async function transcribe(req, { buffer, mime, language, seconds }) {
    const ctx = ctxOf(req);
    await assertAllowed(ctx.institution_id, 'VOICE_ENTRY');
    const p = provider();
    const result = await tracked(ctx, 'VOICE_TRANSCRIBE', { audio_seconds: Math.round(seconds || 0) },
        () => p.transcribe({ buffer, mime, language }));
    return { text: maskIdentifiers(result.text), provider: result.provider };
}

module.exports = {
    providerName,
    provider,
    estimateCost,
    quotaStatus,
    assertAllowed,
    logUsage,
    extractPage,
    structureEnquiry,
    summarize,
    transcribe
};
