// CSV / XLSX student lists -> rows with headers. No AI involved.

const { parse } = require('csv-parse/sync');

const MAX_ROWS = Number(process.env.IMPORT_MAX_ROWS || 5000);

async function readTable(buffer, mime) {
    let rows;
    if (mime === 'text/csv') {
        rows = parse(buffer.toString('utf8').replace(/^﻿/, ''), {
            relax_column_count: true, skip_empty_lines: true, trim: true, bom: true
        });
    } else {
        const { readSheet } = await import('read-excel-file/node');
        const sheet = await readSheet(buffer);
        rows = sheet.map(r => r.map(c => (c == null ? '' : c instanceof Date ? c.toISOString().slice(0, 10) : String(c).trim())));
    }

    rows = rows.filter(r => r.some(c => String(c).trim() !== ''));
    if (!rows.length) {
        const error = new Error('The file has no rows');
        error.status = 400;
        throw error;
    }
    if (rows.length - 1 > MAX_ROWS) {
        const error = new Error(`At most ${MAX_ROWS} rows can be imported at once`);
        error.status = 400;
        throw error;
    }

    const headers = rows[0].map((h, i) => String(h || `Column ${i + 1}`).slice(0, 100));
    return {
        headers,
        rows: rows.slice(1).map(r => Object.fromEntries(headers.map((h, i) => [h, r[i] == null ? '' : String(r[i]).slice(0, 2000)])))
    };
}

module.exports = { readTable };
