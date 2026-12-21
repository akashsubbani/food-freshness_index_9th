// /api/model
//   GET                   -> { labels, samples }  (public: every device loads the trained model)
//   POST {labels:[...]}   -> { labels, removedSamples }  (admin: replace the label list)
'use strict';
const store = require('./_lib/store');

module.exports = store.route({
  GET: { fn: async () => {
    const [labels, samples] = await Promise.all([store.getLabels(), store.listSamples()]);
    return { labels, samples };
  } },
  POST: { admin: true, fn: async ({ body }) => store.saveLabels(body && body.labels) },
});
