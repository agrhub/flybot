const express = require('express');
const { handleWebhook } = require('../services/camosServerService');

/**
 * POST /api/camos-server/webhook: events of a CamOS server (photos, online/offline, firmware results). No sign-in, the
 * X-CamOS-Signature is the authentication, over the exact bytes received: app.js's express.json keeps req.rawBody for
 * this path; express.raw reads any other content type.
 */
const router = express.Router();

router.post('/webhook', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
    const raw = req.rawBody || (Buffer.isBuffer(req.body) ? req.body : null);
    if (!raw) return res.status(400).json({ success: false, message: 'Raw body required.' });
    try {
        const outcome = await handleWebhook(raw, req.headers);
        // Anything verified is acknowledged, so CamOS does not retry it for hours
        return res.json({ success: true, result: outcome.result });
    } catch (err) {
        if (err.name === 'WebhookSignatureError') {
            // Not configured here is ours to fix (CamOS retries 5xx); a bad signature is not worth a retry
            return res.status(/is not set/.test(err.message) ? 503 : 400).json({ success: false, message: /is not set/.test(err.message) ? 'The CamOS webhook is not set up.' : 'Invalid signature.' });
        }
        console.error('⚠️ CamOS webhook failed:', err.message);
        // 500: CamOS sends it again later (an image that could not be fetched, a database error)
        return res.status(500).json({ success: false, message: 'Internal server error.' });
    }
});

module.exports = router;
