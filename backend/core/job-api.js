'use strict';

module.exports = function jobApi({ app, admin, jobs, audit }) {
  app.get('/api/admin/jobs', admin, (req, res) => {
    try {
      const items = jobs.list({
        limit: req.query.limit == null ? 50 : Number(req.query.limit),
        state: req.query.state == null ? null : String(req.query.state),
        beforeCreatedAt: req.query.before == null ? null : Number(req.query.before)
      });
      audit?.record(req, { action: 'admin.jobs.list', result: 'success' });
      res.set('Cache-Control', 'no-store').json({ items });
    } catch (error) {
      res.status(error.status || 400).json({ error: error.status ? error.message : 'Could not list jobs' });
    }
  });

  app.post('/api/admin/jobs/:id/cancel', admin, (req, res) => {
    const id = String(req.params.id || '');
    if (!/^[A-Za-z0-9_-]{20,40}$/.test(id)) return res.status(400).json({ error: 'Invalid job ID' });
    if (!jobs.cancel(id)) return res.status(409).json({ error: 'Job is not queued or no longer exists' });
    audit?.record(req, { action: 'admin.jobs.cancel', targetType: 'job', targetId: id, result: 'success' });
    res.json({ ok: true, jobId: id, state: 'cancelled' });
  });
};
