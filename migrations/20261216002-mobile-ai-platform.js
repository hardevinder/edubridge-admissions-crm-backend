// Additive schema for mobile, offline sync, SmartScan, AI usage, expenses,
// notifications, audit logging and refresh tokens. Existing columns are never
// modified; every new column is nullable or has a default so existing rows
// stay valid. down() removes only what up() added.

const NEW_TABLES = [
    'refresh_tokens', 'audit_logs', 'idempotency_keys', 'device_tokens',
    'notifications', 'field_expenses', 'field_targets', 'documents',
    'scan_templates', 'scan_jobs', 'scan_pages', 'scan_records',
    'ai_usage_logs', 'ai_settings', 'consent_records'
];

const LEAD_COLUMNS = [
    'field_owner_id', 'mother_name', 'district', 'address', 'custom_fields',
    'phone_normalized', 'client_uuid', 'scan_job_id', 'scan_record_id'
];

const VISIT_COLUMNS = [
    'visit_status', 'plan_id', 'outreach_institution_id', 'check_in_at',
    'check_in_lat', 'check_in_lng', 'check_in_accuracy_m', 'check_out_at',
    'check_out_lat', 'check_out_lng', 'duration_minutes', 'ai_summary', 'client_uuid'
];

module.exports = {
    async up({ qi, Sequelize: S, sequelize, h }) {
        const pk = { type: S.INTEGER.UNSIGNED, autoIncrement: true, primaryKey: true };
        const uint = (allowNull = true) => ({ type: S.INTEGER.UNSIGNED, allowNull });
        const ts = {
            created_at: { type: S.DATE, allowNull: false },
            updated_at: { type: S.DATE, allowNull: false }
        };
        const fk = (table, allowNull = true, onDelete = 'RESTRICT') => ({
            type: S.INTEGER.UNSIGNED,
            allowNull,
            references: { model: table, key: 'id' },
            onDelete,
            onUpdate: 'CASCADE'
        });

        // ---- leads: field ownership, extra register fields, dedupe, sync ----
        await h.addColumnIfMissing('leads', 'field_owner_id', fk('users'));
        await h.addColumnIfMissing('leads', 'mother_name', { type: S.STRING(150), allowNull: true });
        await h.addColumnIfMissing('leads', 'district', { type: S.STRING(100), allowNull: true });
        await h.addColumnIfMissing('leads', 'address', { type: S.TEXT, allowNull: true });
        await h.addColumnIfMissing('leads', 'custom_fields', { type: S.JSON, allowNull: true });
        await h.addColumnIfMissing('leads', 'phone_normalized', { type: S.STRING(15), allowNull: true });
        await h.addColumnIfMissing('leads', 'client_uuid', { type: S.STRING(64), allowNull: true });
        await h.addColumnIfMissing('leads', 'scan_job_id', uint());
        await h.addColumnIfMissing('leads', 'scan_record_id', uint());
        await h.addIndexIfMissing('leads', ['institution_id', 'phone_normalized'], { name: 'idx_leads_inst_phone_norm' });
        await h.addIndexIfMissing('leads', ['institution_id', 'field_owner_id'], { name: 'idx_leads_inst_field_owner' });
        await h.addIndexIfMissing('leads', ['institution_id', 'created_by', 'created_at'], { name: 'idx_leads_inst_creator_created' });
        await h.addIndexIfMissing('leads', ['institution_id', 'client_uuid'], { name: 'uq_leads_inst_client_uuid', unique: true });

        // Backfill normalized phone (last 10 digits) for duplicate detection.
        await sequelize.query(
            `UPDATE leads SET phone_normalized =
                RIGHT(REGEXP_REPLACE(phone, '[^0-9]', ''), 10)
             WHERE phone_normalized IS NULL AND phone IS NOT NULL`
        );

        // ---- field_visits: check-in / check-out and plan linkage ----
        await h.addColumnIfMissing('field_visits', 'visit_status', {
            type: S.ENUM('CHECKED_IN', 'COMPLETED'), allowNull: false, defaultValue: 'COMPLETED'
        });
        await h.addColumnIfMissing('field_visits', 'plan_id', uint());
        await h.addColumnIfMissing('field_visits', 'outreach_institution_id', uint());
        await h.addColumnIfMissing('field_visits', 'check_in_at', { type: S.DATE, allowNull: true });
        await h.addColumnIfMissing('field_visits', 'check_in_lat', { type: S.DECIMAL(10, 7), allowNull: true });
        await h.addColumnIfMissing('field_visits', 'check_in_lng', { type: S.DECIMAL(10, 7), allowNull: true });
        await h.addColumnIfMissing('field_visits', 'check_in_accuracy_m', { type: S.INTEGER.UNSIGNED, allowNull: true });
        await h.addColumnIfMissing('field_visits', 'check_out_at', { type: S.DATE, allowNull: true });
        await h.addColumnIfMissing('field_visits', 'check_out_lat', { type: S.DECIMAL(10, 7), allowNull: true });
        await h.addColumnIfMissing('field_visits', 'check_out_lng', { type: S.DECIMAL(10, 7), allowNull: true });
        await h.addColumnIfMissing('field_visits', 'duration_minutes', { type: S.INTEGER.UNSIGNED, allowNull: true });
        await h.addColumnIfMissing('field_visits', 'ai_summary', { type: S.TEXT, allowNull: true });
        await h.addColumnIfMissing('field_visits', 'client_uuid', { type: S.STRING(64), allowNull: true });
        await h.addIndexIfMissing('field_visits', ['institution_id', 'client_uuid'], { name: 'uq_visits_inst_client_uuid', unique: true });

        // ---- auth ----
        await h.createTableIfMissing('refresh_tokens', {
            id: pk,
            user_id: fk('users', false, 'CASCADE'),
            family_id: { type: S.STRING(64), allowNull: false },
            token_hash: { type: S.STRING(64), allowNull: false, unique: true },
            device_id: { type: S.STRING(100), allowNull: true },
            device_name: { type: S.STRING(150), allowNull: true },
            ip: { type: S.STRING(64), allowNull: true },
            user_agent: { type: S.STRING(255), allowNull: true },
            expires_at: { type: S.DATE, allowNull: false },
            revoked_at: { type: S.DATE, allowNull: true },
            replaced_by_hash: { type: S.STRING(64), allowNull: true },
            ...ts
        }, [[['user_id', 'revoked_at']], [['family_id']]]);

        await h.createTableIfMissing('audit_logs', {
            id: { type: S.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
            institution_id: uint(),
            user_id: uint(),
            action: { type: S.STRING(100), allowNull: false },
            entity_type: { type: S.STRING(60), allowNull: true },
            entity_id: { type: S.STRING(64), allowNull: true },
            metadata: { type: S.JSON, allowNull: true },
            ip: { type: S.STRING(64), allowNull: true },
            ...ts
        }, [[['institution_id', 'created_at']], [['entity_type', 'entity_id']], [['user_id', 'created_at']]]);

        await h.createTableIfMissing('idempotency_keys', {
            id: pk,
            user_id: fk('users', false, 'CASCADE'),
            idem_key: { type: S.STRING(100), allowNull: false },
            method: { type: S.STRING(10), allowNull: false },
            path: { type: S.STRING(255), allowNull: false },
            request_hash: { type: S.STRING(64), allowNull: false },
            status_code: { type: S.INTEGER, allowNull: true },
            response: { type: S.JSON, allowNull: true },
            ...ts
        }, [[['user_id', 'idem_key'], { unique: true, name: 'uq_idem_user_key' }], [['created_at']]]);

        await h.createTableIfMissing('device_tokens', {
            id: pk,
            user_id: fk('users', false, 'CASCADE'),
            institution_id: uint(),
            platform: { type: S.ENUM('ANDROID', 'IOS', 'WEB'), allowNull: false },
            token: { type: S.STRING(512), allowNull: false },
            app_version: { type: S.STRING(30), allowNull: true },
            last_seen_at: { type: S.DATE, allowNull: true },
            ...ts
        }, [[['user_id']], [['token'], { unique: true, name: 'uq_device_token' }]]);

        await h.createTableIfMissing('notifications', {
            id: { type: S.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
            institution_id: uint(),
            user_id: fk('users', false, 'CASCADE'),
            type: { type: S.STRING(60), allowNull: false },
            title: { type: S.STRING(200), allowNull: false },
            body: { type: S.STRING(1000), allowNull: true },
            data: { type: S.JSON, allowNull: true },
            dedupe_key: { type: S.STRING(150), allowNull: true },
            read_at: { type: S.DATE, allowNull: true },
            ...ts
        }, [[['user_id', 'read_at', 'created_at']], [['user_id', 'dedupe_key'], { unique: true, name: 'uq_notif_user_dedupe' }]]);

        // ---- field operations ----
        await h.createTableIfMissing('field_expenses', {
            id: pk,
            institution_id: fk('institutions', false),
            branch_id: uint(),
            executive_id: fk('users', false),
            expense_date: { type: S.DATEONLY, allowNull: false },
            category: {
                type: S.ENUM('TRAVEL', 'FOOD', 'ACCOMMODATION', 'PRINTING', 'EVENT', 'COMMUNICATION', 'OTHER'),
                allowNull: false
            },
            amount: { type: S.DECIMAL(12, 2), allowNull: false },
            distance_km: { type: S.DECIMAL(8, 2), allowNull: true },
            description: { type: S.STRING(1000), allowNull: true },
            field_visit_id: uint(),
            receipt_document_id: uint(),
            status: {
                type: S.ENUM('DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED'),
                allowNull: false,
                defaultValue: 'SUBMITTED'
            },
            reviewed_by: fk('users'),
            reviewed_at: { type: S.DATE, allowNull: true },
            review_remarks: { type: S.STRING(1000), allowNull: true },
            client_uuid: { type: S.STRING(64), allowNull: true },
            ...ts
        }, [
            [['institution_id', 'executive_id', 'expense_date']],
            [['institution_id', 'status']],
            [['institution_id', 'client_uuid'], { unique: true, name: 'uq_expense_inst_client_uuid' }]
        ]);

        await h.createTableIfMissing('field_targets', {
            id: pk,
            institution_id: fk('institutions', false),
            executive_id: fk('users'),
            metric: { type: S.ENUM('ENQUIRIES', 'VISITS', 'ADMISSIONS'), allowNull: false },
            period_start: { type: S.DATEONLY, allowNull: false },
            period_end: { type: S.DATEONLY, allowNull: false },
            target_value: { type: S.INTEGER.UNSIGNED, allowNull: false },
            set_by: fk('users', false),
            notes: { type: S.STRING(500), allowNull: true },
            ...ts
        }, [[['institution_id', 'period_start', 'period_end']], [['institution_id', 'executive_id']]]);

        // ---- documents & SmartScan ----
        await h.createTableIfMissing('documents', {
            id: pk,
            institution_id: fk('institutions', false),
            uploaded_by: fk('users', false),
            purpose: {
                type: S.ENUM('REGISTER', 'ENQUIRY_FORM', 'ADMISSION_FORM', 'STUDENT_LIST',
                    'BUSINESS_CARD', 'CONTACT_SHEET', 'IDENTITY', 'RECEIPT', 'ATTACHMENT', 'AUDIO', 'OTHER'),
                allowNull: false
            },
            original_name: { type: S.STRING(255), allowNull: true },
            mime_type: { type: S.STRING(100), allowNull: false },
            size_bytes: { type: S.INTEGER.UNSIGNED, allowNull: false },
            sha256: { type: S.STRING(64), allowNull: false },
            storage_key: { type: S.STRING(255), allowNull: false },
            encrypted: { type: S.BOOLEAN, allowNull: false, defaultValue: true },
            lead_id: uint(),
            related_type: { type: S.STRING(40), allowNull: true },
            related_id: uint(),
            consent_id: uint(),
            sensitive: { type: S.BOOLEAN, allowNull: false, defaultValue: false },
            retention_until: { type: S.DATE, allowNull: true },
            deleted_at: { type: S.DATE, allowNull: true },
            ...ts
        }, [[['institution_id', 'related_type', 'related_id']], [['institution_id', 'lead_id']], [['retention_until']]]);

        await h.createTableIfMissing('scan_templates', {
            id: pk,
            institution_id: fk('institutions', false),
            name: { type: S.STRING(150), allowNull: false },
            document_type: { type: S.STRING(40), allowNull: false },
            outreach_institution_id: uint(),
            column_mapping: { type: S.JSON, allowNull: false },
            created_by: fk('users', false),
            is_active: { type: S.BOOLEAN, allowNull: false, defaultValue: true },
            ...ts
        }, [[['institution_id', 'is_active']]]);

        await h.createTableIfMissing('scan_jobs', {
            id: pk,
            institution_id: fk('institutions', false),
            created_by: fk('users', false),
            document_type: {
                type: S.ENUM('REGISTER', 'ENQUIRY_FORM', 'ADMISSION_FORM', 'STUDENT_LIST',
                    'BUSINESS_CARD', 'CONTACT_SHEET', 'IDENTITY', 'CUSTOM'),
                allowNull: false
            },
            status: {
                type: S.ENUM('QUEUED', 'PROCESSING', 'REVIEW', 'IMPORTING', 'COMPLETED', 'FAILED', 'CANCELLED'),
                allowNull: false,
                defaultValue: 'QUEUED'
            },
            title: { type: S.STRING(200), allowNull: true },
            template_id: uint(),
            outreach_institution_id: uint(),
            academic_session_id: uint(),
            source_id: uint(),
            language_hint: { type: S.STRING(30), allowNull: true },
            purpose_note: { type: S.STRING(500), allowNull: true },
            consent_id: uint(),
            total_pages: { type: S.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
            processed_pages: { type: S.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
            records_extracted: { type: S.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
            records_imported: { type: S.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
            records_duplicate: { type: S.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
            records_corrected: { type: S.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
            provider: { type: S.STRING(40), allowNull: true },
            model: { type: S.STRING(80), allowNull: true },
            attempts: { type: S.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
            cancel_requested: { type: S.BOOLEAN, allowNull: false, defaultValue: false },
            error_message: { type: S.STRING(1000), allowNull: true },
            detected_columns: { type: S.JSON, allowNull: true },
            column_mapping: { type: S.JSON, allowNull: true },
            locked_at: { type: S.DATE, allowNull: true },
            started_at: { type: S.DATE, allowNull: true },
            finished_at: { type: S.DATE, allowNull: true },
            processing_ms: { type: S.INTEGER.UNSIGNED, allowNull: true },
            est_cost_usd: { type: S.DECIMAL(10, 5), allowNull: false, defaultValue: 0 },
            reviewed_by: fk('users'),
            approval_status: {
                type: S.ENUM('NOT_REQUESTED', 'PENDING', 'APPROVED', 'REJECTED'),
                allowNull: false,
                defaultValue: 'NOT_REQUESTED'
            },
            approval_requested_at: { type: S.DATE, allowNull: true },
            approved_by: fk('users'),
            approved_at: { type: S.DATE, allowNull: true },
            approval_remarks: { type: S.STRING(1000), allowNull: true },
            client_uuid: { type: S.STRING(64), allowNull: true },
            ...ts
        }, [
            [['institution_id', 'approval_status']],
            [['institution_id', 'status', 'created_at']],
            [['institution_id', 'created_by', 'created_at']],
            [['status', 'locked_at']],
            [['institution_id', 'client_uuid'], { unique: true, name: 'uq_scan_job_inst_client_uuid' }]
        ]);

        await h.createTableIfMissing('scan_pages', {
            id: pk,
            job_id: fk('scan_jobs', false, 'CASCADE'),
            document_id: fk('documents', false),
            page_number: { type: S.INTEGER.UNSIGNED, allowNull: false },
            status: {
                type: S.ENUM('PENDING', 'PROCESSING', 'DONE', 'FAILED'),
                allowNull: false,
                defaultValue: 'PENDING'
            },
            quality: { type: S.JSON, allowNull: true },
            result: { type: S.JSON, allowNull: true },
            error_message: { type: S.STRING(1000), allowNull: true },
            processing_ms: { type: S.INTEGER.UNSIGNED, allowNull: true },
            ...ts
        }, [[['job_id', 'page_number'], { unique: true, name: 'uq_scan_page_job_page' }]]);

        await h.createTableIfMissing('scan_records', {
            id: pk,
            job_id: fk('scan_jobs', false, 'CASCADE'),
            institution_id: fk('institutions', false),
            page_number: { type: S.INTEGER.UNSIGNED, allowNull: true },
            row_number: { type: S.INTEGER.UNSIGNED, allowNull: true },
            raw: { type: S.JSON, allowNull: true },
            data: { type: S.JSON, allowNull: false },
            original_data: { type: S.JSON, allowNull: true },
            flags: { type: S.JSON, allowNull: true },
            confidence: { type: S.JSON, allowNull: true },
            validation: { type: S.JSON, allowNull: true },
            duplicate_lead_id: uint(),
            duplicate_record_id: uint(),
            duplicate_reason: { type: S.STRING(100), allowNull: true },
            status: {
                type: S.ENUM('PENDING', 'VERIFIED', 'IMPORTED', 'UPDATED', 'SKIPPED', 'FAILED'),
                allowNull: false,
                defaultValue: 'PENDING'
            },
            lead_id: uint(),
            import_error: { type: S.STRING(500), allowNull: true },
            corrections: { type: S.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
            edited_by: uint(),
            edited_at: { type: S.DATE, allowNull: true },
            imported_by: uint(),
            imported_at: { type: S.DATE, allowNull: true },
            ...ts
        }, [[['job_id', 'status']], [['job_id', 'page_number', 'row_number'], { name: 'idx_scan_records_job_page_row' }], [['institution_id', 'status']]]);

        // ---- AI governance ----
        await h.createTableIfMissing('ai_usage_logs', {
            id: { type: S.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
            institution_id: uint(),
            user_id: uint(),
            feature: { type: S.STRING(40), allowNull: false },
            provider: { type: S.STRING(40), allowNull: false },
            model: { type: S.STRING(80), allowNull: true },
            input_tokens: { type: S.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
            output_tokens: { type: S.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
            pages: { type: S.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
            audio_seconds: { type: S.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
            est_cost_usd: { type: S.DECIMAL(10, 5), allowNull: false, defaultValue: 0 },
            duration_ms: { type: S.INTEGER.UNSIGNED, allowNull: true },
            success: { type: S.BOOLEAN, allowNull: false, defaultValue: true },
            error_code: { type: S.STRING(60), allowNull: true },
            job_id: uint(),
            ...ts
        }, [[['institution_id', 'created_at']], [['institution_id', 'user_id', 'created_at']], [['feature', 'created_at']]]);

        await h.createTableIfMissing('ai_settings', {
            id: pk,
            institution_id: { ...fk('institutions', false, 'CASCADE'), unique: true },
            features: { type: S.JSON, allowNull: true },
            allowed_document_types: { type: S.JSON, allowNull: true },
            identity_scanning_enabled: { type: S.BOOLEAN, allowNull: false, defaultValue: false },
            identity_approval_reference: { type: S.STRING(255), allowNull: true },
            monthly_page_limit: { type: S.INTEGER.UNSIGNED, allowNull: false, defaultValue: 2000 },
            monthly_cost_limit_usd: { type: S.DECIMAL(10, 2), allowNull: false, defaultValue: 50 },
            daily_request_limit: { type: S.INTEGER.UNSIGNED, allowNull: false, defaultValue: 500 },
            document_retention_days: { type: S.INTEGER.UNSIGNED, allowNull: false, defaultValue: 90 },
            identity_retention_days: { type: S.INTEGER.UNSIGNED, allowNull: false, defaultValue: 7 },
            updated_by: uint(),
            ...ts
        });

        await h.createTableIfMissing('consent_records', {
            id: pk,
            institution_id: fk('institutions', false),
            collected_by: fk('users', false),
            purpose: { type: S.STRING(60), allowNull: false },
            subject_name: { type: S.STRING(150), allowNull: true },
            guardian_name: { type: S.STRING(150), allowNull: true },
            subject_is_minor: { type: S.BOOLEAN, allowNull: false, defaultValue: false },
            method: {
                type: S.ENUM('SIGNED_FORM', 'VERBAL', 'DIGITAL', 'INSTITUTION_AUTHORIZATION'),
                allowNull: false
            },
            statement: { type: S.STRING(1000), allowNull: true },
            granted_at: { type: S.DATE, allowNull: false },
            revoked_at: { type: S.DATE, allowNull: true },
            ...ts
        }, [[['institution_id', 'purpose']]]);
    },

    async down({ h }) {
        for (const table of [...NEW_TABLES].reverse()) {
            await h.dropTableIfExists(table);
        }
        for (const name of ['uq_visits_inst_client_uuid']) {
            await h.removeIndexIfExists('field_visits', name);
        }
        for (const column of VISIT_COLUMNS) {
            await h.removeColumnIfExists('field_visits', column);
        }
        for (const name of [
            'idx_leads_inst_phone_norm', 'idx_leads_inst_field_owner',
            'idx_leads_inst_creator_created', 'uq_leads_inst_client_uuid'
        ]) {
            await h.removeIndexIfExists('leads', name);
        }
        for (const column of LEAD_COLUMNS) {
            await h.removeColumnIfExists('leads', column);
        }
    }
};
