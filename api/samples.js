// /api/samples  (admin only)
//   POST {samples:[{id,labelId,emb,thumb,at}]}  -> { added: [ids] }   (up to 40 per request)
//   DELETE ?ids=a,b,c                            -> { removed: n }
'use strict';
const store = require('./_lib/store');

module.exports = store.route({
  POST: { admin: true, fn: async ({ body }) => ({ added: await store.addSamples(body && body.samples) }) },
  DELETE: { admin: true, fn: async ({ query }) => ({ removed: await store.deleteSamples(String(query.get('ids') || '').split(',')) }) },
});
