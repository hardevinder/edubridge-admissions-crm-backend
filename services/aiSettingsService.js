// Per-institution AI configuration with safe defaults. Identity-document
// scanning is OFF by default and can only be enabled together with an
// approval reference recorded by an administrator.

const { AiSetting } = require('../models/platform');

const FEATURES = ['SMARTSCAN', 'VOICE_ENTRY', 'AI_INSIGHTS', 'AI_SUMMARIES', 'TABULAR_IMPORT'];
const DEFAULT_DOCUMENT_TYPES = ['REGISTER', 'ENQUIRY_FORM', 'ADMISSION_FORM', 'STUDENT_LIST',
    'BUSINESS_CARD', 'CONTACT_SHEET', 'CUSTOM'];

function globallyEnabled() {
    return process.env.AI_FEATURES_ENABLED !== 'false';
}

async function getSettings(institutionId) {
    const row = institutionId
        ? await AiSetting.findOne({ where: { institution_id: institutionId } })
        : null;

    const features = { ...Object.fromEntries(FEATURES.map(f => [f, true])), ...(row?.features || {}) };
    if (!globallyEnabled()) {
        for (const key of FEATURES) if (key !== 'TABULAR_IMPORT') features[key] = false;
    }

    const allowed = row?.allowed_document_types || DEFAULT_DOCUMENT_TYPES;
    const identityOn = Boolean(row?.identity_scanning_enabled && row?.identity_approval_reference)
        && process.env.IDENTITY_SCANNING_ALLOWED === 'true';

    return {
        institution_id: institutionId,
        features,
        allowed_document_types: identityOn
            ? [...new Set([...allowed, 'IDENTITY'])]
            : allowed.filter(t => t !== 'IDENTITY'),
        identity_scanning_enabled: identityOn,
        identity_approval_reference: row?.identity_approval_reference || null,
        monthly_page_limit: row?.monthly_page_limit ?? 2000,
        monthly_cost_limit_usd: Number(row?.monthly_cost_limit_usd ?? 50),
        daily_request_limit: row?.daily_request_limit ?? 500,
        document_retention_days: row?.document_retention_days ?? 90,
        identity_retention_days: row?.identity_retention_days ?? 7
    };
}

async function saveSettings(institutionId, values, userId) {
    const [row] = await AiSetting.findOrCreate({
        where: { institution_id: institutionId },
        defaults: { institution_id: institutionId }
    });
    await row.update({ ...values, updated_by: userId });
    return getSettings(institutionId);
}

module.exports = { FEATURES, DEFAULT_DOCUMENT_TYPES, getSettings, saveSettings };
