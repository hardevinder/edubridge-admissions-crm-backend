// Test harness. Points the app at an isolated test database (never the
// development/production DB), migrates it, wipes it, and seeds SYNTHETIC data:
// two institutions so tenant isolation can be asserted.

process.env.NODE_ENV = 'test';
process.env.DB_HOST = process.env.TEST_DB_HOST || '127.0.0.1';
process.env.DB_PORT = process.env.TEST_DB_PORT || '3317';
process.env.DB_NAME = process.env.TEST_DB_NAME || 'edubridge_crm_test';
process.env.DB_USER = process.env.TEST_DB_USER || 'root';
process.env.DB_PASSWORD = process.env.TEST_DB_PASSWORD ?? '';
process.env.JWT_SECRET = 'test-secret-'.padEnd(48, 'x');
process.env.AI_PROVIDER = 'mock';
process.env.EMAIL_MODE = 'disabled';
process.env.SMARTSCAN_WORKER_ENABLED = 'false';
process.env.SCHEDULER_ENABLED = 'false';
process.env.API_RATE_LIMIT_PER_MIN = '100000';
process.env.AI_RATE_LIMIT_PER_MIN = '100000';
process.env.STORAGE_DIR = require('path').join(require('os').tmpdir(), `edubridge-test-storage-${process.pid}`);
process.env.DAILY_BRIEFING_ENABLED = 'false';

if (!/test/i.test(process.env.DB_NAME)) {
    throw new Error(`Refusing to run tests against non-test database "${process.env.DB_NAME}"`);
}

const bcrypt = require('bcryptjs');
const request = require('supertest');
const app = require('../app');
const models = require('../models');
require('../models/platform');
const runner = require('../migrations/runner');

const { sequelize } = models;
const PASSWORD = 'Synthetic#Pass2026';

let seeded = null;

async function resetDatabase() {
    await runner.up(sequelize, { log: () => {} });
    const [tables] = await sequelize.query('SHOW TABLES');
    const names = tables.map(t => Object.values(t)[0]).filter(n => n !== 'schema_migrations');
    await sequelize.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const name of names) await sequelize.query(`TRUNCATE TABLE \`${name}\``);
    await sequelize.query('SET FOREIGN_KEY_CHECKS = 1');
}

async function seed() {
    await resetDatabase();
    const { Institution, Branch, Role, User, AcademicSession, Program, LeadSource } = models;
    const hash = await bcrypt.hash(PASSWORD, 4);

    const roles = {};
    for (const code of ['SUPER_ADMIN', 'DIRECTOR', 'ADMISSION_HEAD', 'COUNSELLOR', 'FIELD_MANAGER', 'FIELD_EXECUTIVE']) {
        roles[code] = await Role.create({ name: code, code, permissions: [] });
    }

    async function org(code) {
        const inst = await Institution.create({ name: `Synthetic College ${code}`, code, is_active: true });
        const branch = await Branch.create({ institution_id: inst.id, name: 'Main', code: 'MAIN' });
        const session = await AcademicSession.create({ institution_id: inst.id, name: '2027-28', start_date: '2027-04-01', end_date: '2028-03-31' });
        const programs = [
            await Program.create({ institution_id: inst.id, name: 'Bachelor of Computer Applications', code: 'BCA' }),
            await Program.create({ institution_id: inst.id, name: 'Bachelor of Commerce', code: 'BCOM' })
        ];
        const sources = [
            await LeadSource.create({ institution_id: inst.id, name: 'School Visit' }),
            await LeadSource.create({ institution_id: inst.id, name: 'Walk-in' })
        ];
        const user = async (role, name) => User.create({
            institution_id: inst.id, branch_id: branch.id, role_id: roles[role].id,
            name, email: `${name.toLowerCase().replace(/\s+/g, '.')}@${code.toLowerCase()}.example.test`,
            password_hash: hash, is_active: true
        });
        return {
            inst, branch, session, programs, sources,
            director: await user('DIRECTOR', `Director ${code}`),
            head: await user('ADMISSION_HEAD', `Head ${code}`),
            counsellor: await user('COUNSELLOR', `Counsellor ${code}`),
            manager: await user('FIELD_MANAGER', `Manager ${code}`),
            exec1: await user('FIELD_EXECUTIVE', `Exec One ${code}`),
            exec2: await user('FIELD_EXECUTIVE', `Exec Two ${code}`)
        };
    }

    const A = await org('ORGA');
    const B = await org('ORGB');
    const superAdmin = await User.create({
        institution_id: null, role_id: roles.SUPER_ADMIN.id, name: 'Super Admin',
        email: 'super@platform.example.test', password_hash: hash, is_active: true
    });

    seeded = { A, B, superAdmin, tokens: {} };
    return seeded;
}

async function token(user, opts = {}) {
    const key = `${user.id}:${opts.mobile ? 'm' : 'w'}`;
    if (!opts.fresh && seeded?.tokens[key]) return seeded.tokens[key];
    const res = await request(app).post('/api/auth/login').send({
        email: user.email, password: PASSWORD,
        ...(opts.mobile ? { device_id: `device-${user.id}-${Date.now()}`, device_name: 'Test phone' } : {})
    });
    if (res.status !== 200) throw new Error(`login failed for ${user.email}: ${res.status} ${JSON.stringify(res.body)}`);
    if (opts.mobile) return res.body;
    seeded.tokens[key] = res.body.token;
    return res.body.token;
}

// Authenticated supertest agent helper: api(user).get('/api/...')
function api(user) {
    const wrap = method => (path) => {
        const r = request(app)[method](path);
        const then = r.then.bind(r);
        let authed = false;
        r.then = async (...args) => {
            if (!authed) { r.set('Authorization', `Bearer ${await token(user)}`); authed = true; }
            return then(...args);
        };
        return r;
    };
    return { get: wrap('get'), post: wrap('post'), patch: wrap('patch'), put: wrap('put'), delete: wrap('delete') };
}

async function createLead(user, overrides = {}) {
    const s = seeded.A.inst.id === user.institution_id ? seeded.A : seeded.B;
    const res = await api(user).post('/api/leads').send({
        full_name: 'Synthetic Student',
        phone: `9${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`,
        academic_session_id: s.session.id,
        ...overrides
    });
    if (res.status !== 201) throw new Error(`createLead failed ${res.status} ${JSON.stringify(res.body)}`);
    return res.body.data;
}

async function close() {
    await sequelize.close();
}

module.exports = { app, request, models, seed, token, api, createLead, close, PASSWORD, sequelize };
