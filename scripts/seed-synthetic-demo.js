// Seeds an isolated *test* database with SYNTHETIC institutions, users and
// enquiries for manual/E2E testing of the web and mobile apps.
// Usage: TEST_DB_NAME=edubridge_crm_e2e_test node scripts/seed-synthetic-demo.js
// Refuses to run unless the database name contains "test".
// All users share the password printed at the end (synthetic accounts only).

process.env.TEST_DB_NAME = process.env.TEST_DB_NAME || 'edubridge_crm_e2e_test';
const { seed, createLead, close } = require('../tests/helpers');

const FIRST = ['Aarav', 'Bani', 'Charan', 'Diya', 'Ekam', 'Fateh', 'Gurleen', 'Harsh', 'Ishita', 'Jasleen', 'Kabir', 'Livleen'];
const CITIES = ['Testpur', 'Samplenagar', 'Demoganj', 'Mockpura'];

(async () => {
    const S = await seed();
    let n = 0;
    for (const [user, count] of [[S.A.exec1, 8], [S.A.exec2, 5]]) {
        for (let i = 0; i < count; i++) {
            const name = `${FIRST[n % FIRST.length]} Synthetic${n}`;
            const due = new Date(Date.now() + (i % 3 - 1) * 86400000);
            await createLead(user, {
                full_name: name,
                phone: `90000${String(10000 + n).padStart(5, '0')}`,
                city: CITIES[n % CITIES.length],
                priority: ['HOT', 'WARM', 'COLD'][n % 3],
                program_id: S.A.programs[n % 2].id,
                next_followup_at: due.toISOString()
            });
            n += 1;
        }
    }
    console.log(`Seeded ${n} synthetic enquiries into ${process.env.DB_NAME}.`);
    console.log('Synthetic logins (password: Synthetic#Pass2026):');
    for (const k of ['manager', 'exec1', 'exec2', 'director']) console.log(`  ${k.padEnd(9)} ${S.A[k].email}`);
    await close();
})().catch(async e => { console.error(e); await close().catch(() => {}); process.exit(1); });
