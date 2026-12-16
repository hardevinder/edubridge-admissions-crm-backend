const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { seed, api, close, models, createLead } = require('./helpers');
const { generate } = require('../scripts/generate-synthetic-registers');
const worker = require('../services/smartscan/worker');

let S;
let REG;
const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eb-fixtures-'));
process.env.SYNTHETIC_FIXTURE_DIR = fixtureDir;

before(async () => {
    S = await seed();
    REG = await generate({ records: 30, rowsPerPage: 25, errorRate: 0.1, outDir: fs.mkdtempSync(path.join(os.tmpdir(), 'eb-reg-')), fixtureDir });
});
after(close);

const csv = [
    'Name of Student,Father Name,Mobile No,Class,City,Course,Remarks',
    'Aarav Synthetic,Rajesh Synthetic,9811100001,12th,Ludhiana,BCA,Keen on coding',
    'Bani Synthetic,Sukhdev Synthetic,9811100002,12th,Moga,B.Com,',
    'Bad Phone,,12345,12th,Khanna,,',
    'Dup Phone,,9811100001,11th,Khanna,,Same number as row 1',
    ',,,,,,'
].join('\n');

test('CSV student list -> review -> executive needs approval -> manager approves -> leads created once', async () => {
    const res = await api(S.A.exec1).post('/api/smartscan/jobs').field('document_type', 'STUDENT_LIST').field('title', 'Synthetic list')
        .attach('files', Buffer.from(csv), { filename: 'students.csv', contentType: 'text/csv' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const jobId = res.body.data.id;
    assert.equal(res.body.data.status, 'REVIEW');
    assert.equal(res.body.data.records_extracted, 4);

    const recs = (await api(S.A.exec1).get(`/api/smartscan/jobs/${jobId}/records?limit=50`)).body.data;
    const byName = n => recs.find(r => r.data.student_name === n);
    assert.equal(byName('Aarav Synthetic').data.phone, '9811100001');
    assert.equal(byName('Aarav Synthetic').data.interested_course, 'BCA');
    assert.equal(byName('Bad Phone').validation.valid, false);
    assert.equal(byName('Dup Phone').duplicate_reason, 'DUPLICATE_IN_BATCH');

    // Invalid records cannot be verified.
    const v = await api(S.A.exec1).patch(`/api/smartscan/jobs/${jobId}/records/${byName('Bad Phone').id}`).send({ status: 'VERIFIED' });
    assert.equal(v.status, 422);
    // Correct it, then verify.
    const fix = await api(S.A.exec1).patch(`/api/smartscan/jobs/${jobId}/records/${byName('Bad Phone').id}`).send({ data: { phone: '98111 00003' }, status: 'VERIFIED' });
    assert.equal(fix.status, 200, JSON.stringify(fix.body));
    assert.equal(fix.body.data.corrections, 1);

    const bulk = await api(S.A.exec1).patch(`/api/smartscan/jobs/${jobId}/records`).send({ record_ids: [byName('Aarav Synthetic').id, byName('Bani Synthetic').id, byName('Dup Phone').id], status: 'VERIFIED' });
    assert.equal(bulk.status, 200);

    // Nothing imported yet.
    assert.equal(await models.Lead.count({ where: { institution_id: S.A.inst.id } }), 0);

    const direct = await api(S.A.exec1).post(`/api/smartscan/jobs/${jobId}/import`).send({ all_verified: true });
    assert.equal(direct.status, 403);
    assert.equal(direct.body.code, 'APPROVAL_REQUIRED');

    const submit = await api(S.A.exec1).post(`/api/smartscan/jobs/${jobId}/submit`);
    assert.equal(submit.status, 200);
    const execApprove = await api(S.A.exec1).post(`/api/smartscan/jobs/${jobId}/approval`).send({ decision: 'APPROVE' });
    assert.equal(execApprove.status, 403);
    const otherOrg = await api(S.B.manager).post(`/api/smartscan/jobs/${jobId}/approval`).send({ decision: 'APPROVE' });
    assert.equal(otherOrg.status, 404);

    const approve = await api(S.A.manager).post(`/api/smartscan/jobs/${jobId}/approval`).send({ decision: 'APPROVE', defaults: { academic_session_id: S.A.session.id } });
    assert.equal(approve.status, 200, JSON.stringify(approve.body));
    // Aarav, Bani, fixed Bad Phone imported; Dup Phone (same phone as Aarav) is now a CRM duplicate -> skipped
    const s = approve.body.data.summary;
    assert.equal(s.imported + s.skipped, 4);
    assert.ok(s.imported >= 3);

    const leads = await models.Lead.findAll({ where: { institution_id: S.A.inst.id } });
    const aarav = leads.find(l => l.full_name === 'Aarav Synthetic');
    assert.ok(aarav);
    assert.equal(aarav.created_by, S.A.exec1.id);
    assert.equal(aarav.field_owner_id, S.A.exec1.id);
    assert.equal(aarav.program_id, S.A.programs[0].id, 'course BCA matched to programme');
    assert.match(aarav.remarks, /SmartScan job/);

    // Retrying the import never duplicates.
    const again = await api(S.A.manager).post(`/api/smartscan/jobs/${jobId}/import`).send({ all_verified: true });
    assert.ok([200, 400].includes(again.status));
    assert.equal(await models.Lead.count({ where: { institution_id: S.A.inst.id } }), leads.length);

    // The executive sees the imported enquiries in "My enquiries".
    const mine = await api(S.A.exec1).get('/api/leads?limit=50');
    assert.ok(mine.body.data.some(l => l.full_name === 'Aarav Synthetic'));
});

test('image register -> background worker -> flagged records -> correct -> import (manager direct)', async () => {
    let req = api(S.A.manager).post('/api/smartscan/jobs').field('document_type', 'REGISTER').field('authorization_confirmed', 'true').field('academic_session_id', String(S.A.session.id));
    for (const p of REG.pages) req = req.attach('files', fs.readFileSync(p.file), { filename: path.basename(p.file), contentType: 'image/png' });
    const res = await req;
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.data.status, 'QUEUED');
    const jobId = res.body.data.id;

    await worker.drain(60000);

    const job = (await api(S.A.manager).get(`/api/smartscan/jobs/${jobId}`)).body.data;
    assert.equal(job.status, 'REVIEW', JSON.stringify(job));
    assert.equal(job.processed_pages, 2, JSON.stringify(job.pages.map(p => [p.status, p.error_message])));
    assert.equal(job.records_extracted, 30);
    assert.ok(job.pages[0].image_url.includes('/api/documents/'));

    const issues = (await api(S.A.manager).get(`/api/smartscan/jobs/${jobId}/records?filter=issues&limit=100`)).body;
    assert.ok(issues.pagination.total > 0, 'noise produces flagged records');

    // Correct every record back to ground truth, then verify all.
    const all = (await api(S.A.manager).get(`/api/smartscan/jobs/${jobId}/records?limit=100`)).body.data;
    for (const r of all) {
        const truth = REG.truth[r.row_number - 1];
        const diff = {};
        for (const [k, val] of Object.entries(truth)) if (r.data[k] !== (val ?? null) && val != null) diff[k] = val;
        if (Object.keys(diff).length) {
            const u = await api(S.A.manager).patch(`/api/smartscan/jobs/${jobId}/records/${r.id}`).send({ data: diff });
            assert.equal(u.status, 200);
        }
    }
    const verify = await api(S.A.manager).patch(`/api/smartscan/jobs/${jobId}/records`).send({ all: true, status: 'VERIFIED' });
    assert.equal(verify.status, 200);

    const imp = await api(S.A.manager).post(`/api/smartscan/jobs/${jobId}/import`).send({ all_verified: true });
    assert.equal(imp.status, 200, JSON.stringify(imp.body));
    const total = imp.body.data.summary.imported + imp.body.data.summary.skipped;
    assert.equal(total, 30 - imp.body.data.summary.not_verified);

    const finalJob = (await api(S.A.manager).get(`/api/smartscan/jobs/${jobId}`)).body.data;
    assert.ok(finalJob.records_corrected > 0);
    assert.ok(['COMPLETED', 'REVIEW'].includes(finalJob.status));

    // AI usage was logged for each page.
    const usage = await models.sequelize.query(`SELECT COUNT(*) n FROM ai_usage_logs WHERE job_id = ${jobId}`, { type: 'SELECT' });
    assert.equal(Number(usage[0].n), 2);
});

test('register uploads require institutional authorisation confirmation', async () => {
    const res = await api(S.A.exec1).post('/api/smartscan/jobs').field('document_type', 'REGISTER')
        .attach('files', fs.readFileSync(REG.pages[0].file), { filename: 'p.png', contentType: 'image/png' });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'AUTHORIZATION_REQUIRED');
});

