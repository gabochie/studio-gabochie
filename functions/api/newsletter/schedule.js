// Public-prefix alias for the admin newsletter schedule handler.
//
// The canonical handler lives under /admin/api/newsletter/schedule, but that
// prefix sits behind Cloudflare Access, so GitHub Actions receives the Access
// sign-in page instead of JSON. This alias keeps the same dual auth
// (X-CI-Secret for CI, admin auth otherwise) while living under /api/*, which
// is not Access-gated.
export { onRequest } from '../../admin/api/newsletter/schedule.js';
