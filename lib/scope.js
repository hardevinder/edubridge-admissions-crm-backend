// Server-side data scoping for field roles. A Field Manager's team is every
// active Field Executive in the same institution (and the same branch when the
// manager is attached to one). All queries also filter on institution_id.

const { Op } = require('sequelize');
const { sequelize, User, Role } = require('../models');

const FIELD_ROLES = ['FIELD_MANAGER', 'FIELD_EXECUTIVE'];
const MANAGEMENT = ['DIRECTOR', 'ADMISSION_HEAD'];

const int = value => {
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < 0) throw new Error('Invalid scope id');
    return n;
};

// SQL subquery selecting the ids of a manager's Field Executives.
function teamSubquery(user) {
    const branch = user.branch_id ? ` AND u.branch_id = ${int(user.branch_id)}` : '';
    return sequelize.literal(`(
        SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id
        WHERE r.code = 'FIELD_EXECUTIVE' AND u.institution_id = ${int(user.institution_id)}${branch}
    )`);
}

async function teamExecutives(user, { activeOnly = true, attributes = ['id', 'name', 'email', 'phone', 'branch_id', 'is_active', 'last_login'] } = {}) {
    const where = { institution_id: user.institution_id };
    if (activeOnly) where.is_active = true;
    if (user.role === 'FIELD_EXECUTIVE') where.id = user.id;
    else if (user.role === 'FIELD_MANAGER' && user.branch_id) where.branch_id = user.branch_id;

    return User.findAll({
        where,
        attributes,
        include: [{ model: Role, as: 'role', attributes: [], where: { code: 'FIELD_EXECUTIVE' } }],
        order: [['name', 'ASC']]
    });
}

async function teamExecutiveIds(user) {
    return (await teamExecutives(user, { activeOnly: false, attributes: ['id'] })).map(u => u.id);
}

async function assertTeamMember(user, executiveId) {
    const ids = await teamExecutiveIds(user);
    if (!ids.includes(Number(executiveId))) {
        const error = new Error('Executive is not in your team');
        error.status = 403;
        throw error;
    }
}

// Lead visibility. Keeps the original COUNSELLOR / FIELD_EXECUTIVE behaviour and
// extends it: executives also see leads re-assigned to them (field_owner_id),
// managers see leads owned or created by their team.
function leadScope(req) {
    const where = { institution_id: req.institutionId };
    const role = req.user.role;

    if (role === 'COUNSELLOR') where.assigned_to = req.user.id;

    if (role === 'FIELD_EXECUTIVE') {
        where[Op.and] = [{
            [Op.or]: [
                { created_by: req.user.id },
                { field_owner_id: req.user.id }
            ]
        }];
    }

    if (role === 'FIELD_MANAGER') {
        const team = teamSubquery(req.user);
        where[Op.and] = [{
            [Op.or]: [
                { created_by: req.user.id },
                { created_by: { [Op.in]: team } },
                { field_owner_id: { [Op.in]: team } }
            ]
        }];
    }

    return where;
}

// Executive-scoped records (visits, plans, expenses): executive_id column.
async function executiveWhere(req, column = 'executive_id', requested) {
    const where = { institution_id: req.institutionId };
    const role = req.user.role;

    if (role === 'FIELD_EXECUTIVE') {
        where[column] = req.user.id;
    } else if (role === 'FIELD_MANAGER') {
        const ids = await teamExecutiveIds(req.user);
        if (requested) {
            if (!ids.includes(Number(requested))) where[column] = -1;
            else where[column] = Number(requested);
        } else {
            where[column] = { [Op.in]: ids.length ? ids : [-1] };
        }
    } else if (requested) {
        where[column] = Number(requested);
    }

    return where;
}

module.exports = {
    FIELD_ROLES,
    MANAGEMENT,
    teamSubquery,
    teamExecutives,
    teamExecutiveIds,
    assertTeamMember,
    leadScope,
    executiveWhere
};