test('file type is verified by content, not extension', async () => {
    const res = await api(S.A.exec1).post('/api/smartscan/jobs').field('document_type', 'ENQUIRY_FORM')
        .attach('files', Buffer.from('#!/bin/sh\necho pwned\n\0\0\0'), { filename: 'form.jpg', contentType: 'image/jpeg' });
    assert.equal(res.status, 415);
});

test('identity documents: server upload refused, on-device flow disabled by default', async () => {
    const up = await api(S.A.exec1).post('/api/smartscan/jobs').field('document_type', 'IDENTITY')
        .attach('files', fs.readFileSync(REG.pages[0].file), { filename: 'id.png', contentType: 'image/png' });
    assert.equal(up.status, 400);
    const draft = await api(S.A.exec1).post('/api/smartscan/identity').send({});
    assert.equal(draft.status, 403);
    assert.equal(draft.body.code, 'IDENTITY_DISABLED');
});

test('jobs are isolated per executive / team / institution; cancel and retry', async () => {
    const res = await api(S.A.exec2).post('/api/smartscan/jobs').field('document_type', 'ENQUIRY_FORM')
        .attach('files', fs.readFileSync(REG.pages[1].file), { filename: 'p.png', contentType: 'image/png' });
    assert.equal(res.status, 201);
    const id = res.body.data.id;
    assert.equal((await api(S.A.exec1).get(`/api/smartscan/jobs/${id}`)).status, 404);
    assert.equal((await api(S.B.manager).get(`/api/smartscan/jobs/${id}`)).status, 404);
    assert.equal((await api(S.A.manager).get(`/api/smartscan/jobs/${id}`)).status, 200);

    const cancel = await api(S.A.exec2).post(`/api/smartscan/jobs/${id}/cancel`);
    assert.equal(cancel.status, 200);
    assert.equal(cancel.body.data.status, 'CANCELLED');
    const retry = await api(S.A.exec2).post(`/api/smartscan/jobs/${id}/retry`);
    assert.equal(retry.status, 200);
    await worker.drain(30000);
    const job = (await api(S.A.exec2).get(`/api/smartscan/jobs/${id}`)).body.data;
    assert.equal(job.status, 'REVIEW');
});

