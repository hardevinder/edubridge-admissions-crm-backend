const { Op } = require('sequelize');

const {
    Branch,
    Program,
    AcademicSession,
    LeadSource,
    User,
    Role
} = require('../models');

exports.getMasters = async (req, res, next) => {
    try {

        const where = {
            institution_id: req.institutionId,
            is_active: true
        };

        const management = [
            'DIRECTOR', 'ADMISSION_HEAD'
        ].includes(req.user.role);

        const branchWhere = {
            ...where,
            // Users without a branch see institution-wide masters.
            ...(!management && req.user.branch_id ? { id: req.user.branch_id } : {})
        };

        const programWhere = {
            ...where,
            // Branch users see their branch's programs plus institution-wide ones.
            ...(!management && req.user.branch_id ? { branch_id: { [Op.or]: [req.user.branch_id, null] } } : {})
        };

        const [
            branches,
            programs,
            sessions,
            sources,
            counsellors
        ] = await Promise.all([

            Branch.findAll({
                where: branchWhere,
                order: [['name', 'ASC']]
            }),

            Program.findAll({
                where: programWhere,
                order: [['name', 'ASC']]
            }),

            AcademicSession.findAll({
                where,
                order: [['name', 'DESC']]
            }),

            LeadSource.findAll({
                where,
                order: [['name', 'ASC']]
            }),

            // Field managers allocate team enquiries to counsellors.
            (management || req.user.role === 'FIELD_MANAGER') ? User.findAll({
                where: management || !req.user.branch_id ? where : { ...where, branch_id: req.user.branch_id },
                attributes: ['id', 'name', 'email', 'branch_id'],
                include: [{
                    model: Role,
                    as: 'role',
                    attributes: ['code'],
                    where: { code: 'COUNSELLOR' }
                }]
            }) : Promise.resolve([])
        ]);

        res.json({
            success: true,
            data: {
                branches,
                programs,
                sessions,
                sources,
                counsellors
            }
        });

    } catch (error) {
        next(error);
    }
};
