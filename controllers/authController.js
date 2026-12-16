const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { Op } = require('sequelize');
const { RefreshToken, DeviceToken } = require('../models/platform');
const { audit } = require('../services/auditService');
const { capabilitiesFor } = require('../services/capabilityService');

const REFRESH_DAYS = Number(process.env.REFRESH_TOKEN_DAYS || 30);
const hash = value => crypto.createHash('sha256').update(value).digest('hex');

function signAccess(userId, expiresIn) {
    return jwt.sign(
        { sub: String(userId) },
        process.env.JWT_SECRET,
        {
            algorithm: 'HS256',
            expiresIn,
            issuer: 'edubridge-admissions-crm',
            audience: 'edubridge-crm'
        }
    );
}

async function issueRefresh(user, req, familyId) {
    const raw = crypto.randomBytes(48).toString('base64url');
    const body = req.body || {};
    await RefreshToken.create({
        user_id: user.id,
        family_id: familyId || crypto.randomUUID(),
        token_hash: hash(raw),
        device_id: typeof body.device_id === 'string' ? body.device_id.slice(0, 100) : null,
        device_name: typeof body.device_name === 'string' ? body.device_name.slice(0, 150) : null,
        ip: String(req.ip || '').slice(0, 64),
        user_agent: String(req.headers['user-agent'] || '').slice(0, 255),
        expires_at: new Date(Date.now() + REFRESH_DAYS * 86400000)
    });
    return raw;
}

function publicUser(user) {
    return {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role.code,
        institution_id: user.institution_id,
        institution_name: user.institution?.name || null,
        branch_id: user.branch_id
    };
}

const {
    User,
    Role,
    Institution
} = require('../models');

exports.login = async (req, res, next) => {
    try {
        const { email, password } = req.body || {};

        if (
            typeof email !== 'string' ||
            typeof password !== 'string' ||
            email.length > 190 ||
            password.length > 72 ||
            Buffer.byteLength(password, 'utf8') > 72 ||
            !email.trim() ||
            !password
        ) {
            return res.status(400).json({
                success: false,
                message: 'Valid email and password are required'
            });
        }

        const user = await User.scope('withPassword').findOne({
            where: {
                email: email.trim().toLowerCase(),
                is_active: true
            },
            include: [
                { model: Role, as: 'role' },
                { model: Institution, as: 'institution' }
            ]
        });

        if (!user || !await bcrypt.compare(password, user.password_hash)) {
            return res.status(401).json({
                success: false,
                message: 'Invalid email or password'
            });
        }

        if (
            !user.role ||
            (
                user.role.code !== 'SUPER_ADMIN' &&
                !user.institution?.is_active
            )
        ) {
            return res.status(403).json({
                success: false,
                message: 'Account access unavailable'
            });
        }

        // Mobile clients identify a device and receive a short-lived access
        // token plus a rotating refresh token. Web keeps its original flow.
        const mobile = typeof req.body.device_id === 'string' && req.body.device_id.length >= 8;
        const accessTtl = mobile
            ? (process.env.MOBILE_ACCESS_TOKEN_TTL || '30m')
            : (process.env.JWT_EXPIRES_IN || '8h');
        const token = signAccess(user.id, accessTtl);
        const refreshToken = mobile ? await issueRefresh(user, req) : undefined;

        await user.update({ last_login: new Date() });

        req.user = { id: user.id, institution_id: user.institution_id };
        audit(req, 'auth.login', 'user', user.id, { mobile });

        res.json({
            success: true,
            token,
            ...(mobile ? { refresh_token: refreshToken, access_expires_in: accessTtl } : {}),
            user: publicUser(user),
            capabilities: await capabilitiesFor(publicUser(user))
        });

    } catch (error) {
        next(error);
    }
};

exports.me = async (req, res, next) => {
    try {
        res.json({
            success: true,
            user: req.user,
            capabilities: await capabilitiesFor(req.user)
        });
    } catch (error) {
        next(error);
    }
};

// POST /auth/refresh { refresh_token } -> rotated pair. Re-use of a rotated
// token revokes the whole family (token theft detection).
exports.refresh = async (req, res, next) => {
    try {
        const raw = req.body?.refresh_token;
        if (typeof raw !== 'string' || raw.length < 32 || raw.length > 200) {
            return res.status(400).json({ success: false, message: 'Refresh token required' });
        }

        const record = await RefreshToken.findOne({ where: { token_hash: hash(raw) } });
        if (!record) {
            return res.status(401).json({ success: false, message: 'Invalid refresh token' });
        }

        if (record.revoked_at) {
            await RefreshToken.update(
                { revoked_at: new Date() },
                { where: { family_id: record.family_id, revoked_at: null } }
            );
            audit({ user: { id: record.user_id }, ip: req.ip }, 'auth.refresh_reuse_detected', 'user', record.user_id);
            return res.status(401).json({ success: false, message: 'Session revoked. Please sign in again.' });
        }

        if (record.expires_at < new Date()) {
            return res.status(401).json({ success: false, message: 'Session expired. Please sign in again.' });
        }

        const user = await User.findByPk(record.user_id, {
            include: [{ model: Role, as: 'role' }, { model: Institution, as: 'institution' }]
        });

        if (!user || !user.is_active || !user.role ||
            (user.role.code !== 'SUPER_ADMIN' && !user.institution?.is_active)) {
            await record.update({ revoked_at: new Date() });
            return res.status(401).json({ success: false, message: 'Account unavailable' });
        }

        req.body.device_id = req.body.device_id || record.device_id;
        req.body.device_name = req.body.device_name || record.device_name;
        const nextToken = await issueRefresh(user, req, record.family_id);
        await record.update({ revoked_at: new Date(), replaced_by_hash: hash(nextToken) });

        const accessTtl = process.env.MOBILE_ACCESS_TOKEN_TTL || '30m';
        res.json({
            success: true,
            token: signAccess(user.id, accessTtl),
            refresh_token: nextToken,
            access_expires_in: accessTtl,
            user: publicUser(user)
        });
    } catch (error) {
        next(error);
    }
};

// POST /auth/logout { refresh_token?, device_token?, all? }
exports.logout = async (req, res, next) => {
    try {
        const body = req.body || {};
        if (body.all === true) {
            await RefreshToken.update(
                { revoked_at: new Date() },
                { where: { user_id: req.user.id, revoked_at: null } }
            );
        } else if (typeof body.refresh_token === 'string') {
            await RefreshToken.update(
                { revoked_at: new Date() },
                { where: { user_id: req.user.id, token_hash: hash(body.refresh_token), revoked_at: null } }
            );
        }
        if (typeof body.device_token === 'string') {
            await DeviceToken.destroy({ where: { user_id: req.user.id, token: body.device_token } });
        }
        audit(req, 'auth.logout', 'user', req.user.id, { all: body.all === true });
        res.json({ success: true, message: 'Signed out' });
    } catch (error) {
        next(error);
    }
};

// GET /auth/sessions - active mobile sessions for the signed-in user
exports.sessions = async (req, res, next) => {
    try {
        const rows = await RefreshToken.findAll({
            where: { user_id: req.user.id, revoked_at: null, expires_at: { [Op.gt]: new Date() } },
            attributes: ['id', 'device_name', 'ip', 'created_at', 'expires_at'],
            order: [['created_at', 'DESC']]
        });
        res.json({ success: true, data: rows });
    } catch (error) {
        next(error);
    }
};
