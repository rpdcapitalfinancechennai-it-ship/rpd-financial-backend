const { HttpError } = require('../utils/httpError');
const requireAuth = require('../middleware/requireAuth');
const { createNoDueCertificateService } = require('../services/noDueCertificateService');
const { renderNoDueCertificate } = require('../utils/pdfNoDueCertificate');

// Adds the No Due Certificate endpoints to an FD or Loan router. Same endpoints, same rules for both:
//
//   GET  /:id/no-due-certificate                    the certificate, its history, and the screen's labels and limits
//   POST /:id/no-due-certificate                    issue (changes nothing if one already exists)
//   POST /:id/no-due-certificate/cancel             sign-in needed. body: certificateNo, reason
//   POST /:id/no-due-certificate/reissue            sign-in needed. body: certificateNo, reason, closureDate, closureAmount, address
//   GET  /:id/no-due-certificate/pdf                the active certificate
//   GET  /:id/no-due-certificate/history/:n/pdf     a cancelled certificate, watermarked CANCELLED
//
// Status codes: 200 done, 201 issued, 400 a field to correct (with `fields`), 401 sign in,
// 404 not found, 409 the certificate changed meanwhile, 503 too many at once.
function registerNoDueCertificateRoutes(router, type) {
  const service = createNoDueCertificateService(type);

  const handle = (action) => async (req, res) => {
    try {
      await action(req, res);
    } catch (err) {
      if (res.headersSent) {
        // A PDF was already on its way: it cannot be replaced by a JSON error, so just end it.
        console.error(`${type.kind} No Due Certificate error after the reply had started:`, err);
        return res.end();
      }
      if (err instanceof HttpError) {
        return res.status(err.status).json({ error: err.message, ...(err.fields ? { fields: err.fields } : {}) });
      }
      console.error(`${type.kind} No Due Certificate error:`, err);
      // The detail stays in the server log; the screen gets a plain message.
      return res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  };

  const sendPdf = (res, data, options) => renderNoDueCertificate(res, type.pdf, data, options);

  router.get('/:id/no-due-certificate', handle(async (req, res) => {
    res.json(await service.details(req.params.id));
  }));

  router.post('/:id/no-due-certificate', handle(async (req, res) => {
    const { created, view } = await service.issue(req.params.id, req.body);
    res.status(created ? 201 : 200).json(view);
  }));

  router.post('/:id/no-due-certificate/cancel', requireAuth, handle(async (req, res) => {
    res.json(await service.cancel(req.params.id, req.body, req.user));
  }));

  router.post('/:id/no-due-certificate/reissue', requireAuth, handle(async (req, res) => {
    res.json(await service.reissue(req.params.id, req.body, req.user));
  }));

  router.get('/:id/no-due-certificate/pdf', handle(async (req, res) => {
    const record = await service.activeCertificatePdfData(req.params.id);
    const filePath = sendPdf(res, record);
    service.logDownload(req.params.id, filePath);
  }));

  router.get('/:id/no-due-certificate/history/:index/pdf', handle(async (req, res) => {
    const { data, cancelled } = await service.cancelledCertificatePdfData(req.params.id, req.params.index);
    sendPdf(res, data, { cancelled });
  }));
}

module.exports = { registerNoDueCertificateRoutes };
