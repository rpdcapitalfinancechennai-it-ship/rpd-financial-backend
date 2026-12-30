const { HttpError } = require('../utils/httpError');
const requireAuth = require('../middleware/requireAuth');
const { createNoDueCertificateService } = require('../services/noDueCertificateService');
const { renderNoDueCertificate } = require('../utils/pdfNoDueCertificate');

// Adds the No Due Certificate endpoints to an FD or Loan router. Same endpoints, same rules for both:
//
//   GET    /:id/no-due-certificate                  sign-in.  the certificate (if any) and the screen's labels and limits
//   POST   /:id/no-due-certificate                  sign-in.  issue. body: closureDate, closureAmount, address,
//                                                             and for a loan loanFullyRepaid (true)
//                                                             (changes nothing if the record already has a certificate)
//   PUT    /:id/no-due-certificate                  sign-in.  edit. body: certificateNo, closureDate, closureAmount
//   DELETE /:id/no-due-certificate?certificateNo=   sign-in.  delete (soft delete): the number is retired for ever
//   GET    /:id/no-due-certificate/pdf              open.     the certificate, drawn fresh from the saved record
//
// Only GET pdf stays open: it is opened as a plain link/new tab, which cannot send a token. GET details is
// called from code (axios), the same as POST/PUT/DELETE, so it sends one the same way. No open reply carries
// the certificate log or a staff e-mail. Every change is written to the log with the signed-in user (req.user).
//
// Status codes: 200 done (or nothing to change), 201 issued, 400 a field to correct (with `fields`) or
// no certificate to download yet, 401 sign in, 404 not found (the record, or its certificate),
// 409 the certificate on the screen is no longer the current one (or the change lost the race 5 times),
// 503 too many issued at once.
// PUT and DELETE answer in this order: unknown record 404, record without a certificate 404,
// wrong or missing input 400, certificate number not the current one 409.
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

  router.get('/:id/no-due-certificate', requireAuth, handle(async (req, res) => {
    res.json(await service.details(req.params.id));
  }));

  router.post('/:id/no-due-certificate', requireAuth, handle(async (req, res) => {
    const { created, view } = await service.issue(req.params.id, req.body, req.user);
    res.status(created ? 201 : 200).json(view);
  }));

  router.put('/:id/no-due-certificate', requireAuth, handle(async (req, res) => {
    res.json(await service.edit(req.params.id, req.body, req.user));
  }));

  router.delete('/:id/no-due-certificate', requireAuth, handle(async (req, res) => {
    res.json(await service.remove(req.params.id, req.query, req.user));
  }));

  router.get('/:id/no-due-certificate/pdf', handle(async (req, res) => {
    const record = await service.activeCertificatePdfData(req.params.id);
    renderNoDueCertificate(res, type.pdf, record);
    service.logDownload(req.params.id);
  }));
}

module.exports = { registerNoDueCertificateRoutes };
