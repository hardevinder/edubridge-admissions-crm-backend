// Models for tables added by migration 20261216002 (mobile, SmartScan, AI
// governance, expenses, notifications, auth and audit). Marked v2 so the
// legacy baseline migration never syncs them.

const { DataTypes: D } = require('sequelize');
const { sequelize, User, Lead, Institution } = require('./index');
const FieldVisit = require('./FieldVisit');
const OutreachInstitution = require('./OutreachInstitution');

const define = (name, fields, options = {}) => sequelize.define(name, {
    id: { type: D.INTEGER.UNSIGNED, autoIncrement: true, primaryKey: true },
    ...fields
}, { v2: true, ...options });

const RefreshToken = define('refresh_tokens', {
    user_id: { type: D.INTEGER.UNSIGNED, allowNull: false },
    family_id: { type: D.STRING(64), allowNull: false },
    token_hash: { type: D.STRING(64), allowNull: false },
    device_id: D.STRING(100),
    device_name: D.STRING(150),
    ip: D.STRING(64),
    user_agent: D.STRING(255),
    expires_at: { type: D.DATE, allowNull: false },
    revoked_at: D.DATE,
    replaced_by_hash: D.STRING(64)
});

const AuditLog = define('audit_logs', {
    id: { type: D.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
    institution_id: D.INTEGER.UNSIGNED,
    user_id: D.INTEGER.UNSIGNED,
    action: { type: D.STRING(100), allowNull: false },
    entity_type: D.STRING(60),
    entity_id: D.STRING(64),
    metadata: D.JSON,
    ip: D.STRING(64)
});

const IdempotencyKey = define('idempotency_keys', {
    user_id: { type: D.INTEGER.UNSIGNED, allowNull: false },
    idem_key: { type: D.STRING(100), allowNull: false },
    method: { type: D.STRING(10), allowNull: false },
    path: { type: D.STRING(255), allowNull: false },
    request_hash: { type: D.STRING(64), allowNull: false },
    status_code: D.INTEGER,
    response: D.JSON
});

const DeviceToken = define('device_tokens', {
    user_id: { type: D.INTEGER.UNSIGNED, allowNull: false },
    institution_id: D.INTEGER.UNSIGNED,
    platform: { type: D.ENUM('ANDROID', 'IOS', 'WEB'), allowNull: false },
    token: { type: D.STRING(512), allowNull: false },
    app_version: D.STRING(30),
    last_seen_at: D.DATE
});

const Notification = define('notifications', {
    id: { type: D.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
    institution_id: D.INTEGER.UNSIGNED,
    user_id: { type: D.INTEGER.UNSIGNED, allowNull: false },
    type: { type: D.STRING(60), allowNull: false },
    title: { type: D.STRING(200), allowNull: false },
    body: D.STRING(1000),
    data: D.JSON,
    dedupe_key: D.STRING(150),
    read_at: D.DATE
});

const EXPENSE_CATEGORIES = ['TRAVEL', 'FOOD', 'ACCOMMODATION', 'PRINTING', 'EVENT', 'COMMUNICATION', 'OTHER'];
const EXPENSE_STATUSES = ['DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED'];

const FieldExpense = define('field_expenses', {
    institution_id: { type: D.INTEGER.UNSIGNED, allowNull: false },
    branch_id: D.INTEGER.UNSIGNED,
    executive_id: { type: D.INTEGER.UNSIGNED, allowNull: false },
    expense_date: { type: D.DATEONLY, allowNull: false },
    category: { type: D.ENUM(...EXPENSE_CATEGORIES), allowNull: false },
    amount: { type: D.DECIMAL(12, 2), allowNull: false },
    distance_km: D.DECIMAL(8, 2),
    description: D.STRING(1000),
    field_visit_id: D.INTEGER.UNSIGNED,
    receipt_document_id: D.INTEGER.UNSIGNED,
    status: { type: D.ENUM(...EXPENSE_STATUSES), allowNull: false, defaultValue: 'SUBMITTED' },
    reviewed_by: D.INTEGER.UNSIGNED,
    reviewed_at: D.DATE,
    review_remarks: D.STRING(1000),
    client_uuid: D.STRING(64)
});

const TARGET_METRICS = ['ENQUIRIES', 'VISITS', 'ADMISSIONS'];

const FieldTarget = define('field_targets', {
    institution_id: { type: D.INTEGER.UNSIGNED, allowNull: false },
    executive_id: D.INTEGER.UNSIGNED,
    metric: { type: D.ENUM(...TARGET_METRICS), allowNull: false },
    period_start: { type: D.DATEONLY, allowNull: false },
    period_end: { type: D.DATEONLY, allowNull: false },
    target_value: { type: D.INTEGER.UNSIGNED, allowNull: false },
    set_by: { type: D.INTEGER.UNSIGNED, allowNull: false },
    notes: D.STRING(500)
});

const DOCUMENT_PURPOSES = ['REGISTER', 'ENQUIRY_FORM', 'ADMISSION_FORM', 'STUDENT_LIST',
    'BUSINESS_CARD', 'CONTACT_SHEET', 'IDENTITY', 'RECEIPT', 'ATTACHMENT', 'AUDIO', 'OTHER'];

const Document = define('documents', {
    institution_id: { type: D.INTEGER.UNSIGNED, allowNull: false },
    uploaded_by: { type: D.INTEGER.UNSIGNED, allowNull: false },
    purpose: { type: D.ENUM(...DOCUMENT_PURPOSES), allowNull: false },
    original_name: D.STRING(255),
    mime_type: { type: D.STRING(100), allowNull: false },
    size_bytes: { type: D.INTEGER.UNSIGNED, allowNull: false },
    sha256: { type: D.STRING(64), allowNull: false },
    storage_key: { type: D.STRING(255), allowNull: false },
    encrypted: { type: D.BOOLEAN, allowNull: false, defaultValue: true },
    lead_id: D.INTEGER.UNSIGNED,
    related_type: D.STRING(40),
    related_id: D.INTEGER.UNSIGNED,
    consent_id: D.INTEGER.UNSIGNED,
    sensitive: { type: D.BOOLEAN, allowNull: false, defaultValue: false },
    retention_until: D.DATE,
    deleted_at: D.DATE
}, {
    defaultScope: { where: { deleted_at: null } }
});

const SCAN_DOCUMENT_TYPES = ['REGISTER', 'ENQUIRY_FORM', 'ADMISSION_FORM', 'STUDENT_LIST',
    'BUSINESS_CARD', 'CONTACT_SHEET', 'IDENTITY', 'CUSTOM'];
const SCAN_STATUSES = ['QUEUED', 'PROCESSING', 'REVIEW', 'IMPORTING', 'COMPLETED', 'FAILED', 'CANCELLED'];

const ScanTemplate = define('scan_templates', {
    institution_id: { type: D.INTEGER.UNSIGNED, allowNull: false },
    name: { type: D.STRING(150), allowNull: false },
    document_type: { type: D.STRING(40), allowNull: false },
    outreach_institution_id: D.INTEGER.UNSIGNED,
    column_mapping: { type: D.JSON, allowNull: false },
    created_by: { type: D.INTEGER.UNSIGNED, allowNull: false },
    is_active: { type: D.BOOLEAN, allowNull: false, defaultValue: true }
});

const ScanJob = define('scan_jobs', {
    institution_id: { type: D.INTEGER.UNSIGNED, allowNull: false },
    created_by: { type: D.INTEGER.UNSIGNED, allowNull: false },
    document_type: { type: D.ENUM(...SCAN_DOCUMENT_TYPES), allowNull: false },
    status: { type: D.ENUM(...SCAN_STATUSES), allowNull: false, defaultValue: 'QUEUED' },
    title: D.STRING(200),
    template_id: D.INTEGER.UNSIGNED,
    outreach_institution_id: D.INTEGER.UNSIGNED,
    academic_session_id: D.INTEGER.UNSIGNED,
    source_id: D.INTEGER.UNSIGNED,
    language_hint: D.STRING(30),
    purpose_note: D.STRING(500),
    consent_id: D.INTEGER.UNSIGNED,
    total_pages: { type: D.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
    processed_pages: { type: D.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
    records_extracted: { type: D.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
    records_imported: { type: D.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
    records_duplicate: { type: D.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
    records_corrected: { type: D.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
    provider: D.STRING(40),
    model: D.STRING(80),
    attempts: { type: D.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
    cancel_requested: { type: D.BOOLEAN, allowNull: false, defaultValue: false },
    error_message: D.STRING(1000),
    detected_columns: D.JSON,
    column_mapping: D.JSON,
    locked_at: D.DATE,
    started_at: D.DATE,
    finished_at: D.DATE,
    processing_ms: D.INTEGER.UNSIGNED,
    est_cost_usd: { type: D.DECIMAL(10, 5), allowNull: false, defaultValue: 0 },
    reviewed_by: D.INTEGER.UNSIGNED,
    approval_status: {
        type: D.ENUM('NOT_REQUESTED', 'PENDING', 'APPROVED', 'REJECTED'),
        allowNull: false,
        defaultValue: 'NOT_REQUESTED'
    },
    approval_requested_at: D.DATE,
    approved_by: D.INTEGER.UNSIGNED,
    approved_at: D.DATE,
    approval_remarks: D.STRING(1000),
    client_uuid: D.STRING(64)
});

const ScanPage = define('scan_pages', {
    job_id: { type: D.INTEGER.UNSIGNED, allowNull: false },
    document_id: { type: D.INTEGER.UNSIGNED, allowNull: false },
    page_number: { type: D.INTEGER.UNSIGNED, allowNull: false },
    status: { type: D.ENUM('PENDING', 'PROCESSING', 'DONE', 'FAILED'), allowNull: false, defaultValue: 'PENDING' },
    quality: D.JSON,
    result: D.JSON,
    error_message: D.STRING(1000),
    processing_ms: D.INTEGER.UNSIGNED
});

const RECORD_STATUSES = ['PENDING', 'VERIFIED', 'IMPORTED', 'UPDATED', 'SKIPPED', 'FAILED'];

const ScanRecord = define('scan_records', {
    job_id: { type: D.INTEGER.UNSIGNED, allowNull: false },
    institution_id: { type: D.INTEGER.UNSIGNED, allowNull: false },
    page_number: D.INTEGER.UNSIGNED,
    row_number: D.INTEGER.UNSIGNED,
    raw: D.JSON,
    data: { type: D.JSON, allowNull: false },
    original_data: D.JSON,
    flags: D.JSON,
    confidence: D.JSON,
    validation: D.JSON,
    duplicate_lead_id: D.INTEGER.UNSIGNED,
    duplicate_record_id: D.INTEGER.UNSIGNED,
    duplicate_reason: D.STRING(100),
    status: { type: D.ENUM(...RECORD_STATUSES), allowNull: false, defaultValue: 'PENDING' },
    lead_id: D.INTEGER.UNSIGNED,
    import_error: D.STRING(500),
    corrections: { type: D.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
    edited_by: D.INTEGER.UNSIGNED,
    edited_at: D.DATE,
    imported_by: D.INTEGER.UNSIGNED,
    imported_at: D.DATE
});

const AiUsageLog = define('ai_usage_logs', {
    id: { type: D.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
    institution_id: D.INTEGER.UNSIGNED,
    user_id: D.INTEGER.UNSIGNED,
    feature: { type: D.STRING(40), allowNull: false },
    provider: { type: D.STRING(40), allowNull: false },
    model: D.STRING(80),
    input_tokens: { type: D.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
    output_tokens: { type: D.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
    pages: { type: D.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
    audio_seconds: { type: D.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
    est_cost_usd: { type: D.DECIMAL(10, 5), allowNull: false, defaultValue: 0 },
    duration_ms: D.INTEGER.UNSIGNED,
    success: { type: D.BOOLEAN, allowNull: false, defaultValue: true },
    error_code: D.STRING(60),
    job_id: D.INTEGER.UNSIGNED
});

const AiSetting = define('ai_settings', {
    institution_id: { type: D.INTEGER.UNSIGNED, allowNull: false },
    features: D.JSON,
    allowed_document_types: D.JSON,
    identity_scanning_enabled: { type: D.BOOLEAN, allowNull: false, defaultValue: false },
    identity_approval_reference: D.STRING(255),
    monthly_page_limit: { type: D.INTEGER.UNSIGNED, allowNull: false, defaultValue: 2000 },
    monthly_cost_limit_usd: { type: D.DECIMAL(10, 2), allowNull: false, defaultValue: 50 },
    daily_request_limit: { type: D.INTEGER.UNSIGNED, allowNull: false, defaultValue: 500 },
    document_retention_days: { type: D.INTEGER.UNSIGNED, allowNull: false, defaultValue: 90 },
    identity_retention_days: { type: D.INTEGER.UNSIGNED, allowNull: false, defaultValue: 7 },
    updated_by: D.INTEGER.UNSIGNED
});

const ConsentRecord = define('consent_records', {
    institution_id: { type: D.INTEGER.UNSIGNED, allowNull: false },
    collected_by: { type: D.INTEGER.UNSIGNED, allowNull: false },
    purpose: { type: D.STRING(60), allowNull: false },
    subject_name: D.STRING(150),
    guardian_name: D.STRING(150),
    subject_is_minor: { type: D.BOOLEAN, allowNull: false, defaultValue: false },
    method: { type: D.ENUM('SIGNED_FORM', 'VERBAL', 'DIGITAL', 'INSTITUTION_AUTHORIZATION'), allowNull: false },
    statement: D.STRING(1000),
    granted_at: { type: D.DATE, allowNull: false },
    revoked_at: D.DATE
});

// Associations (no DB-level constraint changes; FKs come from the migration).
const opts = { constraints: false };
FieldExpense.belongsTo(User, { foreignKey: 'executive_id', as: 'executive', ...opts });
FieldExpense.belongsTo(User, { foreignKey: 'reviewed_by', as: 'reviewer', ...opts });
FieldExpense.belongsTo(FieldVisit, { foreignKey: 'field_visit_id', as: 'visit', ...opts });
FieldTarget.belongsTo(User, { foreignKey: 'executive_id', as: 'executive', ...opts });
ScanJob.belongsTo(User, { foreignKey: 'created_by', as: 'creator', ...opts });
ScanJob.belongsTo(User, { foreignKey: 'approved_by', as: 'approver', ...opts });
ScanJob.belongsTo(OutreachInstitution, { foreignKey: 'outreach_institution_id', as: 'outreachInstitution', ...opts });
ScanJob.hasMany(ScanPage, { foreignKey: 'job_id', as: 'pages', ...opts });
ScanJob.hasMany(ScanRecord, { foreignKey: 'job_id', as: 'records', ...opts });
ScanPage.belongsTo(Document, { foreignKey: 'document_id', as: 'document', ...opts });
ScanRecord.belongsTo(Lead, { foreignKey: 'duplicate_lead_id', as: 'duplicateLead', ...opts });
AiUsageLog.belongsTo(User, { foreignKey: 'user_id', as: 'user', ...opts });
AiUsageLog.belongsTo(Institution, { foreignKey: 'institution_id', as: 'institution', ...opts });
FieldVisit.belongsTo(OutreachInstitution, { foreignKey: 'outreach_institution_id', as: 'outreachInstitution', ...opts });

module.exports = {
    RefreshToken, AuditLog, IdempotencyKey, DeviceToken, Notification,
    FieldExpense, FieldTarget, Document, ScanTemplate, ScanJob, ScanPage,
    ScanRecord, AiUsageLog, AiSetting, ConsentRecord,
    EXPENSE_CATEGORIES, EXPENSE_STATUSES, TARGET_METRICS, DOCUMENT_PURPOSES,
    SCAN_DOCUMENT_TYPES, SCAN_STATUSES, RECORD_STATUSES
};
