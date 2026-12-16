// Routes for the mobile / SmartScan / AI platform. Every route authenticates
// and enforces roles here; controllers additionally scope data per user.

const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { authenticate, authorize, requireInstitution } = require('../middleware/auth');
const { upload } = require('../middleware/upload');
const ops = require('../controllers/fieldOpsController');
const et = require('../controllers/expenseTargetController');
const scan = require('../controllers/smartScanController');
const platform = require('../controllers/platformController');
const aiAdmin = require('../controllers/aiAdminController');

const FE = 'FIELD_EXECUTIVE';
const FM = 'FIELD_MANAGER';
const MGMT = ['DIRECTOR', 'ADMISSION_HEAD'];
const FIELD = [FE, FM];
const FIELD_AND_MGMT = [...FIELD, ...MGMT];
const SCAN_USERS = [...FIELD_AND_MGMT, 'COUNSELLOR'];
const ALL_STAFF = [...FIELD_AND_MGMT, 'COUNSELLOR'];

const aiLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: Number(process.env.AI_RATE_LIMIT_PER_MIN || 20),
    keyGenerator: req => `ai:${req.user?.id}`,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many AI requests. Please wait a minute.' }
});

const uploadLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 30,
    keyGenerator: req => `up:${req.user?.id}`,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many uploads. Please wait a minute.' }
});

// ---------------------------------------------------------------- field ops
const field = express.Router();
field.use(authenticate, requireInstitution);
field.get('/visits', authorize(...FIELD_AND_MGMT), ops.listVisits);
field.post('/visits/check-in', authorize(FE), ops.checkIn);
field.get('/visits/:id', authorize(...FIELD_AND_MGMT), ops.getVisit);
field.patch('/visits/:id', authorize(FE), ops.updateVisit);
field.post('/visits/:id/check-out', authorize(FE), ops.checkOut);
field.post('/visits/:id/summary', authorize(...FIELD_AND_MGMT), aiLimiter, ops.visitSummary);
field.get('/team', authorize(FM, ...MGMT), ops.team);
field.get('/performance', authorize(...FIELD_AND_MGMT), ops.performance);
field.get('/reports/daily', authorize(...FIELD_AND_MGMT), ops.dailyReport);
field.post('/reports/daily/summary', authorize(...FIELD_AND_MGMT), aiLimiter, ops.dailyReportSummary);
field.get('/analytics/regional', authorize(FM, ...MGMT), ops.regionalAnalytics);
field.get('/followups/monitor', authorize(...FIELD_AND_MGMT), ops.followupMonitor);

// ---------------------------------------------------------------- expenses
const expenses = express.Router();
expenses.use(authenticate, requireInstitution);
expenses.get('/', authorize(...FIELD_AND_MGMT), et.listExpenses);
expenses.post('/', authorize(...FIELD), et.createExpense);
expenses.post('/receipts', authorize(...FIELD), uploadLimiter, upload('files', ['attachment'], 1), et.uploadReceipt);
expenses.post('/bulk-review', authorize(FM, ...MGMT), et.bulkReview);
expenses.patch('/:id', authorize(...FIELD), et.updateExpense);
expenses.delete('/:id', authorize(...FIELD), et.deleteExpense);
expenses.post('/:id/review', authorize(FM, ...MGMT), et.reviewExpense);

// ---------------------------------------------------------------- targets
const targets = express.Router();
targets.use(authenticate, requireInstitution);
targets.get('/', authorize(...FIELD_AND_MGMT), et.listTargets);
targets.post('/', authorize(FM, ...MGMT), et.createTarget);
targets.patch('/:id', authorize(FM, ...MGMT), et.updateTarget);
targets.delete('/:id', authorize(FM, ...MGMT), et.deleteTarget);

