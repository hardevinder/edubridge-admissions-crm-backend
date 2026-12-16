const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { seed, api, request, app, token, createLead, close, models } = require('./helpers');

let S;
before(async () => { S = await seed(); });
after(close);
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

test('sync push applies offline operations exactly once', async () => {
    const ops = {
        operations: [
            { op_id: 'op-lead-000001', entity: 'lead', payload: { full_name: 'Offline Synthetic', phone: '9822200001', academic_session_id: S.A.session.id } },
            { op_id: 'op-exp-0000001', entity: 'expense', payload: { expense_date: today(), category: 'TRAVEL', amount: 90 } },
            { op_id: 'op-visit-00001', entity: 'visit_checkin', payload: { organization_name: 'Offline Synthetic School' } }
        ]
    };
    const first = await api(S.A.exec1).post('/api/sync/push').send(ops);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual(first.body.results.map(r => r.status), ['applied', 'applied', 'applied'], JSON.stringify(first.body.results));

    const replay = await api(S.A.exec1).post('/api/sync/push').send(ops);
    assert.deepEqual(replay.body.results.map(r => r.status), ['applied', 'applied', 'applied']);
    assert.equal(await models.Lead.count({ where: { phone: '9822200001' } }), 1);
    const { FieldExpense } = require('../models/platform');
    assert.equal(await FieldExpense.count({ where: { executive_id: S.A.exec1.id } }), 1);

    const visitId = first.body.results[2].data.id;
    const checkout = await api(S.A.exec1).post('/api/sync/push').send({ operations: [
        { op_id: 'op-visit-out-01', entity: 'visit_checkout', target_id: visitId, payload: { outcome: 'POSITIVE', students_interacted: 12 } }
    ] });
    assert.equal(checkout.body.results[0].status, 'applied');
});

test('sync push reports conflicts and permission failures per operation', async () => {
    const lead = await createLead(S.A.exec1);
    const stale = new Date(Date.now() - 3600000).toISOString();
    const res = await api(S.A.exec1).post('/api/sync/push').send({ operations: [
        { op_id: 'op-conflict-001', entity: 'lead_update', target_id: lead.id, base_updated_at: stale, payload: { city: 'Moga' } },
        { op_id: 'op-admit-00001', entity: 'lead_status', target_id: lead.id, payload: { status: 'ADMITTED' } },
        { op_id: 'op-dup-0000001', entity: 'lead', payload: { full_name: 'Dup', phone: lead.phone, academic_session_id: S.A.session.id } }
    ] });
    assert.equal(res.status, 200);
    assert.equal(res.body.results[0].status, 'conflict');
    assert.ok(res.body.results[0].server);
    assert.equal(res.body.results[1].status, 'rejected');
    assert.equal(res.body.results[1].http_status, 403);
    assert.equal(res.body.results[2].status, 'conflict');
    assert.ok(res.body.results[2].duplicates.length);
});

test('sync pull returns only the user scope and supports incremental since', async () => {
    await createLead(S.A.exec2, { full_name: 'Not Mine' });
    const pull = await api(S.A.exec1).get('/api/sync/pull');
    assert.equal(pull.status, 200);
    assert.ok(pull.body.data.leads.length >= 1);
    assert.ok(!pull.body.data.leads.some(l => l.full_name === 'Not Mine'));
    const later = await api(S.A.exec1).get(`/api/sync/pull?since=${encodeURIComponent(pull.body.server_time)}`);
    assert.equal(later.body.data.leads.length, 0);
    const boot = await api(S.A.exec1).get('/api/sync/bootstrap');
    assert.equal(boot.body.data.programs.length, 2);
});

