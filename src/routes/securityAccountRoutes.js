import express from 'express';
import { isAuthenticated } from '../middleware/authware.js';
import { subjectKeyOf } from '../services/securityProtection.js';
import { getAccountSecurityState, accountSecurityView, acknowledgeSecurityWarning } from '../services/securityIncidents.js';

const router = express.Router();
router.use(isAuthenticated);
router.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
router.get('/status', async (req, res, next) => {
  try { res.json(accountSecurityView(await getAccountSecurityState(subjectKeyOf(req.user)))); }
  catch (error) { next(error); }
});
router.post('/warnings/:id/acknowledge', async (req, res, next) => {
  try { res.json(await acknowledgeSecurityWarning(subjectKeyOf(req.user), req.params.id)); }
  catch (error) {
    if ([400, 404].includes(error.status)) return res.status(error.status).json({ error: error.message });
    next(error);
  }
});
export default router;
