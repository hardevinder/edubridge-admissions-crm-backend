// Generates SYNTHETIC student register pages (no real people) plus ground
// truth. For the mock AI provider it also writes a simulated "OCR output"
// fixture per page (keyed by the SHA-256 of the page as the server prepares
// it), with configurable noise so the review/correction workflow and the
// accuracy maths can be exercised without paid API calls.
//
// IMPORTANT: accuracy measured with the mock provider reflects the injected
// noise, NOT real handwriting recognition. Run the benchmark with
// AI_PROVIDER=openai (after approving the cost) for real numbers.
//
// Usage: node scripts/generate-synthetic-registers.js --records 50 --out /tmp/reg50

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { prepare } = require('../services/imageService');
const { FIELDS } = require('../services/ai/fields');

const FIRST = ['Aarav', 'Vihaan', 'Arjun', 'Ishaan', 'Kabir', 'Reyansh', 'Anaya', 'Diya', 'Myra', 'Saanvi', 'Ira', 'Harleen', 'Gurleen', 'Simran', 'Jasleen', 'Manpreet', 'Harjot', 'Navjot', 'Rohan', 'Kavya', 'Tanvi', 'Aditi', 'Meher', 'Ekam', 'Japneet'];
const LAST = ['Sharma', 'Verma', 'Singh', 'Kaur', 'Gill', 'Sandhu', 'Grewal', 'Bains', 'Arora', 'Malhotra', 'Bhatia', 'Chopra', 'Sidhu', 'Dhillon', 'Mehta'];
const FATHER = ['Rajesh', 'Sukhdev', 'Harpreet', 'Gurpreet', 'Amit', 'Sanjay', 'Baldev', 'Kuldeep', 'Rakesh', 'Jaswant', 'Paramjit', 'Vinod'];
const CITIES = [['Ludhiana', 'Ludhiana'], ['Khanna', 'Ludhiana'], ['Jagraon', 'Ludhiana'], ['Moga', 'Moga'], ['Phagwara', 'Kapurthala'], ['Nabha', 'Patiala'], ['Rajpura', 'Patiala'], ['Barnala', 'Barnala']];
const COURSES = ['BCA', 'B.Com', 'BBA', 'B.Sc', 'BA', null];

