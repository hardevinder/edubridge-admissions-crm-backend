// Lightweight in-process schedules:
// - follow-up reminders (every 15 min): one notification per lead per due date
// - document retention (hourly): securely delete expired documents and the
//   unimported extracted data that came from them.
// Safe to run on several instances: reminders are de-duplicated by a unique
// (user_id, dedupe_key) index and deletions are idempotent.

const { Op } = require('sequelize');
const { Lead } = require('../models');
const { Document, ScanRecord, ScanPage } = require('../models/platform');
const storage = require('./storageService');
const { notify } = require('./notificationService');

const CLOSED = ['ADMITTED', 'LOST', 'NOT_INTERESTED'];
let timers = [];

async function followupReminders() {
    const now = new Date();
    const soon = new Date(now.getTime() + 30 * 60000);
    const leads = await Lead.findAll({
        where: {
            status: { [Op.notIn]: CLOSED },
            next_followup_at: { [Op.between]: [new Date(now.getTime() - 24 * 3600000), soon] }
        },
        attributes: ['id', 'institution_id', 'full_name', 'next_followup_at', 'assigned_to', 'field_owner_id', 'created_by'],
        limit: 2000
    });

    let sent = 0;
    for (const lead of leads) {
        const userId = lead.field_owner_id || lead.assigned_to || lead.created_by;
        if (!userId) continue;
        const due = new Date(lead.next_followup_at);
        await notify(userId, {
            institution_id: lead.institution_id,
            type: 'FOLLOWUP_DUE',
            title: due < now ? 'Follow-up overdue' : 'Follow-up due soon',
            body: `Follow up with ${lead.full_name}`,
            data: { lead_id: lead.id },
            dedupe_key: `followup:${lead.id}:${due.toISOString()}`
        });
        sent += 1;
    }
    return sent;
}

async function retentionCleanup() {
    const expired = await Document.findAll({
        where: { retention_until: { [Op.lt]: new Date() } },
        limit: 500
    });
    for (const doc of expired) {
        await storage.remove(doc.storage_key);
        await doc.update({ deleted_at: new Date() });
        if (doc.related_type === 'scan_job' && doc.related_id) {
            const page = await ScanPage.findOne({ where: { document_id: doc.id } });
            if (page) {
                await ScanRecord.destroy({
                    where: { job_id: doc.related_id, page_number: page.page_number, status: { [Op.notIn]: ['IMPORTED', 'UPDATED'] } }
                });
                await page.update({ result: null });
            }
        }
    }
    return expired.length;
}

function every(ms, fn, name) {
    const run = () => fn().catch(error => console.error(`${name} failed:`, error.message));
    const timer = setInterval(run, ms);
    timer.unref?.();
    timers.push(timer);
    setTimeout(run, 10000).unref?.();
}

function start() {
    if (process.env.SCHEDULER_ENABLED === 'false' || timers.length) return;
    every(15 * 60000, followupReminders, 'Follow-up reminders');
    every(60 * 60000, retentionCleanup, 'Retention cleanup');
}

function stop() {
    timers.forEach(clearInterval);
    timers = [];
}

module.exports = { start, stop, followupReminders, retentionCleanup };
