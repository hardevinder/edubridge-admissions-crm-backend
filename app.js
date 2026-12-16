require('dotenv').config();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');

const sequelize = require('./config/database');
const authRoutes = require('./routes/authRoutes');

const app = express();

// Behind a reverse proxy set TRUST_PROXY (e.g. 1) so rate limits use the client IP.
if (process.env.TRUST_PROXY) {
    app.set('trust proxy', Number.isNaN(Number(process.env.TRUST_PROXY)) ? process.env.TRUST_PROXY : Number(process.env.TRUST_PROXY));
}

app.disable('x-powered-by');
app.use(helmet());

app.use(cors({
    origin: process.env.CORS_ORIGIN || 'http://localhost:3000',
    credentials: true
}));

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '256kb' }));

// Global API rate limit (per IP). Internal sync replays are exempt because
// the outer /api/sync/push request was already counted.
const { rateLimit } = require('express-rate-limit');
const internalRequest = require('./lib/internalRequest');
app.use('/api', rateLimit({
    windowMs: 60 * 1000,
    limit: Number(process.env.API_RATE_LIMIT_PER_MIN || 600),
    standardHeaders: true,
    legacyHeaders: false,
    skip: req => internalRequest.isInternal(req),
    message: { success: false, message: 'Too many requests. Please slow down.' }
}));

app.get('/', (req, res) => {
    res.json({
        success: true,
        application: 'EduBridge Admissions CRM',
        version: '1.0.0'
    });
});

app.get('/api/health', async (req, res) => {
    try {
        await sequelize.authenticate();

        res.json({
            success: true,
            server: 'Healthy',
            database: 'Connected'
        });
    } catch (error) {
        res.status(503).json({
            success: false,
            database: 'Unavailable'
        });
    }
});

app.use('/api/auth', authRoutes);
app.use('/api/leads', require('./routes/leadRoutes'));
app.use('/api/calls', require('./routes/callRoutes'));
app.use('/api/email', require('./routes/emailRoutes'));
app.use('/api/masters', require('./routes/masterRoutes'));
app.use('/api/dashboard', require('./routes/dashboardRoutes'));
app.use('/api/admin', require('./routes/adminRoutes'));
app.use('/api/field', require('./routes/fieldRoutes'));

app.use('/api/field-planner', require('./routes/fieldPlannerRoutes'));
app.use('/api/daily-briefing', require('./routes/dailyBriefingRoutes'));
app.use('/api/qr-registration', require('./routes/qrRegistrationRoutes'));
app.use('/api/public-enquiry', require('./routes/publicEnquiryRoutes'));
app.use('/api/marketing', require('./routes/marketingRoutes'));
app.use('/api/outreach', require('./routes/outreachRoutes'));
app.use('/api/admission-targets', require('./routes/admissionTargetRoutes'));
app.use('/api/ai-advisor', require('./routes/aiAdvisorRoutes'));
app.use('/api/email-campaigns', require('./routes/emailCampaignRoutes'));

// Mobile, SmartScan and AI platform (additive; see API_DOCUMENTATION.md)
const platformRoutes = require('./routes/platformRoutes');
app.use('/api/field', platformRoutes.field);
app.use('/api/expenses', platformRoutes.expenses);
app.use('/api/field-targets', platformRoutes.targets);
app.use('/api/smartscan', platformRoutes.smartscan);
app.use('/api/voice', platformRoutes.voice);
app.use('/api/notifications', platformRoutes.notifications);
app.use('/api/documents', platformRoutes.documents);
app.use('/api/sync', platformRoutes.sync);
app.use('/api/ai-admin', platformRoutes.aiAdminRouter);
app.use('/api/insights', platformRoutes.insights);

app.use((req, res) => {
    res.status(404).json({
        success: false,
        message: 'Route not found'
    });
});

app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);

    // Body parser errors carry a 4xx status (e.g. 400 invalid JSON, 413 too large).
    const status = err.status >= 400 && err.status < 500 ? err.status : 500;

    if (status === 500) {
        // Log the message only: request bodies may contain student data.
        console.error(`[${req.method} ${req.originalUrl.split('?')[0]}]`, err.message);
    }

    res.status(status).json({
        success: false,
        message: status === 413
            ? 'Request too large'
            : status < 500
                ? (err.expose && err.message ? err.message : 'Invalid request')
                : 'Internal server error',
        ...(err.code && status < 500 ? { code: err.code } : {})
    });
});

module.exports = app;
