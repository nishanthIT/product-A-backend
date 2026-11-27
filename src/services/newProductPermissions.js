import { COMPANY_PERMISSIONS, hasCompanyPermission } from './accessControl.js';

export const USER_SUBMITTED_PENDING_CATEGORY = 'USER_SUBMITTED_PENDING';

// Preserve customer/shop lookups while restricting company catalogue review.
export const canReadPendingProducts = (user) => !user?.company
  || hasCompanyPermission(user, COMPANY_PERMISSIONS.NEW_PRODUCTS_MANAGE);

export const pendingProductReadFilter = (user) => canReadPendingProducts(user) ? {} : {
  OR: [{ category: null }, { category: { not: USER_SUBMITTED_PENDING_CATEGORY } }],
};

// Shared by existing catalogue editors so changing category cannot bypass approval access.
export function assertPendingProductPermission(user, product) {
  if (product.category === USER_SUBMITTED_PENDING_CATEGORY
      && !hasCompanyPermission(user, COMPANY_PERMISSIONS.NEW_PRODUCTS_MANAGE)) {
    throw Object.assign(new Error('Manage New Products permission required'), {
      statusCode: 403, code: 'COMPANY_PERMISSION_REQUIRED',
    });
  }
}
