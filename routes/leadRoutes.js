const express = require('express');

const controller = require('../controllers/leadController');

const {
    authenticate,
    authorize,
    requireInstitution
} = require('../middleware/auth');

const router = express.Router();

const management = ['DIRECTOR', 'ADMISSION_HEAD'];

const leadUsers = [
    ...management,
    'COUNSELLOR',
    'FIELD_MANAGER',
    'FIELD_EXECUTIVE'
];

// Field roles may work enquiries within their own scope (lib/scope.js).
// Admission decisions (ADMITTED) still require management in the controller.
const followupUsers = [
    ...management,
    'COUNSELLOR',
    'FIELD_MANAGER',
    'FIELD_EXECUTIVE'
];

router.use(authenticate, requireInstitution);

router.get(
    '/',
    authorize(...leadUsers),
    controller.list
);

router.post(
    '/',
    authorize(...leadUsers),
    controller.create
);

router.get(
    '/pending-followups',
    authorize(...followupUsers),
    controller.pendingFollowups
);

router.get(
    '/:id',
    authorize(...leadUsers),
    controller.getOne
);

router.patch(
    '/:id/details',
    authorize(...followupUsers),
    controller.updateDetails
);

router.patch(
    '/:id/assign',
    authorize(...management, 'FIELD_MANAGER'),
    controller.assign
);

router.patch(
    '/:id/field-owner',
    authorize(...management, 'FIELD_MANAGER'),
    controller.assignFieldOwner
);

router.patch(
    '/:id/status',
    authorize(...followupUsers),
    controller.updateStatus
);

router.patch(
    '/:id/priority',
    authorize(...followupUsers),
    controller.updatePriority
);

router.post(
    '/:id/followups',
    authorize(...followupUsers),
    controller.addFollowup
);

module.exports = router;
