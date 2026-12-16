// Role capabilities returned to clients so web and mobile render the right
// navigation. This is a UI hint only: every capability is enforced again by
// the route guards and controller scoping on the server.

const { getSettings } = require('./aiSettingsService');

const ROLE_CAPABILITIES = {
    FIELD_EXECUTIVE: [
        'dashboard.field', 'leads.view_own', 'leads.create', 'leads.edit_own', 'leads.followup',
        'planner.manage_own', 'visits.manage_own', 'outreach.manage', 'qr.manage_own',
        'expenses.submit', 'targets.view_own', 'smartscan.use', 'voice.use', 'notifications.view',
        'reports.daily_own', 'insights.view_own'
    ],
    FIELD_MANAGER: [
        'dashboard.field_manager', 'leads.view_team', 'leads.create', 'leads.edit_team', 'leads.followup',
        'leads.reassign', 'leads.assign_counsellor', 'team.view', 'planner.manage_team',
        'visits.view_team', 'outreach.manage', 'qr.manage_team', 'expenses.submit', 'expenses.approve',
        'targets.manage_team', 'smartscan.use', 'smartscan.approve', 'smartscan.monitor', 'voice.use',
        'notifications.view', 'reports.team', 'insights.view_team', 'analytics.regional', 'campaigns.view'
    ]
};

async function capabilitiesFor(user) {
    const caps = ROLE_CAPABILITIES[user.role] || [];
    const ai = user.institution_id ? await getSettings(user.institution_id) : null;
    return {
        role: user.role,
        permissions: caps,
        ai: ai ? {
            features: ai.features,
            allowed_document_types: ai.allowed_document_types,
            identity_scanning_enabled: ai.identity_scanning_enabled
        } : null
    };
}

module.exports = { ROLE_CAPABILITIES, capabilitiesFor };
