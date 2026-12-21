// /api/scans
//   POST {scan}      -> { scan }    (anyone: logs a food check)
//   GET ?limit=200   -> { scans }   (admin)
//   DELETE           -> { ok }      (admin: clear history)
'use strict';
const store = require('./_lib/store');

module.exports = store.route({
  POST: { fn: async ({ body }) => ({ scan: await store.addScan(body && body.scan) }) },
  GET: { admin: true, fn: async ({ query }) => ({ scans: await store.listScans(query.get('limit')) }) },
  DELETE: { admin: true, fn: async () => { await store.clearScans(); return { ok: true }; } },
});
