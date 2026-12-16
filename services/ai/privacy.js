// Masking applied before any text leaves the server for an AI provider and
// again on provider output. Aadhaar-like 12 digit numbers keep the last 4.

const AADHAAR = /\b(\d{4})[\s-]?(\d{4})[\s-]?(\d{4})\b/g;
const VID = /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g;
const PAN = /\b[A-Z]{5}\d{4}[A-Z]\b/g;

function maskIdentifiers(text) {
    if (typeof text !== 'string') return text;
    return text
        .replace(VID, m => `XXXX XXXX XXXX ${m.replace(/\D/g, '').slice(-4)}`)
        .replace(AADHAAR, (_m, _a, _b, c) => `XXXX XXXX ${c}`)
        .replace(PAN, m => `XXXXX${m.slice(5, 9)}X`);
}

function maskDeep(value) {
    if (typeof value === 'string') return maskIdentifiers(value);
    if (Array.isArray(value)) return value.map(maskDeep);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v)]));
    }
    return value;
}

module.exports = { maskIdentifiers, maskDeep };
