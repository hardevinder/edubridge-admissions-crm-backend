// Canonical extraction fields and their CRM lead column mapping.

const FIELDS = [
    'student_name', 'father_name', 'mother_name', 'phone', 'alternate_phone', 'email',
    'class_name', 'school_name', 'city', 'district', 'address', 'interested_course',
    'admission_session', 'enquiry_source', 'remarks'
];

const LABELS = {
    student_name: 'Student name',
    father_name: 'Father / guardian name',
    mother_name: 'Mother name',
    phone: 'Contact number',
    alternate_phone: 'Alternate number',
    email: 'Email',
    class_name: 'Class',
    school_name: 'School / college',
    city: 'City',
    district: 'District',
    address: 'Address',
    interested_course: 'Interested course',
    admission_session: 'Admission session',
    enquiry_source: 'Enquiry source',
    remarks: 'Remarks'
};

// Lead column for each canonical field (relations resolved separately).
const LEAD_COLUMN = {
    student_name: 'full_name',
    father_name: 'parent_name',
    mother_name: 'mother_name',
    phone: 'phone',
    alternate_phone: 'alternate_phone',
    email: 'email',
    class_name: 'qualification',
    school_name: 'previous_school',
    city: 'city',
    district: 'district',
    address: 'address',
    remarks: 'remarks'
};

const MAX_LEN = {
    student_name: 150, father_name: 150, mother_name: 150, phone: 30, alternate_phone: 30,
    email: 190, class_name: 100, school_name: 200, city: 100, district: 100, address: 1000,
    interested_course: 150, admission_session: 30, enquiry_source: 100, remarks: 2000
};

// Common header synonyms (English / Hindi / Punjabi transliterations) used to
// auto-map spreadsheet columns and as a hint for AI column detection.
const SYNONYMS = {
    student_name: ['name', 'student', 'student name', 'name of student', 'candidate', 'naam', 'नाम', 'छात्र का नाम', 'ਨਾਮ', 'ਵਿਦਿਆਰਥੀ ਦਾ ਨਾਮ'],
    father_name: ['father', "father's name", 'father name', 'guardian', 'parent', 'पिता का नाम', 'ਪਿਤਾ ਦਾ ਨਾਮ', 'f/name', 's/o', 'd/o'],
    mother_name: ['mother', "mother's name", 'mother name', 'माता का नाम', 'ਮਾਤਾ ਦਾ ਨਾਮ'],
    phone: ['phone', 'mobile', 'mobile no', 'contact', 'contact no', 'phone no', 'mob', 'मोबाइल', 'ਮੋਬਾਈਲ', 'whatsapp'],
    alternate_phone: ['alternate', 'alt phone', 'alternate mobile', 'other number', 'phone 2', 'mobile 2'],
    email: ['email', 'e-mail', 'email id', 'mail'],
    class_name: ['class', 'std', 'standard', 'grade', 'कक्षा', 'ਜਮਾਤ', 'qualification'],
    school_name: ['school', 'college', 'institute', 'school name', 'विद्यालय', 'ਸਕੂਲ'],
    city: ['city', 'village', 'town', 'शहर', 'गांव', 'ਸ਼ਹਿਰ', 'ਪਿੰਡ'],
    district: ['district', 'dist', 'जिला', 'ਜ਼ਿਲ੍ਹਾ'],
    address: ['address', 'addr', 'पता', 'ਪਤਾ'],
    interested_course: ['course', 'interested course', 'program', 'programme', 'stream', 'subject'],
    admission_session: ['session', 'admission session', 'year', 'batch'],
    enquiry_source: ['source', 'enquiry source', 'reference', 'how did you hear'],
    remarks: ['remarks', 'remark', 'notes', 'comment', 'टिप्पणी', 'ਟਿੱਪਣੀ']
};

function autoMap(header) {
    const h = String(header || '').trim().toLowerCase().replace(/[._]/g, ' ').replace(/\s+/g, ' ');
    if (!h) return null;
    for (const [field, words] of Object.entries(SYNONYMS)) {
        if (words.some(w => h === w)) return field;
    }
    for (const [field, words] of Object.entries(SYNONYMS)) {
        if (words.some(w => w.length > 3 && h.includes(w))) return field;
    }
    return null;
}

module.exports = { FIELDS, LABELS, LEAD_COLUMN, MAX_LEN, SYNONYMS, autoMap };
