import type { Request, RequestHandler } from 'express';
import prisma from './prisma';

// Read the current permission independently of cached product prices and login tokens.
export async function canSeePrice(req: Request): Promise<boolean> {
  if (!req.user) return false;
  const user = await prisma.user.findUnique({
    where: { userId: req.user.userId },
    select: { canSeePrice: true }
  });
  return user?.canSeePrice === true;
}

export const requirePriceAccess: RequestHandler = async (req, res, next) => {
  try {
    if (await canSeePrice(req)) return next();
    res.status(403).json({ success: false, message: 'Ürün fiyatlarını görüntüleme yetkiniz yok.' });
  } catch (error) {
    next(error);
  }
};

// Project copies only at the HTTP boundary. Cart and checkout must keep the real prices.
export function withoutProductPrices(product: object) {
  return { ...product, pricing: undefined, purchasePricing: undefined };
}

type PricedItem = { unit_price: unknown; total_price: unknown; product?: object | null };

export function withoutItemPrices(item: PricedItem) {
  return {
    ...item, unit_price: undefined, total_price: undefined,
    product: item.product ? withoutProductPrices(item.product) : item.product
  };
}

export function withoutOrderItemPrices(order?: { id: string; items?: PricedItem[] }) {
  return order && { ...order, items: order.items?.map(withoutItemPrices) };
}
