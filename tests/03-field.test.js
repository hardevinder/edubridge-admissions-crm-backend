const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { seed, api, createLead, close, models } = require('./helpers');

let S;
before(async () => { S = await seed(); });
after(close);

test('visit check-in -> check-out with duration, location optional', async () => {
    const ci = await api(S.A.exec1).post('/api/field/visits/check-in').send({
        organization_name: 'Synthetic Public School', organization_type: 'SCHOOL', lat: 30.9, lng: 75.85, accuracy_m: 12, client_uuid: 'visit-uuid-0001'
    });
    assert.equal(ci.status, 201);
    assert.equal(ci.body.data.visit_status, 'CHECKED_IN');

    const replay = await api(S.A.exec1).post('/api/field/visits/check-in').send({ organization_name: 'Synthetic Public School', client_uuid: 'visit-uuid-0001' });
    assert.equal(replay.body.replayed, true);

    const second = await api(S.A.exec1).post('/api/field/visits/check-in').send({ organization_name: 'Another School' });
    assert.equal(second.status, 409);

    const bad = await api(S.A.exec1).post(`/api/field/visits/${ci.body.data.id}/check-out`).send({ outcome: 'FOLLOWUP_REQUIRED' });
    assert.equal(bad.status, 400);

    const co = await api(S.A.exec1).post(`/api/field/visits/${ci.body.data.id}/check-out`).send({
        outcome: 'POSITIVE', students_interacted: 45, remarks: 'Met principal; career talk for class 12 done.'
    });
    assert.equal(co.status, 200);
    assert.equal(co.body.data.visit_status, 'COMPLETED');
    assert.ok(co.body.data.duration_minutes >= 0);

    const other = await api(S.A.exec2).post(`/api/field/visits/${ci.body.data.id}/check-out`).send({ outcome: 'POSITIVE' });
    assert.equal(other.status, 404);
});

test('check-in from a planned activity marks the plan in progress, check-out completes it', async () => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const plan = await api(S.A.exec1).post('/api/field-planner').send({
        activity_date: today, start_time: '10:00', activity_type: 'SCHOOL_VISIT',
        organization_name: 'Planned Synthetic School', expected_enquiries: 5
    });
    assert.equal(plan.status, 201, JSON.stringify(plan.body));
    const ci = await api(S.A.exec1).post('/api/field/visits/check-in').send({ plan_id: plan.body.data.id });
    assert.equal(ci.status, 201, JSON.stringify(ci.body));
    assert.equal(ci.body.data.organization_name, 'Planned Synthetic School');
    const co = await api(S.A.exec1).post(`/api/field/visits/${ci.body.data.id}/check-out`).send({ outcome: 'COMPLETED', enquiries_collected: 3 });
    assert.equal(co.status, 200);
    const Plan = require('../models/FieldActivityPlan');
    const p = await Plan.findByPk(plan.body.data.id);
    assert.equal(p.status, 'COMPLETED');
    assert.equal(p.actual_enquiries, 3);
});

test('visit list is scoped; manager sees team; other org sees nothing', async () => {
    const mine = await api(S.A.exec1).get('/api/field/visits');
    assert.ok(mine.body.data.length >= 2);
    const exec2 = await api(S.A.exec2).get('/api/field/visits');
    assert.equal(exec2.body.data.length, 0);
    const team = await api(S.A.manager).get('/api/field/visits');
    assert.equal(team.body.data.length, mine.body.data.length);
    const orgB = await api(S.B.manager).get('/api/field/visits');
    assert.equal(orgB.body.data.length, 0);
    const orgBdetail = await api(S.B.manager).get(`/api/field/visits/${mine.body.data[0].id}`);
    assert.equal(orgBdetail.status, 404);
});

