const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { seed, api, close } = require('./helpers');

let S;
before(async () => { S = await seed(); });
after(close);
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

test('expense submit -> manager approve; executive cannot approve; manager cannot approve own', async () => {
    const e = await api(S.A.exec1).post('/api/expenses').send({ expense_date: today(), category: 'TRAVEL', amount: 350.5, distance_km: 42, description: 'Bus fare' });
    assert.equal(e.status, 201);
    assert.equal(e.body.data.status, 'SUBMITTED');

    const execReview = await api(S.A.exec2).post(`/api/expenses/${e.body.data.id}/review`).send({ decision: 'APPROVED' });
    assert.equal(execReview.status, 403);

    const otherOrg = await api(S.B.manager).post(`/api/expenses/${e.body.data.id}/review`).send({ decision: 'APPROVED' });
    assert.equal(otherOrg.status, 404);

    const rejectNoReason = await api(S.A.manager).post(`/api/expenses/${e.body.data.id}/review`).send({ decision: 'REJECTED' });
    assert.equal(rejectNoReason.status, 400);

    const ok = await api(S.A.manager).post(`/api/expenses/${e.body.data.id}/review`).send({ decision: 'APPROVED' });
    assert.equal(ok.status, 200);

    const edit = await api(S.A.exec1).patch(`/api/expenses/${e.body.data.id}`).send({ amount: 999 });
    assert.equal(edit.status, 409);

    const own = await api(S.A.manager).post('/api/expenses').send({ expense_date: today(), category: 'FOOD', amount: 120 });
    const self = await api(S.A.manager).post(`/api/expenses/${own.body.data.id}/review`).send({ decision: 'APPROVED' });
    assert.equal(self.status, 403);
    const director = await api(S.A.director).post(`/api/expenses/${own.body.data.id}/review`).send({ decision: 'APPROVED' });
    assert.equal(director.status, 200);
});

test('future dates, negative amounts and drafts are handled', async () => {
    const future = await api(S.A.exec1).post('/api/expenses').send({ expense_date: '2999-01-01', category: 'TRAVEL', amount: 10 });
    assert.equal(future.status, 400);
    const negative = await api(S.A.exec1).post('/api/expenses').send({ expense_date: today(), category: 'TRAVEL', amount: -5 });
    assert.equal(negative.status, 400);
    const draft = await api(S.A.exec1).post('/api/expenses').send({ expense_date: today(), category: 'PRINTING', amount: 80, status: 'DRAFT' });
    assert.equal(draft.status, 201);
    const managerList = await api(S.A.manager).get('/api/expenses');
    assert.ok(!managerList.body.data.some(x => x.id === draft.body.data.id), 'drafts are private');
    const del = await api(S.A.exec1).delete(`/api/expenses/${draft.body.data.id}`);
    assert.equal(del.status, 200);
});

test('rejected expense can be edited and resubmitted; bulk review', async () => {
    const e = await api(S.A.exec2).post('/api/expenses').send({ expense_date: today(), category: 'FOOD', amount: 200 });
    await api(S.A.manager).post(`/api/expenses/${e.body.data.id}/review`).send({ decision: 'REJECTED', remarks: 'Attach receipt' });
    const fix = await api(S.A.exec2).patch(`/api/expenses/${e.body.data.id}`).send({ amount: 180 });
    assert.equal(fix.body.data.status, 'SUBMITTED');
    const bulk = await api(S.A.manager).post('/api/expenses/bulk-review').send({ ids: [e.body.data.id], decision: 'APPROVED' });
    assert.equal(bulk.status, 200);
    const list = await api(S.A.exec2).get('/api/expenses');
    assert.equal(list.body.data[0].status, 'APPROVED');
    assert.ok(list.body.totals.APPROVED.amount >= 180);
});

test('targets: manager sets team & individual targets; executive sees progress; scope enforced', async () => {
    const t1 = await api(S.A.manager).post('/api/field-targets').send({ executive_id: S.A.exec1.id, metric: 'ENQUIRIES', period_start: today(), period_end: today(), target_value: 10 });
    assert.equal(t1.status, 201);
    const t2 = await api(S.A.manager).post('/api/field-targets').send({ metric: 'VISITS', period_start: today(), period_end: today(), target_value: 20 });
    assert.equal(t2.status, 201);
    const outside = await api(S.A.manager).post('/api/field-targets').send({ executive_id: S.B.exec1.id, metric: 'VISITS', period_start: today(), period_end: today(), target_value: 5 });
    assert.equal(outside.status, 403);
    const exec = await api(S.A.exec1).post('/api/field-targets').send({ metric: 'VISITS', period_start: today(), period_end: today(), target_value: 5 });
    assert.equal(exec.status, 403);

    await api(S.A.exec1).post('/api/leads').send({ full_name: 'Target Synthetic', phone: '9876522222', academic_session_id: S.A.session.id });
    const mine = await api(S.A.exec1).get('/api/field-targets?active=true');
    assert.equal(mine.status, 200);
    const p = mine.body.progress.find(x => x.metric === 'ENQUIRIES');
    assert.equal(p.achieved, 1);
    assert.equal(p.progress, 10);
    assert.ok(!mine.body.data.some(x => x.executive_id === S.A.exec2.id));

    const bad = await api(S.A.manager).post('/api/field-targets').send({ metric: 'VISITS', period_start: '2027-02-01', period_end: '2027-01-01', target_value: 5 });
    assert.equal(bad.status, 400);
});
