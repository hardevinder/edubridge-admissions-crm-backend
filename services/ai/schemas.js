// Strict schemas for provider output. Anything outside the schema is
// rejected; strings are length-capped; unknown keys are dropped.

const { z } = require('zod');
const { FIELDS } = require('./fields');

const cell = z.union([z.string().max(2000), z.null()]);

const cells = z.object(Object.fromEntries(FIELDS.map(f => [f, cell])));

const record = z.object({
    row_number: z.number().int().min(0).max(100000).nullable(),
    cells,
    unclear_fields: z.array(z.string().max(40)).max(FIELDS.length),
    unreadable_fields: z.array(z.string().max(40)).max(FIELDS.length),
    extra: z.array(z.object({ header: z.string().max(100), value: cell })).max(20)
});

const extraction = z.object({
    document: z.object({
        detected_type: z.string().max(40),
        languages: z.array(z.string().max(20)).max(5),
        columns: z.array(z.object({
            header: z.string().max(100),
            mapped_field: z.union([z.enum(FIELDS), z.null()])
        })).max(40),
        is_tabular: z.boolean(),
        notes: z.union([z.string().max(500), z.null()])
    }),
    records: z.array(record).max(200)
});

const enquiryDraft = z.object({
    cells,
    followup_date: z.union([z.string().max(30), z.null()]),
    unclear_fields: z.array(z.string().max(40)).max(FIELDS.length),
    notes: z.union([z.string().max(500), z.null()])
});

// JSON Schema mirrors for providers that support structured output.
const nullableString = { type: ['string', 'null'] };
const cellsJson = {
    type: 'object',
    additionalProperties: false,
    required: FIELDS,
    properties: Object.fromEntries(FIELDS.map(f => [f, nullableString]))
};

const extractionJsonSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['document', 'records'],
    properties: {
        document: {
            type: 'object',
            additionalProperties: false,
            required: ['detected_type', 'languages', 'columns', 'is_tabular', 'notes'],
            properties: {
                detected_type: { type: 'string' },
                languages: { type: 'array', items: { type: 'string' } },
                columns: {
                    type: 'array',
                    items: {
                        type: 'object',
                        additionalProperties: false,
                        required: ['header', 'mapped_field'],
                        properties: {
                            header: { type: 'string' },
                            mapped_field: { type: ['string', 'null'], enum: [...FIELDS, null] }
                        }
                    }
                },
                is_tabular: { type: 'boolean' },
                notes: nullableString
            }
        },
        records: {
            type: 'array',
            items: {
                type: 'object',
                additionalProperties: false,
                required: ['row_number', 'cells', 'unclear_fields', 'unreadable_fields', 'extra'],
                properties: {
                    row_number: { type: ['integer', 'null'] },
                    cells: cellsJson,
                    unclear_fields: { type: 'array', items: { type: 'string' } },
                    unreadable_fields: { type: 'array', items: { type: 'string' } },
                    extra: {
                        type: 'array',
                        items: {
                            type: 'object',
                            additionalProperties: false,
                            required: ['header', 'value'],
                            properties: { header: { type: 'string' }, value: nullableString }
                        }
                    }
                }
            }
        }
    }
};

const enquiryDraftJsonSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['cells', 'followup_date', 'unclear_fields', 'notes'],
    properties: {
        cells: cellsJson,
        followup_date: nullableString,
        unclear_fields: { type: 'array', items: { type: 'string' } },
        notes: nullableString
    }
};

module.exports = { extraction, enquiryDraft, extractionJsonSchema, enquiryDraftJsonSchema };
