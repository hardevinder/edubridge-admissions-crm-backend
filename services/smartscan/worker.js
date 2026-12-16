// Database-backed background worker for SmartScan jobs (no Redis needed).
// Jobs are claimed with an atomic UPDATE, so several API processes can run
// the worker safely. Pages are processed with bounded concurrency; cancel is
// checked between pages; stale locks are recovered.

const { Op } = require('sequelize');
const { sequelize } = require('../../models');
const { ScanJob, ScanPage, ScanRecord, ScanTemplate, Document } = require('../../models/platform');
const storage = require('../storageService');
const ai = require('../ai');
const records = require('./records');
const { notify } = require('../notificationService');

const POLL_MS = Number(process.env.SMARTSCAN_POLL_MS || 2000);
const PAGE_CONCURRENCY = Math.max(1, Number(process.env.SMARTSCAN_PAGE_CONCURRENCY || 2));
const JOB_CONCURRENCY = Math.max(1, Number(process.env.SMARTSCAN_JOB_CONCURRENCY || 2));
const PAGE_TIMEOUT_MS = Number(process.env.SMARTSCAN_PAGE_TIMEOUT_MS || 180000);
const STALE_MS = Number(process.env.SMARTSCAN_STALE_LOCK_MS || 15 * 60000);
const MAX_ATTEMPTS = 3;

let timer = null;

async function withDeadlockRetry(fn, attempts = 4) {
    for (let i = 1; ; i += 1) {
        try {
            return await fn();
        } catch (error) {
            const deadlock = /Deadlock found|Lock wait timeout/i.test(error.message || '');
            if (!deadlock || i >= attempts) throw error;
            await new Promise(r => setTimeout(r, 50 * i + Math.random() * 100));
        }
    }
}
let running = 0;

async function recoverStale() {
    const cutoff = new Date(Date.now() - STALE_MS);
    await ScanJob.update(
        { status: 'QUEUED', locked_at: null },
        { where: { status: 'PROCESSING', locked_at: { [Op.lt]: cutoff }, attempts: { [Op.lt]: MAX_ATTEMPTS } } }
    );
    await ScanJob.update(
        { status: 'FAILED', error_message: 'Processing did not finish after several attempts', locked_at: null },
        { where: { status: 'PROCESSING', locked_at: { [Op.lt]: cutoff }, attempts: { [Op.gte]: MAX_ATTEMPTS } } }
    );
}

async function claim() {
    const candidate = await ScanJob.findOne({
        where: { status: 'QUEUED', total_pages: { [Op.gt]: 0 } },
        order: [['id', 'ASC']],
        attributes: ['id']
    });
    if (!candidate) return null;
    const [, meta] = await sequelize.query(
        `UPDATE scan_jobs SET status = 'PROCESSING', locked_at = NOW(), attempts = attempts + 1,
                started_at = COALESCE(started_at, NOW()), updated_at = NOW()
         WHERE id = ? AND status = 'QUEUED'`,
        { replacements: [candidate.id] }
    );
    const affected = meta?.affectedRows ?? meta;
    return affected === 1 ? ScanJob.findByPk(candidate.id) : null;
}

async function processPage(job, page, mapping, mappingHint) {
    const started = Date.now();
    await page.update({ status: 'PROCESSING', error_message: null });
    try {
        const doc = await Document.findByPk(page.document_id);
        if (!doc) throw new Error('Page file missing');
        const buffer = await storage.read(doc.storage_key);

        const result = await ai.extractPage(
            { institution_id: job.institution_id, user_id: job.created_by, job_id: job.id },
            {
                page: { buffer, mime: doc.mime_type },
                documentType: job.document_type,
                languageHint: job.language_hint,
                mappingHint,
                signal: AbortSignal.timeout(PAGE_TIMEOUT_MS)
            }
        );

        const rows = records.fromExtraction(job, page.page_number, result.output, mapping)
            .map(records.finalise);

        // Retry-safe: replace unreviewed rows from an earlier attempt of this page.
        const previous = await ScanRecord.count({ where: { job_id: job.id, page_number: page.page_number } });
        await withDeadlockRetry(() => sequelize.transaction(async transaction => {
            if (previous) {
                await ScanRecord.destroy({ where: { job_id: job.id, page_number: page.page_number, status: 'PENDING' }, transaction });
            }
            if (rows.length) await ScanRecord.bulkCreate(rows, { transaction });
            await page.update({
                status: 'DONE',
                result: { document: result.output.document, provider: result.provider, model: result.model, records: rows.length },
                processing_ms: Date.now() - started
            }, { transaction });
        }));

        return { ok: true, cost: result.cost || 0, columns: result.output.document.columns, provider: result.provider, model: result.model };
    } catch (error) {
        await page.update({
            status: 'FAILED',
            error_message: String(error.message || 'Processing failed').slice(0, 1000),
            processing_ms: Date.now() - started
        });
        return { ok: false, error, cost: 0 };
    }
}

