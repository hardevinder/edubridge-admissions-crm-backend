// Minimal, dependency-free migration runner.
// Usage: node migrations/runner.js [up|down|status]
// Every migration is additive and has a reversible down().

const fs = require('fs');
const path = require('path');
const { Sequelize } = require('sequelize');

const TABLE = 'schema_migrations';

function load() {
    return fs.readdirSync(__dirname)
        .filter(f => /^\d{8,}-.+\.js$/.test(f))
        .sort()
        .map(f => ({ name: f.replace(/\.js$/, ''), ...require(path.join(__dirname, f)) }));
}

async function ensureTable(sequelize) {
    await sequelize.query(
        `CREATE TABLE IF NOT EXISTS ${TABLE} (
            name VARCHAR(190) NOT NULL PRIMARY KEY,
            applied_at DATETIME NOT NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
    );
}

async function applied(sequelize) {
    await ensureTable(sequelize);
    const [rows] = await sequelize.query(`SELECT name FROM ${TABLE} ORDER BY name`);
    return new Set(rows.map(r => r.name));
}

// Idempotent helpers so migrations are safe on fresh and existing databases.
function helpers(qi) {
    return {
        async hasTable(table) {
            const tables = await qi.showAllTables();
            return tables.map(t => (typeof t === 'string' ? t : t.tableName)).includes(table);
        },
        async addColumnIfMissing(table, column, spec) {
            const desc = await qi.describeTable(table);
            if (!desc[column]) await qi.addColumn(table, column, spec);
        },
        async removeColumnIfExists(table, column) {
            const desc = await qi.describeTable(table);
            if (!desc[column]) return;
            // Drop foreign keys on the column first (MySQL refuses otherwise).
            const [fks] = await qi.sequelize.query(
                `SELECT CONSTRAINT_NAME AS name FROM information_schema.KEY_COLUMN_USAGE
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?
                   AND REFERENCED_TABLE_NAME IS NOT NULL`,
                { replacements: [table, column] }
            );
            for (const fk of fks) {
                await qi.sequelize.query(`ALTER TABLE \`${table}\` DROP FOREIGN KEY \`${fk.name}\``);
            }
            await qi.removeColumn(table, column);
        },
        async addIndexIfMissing(table, fields, options = {}) {
            const name = options.name || `${table}_${fields.join('_')}`;
            const indexes = await qi.showIndex(table);
            if (!indexes.some(i => i.name === name)) {
                await qi.addIndex(table, fields, { ...options, name });
            }
        },
        async removeIndexIfExists(table, name) {
            const indexes = await qi.showIndex(table);
            if (indexes.some(i => i.name === name)) await qi.removeIndex(table, name);
        },
        async createTableIfMissing(table, spec, indexes = []) {
            if (await this.hasTable(table)) return;
            await qi.createTable(table, spec, { charset: 'utf8mb4', collate: 'utf8mb4_unicode_ci' });
            for (const [fields, options = {}] of indexes) {
                await qi.addIndex(table, fields, options);
            }
        },
        async dropTableIfExists(table) {
            await qi.dropTable(table).catch(error => {
                if (!/Unknown table/i.test(error.message)) throw error;
            });
        }
    };
}

async function up(sequelize, { log = console.log } = {}) {
    const done = await applied(sequelize);
    const qi = sequelize.getQueryInterface();
    const h = helpers(qi);
    let count = 0;

    for (const m of load()) {
        if (done.has(m.name)) continue;
        log(`→ applying ${m.name}`);
        await m.up({ qi, Sequelize, sequelize, h });
        await sequelize.query(
            `INSERT INTO ${TABLE} (name, applied_at) VALUES (?, NOW())`,
            { replacements: [m.name] }
        );
        count += 1;
    }

    log(count ? `✅ ${count} migration(s) applied` : '✅ Database is up to date');
    return count;
}

async function down(sequelize, { log = console.log } = {}) {
    const done = await applied(sequelize);
    const last = load().filter(m => done.has(m.name)).pop();

    if (!last) {
        log('Nothing to roll back');
        return null;
    }

    const qi = sequelize.getQueryInterface();
    log(`← reverting ${last.name}`);
    await last.down({ qi, Sequelize, sequelize, h: helpers(qi) });
    await sequelize.query(`DELETE FROM ${TABLE} WHERE name = ?`, { replacements: [last.name] });
    log('✅ Reverted');
    return last.name;
}

async function pending(sequelize) {
    const done = await applied(sequelize);
    return load().filter(m => !done.has(m.name)).map(m => m.name);
}

module.exports = { up, down, pending };

if (require.main === module) {
    require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
    const sequelize = require('../config/database');
    const command = process.argv[2] || 'status';

    (async () => {
        try {
            if (command === 'up') await up(sequelize);
            else if (command === 'down') await down(sequelize);
            else {
                const list = await pending(sequelize);
                console.log(list.length ? `Pending:\n  ${list.join('\n  ')}` : 'No pending migrations');
            }
        } catch (error) {
            console.error('Migration failed:', error.message);
            process.exitCode = 1;
        } finally {
            await sequelize.close();
        }
    })();
}