test('team, performance, daily report, regional analytics and follow-up monitor', async () => {
    await createLead(S.A.exec1, { city: 'Ludhiana', next_followup_at: new Date(Date.now() - 7200000).toISOString() });
    await createLead(S.A.exec2, { city: 'Jalandhar' });

    const team = await api(S.A.manager).get('/api/field/team');
    assert.equal(team.status, 200);
    assert.equal(team.body.data.length, 2);
    const e1 = team.body.data.find(e => e.id === S.A.exec1.id);
    assert.ok(e1.visits >= 2);
    assert.ok(e1.enquiries >= 1);

    const forbidden = await api(S.A.exec1).get('/api/field/team');
    assert.equal(forbidden.status, 403);

    const perf = await api(S.A.exec1).get('/api/field/performance');
    assert.equal(perf.status, 200);
    assert.ok(perf.body.data.totals.enquiries >= 1);
    assert.equal(perf.body.data.followups.overdue, 1);

    const perfOther = await api(S.A.manager).get(`/api/field/performance?executive_id=${S.B.exec1.id}`);
    assert.equal(perfOther.status, 404);

    const report = await api(S.A.exec1).get('/api/field/reports/daily');
    assert.equal(report.status, 200);
    assert.ok(report.body.data.summary.visits >= 2);

    const summary = await api(S.A.exec1).post('/api/field/reports/daily/summary').send({ notes: 'Good day overall' });
    assert.equal(summary.status, 200);
    assert.equal(summary.body.data.advisory, true);
    assert.ok(summary.body.data.summary.length > 10);

    const regional = await api(S.A.manager).get('/api/field/analytics/regional');
    assert.equal(regional.status, 200);
    assert.ok(regional.body.data.by_city.find(r => r.region === 'Ludhiana'));

    const monitor = await api(S.A.manager).get('/api/field/followups/monitor');
    assert.equal(monitor.status, 200);
    assert.equal(monitor.body.data.overdue.length, 1);
    assert.equal(monitor.body.data.by_executive[0].executive.id, S.A.exec1.id);
});

test('visit AI summary works with the rule-based fallback and is stored', async () => {
    const visits = await api(S.A.exec1).get('/api/field/visits');
    const done = visits.body.data.find(v => v.remarks);
    const res = await api(S.A.exec1).post(`/api/field/visits/${done.id}/summary`);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.advisory, true);
    const FieldVisit = require('../models/FieldVisit');
    assert.ok((await FieldVisit.findByPk(done.id)).ai_summary);
});

test('legacy field dashboard and visit creation still work', async () => {
    const dash = await api(S.A.manager).get('/api/field/dashboard');
    assert.equal(dash.status, 200);
    assert.ok(dash.body.data.summary.total_visits >= 2);
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const legacy = await api(S.A.exec2).post('/api/field/visits').send({
        organization_name: 'Legacy Report School', organization_type: 'SCHOOL', outcome: 'COMPLETED', visit_date: today, students_interacted: 10
    });
    assert.equal(legacy.status, 201);
    assert.equal(legacy.body.data.visit_status, 'COMPLETED');
    void models;
});

test('plan visit from an institution: manager can choose the executive; executives always plan for themselves', async () => {
    const tomorrow = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(Date.now() + 86400000));
    const org = await api(S.A.manager).post('/api/outreach').send({
        name: 'Synthetic Planning School', organization_type: 'SCHOOL', city: 'Ludhiana', assigned_to: S.A.exec1.id
    });
    assert.equal(org.status, 201, JSON.stringify(org.body));
    const id = org.body.data.id;
    const plan = (user, extra = {}) => api(user).post(`/api/outreach/${id}/plan-visit`).send({ activity_date: tomorrow, start_time: '10:00', ...extra });

    const byDefault = await plan(S.A.manager);
    assert.equal(byDefault.status, 201, JSON.stringify(byDefault.body));
    assert.equal(byDefault.body.data.executive_id, S.A.exec1.id);

    const chosen = await plan(S.A.manager, { executive_id: S.A.exec2.id });
    assert.equal(chosen.status, 201);
    assert.equal(chosen.body.data.executive_id, S.A.exec2.id);

    const otherOrg = await plan(S.A.manager, { executive_id: S.B.exec1.id });
    assert.equal(otherOrg.status, 400);

    const notExecutive = await plan(S.A.manager, { executive_id: S.A.counsellor.id });
    assert.equal(notExecutive.status, 400);

    const own = await plan(S.A.exec1, { executive_id: S.A.exec2.id });
    assert.equal(own.status, 201);
    assert.equal(own.body.data.executive_id, S.A.exec1.id);
});
