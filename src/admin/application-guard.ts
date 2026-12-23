import { RequestHandler } from 'express'
import prisma from '../utils/prisma'

// Manual accounts and approved customers retain the existing management workflow.
export const managedStore = {
  OR: [{ dealerApplication: null }, { dealerApplication: { status: 'APPROVED' as const } }]
}

export const guardApplicationUser: RequestHandler = async (req, res, next) => {
  const { userId } = req.params
  const storeId = req.body?.storeId || req.body?.store_id
  if (!userId && !storeId) return next()
  if (storeId && (typeof storeId !== 'string' || !/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(storeId))) {
    return res.status(400).json({ success: false, message: 'Geçersiz mağaza.' })
  }
  try {
    const blocked = await prisma.dealerApplication.findFirst({
      where: {
        status: { not: 'APPROVED' },
        OR: [...(userId ? [{ userId }] : []), ...(storeId ? [{ storeId }] : [])]
      },
      select: { id: true }
    })
    if (blocked) {
      return res.status(409).json({ success: false, message: 'Başvuru onaylanmadan bu işlem yapılamaz.' })
    }
    next()
  } catch {
    res.status(500).json({ success: false, message: 'Başvuru durumu kontrol edilemedi.' })
  }
}
