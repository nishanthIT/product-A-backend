import express from 'express';
import { isAdmin } from '../middleware/authware.js';
import { catalogDatabase, unusedProducts, deleteUnusedProducts, parseDays } from '../services/catalogSync.js';
const router = express.Router();
router.use(isAdmin);
const respond = (action) => async (req, res, next) => {
  try { res.set('Cache-Control', 'no-store').json(await action(req)); }
  catch (error) {
    if (error.code === '42P01' || error.code === '42883') return res.status(503).json({ error: 'Catalog synchronization migration is required', code: 'CATALOG_NOT_READY' });
    if (error.status) return res.status(error.status).json({ error: error.message });
    next(error);
  }
};
router.get('/unused', respond(req => unusedProducts(catalogDatabase(), req.query)));
router.post('/unused/bulk-delete', respond(req => deleteUnusedProducts(catalogDatabase(), req.body.productIds, { days: parseDays(req.body.days) })));
export default router;
