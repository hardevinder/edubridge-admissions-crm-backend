const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { seed, api, createLead, close, models } = require('./helpers');

let S;
before(async () => { S = await seed(); });
after(close);

test('field executive sees only own enquiries; manager sees team; other org sees none', async () => {
    const mine = await createLead(S.A.exec1, { full_name: 'Aarav Synthetic' });
    await createLead(S.A.exec2, { full_name: 'Bani Synthetic' });

    const own = await api(S.A.exec1).get('/api/leads');
    assert.equal(own.status, 200);
    assert.deepEqual(own.body.data.map(l => l.id), [mine.id]);

    const team = await api(S.A.manager).get('/api/leads');
    assert.equal(team.status, 200);
    assert.equal(team.body.data.length, 2);

    const other = await api(S.B.manager).get('/api/leads');
    assert.equal(other.body.data.length, 0);

    const peek = await api(S.A.exec2).get(`/api/leads/${mine.id}`);
    assert.equal(peek.status, 404);
    const cross = await api(S.B.director).get(`/api/leads/${mine.id}`);
    assert.equal(cross.status, 404);
});

test('duplicate phone is detected and can be explicitly overridden', async () => {
    const first = await createLead(S.A.exec1, { phone: '9876500001' });
    const dup = await api(S.A.exec2).post('/api/leads').send({
        full_name: 'Dup Synthetic', phone: '+91 98765-00001', academic_session_id: S.A.session.id
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.code, 'DUPLICATE_LEAD');
    assert.equal(dup.body.duplicates[0].id, first.id);

    const forced = await api(S.A.exec2).post('/api/leads').send({
        full_name: 'Dup Synthetic', phone: '9876500001', academic_session_id: S.A.session.id, allow_duplicate: true
    });
    assert.equal(forced.status, 201);
    // Same phone in another institution is not a duplicate (tenant isolation).
    const otherOrg = await api(S.B.exec1).post('/api/leads').send({
        full_name: 'Other Org', phone: '9876500001', academic_session_id: S.B.session.id
    });
    assert.equal(otherOrg.status, 201);
});

test('client_uuid makes offline creates idempotent', async () => {
    const body = { full_name: 'Offline Synthetic', phone: '9876500002', academic_session_id: S.A.session.id, client_uuid: 'offline-uuid-0001' };
    const a = await api(S.A.exec1).post('/api/leads').send(body);
    const b = await api(S.A.exec1).post('/api/leads').send(body);
    assert.equal(a.status, 201);
    assert.equal(b.status, 200);
    assert.equal(b.body.replayed, true);
    assert.equal(a.body.data.id, b.body.data.id);
});

test('Idempotency-Key replays the stored response', async () => {
    const send = () => api(S.A.exec1).post('/api/leads').set('Idempotency-Key', 'idem-key-000001')
        .send({ full_name: 'Idem Synthetic', phone: '9876500003', academic_session_id: S.A.session.id });
    const a = await send();
    const b = await send();
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.equal(b.headers['idempotent-replayed'], 'true');
    assert.equal(a.body.data.id, b.body.data.id);
});

test('executive can work own enquiry but cannot mark ADMITTED', async () => {
    const lead = await createLead(S.A.exec1);
    const f = await api(S.A.exec1).post(`/api/leads/${lead.id}/followups`).send({ type: 'CALL', remarks: 'Spoke to parent', next_followup_at: new Date(Date.now() + 86400000).toISOString() });
    assert.equal(f.status, 201);
    const s = await api(S.A.exec1).patch(`/api/leads/${lead.id}/status`).send({ status: 'INTERESTED' });
    assert.equal(s.status, 200);
    const admitted = await api(S.A.exec1).patch(`/api/leads/${lead.id}/status`).send({ status: 'ADMITTED' });
    assert.equal(admitted.status, 403);
    const d = await api(S.A.exec1).patch(`/api/leads/${lead.id}/details`).send({ district: 'Ludhiana', mother_name: 'Synthetic Mother' });
    assert.equal(d.status, 200);
    assert.equal(d.body.data.district, 'Ludhiana');
});

test('manager re-assigns field owner only within team', async () => {
    const lead = await createLead(S.A.exec1);
    const ok = await api(S.A.manager).patch(`/api/leads/${lead.id}/field-owner`).send({ field_owner_id: S.A.exec2.id });
    assert.equal(ok.status, 200);
    const visible = await api(S.A.exec2).get(`/api/leads/${lead.id}`);
    assert.equal(visible.status, 200);
    const outside = await api(S.A.manager).patch(`/api/leads/${lead.id}/field-owner`).send({ field_owner_id: S.B.exec1.id });
    assert.equal(outside.status, 403);
    const execTry = await api(S.A.exec1).patch(`/api/leads/${lead.id}/field-owner`).send({ field_owner_id: S.A.exec1.id });
    assert.equal(execTry.status, 403);
    let audits = 0;
    for (let i = 0; i < 20 && !audits; i++) {
        const audit = await models.sequelize.query("SELECT COUNT(*) n FROM audit_logs WHERE action = 'lead.reassign_field_owner'", { type: 'SELECT' });
        audits = Number(audit[0].n);
        if (!audits) await new Promise(r => setTimeout(r, 50));
    }
    assert.ok(audits >= 1);
    // Notifications are sent asynchronously after the response; allow a moment.
    let notes = 0;
    for (let i = 0; i < 20 && !notes; i++) {
        const note = await models.sequelize.query(`SELECT COUNT(*) n FROM notifications WHERE user_id = ${S.A.exec2.id} AND type = 'LEAD_ASSIGNED'`, { type: 'SELECT' });
        notes = Number(note[0].n);
        if (!notes) await new Promise(r => setTimeout(r, 50));
    }
    assert.ok(notes >= 1);
});

test('manager can allocate a counsellor for a team enquiry', async () => {
    const lead = await createLead(S.A.exec1);
    const res = await api(S.A.manager).patch(`/api/leads/${lead.id}/assign`).send({ assigned_to: S.A.counsellor.id });
    assert.equal(res.status, 200);
});

test('list supports search, sort and follow-up filters', async () => {
    await createLead(S.A.exec1, { full_name: 'Zoya Searchable', next_followup_at: new Date(Date.now() - 3600000).toISOString() });
    const res = await api(S.A.exec1).get('/api/leads?search=Zoya&sort=full_name');
    assert.equal(res.status, 200);
    assert.equal(res.body.data[0].full_name, 'Zoya Searchable');
    const overdue = await api(S.A.exec1).get('/api/leads?followup=overdue');
    assert.ok(overdue.body.data.some(l => l.full_name === 'Zoya Searchable'));
});

test('field manager masters include counsellors for allocation; executives get none', async () => {
    const fm = await api(S.A.manager).get('/api/masters');
    assert.equal(fm.status, 200);
    assert.ok(fm.body.data.counsellors.some(c => c.id === S.A.counsellor.id), JSON.stringify(fm.body.data.counsellors));
    assert.ok(fm.body.data.programs.length > 0);
    const fe = await api(S.A.exec1).get('/api/masters');
    assert.equal(fe.body.data.counsellors.length, 0);
    assert.ok(!fe.body.data.counsellors.some(c => c.id === S.B.counsellor.id));
});

test('lead detail includes the field owner', async () => {
    const lead = await createLead(S.A.exec1, { full_name: 'Owner Synthetic', phone: '9811188001' });
    const res = await api(S.A.manager).get(`/api/leads/${lead.id}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.fieldOwner.id, S.A.exec1.id);
});
