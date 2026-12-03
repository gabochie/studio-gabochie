// Public-prefix alias for the admin QA scan handler.
//
// The canonical handler lives under /admin/api/qa/scan, but that prefix sits
// behind Cloudflare Access, so GitHub Actions receives the Access sign-in page
// instead of JSON. This alias keeps the exact same dual auth (X-CI-Secret for
// CI, admin auth otherwise) while living under /api/*, which is not Access-gated.
export { onRequest } from '../../admin/api/qa/scan.js';
