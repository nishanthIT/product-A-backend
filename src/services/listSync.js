import { createHash } from 'node:crypto';
import { withListTransaction } from './listTransaction.js';

export const LIST_SYNC_ROUTES = Object.freeze({
  create: ['auth', 'post', '/lists'],
  delete: ['auth', 'delete', '/lists/:listId'],
  rename: ['auth', 'put', '/lists/:listId/rename'],
  untrack: ['auth', 'delete', '/lists/:listId/untrack'],
  track: ['shop', 'post', '/copy-list/:listId'],
  'add-product': ['auth', 'post', '/lists/addProduct'],
  'remove-product': ['auth', 'delete', '/lists/removeProduct'],
  'update-quantity': ['lists', 'put', '/updateQuantity'],
  'toggle-purchased': ['lists', 'put', '/togglePurchased'],
  'toggle-urgent': ['lists', 'put', '/toggleUrgent'],
  'change-shop': ['lists', 'put', '/changeShop'],
  'move-to-list': ['lists', 'put', '/moveToList'],
  'mark-out-of-stock': ['lists', 'put', '/markOutOfStock'],
  'claim-bundle': ['lists', 'post', '/claim-bundle'],
});
const failure = (status, message, code) => Object.assign(new Error(message), { status, code });
export function validateListOperation(value) {
  if (!value || typeof value.operationId !== 'string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(value.operationId)) throw failure(400, 'A stable operationId is required');
  if (!Object.hasOwn(LIST_SYNC_ROUTES, value.kind)) throw failure(400, 'Unsupported list operation');
  if (!value.input || typeof value.input !== 'object' || Array.isArray(value.input)) throw failure(400, 'Invalid operation input');
  if (JSON.stringify(value.input).length > 64000) throw failure(413, 'List operation is too large');
  if (value.kind === 'toggle-purchased' && typeof value.input.isPurchased !== 'boolean') throw failure(400, 'The intended purchased state is required');
  if (value.kind === 'toggle-urgent' && typeof value.input.isUrgent !== 'boolean') throw failure(400, 'The intended urgent state is required');
  return value;
}

/** Execute the allowlisted, existing route middleware and handler, preserving permissions/subscriptions. */
export function dispatchListOperation(routers, request, operation, io) {
  const [name, method, path] = LIST_SYNC_ROUTES[operation.kind];
  return dispatchExistingListRoute(routers[name], method, path, request, operation.input, io);
}

export function dispatchExistingListRoute(router, method, path, request, input, io) {
  const route = router.stack.find(layer => layer.route?.path === path && layer.route.methods[method])?.route;
  if (!route) throw new Error(`Missing list operation handler: ${method} ${path}`);
  const body = { ...input };
  const req = Object.create(request);
  Object.assign(req, { method: method.toUpperCase(), body, params: path.includes(':listId') ? { listId: body.listId } : path.includes(':id') ? { id: body.listId } : {}, query: {}, io });
  return new Promise((resolve, reject) => {
    let status = 200;
    const response = {
      status(code) { status = code; return this; },
      json(data) { if (status >= 400) reject(failure(status, data?.error || 'List operation failed', data?.code)); else resolve(data); return this; },
      send(data) { return this.json(data); },
      setHeader() {}, getHeader() {},
    };
    let index = 0;
    const next = error => {
      if (error) { reject(error); return; }
      const layer = route.stack[index++];
      if (!layer) { reject(new Error('List operation produced no response')); return; }
      try { Promise.resolve(layer.handle(req, response, next)).catch(reject); }
      catch (caught) { reject(caught); }
    };
    next();
  });
}

/** The write and its receipt commit together; a dropped HTTP response is safe to retry indefinitely. */
export async function applyListOperation(db, request, input, dispatch) {
  const operation = validateListOperation(input);
  const principal = `${request.user.userType}:${request.user.id}:${request.user.shopId || ''}`;
  const fingerprint = createHash('sha256').update(JSON.stringify({ kind: operation.kind, input: operation.input })).digest('hex');
  const events = [];
  const bufferedIo = { to: room => ({ emit: (event, payload) => events.push({ room, event, payload }) }) };
  const result = await db.$transaction(async tx => {
    const lock = `list-sync:${principal}:${operation.operationId}`;
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))::text`;
    const saved = await tx.$queryRaw`SELECT "fingerprint", "result" FROM "ListSyncReceipt" WHERE "principal" = ${principal} AND "operationId" = ${operation.operationId}`;
    if (saved.length) {
      if (saved[0].fingerprint !== fingerprint) throw failure(409, 'Operation ID was reused for a different change', 'OPERATION_ID_REUSED');
      return saved[0].result;
    }
    // A field edit based on another device's older quantity must not silently overwrite it.
    const prior = operation.kind === 'update-quantity' && Number.isInteger(operation.input.baseQuantity)
      ? await tx.listProduct.findUnique({ where: { id: operation.input.listProductId }, select: { quantity: true } }) : null;
    const { data, affectedListIds } = await withListTransaction(tx, () => dispatch(request, operation, bufferedIo));
    if (prior && prior.quantity !== operation.input.baseQuantity) throw failure(409, 'This item changed on another device. Review the saved change before retrying.', 'LIST_CONFLICT');
    const mappings = {};
    if (operation.kind === 'create' && operation.input.localId && data.id) mappings[operation.input.localId] = data.id;
    if (operation.kind === 'add-product' && operation.input.localItemId && data.data?.listProductId) mappings[operation.input.localItemId] = data.data.listProductId;
    if (operation.input.listProductId && (data.listProductId || data.product?.id)) mappings[operation.input.listProductId] = data.listProductId || data.product.id;
    const receipt = { operationId: operation.operationId, data, mappings, affectedListIds };
    const encoded = JSON.stringify(receipt);
    await tx.$executeRaw`INSERT INTO "ListSyncReceipt" ("principal", "operationId", "fingerprint", "result") VALUES (${principal}, ${operation.operationId}, ${fingerprint}, ${encoded}::jsonb)`;
    return JSON.parse(encoded);
  }, { isolationLevel: 'Serializable', maxWait: 15000, timeout: 60000 });
  for (const { room, event, payload } of events) {
    try { request.io?.to(room).emit(event, payload); } catch { /* Reconnect reconciliation catches a missed event. */ }
  }
  return result;
}
