// In-app notifications plus optional push delivery (FCM HTTP v1).
// Push is only attempted when FCM_PROJECT_ID and FCM_SERVICE_ACCOUNT_JSON are
// configured; otherwise notifications are still stored and the mobile app
// shows them through its notification centre / polling.

const crypto = require('crypto');
const { Notification, DeviceToken } = require('../models/platform');

let cachedToken = null;

function fcmConfigured() {
    return Boolean(process.env.FCM_PROJECT_ID && process.env.FCM_SERVICE_ACCOUNT_JSON);
}

async function fcmAccessToken() {
    if (cachedToken && cachedToken.expires > Date.now() + 60000) return cachedToken.value;

    const account = JSON.parse(process.env.FCM_SERVICE_ACCOUNT_JSON);
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const claims = Buffer.from(JSON.stringify({
        iss: account.client_email,
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        aud: 'https://oauth2.googleapis.com/token',
        iat: now,
        exp: now + 3600
    })).toString('base64url');
    const signature = crypto.createSign('RSA-SHA256')
        .update(`${header}.${claims}`)
        .sign(account.private_key, 'base64url');

    const response = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: `${header}.${claims}.${signature}`
        }),
        signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error(`FCM auth failed (${response.status})`);
    const body = await response.json();
    cachedToken = { value: body.access_token, expires: Date.now() + body.expires_in * 1000 };
    return cachedToken.value;
}

async function push(userId, notification) {
    if (!fcmConfigured()) return;
    const tokens = await DeviceToken.findAll({ where: { user_id: userId }, attributes: ['id', 'token'] });
    if (!tokens.length) return;

    const access = await fcmAccessToken();
    for (const device of tokens) {
        const response = await fetch(
            `https://fcm.googleapis.com/v1/projects/${process.env.FCM_PROJECT_ID}/messages:send`,
            {
                method: 'POST',
                headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    message: {
                        token: device.token,
                        // No personal data in push payloads: title/body are generic.
                        notification: { title: notification.title, body: notification.body || '' },
                        data: { type: notification.type, id: String(notification.id) }
                    }
                }),
                signal: AbortSignal.timeout(10000)
            }
        ).catch(() => null);

        if (response && response.status === 404) await device.destroy();
    }
}

async function notify(userId, { institution_id, type, title, body, data, dedupe_key }) {
    const values = {
        user_id: userId,
        institution_id: institution_id ?? null,
        type,
        title: String(title).slice(0, 200),
        body: body ? String(body).slice(0, 1000) : null,
        data: data || null,
        dedupe_key: dedupe_key || null
    };

    let record;
    let created = true;
    if (dedupe_key) {
        [record, created] = await Notification.findOrCreate({
            where: { user_id: userId, dedupe_key },
            defaults: values
        });
    } else {
        record = await Notification.create(values);
    }

    if (!created) return record;

    push(userId, record).catch(error => console.error('Push failed:', error.message));
    return record;
}

module.exports = { notify, fcmConfigured };
