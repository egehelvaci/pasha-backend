import { Request, Router } from 'express'
import { DealerApplicationStatus } from '../../generated/prisma'
import { authMiddleware, authorizeRoles } from '../auth/auth-middleware'
import { ApplicationError, parseTerms } from '../dealer-application-validation'
import { getApplication, listApplications, reviewApplication } from '../dealer-application-service'
import { endpoint } from '../routes/dealerApplicationRoutes'
import prisma from '../utils/prisma'

const router = Router()
router.use(authMiddleware, authorizeRoles('admin'))

function adminEndpoint(handler: (req: Request, adminId: string) => Promise<unknown>) {
  return endpoint(async req => {
    const userId = req.user?.userId
    const admin = userId && await prisma.user.findFirst({
      where: { userId, isActive: true, userType: { name: 'admin' } },
      select: { userId: true }
    })
    if (!admin) throw new ApplicationError(403, 'Bu işlem için etkin yönetici hesabı gerekir.')
    return handler(req, admin.userId)
  })
}

router.get('/', adminEndpoint(async req => {
  const { status = 'PENDING', page = '1' } = req.query
  if (typeof status !== 'string' || !Object.values(DealerApplicationStatus).includes(status as DealerApplicationStatus) ||
      typeof page !== 'string' || !/^[1-9]\d{0,6}$/.test(page)) {
    throw new ApplicationError(400, 'Geçersiz durum veya sayfa numarası.')
  }
  return listApplications(status as DealerApplicationStatus, Number(page))
}))
router.get('/:id', adminEndpoint(req => getApplication(req.params.id)))
router.post('/:id/approve', adminEndpoint((req, adminId) =>
  reviewApplication(req.params.id, adminId, parseTerms(req.body))))
router.post('/:id/reject', adminEndpoint((req, adminId) =>
  reviewApplication(req.params.id, adminId, null)))

export default router
