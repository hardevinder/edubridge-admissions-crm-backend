// Baseline: create any legacy model table that is missing (CREATE TABLE IF NOT
// EXISTS semantics). Existing tables are never altered. Down is a no-op so a
// rollback can never drop pre-existing production tables.

const LEGACY = [
    'index', 'FieldVisit', 'FieldActivityPlan', 'CrmCallLog', 'DailyBriefing',
    'EmailCampaign', 'EmailCommunication', 'EnquiryQRCode', 'QRRegistration',
    'MarketingBudget', 'MarketingExpense', 'OutreachInstitution',
    'OutreachInteraction', 'AdmissionTarget'
];

module.exports = {
    async up({ sequelize }) {
        LEGACY.forEach(name => require(`../models/${name}`));
        const order = [
            'institutions', 'roles', 'branches', 'users', 'academic_sessions',
            'programs', 'lead_sources', 'leads'
        ];
        const models = Object.values(sequelize.models)
            .filter(m => !m.options.v2)
            .sort((a, b) => {
                const ia = order.indexOf(a.tableName);
                const ib = order.indexOf(b.tableName);
                return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
            });
        for (const model of models) {
            // MySQL limits identifiers to 64 chars; name long indexes explicitly.
            for (const index of model.options.indexes || []) {
                const fields = (index.fields || []).map(f => f.name || f);
                const auto = `${model.tableName}_${fields.join('_')}`;
                if ((index.name || auto).length > 64) {
                    index.name = `idx_${model.tableName}`.slice(0, 40) + '_' +
                        require('crypto').createHash('sha1').update(auto).digest('hex').slice(0, 10);
                }
            }
            await model.sync({ force: false, alter: false });
        }
    },
    async down() {}
};
