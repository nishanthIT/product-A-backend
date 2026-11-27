import { safeLogger } from '../services/safeLogger.js';
const securityLog = safeLogger('routes/compareRoutes.js');
import { getEffectivePrice, positivePrice, retailTierFields } from '../services/supplierPricing.js';
import { database as supplierDatabase } from '../services/supplierScraping/store.js';
import express from 'express';
import { PrismaClient } from '@prisma/client';
import { isAuthenticated } from '../middleware/authware.js';

const router = express.Router();
const prisma = new PrismaClient();

// Shared auth: verifies the token and reloads employee memberships each request
const authenticateToken = isAuthenticated;

const num = (v) => (v == null ? null : Number.parseFloat(v));

/**
 * Everything needed to compare a product across shops in one round trip:
 * product info, per-shop pricing (with offers), quantity price tiers, and
 * bundle promotions. Remote DB latency dominates, so we do one wave of
 * parallel queries and let the client compute effective unit prices.
 */
export async function getProductComparison(req, res) {
  const started = Date.now();
  try {
    const { id: productId } = req.params;
    if (!productId) return res.status(400).json({ error: 'Product ID is required' });

    const product = await prisma.product.findUnique({
      where: { id: productId },
      select: {
        id: true,
        title: true,
        barcode: true,
        img: true,
        category: true,
        packetSize: true,
        retailSize: true,
        rrp: true,
      },
    });
    if (!product) return res.status(404).json({ error: 'Product not found' });

    const now = new Date();
    const [productAtShops, bundlePromotions] = await Promise.all([
      prisma.productAtShop.findMany({
        where: { productId, outOfStock: false, shop: { shopType: 'WHOLESALE' } },
        include: {
          shop: { select: { id: true, name: true, address: true, mobile: true } },
          priceTiers: { orderBy: { quantity: 'asc' } },
        },
      }),
      prisma.bundlePromotion.findMany({
        where: {
          isActive: true, shop: { shopType: 'WHOLESALE' },
          OR: [{ startDate: null }, { startDate: { lte: now } }],
          AND: [{ OR: [{ endDate: null }, { endDate: { gte: now } }] }],
          buyItems: { some: { productId } },
        },
        include: {
          shop: { select: { id: true, name: true, address: true } },
          buyItems: {
            include: { product: { select: { id: true, title: true, img: true, barcode: true } } },
          },
          getItems: {
            include: { product: { select: { id: true, title: true, img: true, barcode: true } } },
          },
        },
      }),
    ]);

    const shops = productAtShops.map((pas) => {
      const pricing = getEffectivePrice(pas, now);
      const { hasActiveOffer } = pricing;
      const offerPrice = hasActiveOffer || pricing.isSupplierCurrentPrice ? pricing.offerPrice : null;
      const basePrice = pricing.originalPrice;
      const effectivePrice = pricing.price;
      return {
        productAtShopId: pas.id,
        shopId: pas.shop.id,
        shopName: pas.shop.name,
        shopAddress: pas.shop.address,
        shopMobile: pas.shop.mobile,
        ...pricing,
        price: basePrice,
        offerPrice,
        offerExpiryDate: pas.offerExpiryDate,
        hasActiveOffer,
        effectivePrice,
        priceTiers: pas.priceTiers.filter(t => positivePrice(t.price) !== null).map((t) => ({
          packagingId: t.packagingId,
          quantity: t.quantity,
          price: num(t.price),
          ...retailTierFields(t),
        })),
      };
    });

    const bundles = bundlePromotions.map((promo) => ({
      id: promo.id,
      name: promo.name,
      description: promo.description,
      promotionType: promo.promotionType,
      shopId: promo.shop.id,
      shopName: promo.shop.name,
      startDate: promo.startDate,
      endDate: promo.endDate,
      buyItems: promo.buyItems.map((bi) => ({
        productId: bi.productId,
        productName: bi.product.title,
        productImage: bi.product.img,
        productBarcode: bi.product.barcode,
        quantity: bi.quantity,
      })),
      getItems: promo.getItems.map((gi) => ({
        productId: gi.productId,
        productName: gi.product.title,
        productImage: gi.product.img,
        productBarcode: gi.product.barcode,
        quantity: gi.quantity,
      })),
    }));

    securityLog.log(
      `🔎 /products/${productId}/compare → ${shops.length} shops, ${bundles.length} bundles (${Date.now() - started}ms)`,
    );

    res.json({ success: true, product, shops, bundles });
  } catch (error) {
    securityLog.error('Error building compare payload:', error);
    res.status(500).json({ error: 'Failed to load comparison data' });
  }
}
router.get('/pricing-revision', authenticateToken, async (_req,res) => {
  try {
    const row=(await supplierDatabase().query(`SELECT COALESCE(max(id),0)::text revision FROM "SupplierPriceOutbox" WHERE status='PUBLISHED'`)).rows[0];
    res.set('Cache-Control','no-store').json(row);
  } catch(error) {
    if(error.code==='42P01') return res.json({revision:'0'}); // additive rollout before migration
    res.status(503).json({error:'Price refresh is temporarily unavailable.'});
  }
});
router.get('/:id/compare', authenticateToken, getProductComparison);

export default router;
