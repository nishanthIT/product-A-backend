import express from 'express';
import { listDatabase } from '../services/listTransaction.js';
import { PrismaClient } from '@prisma/client';
import { isAuthenticated, requireShopFeature } from '../middleware/authware.js';
import { SHOP_FEATURES } from '../services/accessControl.js';
import { applyListOperation, dispatchListOperation, dispatchExistingListRoute } from '../services/listSync.js';
import auth from './authRoutes.js';
import lists from './listRoutes.js';
import shop from './shopRoutes.js';
const db = listDatabase(new PrismaClient());
const router = express.Router();
router.post('/operations', isAuthenticated, requireShopFeature(SHOP_FEATURES.LISTS, 'read'), async (req, res, next) => {
  try {
    const result = await applyListOperation(db, req, req.body, async (request, operation, io) => {
      const data = await dispatchListOperation({ auth, lists, shop }, request, operation, io);
      const ids = new Set([operation.input.listId, operation.input.targetListId, data.targetListId, operation.kind === 'create' && data.id].filter(Boolean));
      if (operation.input.listProductId) {
        const row = await db.listProduct.findUnique({ where: { id: operation.input.listProductId }, select: { listId: true } });
        if (row) ids.add(row.listId);
      }
      if (operation.input.listId === 'out-of-stock' || operation.kind === 'mark-out-of-stock') ids.add('out-of-stock');
      await db.list.updateMany({ where: { id: { in: [...ids].filter(id => id !== 'out-of-stock') } }, data: { updatedAt: new Date() } });
      return { data, affectedListIds: [...ids] };
    });
    // Refresh snapshots on every replay, including an already committed receipt.
    // Permanent receipts retain IDs/results, never a historical copy of every list.
    const overview = await dispatchExistingListRoute(auth, 'get', '/lists', req, {}, req.io);
    const details = {};
    for (const listId of result.affectedListIds || []) {
      try {
        details[listId] = await dispatchExistingListRoute(lists, 'get', listId === 'out-of-stock' ? '/out-of-stock' : '/:id', req, { listId }, req.io);
      } catch (error) { if (![403, 404].includes(error.status)) throw error; details[listId] = null; }
    }
    res.json({ ...result, snapshots: { overview: overview.lists || [], details } });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message, code: error.code });
    if (error.code === 'P2034') return res.status(503).json({ error: 'A simultaneous list update is syncing. Retry this operation.', code: 'LIST_SYNC_RETRY' });
    next(error);
  }
});
export default router;
