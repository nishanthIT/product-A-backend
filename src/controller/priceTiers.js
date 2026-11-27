import { safeLogger } from '../services/safeLogger.js';
const securityLog = safeLogger('controller/priceTiers.js');
import { getEffectivePrice, lowestPriced, positivePrice, priceTierUnits, retailTierFields } from '../services/supplierPricing.js';
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

const toMoney = (value) => Math.round(parseFloat(value) * 100) / 100;

// ---- Employee/admin: manage quantity price tiers for a product at a shop ----

// GET /shop/:shopId/product/:productId/price-tiers
export const getShopProductPriceTiers = async (req, res) => {
  const { shopId, productId } = req.params;
  try {
    const productAtShop = await prisma.productAtShop.findUnique({
      where: { shopId_productId: { shopId, productId } },
      include: { priceTiers: { orderBy: { quantity: "asc" } } },
    });
    if (!productAtShop) {
      return res.status(404).json({ error: "Product not found at the specified shop." });
    }
    res.json({
      productAtShopId: productAtShop.id,
      basePrice: toMoney(productAtShop.price),
      tiers: productAtShop.priceTiers.map((t) => ({
        id: t.id,
        packagingId: t.packagingId,
        quantity: t.quantity,
        price: toMoney(t.price),
        ...retailTierFields(t),
      })),
    });
  } catch (error) {
    securityLog.error("Error fetching price tiers:", error);
    res.status(500).json({ error: "Failed to fetch price tiers." });
  }
};

// PUT /shop/:shopId/product/:productId/price-tiers
// Body: { tiers: [{ quantity, price }] } — replaces the full tier list.
export const setShopProductPriceTiers = async (req, res) => {
  const { shopId, productId } = req.params;
  const { tiers } = req.body;

  if (!Array.isArray(tiers)) {
    return res.status(400).json({ error: "tiers must be an array of { quantity, price }." });
  }

  const cleaned = [];
  const seen = new Set();
  for (const tier of tiers) {
    const quantity = parseInt(tier.quantity, 10);
    const price = parseFloat(tier.price);
    if (!Number.isInteger(quantity) || quantity < 2) {
      return res.status(400).json({ error: "Each tier quantity must be a whole number of 2 or more." });
    }
    if (isNaN(price) || price <= 0) {
      return res.status(400).json({ error: "Each tier price must be greater than 0." });
    }
    if (seen.has(quantity)) {
      return res.status(400).json({ error: `Duplicate tier for quantity ${quantity}.` });
    }
    seen.add(quantity);
    cleaned.push({ quantity, price });
  }

  try {
    const productAtShop = await prisma.productAtShop.findUnique({
      where: { shopId_productId: { shopId, productId } },
    });
    if (!productAtShop) {
      return res.status(404).json({ error: "Product not found at the specified shop." });
    }

    await prisma.$transaction([
      prisma.priceTier.deleteMany({ where: { productAtShopId: productAtShop.id } }),
      ...(cleaned.length
        ? [
            prisma.priceTier.createMany({
              data: cleaned.map((t) => ({ ...t, productAtShopId: productAtShop.id })),
            }),
          ]
        : []),
    ]);

    const saved = await prisma.priceTier.findMany({
      where: { productAtShopId: productAtShop.id },
      orderBy: { quantity: "asc" },
    });

    res.json({
      success: true,
      tiers: saved.map((t) => ({ id: t.id, quantity: t.quantity, price: toMoney(t.price) })),
    });
  } catch (error) {
    securityLog.error("Error saving price tiers:", error);
    res.status(500).json({ error: "Failed to save price tiers." });
  }
};

// ---- Customer app: tiers for the lowest-priced in-stock shop entry ----

// GET /products/:id/price-tiers
export const getProductPriceTiers = async (req, res) => {
  const { id: productId } = req.params;
  try {
    const productAtShops = await prisma.productAtShop.findMany({
      where: { productId, outOfStock: false, shop: { shopType: 'WHOLESALE' } },
      include: {
        shop: { select: { name: true } },
        priceTiers: { orderBy: { quantity: "asc" } },
      },
    });

    const lowest = lowestPriced(productAtShops, { perUnit: true });
    if (!lowest) {
      return res.json({ productId, basePrice: null, shopName: null, tiers: [], hasTiers: false });
    }

    const effectivePrice = pas => getEffectivePrice(pas).price;

    const basePrice = effectivePrice(lowest);
    const tiers = lowest.priceTiers.filter(t => positivePrice(t.price) !== null).map((t) => {
      const price = toMoney(t.price);
      const units = priceTierUnits(t, lowest.unitsPerPack ?? 1);
      return {
        ...retailTierFields(t),
        packagingId: t.packagingId,
        quantity: t.quantity,
        price,
        unitsIncluded: units,
        unitPrice: Math.round((price / units) * 100) / 100,
        savings:
          basePrice > 0 ? Math.max(0, toMoney((basePrice / (lowest.unitsPerPack ?? 1)) * units - price)) : null,
      };
    });

    res.json({
      productId,
      shopName: lowest.shop?.name ?? null,
      unitsPerPack: lowest.unitsPerPack ?? 1,
      packagingId: lowest.packagingId,
      basePrice: toMoney(basePrice),
      tiers,
      hasTiers: tiers.length > 0,
    });
  } catch (error) {
    securityLog.error("Error fetching product price tiers:", error);
    res.status(500).json({ error: "Failed to fetch price tiers." });
  }
};
