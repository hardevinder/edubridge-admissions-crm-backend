// Shared HTTP helpers: consistent errors, async handler, pagination and
// validation. Response shapes match the existing API ({ success, message }).

const { z } = require('zod');

class AppError extends Error {
    constructor(message, status = 400, code) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

const fail = (message, status = 400, code) => {
    throw new AppError(message, status, code);
};

// Wraps an async controller; client errors become JSON, the rest go to next().
const handle = fn => async (req, res, next) => {
    try {
        await fn(req, res, next);
    } catch (error) {
        if (error instanceof z.ZodError) {
            return res.status(400).json({
                success: false,
                message: 'Validation failed',
                errors: error.issues.map(issue => ({
                    field: issue.path.join('.'),
                    message: issue.message
                }))
            });
        }

        if (error.status >= 400 && error.status < 500) {
            return res.status(error.status).json({
                success: false,
                message: error.message,
                ...(error.code ? { code: error.code } : {})
            });
        }

        if (error.name === 'SequelizeUniqueConstraintError') {
            return res.status(409).json({
                success: false,
                message: 'Duplicate record'
            });
        }

        next(error);
    }
};

const parse = (schema, value) => schema.parse(value ?? {});

function pagination(query, defaults = {}) {
    const max = defaults.max || 100;
    const page = Math.max(1, Math.floor(Number(query.page) || 1));
    const limit = Math.min(
        max,
        Math.max(1, Math.floor(Number(query.limit) || defaults.limit || 20))
    );

    return { page, limit, offset: (page - 1) * limit };
}

function paged(rows, count, { page, limit }) {
    return {
        success: true,
        data: rows,
        pagination: {
            total: count,
            page,
            limit,
            totalPages: Math.ceil(count / limit)
        }
    };
}

// Whitelisted sort: ?sort=-created_at or ?sort=name
function sorting(value, allowed, fallback) {
    if (typeof value !== 'string' || !value) return [fallback];

    const desc = value.startsWith('-');
    const field = desc ? value.slice(1) : value;

    if (!allowed.includes(field)) return [fallback];

    return [[field, desc ? 'DESC' : 'ASC']];
}

const id = z.coerce.number().int().positive();
const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD')
    .refine(v => {
        const d = new Date(`${v}T00:00:00Z`);
        return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
    }, 'Invalid date');
const text = max => z.string().trim().max(max);
const optText = max => z.preprocess(
    v => (v === '' ? null : v),
    z.string().trim().max(max).nullable().optional()
);

const todayIST = () => new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
}).format(new Date());

module.exports = {
    AppError,
    fail,
    handle,
    parse,
    pagination,
    paged,
    sorting,
    z,
    v: { id, dateOnly, text, optText },
    todayIST
};
