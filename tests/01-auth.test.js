const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { request, app, seed, token, api, close, PASSWORD } = require('./helpers');

let S;
before(async () => { S = await seed(); });
after(close);

test('web login keeps the original response shape (no refresh token)', async () => {
    const res = await request(app).post('/api/auth/login').send({ email: S.A.exec1.email, password: PASSWORD });
    assert.equal(res.status, 200);
    assert.ok(res.body.token);
    assert.equal(res.body.refresh_token, undefined);
    assert.equal(res.body.user.role, 'FIELD_EXECUTIVE');
    assert.ok(res.body.capabilities.permissions.includes('smartscan.use'));
});

test('wrong password is rejected', async () => {
    const res = await request(app).post('/api/auth/login').send({ email: S.A.exec1.email, password: 'nope-nope-nope' });
    assert.equal(res.status, 401);
});

test('mobile login returns a rotating refresh token; reuse revokes the family', async () => {
    const login = await token(S.A.manager, { mobile: true });
    assert.ok(login.refresh_token);
    assert.equal(login.user.role, 'FIELD_MANAGER');

    const r1 = await request(app).post('/api/auth/refresh').send({ refresh_token: login.refresh_token });
    assert.equal(r1.status, 200);
    assert.notEqual(r1.body.refresh_token, login.refresh_token);

    // Re-using the rotated token is treated as theft: whole family revoked.
    const reuse = await request(app).post('/api/auth/refresh').send({ refresh_token: login.refresh_token });
    assert.equal(reuse.status, 401);
    const r2 = await request(app).post('/api/auth/refresh').send({ refresh_token: r1.body.refresh_token });
    assert.equal(r2.status, 401);
});

test('logout revokes the refresh token', async () => {
    const login = await token(S.A.exec2, { mobile: true });
    const out = await request(app).post('/api/auth/logout').set('Authorization', `Bearer ${login.token}`).send({ refresh_token: login.refresh_token });
    assert.equal(out.status, 200);
    const r = await request(app).post('/api/auth/refresh').send({ refresh_token: login.refresh_token });
    assert.equal(r.status, 401);
});

test('me returns role capabilities', async () => {
    const res = await api(S.A.manager).get('/api/auth/me');
    assert.equal(res.status, 200);
    assert.ok(res.body.capabilities.permissions.includes('expenses.approve'));
});

test('unauthenticated access is refused', async () => {
    for (const path of ['/api/leads', '/api/smartscan/jobs', '/api/expenses', '/api/field/team', '/api/sync/pull']) {
        const res = await request(app).get(path);
        assert.equal(res.status, 401, path);
    }
});