test('single form scan returns a draft but never creates a lead', async () => {
    const before = await models.Lead.count();
    const res = await api(S.A.exec1).post('/api/smartscan/form').field('document_type', 'ENQUIRY_FORM')
        .attach('files', fs.readFileSync(REG.pages[1].file), { filename: 'form.png', contentType: 'image/png' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.review_required, true);
    assert.ok(res.body.data.draft.student_name);
    assert.equal(await models.Lead.count(), before);
});

test('templates and column mapping', async () => {
    const t = await api(S.A.exec1).post('/api/smartscan/templates').send({ name: 'Synthetic School Register', column_mapping: { 'Name of Student': 'student_name', 'Mob': 'phone' } });
    assert.equal(t.status, 201);
    const list = await api(S.A.exec1).get('/api/smartscan/templates');
    assert.ok(list.body.data.some(x => x.name === 'Synthetic School Register'));

    const csv2 = 'Pupil,Mob\nGurleen Synthetic,9811100099\n';
    const job = await api(S.A.exec1).post('/api/smartscan/jobs').field('document_type', 'STUDENT_LIST')
        .attach('files', Buffer.from(csv2), { filename: 'x.csv', contentType: 'text/csv' });
    let recs = (await api(S.A.exec1).get(`/api/smartscan/jobs/${job.body.data.id}/records`)).body.data;
    assert.equal(recs[0].data.student_name, null, '"Pupil" is not auto-mapped');
    const m = await api(S.A.exec1).put(`/api/smartscan/jobs/${job.body.data.id}/mapping`).send({ mapping: { Pupil: 'student_name', Mob: 'phone' } });
    assert.equal(m.status, 200);
    recs = (await api(S.A.exec1).get(`/api/smartscan/jobs/${job.body.data.id}/records`)).body.data;
    assert.equal(recs[0].data.student_name, 'Gurleen Synthetic');
});

test('quota limits are enforced', async () => {
    const { saveSettings } = require('../services/aiSettingsService');
    await saveSettings(S.B.inst.id, { monthly_page_limit: 0 }, S.B.director.id);
    const res = await api(S.B.exec1).post('/api/smartscan/jobs').field('document_type', 'ENQUIRY_FORM')
        .attach('files', fs.readFileSync(REG.pages[1].file), { filename: 'p.png', contentType: 'image/png' });
    assert.equal(res.status, 429);
    assert.equal(res.body.code, 'AI_QUOTA_EXCEEDED');
});

test('duplicate update requires manager + explicit confirmation', async () => {
    const existing = await createLead(S.A.exec1, { full_name: 'Existing Synthetic', phone: '9811100777' });
    const job = await api(S.A.manager).post('/api/smartscan/jobs').field('document_type', 'STUDENT_LIST')
        .attach('files', Buffer.from('Name,Mobile,District\nExisting Synthetic,9811100777,Moga\n'), { filename: 'd.csv', contentType: 'text/csv' });
    const id = job.body.data.id;
    const rec = (await api(S.A.manager).get(`/api/smartscan/jobs/${id}/records`)).body.data[0];
    assert.equal(rec.duplicate_lead_id, existing.id);
    await api(S.A.manager).patch(`/api/smartscan/jobs/${id}/records/${rec.id}`).send({ status: 'VERIFIED' });
    const noConfirm = await api(S.A.manager).post(`/api/smartscan/jobs/${id}/import`).send({ all_verified: true, duplicate_action: 'update' });
    assert.equal(noConfirm.status, 400);
    const ok = await api(S.A.manager).post(`/api/smartscan/jobs/${id}/import`).send({ all_verified: true, duplicate_action: 'update', confirm_update: true });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.summary.updated, 1);
    const lead = await models.Lead.findByPk(existing.id);
    assert.equal(lead.district, 'Moga', 'empty field filled');
    assert.equal(lead.full_name, 'Existing Synthetic', 'existing values untouched');
});

