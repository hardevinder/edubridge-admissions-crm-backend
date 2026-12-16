// Smoke tests for pre-existing endpoints: they must keep working for the
// roles that used them before the modernisation.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { seed, api, request, app, createLead, close } = require('./helpers');

let S;
before(async () => { S = await seed(); });
after(close);

test('health and root', async () => {
    assert.equal((await request(app).get('/')).status, 200);
    assert.equal((await request(app).get('/api/health')).status, 200);
});

test('existing GET endpoints keep answering for their roles', async () => {
    await createLead(S.A.counsellor);
    const cases = [
        [S.A.director, '/api/dashboard'],
        [S.A.counsellor, '/api/dashboard'],
        [S.A.counsellor, '/api/leads'],
        [S.A.counsellor, '/api/leads/pending-followups'],
        [S.A.exec1, '/api/masters'],
        [S.A.manager, '/api/masters'],
        [S.A.manager, '/api/field/dashboard'],
        [S.A.exec1, '/api/field-planner'],
        [S.A.manager, '/api/field-planner/executives'],
        [S.A.exec1, '/api/outreach'],
        [S.A.exec1, '/api/outreach/options'],
        [S.A.exec1, '/api/qr-registration'],
        [S.A.director, '/api/marketing/dashboard'],
        [S.A.director, '/api/admission-targets/dashboard'],
        [S.A.director, '/api/email-campaigns'],
        [S.A.director, '/api/calls/summary'],
        [S.superAdmin, '/api/admin/dashboard'],
        [S.superAdmin, '/api/admin/users']
    ];
    for (const [user, path] of cases) {
        const res = await api(user).get(path);
        assert.equal(res.status, 200, `${path} as ${user.name}: ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
    }
});

test('role guards that existed before still deny', async () => {
    assert.equal((await api(S.A.exec1).get('/api/dashboard')).status, 403);
    assert.equal((await api(S.A.exec1).get('/api/marketing/dashboard')).status, 403);
    assert.equal((await api(S.A.counsellor).get('/api/field/team')).status, 403);
    assert.equal((await api(S.A.director).get('/api/admin/users')).status, 403);
});

test('counsellor still sees only assigned leads', async () => {
    await createLead(S.A.exec1, { full_name: 'Exec Created' });
    const res = await api(S.A.counsellor).get('/api/leads');
    assert.ok(!res.body.data.some(l => l.full_name === 'Exec Created'));
});

test('invalid JSON body returns 400, not 500', async () => {
    const res = await request(app).post('/api/auth/login').set('Content-Type', 'application/json').send('{bad json');
    assert.equal(res.status, 400);
});