function rng(seed) {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function makeTruth(count, random) {
    const pick = list => list[Math.floor(random() * list.length)];
    const rows = [];
    for (let i = 0; i < count; i += 1) {
        const last = pick(LAST);
        const [city, district] = pick(CITIES);
        rows.push({
            student_name: `${pick(FIRST)} ${last}`,
            father_name: `${pick(FATHER)} ${last}`,
            phone: `9${String(Math.floor(random() * 1e9)).padStart(9, '0')}`,
            class_name: random() < 0.7 ? '12th' : '11th',
            city,
            district,
            interested_course: pick(COURSES)
        });
    }
    return rows;
}

const COLUMNS = [
    ['Sr.', null, 40], ['Name of Student', 'student_name', 210], ["Father's Name", 'father_name', 210],
    ['Mobile No.', 'phone', 150], ['Class', 'class_name', 70], ['Village/City', 'city', 140],
    ['Distt.', 'district', 120], ['Course', 'interested_course', 90]
];

function escapeXml(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
}

function pageSvg(rows, startIndex, title, random) {
    const width = COLUMNS.reduce((s, c) => s + c[2], 0) + 60;
    const rowH = 44;
    const height = 140 + (rows.length + 1) * rowH;
    let x = 30;
    const parts = [
        `<rect width="100%" height="100%" fill="#fbf8ef"/>`,
        `<text x="30" y="60" font-family="DejaVu Serif" font-size="28" fill="#1d2a4d">${escapeXml(title)}</text>`
    ];
    const top = 100;
    for (const [header, , w] of COLUMNS) {
        parts.push(`<rect x="${x}" y="${top}" width="${w}" height="${rowH * (rows.length + 1)}" fill="none" stroke="#5b6a8a" stroke-width="1.2"/>`);
        parts.push(`<text x="${x + 6}" y="${top + 28}" font-family="DejaVu Sans" font-weight="bold" font-size="17" fill="#1d2a4d">${escapeXml(header)}</text>`);
        x += w;
    }
    rows.forEach((row, r) => {
        const y = top + rowH * (r + 1);
        parts.push(`<line x1="30" x2="${x}" y1="${y}" y2="${y}" stroke="#9aa6c0" stroke-width="1"/>`);
        let cx = 30;
        for (const [, field, w] of COLUMNS) {
            const value = field ? row[field] : String(startIndex + r + 1);
            const jitterX = (random() - 0.5) * 6;
            const jitterY = (random() - 0.5) * 5;
            const rot = (random() - 0.5) * 3;
            parts.push(`<text x="${cx + 6 + jitterX}" y="${y + 29 + jitterY}" transform="rotate(${rot.toFixed(2)} ${cx + 6} ${y + 29})" font-family="URW Chancery L, Z003, DejaVu Sans Oblique, cursive" font-style="italic" font-size="20" fill="#14286b">${escapeXml(value || '')}</text>`);
            cx += w;
        }
    });
    return { svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${parts.join('')}</svg>`, width, height };
}

function corrupt(value, random, digitsOnly) {
    const chars = value.split('');
    const i = Math.floor(random() * chars.length);
    chars[i] = digitsOnly ? String(Math.floor(random() * 10)) : 'aeiounrst'[Math.floor(random() * 9)];
    return chars.join('');
}

// Simulated OCR output for the mock provider, with noise.
function simulatedOcr(rows, startIndex, errorRate, random) {
    return {
        document: {
            detected_type: 'REGISTER',
            languages: ['en'],
            columns: COLUMNS.map(([header, field]) => ({ header, mapped_field: field })),
            is_tabular: true,
            notes: null
        },
        records: rows.map((row, r) => {
            const cells = Object.fromEntries(FIELDS.map(f => [f, null]));
            const unclear = [];
            const unreadable = [];
            for (const [field, value] of Object.entries(row)) {
                if (value == null) continue;
                const roll = random();
                if (roll < errorRate / 4) {
                    unreadable.push(field);
                } else if (roll < errorRate) {
                    cells[field] = corrupt(value, random, field === 'phone');
                    if (random() < 0.6) unclear.push(field);
                } else {
                    cells[field] = value;
                }
            }
            return { row_number: startIndex + r + 1, cells, unclear_fields: unclear, unreadable_fields: unreadable, extra: [] };
        })
    };
}

async function generate({ records = 25, rowsPerPage = 25, errorRate = 0.04, seed = 42, outDir, fixtureDir, title = 'Synthetic Senior Secondary School — Class XII Register' }) {
    const random = rng(seed + records);
    const truth = makeTruth(records, random);
    fs.mkdirSync(outDir, { recursive: true });
    if (fixtureDir) fs.mkdirSync(fixtureDir, { recursive: true });

    const pages = [];
    for (let start = 0, page = 1; start < truth.length; start += rowsPerPage, page += 1) {
        const rows = truth.slice(start, start + rowsPerPage);
        const { svg } = pageSvg(rows, start, `${title} — page ${page}`, random);
        let png = await sharp(Buffer.from(svg)).png().toBuffer();
        // Slight skew + blur to imitate a phone photo.
        png = await sharp(png).rotate((random() - 0.5) * 2, { background: '#e9e4d6' }).blur(0.4).png().toBuffer();
        const file = path.join(outDir, `page-${String(page).padStart(3, '0')}.png`);
        fs.writeFileSync(file, png);

        const prepared = await prepare(png);
        const sha = require('crypto').createHash('sha256').update(prepared.buffer).digest('hex');
        if (fixtureDir) {
            fs.writeFileSync(path.join(fixtureDir, `${sha}.json`), JSON.stringify({
                synthetic: true,
                ocr_output: simulatedOcr(rows, start, errorRate, random)
            }));
        }
        pages.push({ file, page, sha, rows: rows.length, start });
    }
    fs.writeFileSync(path.join(outDir, 'truth.json'), JSON.stringify({ synthetic: true, records: truth }, null, 1));
    return { pages, truth };
}

module.exports = { generate, makeTruth, rng };

if (require.main === module) {
    const arg = (name, fallback) => {
        const i = process.argv.indexOf(`--${name}`);
        return i > 0 ? process.argv[i + 1] : fallback;
    };
    const records = Number(arg('records', 25));
    const outDir = arg('out', path.join(require('os').tmpdir(), `edubridge-synthetic-${records}`));
    generate({
        records,
        outDir,
        errorRate: Number(arg('error-rate', 0.04)),
        fixtureDir: arg('fixtures', path.join(__dirname, '..', 'tests', 'fixtures', 'synthetic'))
    }).then(r => console.log(`Generated ${r.truth.length} synthetic records on ${r.pages.length} page(s) in ${outDir}`))
        .catch(e => { console.error(e); process.exitCode = 1; });
}