test('"verify all" does not restore records the reviewer skipped', async () => {
    const list = 'Student Name,Mobile\nSkip Synthetic,9811177001\nKeep Synthetic,9811177002\n';
    const res = await api(S.A.manager).post('/api/smartscan/jobs').field('document_type', 'STUDENT_LIST')
        .attach('files', Buffer.from(list), { filename: 'skip.csv', contentType: 'text/csv' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const jobId = res.body.data.id;
    const recs = (await api(S.A.manager).get(`/api/smartscan/jobs/${jobId}/records`)).body.data;
    const skip = recs.find(r => r.data.student_name === 'Skip Synthetic');
    assert.equal((await api(S.A.manager).patch(`/api/smartscan/jobs/${jobId}/records/${skip.id}`).send({ status: 'SKIPPED' })).status, 200);
    assert.equal((await api(S.A.manager).patch(`/api/smartscan/jobs/${jobId}/records`).send({ all: true, status: 'VERIFIED' })).status, 200);
    const after = (await api(S.A.manager).get(`/api/smartscan/jobs/${jobId}/records`)).body.data;
    assert.equal(after.find(r => r.id === skip.id).status, 'SKIPPED');
    assert.equal(after.find(r => r.data.student_name === 'Keep Synthetic').status, 'VERIFIED');
});

test('bulk verify leaves records with unclear values for individual review', async () => {
    const list = 'Student Name,Mobile\nClear Synthetic,9811188001\nHazy Synthetic,9811188002\n';
    const res = await api(S.A.manager).post('/api/smartscan/jobs').field('document_type', 'STUDENT_LIST')
        .attach('files', Buffer.from(list), { filename: 'hazy.csv', contentType: 'text/csv' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const jobId = res.body.data.id;
    const recs = (await api(S.A.manager).get(`/api/smartscan/jobs/${jobId}/records`)).body.data;
    const hazy = recs.find(r => r.data.student_name === 'Hazy Synthetic');
    await require('../models/platform').ScanRecord.update({ flags: { unclear: ['phone'], unreadable: [], missing: [] } }, { where: { id: hazy.id } });

    const bulk = await api(S.A.manager).patch(`/api/smartscan/jobs/${jobId}/records`).send({ all: true, status: 'VERIFIED' });
    assert.equal(bulk.status, 200);
    assert.deepEqual(bulk.body.data.needs_review, [hazy.id]);
    let after = (await api(S.A.manager).get(`/api/smartscan/jobs/${jobId}/records`)).body.data;
    assert.equal(after.find(r => r.id === hazy.id).status, 'PENDING');
    assert.equal(after.find(r => r.data.student_name === 'Clear Synthetic').status, 'VERIFIED');

    // A reviewer who opens the record can verify it individually.
    const one = await api(S.A.manager).patch(`/api/smartscan/jobs/${jobId}/records/${hazy.id}`).send({ status: 'VERIFIED' });
    assert.equal(one.status, 200);
    after = (await api(S.A.manager).get(`/api/smartscan/jobs/${jobId}/records`)).body.data;
    assert.equal(after.find(r => r.id === hazy.id).status, 'VERIFIED');
});
