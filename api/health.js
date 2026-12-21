// GET /api/health -> is a database connected, and does admin need a PIN?
'use strict';
const { redisConfig, adminOk, send } = require('./_lib/store');

module.exports = (req, res) => {
  send(res, 200, {
    ok: true,
    storage: redisConfig() ? 'redis' : 'none',
    pinRequired: Boolean(process.env.ADMIN_PIN),
    pinOk: adminOk(req),
  });
};
