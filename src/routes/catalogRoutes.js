import express from 'express';
import { isAuthenticated } from '../middleware/authware.js';
import { hasCompanyPermission } from '../services/accessControl.js';
import { catalogDatabase, catalogPage, catalogStatus, recordCatalogUsage } from '../services/catalogSync.js';
const router = express.Router();
router.use(isAuthenticated, (req, res, next) => {
  if (req.user.shopId || req.user.userType === 'ADMIN' || ['catalog.read', 'catalog.write', 'shops.manage'].some(p => hasCompanyPermission(req.user, p))) return next();
  return res.status(403).json({ error: 'Catalogue access required', code: 'COMPANY_PERMISSION_REQUIRED' });
});
const respond = (action) => async (req, res, next) => {
  try { res.set('Cache-Control', 'no-store').json(await action(req)); }
  catch (error) {
    if (error.code === '42P01' || error.code === '42883') return res.status(503).json({ error: 'Catalog synchronization migration is required', code: 'CATALOG_NOT_READY' });
    if (error.status) return res.status(error.status).json({ error: error.message, ...(error.code && { code: error.code }) });
    next(error);
  }
};
router.get('/status', respond(req => catalogStatus(catalogDatabase(), req.user)));
router.get('/sync', respond(async req => {
  const page = await catalogPage(catalogDatabase(), req.user, req.query);
  // Opt-in operational proof of pagination; never log users, barcodes or prices.
  // The mobile client reads its request cursor from committed SQLite state.
  if (process.env.PAYMI_CATALOG_DIAGNOSTICS === '1') console.info('Paymi catalog page', {
    requestedCursor: req.query.cursor ?? '0', nextCursor: page.nextCursor,
    records: page.changes.length, hasMore: page.hasMore, projection: page.projection,
  });
  return page;
}));
router.post('/usage', respond(req => recordCatalogUsage(catalogDatabase(), req.body.productIds)));
export default router;