// ---------------------------------------------------------------- SmartScan
const smartscan = express.Router();
smartscan.use(authenticate, requireInstitution, authorize(...SCAN_USERS));
smartscan.get('/options', scan.options);
smartscan.post('/quality', uploadLimiter, upload('files', ['scan'], 40), scan.checkQuality);
smartscan.get('/jobs', scan.listJobs);
smartscan.post('/jobs', uploadLimiter, aiLimiter, upload('files', ['scan', 'tabular']), scan.createJob);
smartscan.get('/jobs/:id', scan.getJob);
smartscan.delete('/jobs/:id', scan.deleteJob);
smartscan.get('/jobs/:id/records', scan.listRecords);
smartscan.patch('/jobs/:id/records', scan.bulkUpdate);
smartscan.patch('/jobs/:id/records/:recordId', scan.updateRecord);
smartscan.put('/jobs/:id/mapping', scan.updateMapping);
smartscan.post('/jobs/:id/import', scan.importJob);
smartscan.post('/jobs/:id/submit', scan.submitForApproval);
smartscan.post('/jobs/:id/approval', authorize(FM, ...MGMT), scan.decideApproval);
smartscan.post('/jobs/:id/cancel', scan.cancelJob);
smartscan.post('/jobs/:id/retry', aiLimiter, scan.retryJob);
smartscan.post('/jobs/:id/template', scan.saveJobAsTemplate);
smartscan.get('/templates', scan.listTemplates);
smartscan.post('/templates', scan.createTemplate);
smartscan.delete('/templates/:id', scan.deleteTemplate);
smartscan.post('/form', uploadLimiter, aiLimiter, upload('files', ['scan'], 4), scan.scanForm);
smartscan.post('/identity', aiLimiter, scan.identityDraft);

// ---------------------------------------------------------------- voice
const voice = express.Router();
voice.use(authenticate, requireInstitution, authorize(...SCAN_USERS), aiLimiter);
voice.post('/structure', platform.voiceStructure);
voice.post('/transcribe', upload('files', ['audio'], 1), platform.voiceTranscribe);

// ---------------------------------------------------------------- notifications & devices
const notifications = express.Router();
notifications.use(authenticate);
notifications.get('/', platform.listNotifications);
notifications.post('/read', platform.markRead);
notifications.post('/devices', platform.registerDevice);
notifications.delete('/devices', platform.unregisterDevice);

// ---------------------------------------------------------------- documents
const documents = express.Router();
documents.get('/:id/content', (req, res, next) => (req.query.s ? platform.signedDocumentContent(req, res, next) : next()));
documents.use(authenticate, requireInstitution, authorize(...ALL_STAFF));
documents.get('/:id/content', platform.documentContent);
documents.delete('/:id', platform.deleteDocument);
documents.get('/lead/:leadId', platform.leadAttachments);
documents.post('/lead/:leadId', uploadLimiter, upload('files', ['attachment'], 5), platform.uploadLeadAttachment);

// ---------------------------------------------------------------- sync
const sync = express.Router();
sync.use(authenticate, requireInstitution, authorize(...ALL_STAFF));
sync.get('/bootstrap', platform.syncBootstrap);
sync.get('/pull', platform.syncPull);
sync.post('/push', platform.syncPush);
sync.get('/status', platform.syncStatus);

// ---------------------------------------------------------------- AI admin & insights
const aiAdminRouter = express.Router();
aiAdminRouter.use(authenticate);
aiAdminRouter.get('/dashboard', authorize('SUPER_ADMIN', ...MGMT, FM), (req, res, next) => (req.user.role === 'SUPER_ADMIN' ? next() : requireInstitution(req, res, next)), aiAdmin.dashboard);
aiAdminRouter.get('/failed-pages', authorize('SUPER_ADMIN', ...MGMT), (req, res, next) => (req.user.role === 'SUPER_ADMIN' ? next() : requireInstitution(req, res, next)), aiAdmin.failedPages);
aiAdminRouter.get('/settings', authorize('SUPER_ADMIN', ...MGMT), (req, res, next) => (req.user.role === 'SUPER_ADMIN' ? next() : requireInstitution(req, res, next)), aiAdmin.getSettings);
aiAdminRouter.put('/settings', authorize('SUPER_ADMIN', ...MGMT), (req, res, next) => (req.user.role === 'SUPER_ADMIN' ? next() : requireInstitution(req, res, next)), aiAdmin.saveSettings);

const insights = express.Router();
insights.use(authenticate, requireInstitution, authorize(...ALL_STAFF));
insights.get('/leads', aiAdmin.prioritizedLeads);
insights.get('/summary', aiAdmin.insightsSummary);
insights.post('/team-summary', authorize(FM, ...MGMT), aiLimiter, aiAdmin.teamSummary);

module.exports = { field, expenses, targets, smartscan, voice, notifications, documents, sync, aiAdminRouter, insights };
