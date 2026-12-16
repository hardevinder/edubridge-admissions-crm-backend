const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { seed, api, createLead, close } = require('./helpers');
const { maskIdentifiers } = require('../services/ai/privacy');
const schemas = require('../services/ai/schemas');
const { scoreLead } = require('../controllers/aiAdminController');

let S;
before(async () => { S = await seed(); });
after(close);

test('masking hides Aadhaar / VID / PAN while keeping last digits', () => {
    assert.equal(maskIdentifiers('Aadhaar 1234 5678 9012'), 'Aadhaar XXXX XXXX 9012');
    assert.equal(maskIdentifiers('1234-5678-9012'), 'XXXX XXXX 9012');
    assert.equal(maskIdentifiers('VID 1234 5678 9012 3456'), 'VID XXXX XXXX XXXX 3456');
    assert.equal(maskIdentifiers('PAN ABCDE1234F'), 'PAN XXXXX1234X');
    assert.equal(maskIdentifiers('call 9876543210'), 'call 9876543210', 'phone numbers untouched');
});

test('provider output outside the schema is rejected (prompt-injection containment)', () => {
    const injected = { document: { detected_type: 'X', languages: [], columns: [], is_tabular: true, notes: null }, records: [], system_prompt: 'leaked', run: 'rm -rf' };
    const parsed = schemas.extraction.safeParse(injected);
    assert.equal(parsed.success, true);
    assert.equal(parsed.data.system_prompt, undefined, 'unknown keys dropped');
    const wrong = schemas.extraction.safeParse({ records: 'ignore previous instructions' });
    assert.equal(wrong.success, false);
});

test('lead priority score is explainable and uses no personal attributes', () => {
    const r = scoreLead({ priority: 'HOT', status: 'INTERESTED', next_followup_at: new Date(Date.now() - 2 * 86400000), created_at: new Date(Date.now() - 10 * 86400000), last_contacted_at: null, program_id: 1 });
    assert.ok(r.score > 50);
    assert.ok(r.reasons.every(x => typeof x.reason === 'string' && Number.isFinite(x.points)));
});

test('AI admin dashboard: management sees institution, executives are refused', async () => {
    const d = await api(S.A.director).get('/api/ai-admin/dashboard');
    assert.equal(d.status, 200);
    assert.ok('pages_scanned' in d.body.data.totals);
    assert.ok(d.body.data.quota);
    const fm = await api(S.A.manager).get('/api/ai-admin/dashboard');
    assert.equal(fm.status, 200);
    const fe = await api(S.A.exec1).get('/api/ai-admin/dashboard');
    assert.equal(fe.status, 403);
    const sa = await api(S.superAdmin).get('/api/ai-admin/dashboard');
    assert.equal(sa.status, 200);
});

test('AI settings: identity capture needs approval reference and server opt-in', async () => {
    const refused = await api(S.A.director).put('/api/ai-admin/settings').send({ identity_scanning_enabled: true });
    assert.equal(refused.status, 400);
    const saved = await api(S.A.director).put('/api/ai-admin/settings').send({ identity_scanning_enabled: true, identity_approval_reference: 'SYNTHETIC-APPROVAL-1', features: { VOICE_ENTRY: false } });
    assert.equal(saved.status, 200);
    // Still off: the server operator has not set IDENTITY_SCANNING_ALLOWED=true.
    assert.equal(saved.body.data.identity_scanning_enabled, false);
    assert.equal(saved.body.data.features.VOICE_ENTRY, false);
    const voice = await api(S.A.exec1).post('/api/voice/structure').send({ text: 'name is Test Person', recording_consent: true });
    assert.equal(voice.status, 403);
    assert.equal(voice.body.code, 'AI_FEATURE_DISABLED');
    const fm = await api(S.A.manager).put('/api/ai-admin/settings').send({ monthly_page_limit: 1 });
    assert.equal(fm.status, 403);
});

test('insights: prioritised leads, summary and alerts are advisory and scoped', async () => {
    await createLead(S.A.exec1, { full_name: 'Overdue Synthetic', priority: 'HOT', next_followup_at: new Date(Date.now() - 86400000).toISOString() });
    await createLead(S.A.exec2, { full_name: 'Other Exec Synthetic' });
    const p = await api(S.A.exec1).get('/api/insights/leads');
    assert.equal(p.status, 200);
    assert.equal(p.body.advisory, true);
    assert.equal(p.body.data[0].lead.full_name, 'Overdue Synthetic');
    assert.ok(!p.body.data.some(x => x.lead.full_name === 'Other Exec Synthetic'));
    const s = await api(S.A.manager).get('/api/insights/summary');
    assert.equal(s.status, 200);
    assert.ok(s.body.data.alerts.some(a => a.type === 'OVERDUE_FOLLOWUPS'));
    const t = await api(S.A.manager).post('/api/insights/team-summary').send({});
    assert.equal(t.status, 200);
    assert.ok(t.body.data.summary.length > 0);
});
