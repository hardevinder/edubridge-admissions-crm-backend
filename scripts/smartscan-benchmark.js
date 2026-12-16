// SmartScan benchmark on SYNTHETIC registers.
//   node scripts/smartscan-benchmark.js [--sizes 10,50,100,500] [--error-rate 0.04]
//
// Runs against the isolated test database (TEST_DB_* env, default private
// instance on 127.0.0.1:3317). Provider comes from AI_PROVIDER:
//   mock   -> measures the PIPELINE (simulated OCR noise), costs nothing
//   openai -> measures REAL extraction accuracy and cost (paid; get approval)
// Output: JSON + markdown table on stdout.

process.env.NODE_ENV = 'test';
process.env.DB_HOST = process.env.TEST_DB_HOST || '127.0.0.1';
process.env.DB_PORT = process.env.TEST_DB_PORT || '3317';
process.env.DB_NAME = process.env.TEST_DB_NAME || 'edubridge_crm_test';
process.env.DB_USER = process.env.TEST_DB_USER || 'root';
process.env.DB_PASSWORD = process.env.TEST_DB_PASSWORD ?? '';
process.env.AI_PROVIDER = process.env.AI_PROVIDER || 'mock';
process.env.SMARTSCAN_WORKER_ENABLED = 'false';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'benchmark-secret-'.padEnd(48, 'x');
if (!/test/i.test(process.env.DB_NAME)) throw new Error('Benchmark must run on a test database');

const fs = require('fs');
const os = require('os');
const path = require('path');
const { sequelize, Institution, Role, User, AcademicSession } = require('../models');
const { ScanJob, ScanPage, ScanRecord, Document, AiUsageLog } = require('../models/platform');
const runner = require('../migrations/runner');
const storage = require('../services/storageService');
const images = require('../services/imageService');
const worker = require('../services/smartscan/worker');
const { generate } = require('./generate-synthetic-registers');

const arg = (name, fallback) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : fallback;
};

const COMPARED = ['student_name', 'father_name', 'phone', 'class_name', 'city', 'district', 'interested_course'];

async function setup() {
    await runner.up(sequelize, { log: () => {} });
    const [inst] = await Institution.findOrCreate({ where: { code: 'BENCH' }, defaults: { name: 'Benchmark Synthetic College' } });
    const [role] = await Role.findOrCreate({ where: { code: 'FIELD_EXECUTIVE' }, defaults: { name: 'Field Executive', permissions: [] } });
    const [user] = await User.findOrCreate({
        where: { email: 'bench.exec@example.test' },
        defaults: { institution_id: inst.id, role_id: role.id, name: 'Bench Exec', password_hash: 'x'.repeat(60) }
    });
    await AcademicSession.findOrCreate({ where: { institution_id: inst.id, name: '2027-28' }, defaults: { start_date: '2027-04-01' } });
    const { saveSettings } = require('../services/aiSettingsService');
    await saveSettings(inst.id, { monthly_page_limit: 100000, daily_request_limit: 100000 }, user.id);
    return { inst, user };
}