async function processJob(job) {
    const started = Date.now();
    const template = job.template_id ? await ScanTemplate.findByPk(job.template_id) : null;
    const mapping = job.column_mapping || template?.column_mapping || null;
    const mappingHint = mapping
        ? Object.entries(mapping).filter(([, f]) => f).map(([h, f]) => `"${h}" -> ${f}`).join('; ').slice(0, 1500)
        : null;

    const pages = await ScanPage.findAll({
        where: { job_id: job.id, status: { [Op.in]: ['PENDING', 'FAILED', 'PROCESSING'] } },
        order: [['page_number', 'ASC']]
    });

    let cost = Number(job.est_cost_usd || 0);
    const columns = new Map((job.detected_columns || []).map(c => [c.header, c]));
    let cancelled = false;
    let provider = job.provider;
    let model = job.model;
    let quotaError = null;

    for (let i = 0; i < pages.length; i += PAGE_CONCURRENCY) {
        await job.reload();
        if (job.cancel_requested) { cancelled = true; break; }
        const batch = pages.slice(i, i + PAGE_CONCURRENCY);
        const results = await Promise.all(batch.map(p => processPage(job, p, mapping, mappingHint)));
        for (const r of results) {
            cost += r.cost;
            if (r.ok) {
                provider = r.provider; model = r.model;
                for (const c of r.columns || []) if (!columns.has(c.header)) columns.set(c.header, c);
            } else if (r.error?.code === 'AI_QUOTA_EXCEEDED' || r.error?.code === 'AI_NOT_CONFIGURED') {
                quotaError = r.error;
            }
        }
        const done = await ScanPage.count({ where: { job_id: job.id, status: 'DONE' } });
        await job.update({ processed_pages: done, est_cost_usd: cost, locked_at: new Date() });
        if (quotaError) break;
    }

    await records.revalidateJob(job);
    const [extracted, donePages, failedPages] = await Promise.all([
        ScanRecord.count({ where: { job_id: job.id } }),
        ScanPage.count({ where: { job_id: job.id, status: 'DONE' } }),
        ScanPage.count({ where: { job_id: job.id, status: 'FAILED' } })
    ]);

    let status = 'REVIEW';
    let errorMessage = failedPages ? `${failedPages} page(s) could not be processed` : null;
    if (cancelled) status = 'CANCELLED';
    else if (!donePages) {
        status = 'FAILED';
        errorMessage = quotaError?.message || errorMessage || 'No page could be processed';
    }

    await job.update({
        status,
        error_message: errorMessage,
        records_extracted: extracted,
        processed_pages: donePages,
        detected_columns: [...columns.values()],
        provider,
        model,
        locked_at: null,
        finished_at: new Date(),
        processing_ms: (job.processing_ms || 0) + (Date.now() - started),
        est_cost_usd: cost
    });

    if (status !== 'CANCELLED') {
        notify(job.created_by, {
            institution_id: job.institution_id,
            type: status === 'REVIEW' ? 'SCAN_READY' : 'SCAN_FAILED',
            title: status === 'REVIEW' ? 'Scan ready for review' : 'Scan processing failed',
            body: status === 'REVIEW'
                ? `${extracted} record(s) extracted from ${donePages} page(s). Please verify before import.`
                : errorMessage,
            data: { scan_job_id: job.id },
            dedupe_key: `scan:${job.id}:${job.attempts}:${status}`
        }).catch(() => {});
    }
}

async function tick() {
    if (running >= JOB_CONCURRENCY) return;
    try {
        await recoverStale();
        const job = await claim();
        if (!job) return;
        running += 1;
        processJob(job)
            .catch(async error => {
                console.error(`SmartScan job ${job.id} crashed:`, error.message);
                await job.update({ status: 'FAILED', error_message: 'Unexpected processing error', locked_at: null }).catch(() => {});
            })
            .finally(() => { running -= 1; });
    } catch (error) {
        console.error('SmartScan worker tick failed:', error.message);
    }
}

function start() {
    if (timer || process.env.SMARTSCAN_WORKER_ENABLED === 'false') return;
    timer = setInterval(tick, POLL_MS);
    timer.unref?.();
}

function stop() {
    if (timer) clearInterval(timer);
    timer = null;
}

// Run until no queued work remains (used by tests and the benchmark script).
async function drain(timeoutMs = 120000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const job = await claim();
        if (job) {
            await processJob(job);
            continue;
        }
        if (!(await ScanJob.count({ where: { status: { [Op.in]: ['QUEUED', 'PROCESSING'] } } }))) return;
        if (Date.now() > deadline) throw new Error('drain timeout');
        await new Promise(r => setTimeout(r, 100));
    }
}

module.exports = { start, stop, tick, drain, processJob };