test('voice: structured enquiry draft needs consent and never saves a lead', async () => {
    const noConsent = await api(S.A.exec1).post('/api/voice/structure').send({ text: 'Student name is Harleen Gill, phone 98123 45678' });
    assert.equal(noConsent.status, 400);
    const before = await models.Lead.count();
    const res = await api(S.A.exec1).post('/api/voice/structure').send({
        text: 'Student name is Harleen Gill, father Baldev Gill, phone 98123 45678, class 12th, from Khanna, interested in BCA. Aadhaar 1234 5678 9012.',
        recording_consent: true
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.draft.student_name, 'Harleen Gill');
    assert.equal(res.body.data.draft.phone, '9812345678');
    assert.equal(res.body.data.suggestions.program.code, 'BCA');
    assert.ok(!JSON.stringify(res.body).includes('1234 5678 9012'), 'identity number never echoed');
    assert.equal(await models.Lead.count(), before);

    const report = await api(S.A.exec1).post('/api/voice/structure').send({ kind: 'VISIT_REPORT', text: 'Met the principal, 40 students attended, follow up next week.', recording_consent: true });
    assert.equal(report.status, 200);
    assert.ok(report.body.data.summary);
});

test('notifications: list, unread count, mark read; devices register', async () => {
    const { notify } = require('../services/notificationService');
    await notify(S.A.exec1.id, { institution_id: S.A.inst.id, type: 'TEST', title: 'Hello' });
    await notify(S.A.exec1.id, { institution_id: S.A.inst.id, type: 'TEST', title: 'Deduped', dedupe_key: 'k1' });
    await notify(S.A.exec1.id, { institution_id: S.A.inst.id, type: 'TEST', title: 'Deduped', dedupe_key: 'k1' });
    const list = await api(S.A.exec1).get('/api/notifications');
    assert.equal(list.status, 200);
    assert.ok(list.body.unread >= 2);
    assert.equal(list.body.data.filter(n => n.title === 'Deduped').length, 1);
    const other = await api(S.A.exec2).get('/api/notifications');
    assert.ok(!other.body.data.some(n => n.title === 'Hello'));
    const read = await api(S.A.exec1).post('/api/notifications/read').send({ all: true });
    assert.equal(read.status, 200);
    assert.equal((await api(S.A.exec1).get('/api/notifications')).body.unread, 0);
    const dev = await api(S.A.exec1).post('/api/notifications/devices').send({ token: 'synthetic-device-token-123', platform: 'ANDROID' });
    assert.equal(dev.status, 200);
});

test('follow-up reminder job notifies the owner once per due time', async () => {
    const lead = await createLead(S.A.exec2, { next_followup_at: new Date(Date.now() + 10 * 60000).toISOString() });
    const { followupReminders } = require('../services/schedulerService');
    await followupReminders();
    await followupReminders();
    const n = await models.sequelize.query(`SELECT COUNT(*) n FROM notifications WHERE user_id = ${S.A.exec2.id} AND type = 'FOLLOWUP_DUE' AND JSON_EXTRACT(data, '$.lead_id') = ${lead.id}`, { type: 'SELECT' });
    assert.equal(Number(n[0].n), 1);
});

test('lead attachments are encrypted, access-controlled, and served via signed URL', async () => {
    const lead = await createLead(S.A.exec1);
    const png = await require('sharp')({ create: { width: 800, height: 800, channels: 3, background: '#ffffff' } }).png().toBuffer();
    const up = await api(S.A.exec1).post(`/api/documents/lead/${lead.id}`).attach('files', png, { filename: 'note.png', contentType: 'image/png' });
    assert.equal(up.status, 201, JSON.stringify(up.body));
    const docId = up.body.data[0].id;

    const { Document } = require('../models/platform');
    const doc = await Document.findByPk(docId);
    const raw = require('fs').readFileSync(require('path').join(process.env.STORAGE_DIR, doc.storage_key));
    assert.notDeepEqual(raw.subarray(0, 8), png.subarray(0, 8), 'stored encrypted');

    const own = await api(S.A.exec1).get(`/api/documents/${docId}/content`);
    assert.equal(own.status, 200);
    assert.equal(own.headers['content-type'], 'image/png');
    const notMine = await api(S.A.exec2).get(`/api/documents/${docId}/content`);
    assert.equal(notMine.status, 404);
    const otherOrg = await api(S.B.director).get(`/api/documents/${docId}/content`);
    assert.equal(otherOrg.status, 404);

    const signed = await request(app).get(up.body.data[0].url);
    assert.equal(signed.status, 200);
    const tampered = await request(app).get(up.body.data[0].url.replace(/s=[^&]+/, 's=AAAA'));
    assert.equal(tampered.status, 403);
    void token;
});

test('sync push reuses the client_uuid of an online attempt that already succeeded', async () => {
    const clientUuid = 'mobile-uuid-reuse-0001';
    const online = await api(S.A.exec2).post('/api/leads').send({ full_name: 'Retry Synthetic', phone: '9822200077', academic_session_id: S.A.session.id, client_uuid: clientUuid });
    assert.equal(online.status, 201, JSON.stringify(online.body));
    // The phone lost the response and queued the same enquiry offline under a new op id.
    const push = await api(S.A.exec2).post('/api/sync/push').send({ operations: [
        { op_id: 'op-different-0001', entity: 'lead', payload: { full_name: 'Retry Synthetic', phone: '9822200077', academic_session_id: S.A.session.id, client_uuid: clientUuid } }
    ] });
    assert.equal(push.status, 200);
    assert.equal(push.body.results[0].status, 'applied', JSON.stringify(push.body.results));
    assert.equal(await models.Lead.count({ where: { phone: '9822200077' } }), 1);
});