async function runSize(size, errorRate, ctx) {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), `eb-bench-${size}-`));
    const fixtureDir = process.env.SYNTHETIC_FIXTURE_DIR || path.join(outDir, 'fixtures');
    process.env.SYNTHETIC_FIXTURE_DIR = fixtureDir;
    const reg = await generate({ records: size, rowsPerPage: 25, errorRate, seed: 7, outDir, fixtureDir });

    const job = await ScanJob.create({
        institution_id: ctx.inst.id, created_by: ctx.user.id, document_type: 'REGISTER',
        status: 'QUEUED', title: `Benchmark ${size}`, total_pages: 0, provider: process.env.AI_PROVIDER
    });
    for (const page of reg.pages) {
        const prepared = await images.prepare(fs.readFileSync(page.file));
        const saved = await storage.save(prepared.buffer, ctx.inst.id);
        const doc = await Document.create({
            institution_id: ctx.inst.id, uploaded_by: ctx.user.id, purpose: 'REGISTER', mime_type: prepared.mime,
            size_bytes: prepared.buffer.length, sha256: saved.sha256, storage_key: saved.storageKey,
            related_type: 'scan_job', related_id: job.id, retention_until: new Date(Date.now() + 86400000)
        });
        await ScanPage.create({ job_id: job.id, document_id: doc.id, page_number: page.page });
    }
    await job.update({ total_pages: reg.pages.length });

    const started = Date.now();
    await worker.drain(30 * 60000);
    const wall = Date.now() - started;
    await job.reload();

    const records = await ScanRecord.findAll({ where: { job_id: job.id } });
    let cells = 0;
    let correct = 0;
    let flagged = 0;
    let flaggedWrong = 0;
    let wrongUnflagged = 0;
    let matchedRows = 0;
    for (const r of records) {
        const truth = reg.truth[(r.row_number || 0) - 1];
        if (!truth) continue;
        matchedRows += 1;
        const flags = new Set([...(r.flags?.unclear || []), ...(r.flags?.unreadable || [])]);
        for (const f of COMPARED) {
            const expected = truth[f] ?? null;
            if (expected == null) continue;
            cells += 1;
            const ok = (r.data[f] || '').toLowerCase() === String(expected).toLowerCase();
            if (ok) correct += 1;
            if (flags.has(f)) { flagged += 1; if (!ok) flaggedWrong += 1; } else if (!ok) wrongUnflagged += 1;
        }
    }
    const usage = await AiUsageLog.findOne({
        where: { job_id: job.id },
        attributes: [[sequelize.fn('SUM', sequelize.col('est_cost_usd')), 'cost'], [sequelize.fn('SUM', sequelize.col('input_tokens')), 'in'], [sequelize.fn('SUM', sequelize.col('output_tokens')), 'out']],
        raw: true
    });

    return {
        records: size,
        pages: reg.pages.length,
        provider: process.env.AI_PROVIDER,
        status: job.status,
        rows_extracted: records.length,
        row_recall_pct: Number((matchedRows / size * 100).toFixed(1)),
        field_accuracy_pct: cells ? Number((correct / cells * 100).toFixed(2)) : 0,
        cells_compared: cells,
        corrections_needed: cells - correct,
        flagged_cells: flagged,
        flag_precision_pct: flagged ? Number((flaggedWrong / flagged * 100).toFixed(1)) : 0,
        silent_errors: wrongUnflagged,
        processing_seconds: Number((wall / 1000).toFixed(2)),
        seconds_per_page: Number((wall / 1000 / reg.pages.length).toFixed(2)),
        est_cost_usd: Number(Number(usage?.cost || 0).toFixed(4)),
        tokens: { input: Number(usage?.in || 0), output: Number(usage?.out || 0) }
    };
}

(async () => {
    const sizes = String(arg('sizes', '10,50,100,500')).split(',').map(Number);
    const errorRate = Number(arg('error-rate', 0.04));
    const ctx = await setup();
    const results = [];
    for (const size of sizes) {
        const r = await runSize(size, errorRate, ctx);
        results.push(r);
        console.error(`done ${size}: ${JSON.stringify(r)}`);
    }
    console.log(JSON.stringify({ generated_at: new Date().toISOString(), simulated_error_rate: process.env.AI_PROVIDER === 'mock' ? errorRate : null, results }, null, 2));
    console.log('\n| Records | Pages | Provider | Row recall | Field accuracy | Corrections needed | Flagged | Silent errors | Time (s) | s/page | Est. cost (USD) |');
    console.log('|---|---|---|---|---|---|---|---|---|---|---|');
    for (const r of results) {
        console.log(`| ${r.records} | ${r.pages} | ${r.provider} | ${r.row_recall_pct}% | ${r.field_accuracy_pct}% | ${r.corrections_needed} | ${r.flagged_cells} | ${r.silent_errors} | ${r.processing_seconds} | ${r.seconds_per_page} | ${r.est_cost_usd} |`);
    }
    await sequelize.close();
})().catch(async error => {
    console.error(error);
    await sequelize.close();
    process.exitCode = 1;
});
