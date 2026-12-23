import { Request, RequestHandler, Response, Router } from 'express'
import { isIP } from 'net'
import { ApplicationError } from '../dealer-application-validation'
import { submitApplication } from '../dealer-application-service'

const router = Router()
const attempts = new Map<string, { until: number, count: number }>()
const interval = 15 * 60 * 1000

// Bound bcrypt work before hashing. Only use the nearest proxy hop on Railway.
function checkRate(req: Request) {
  const forwarded = process.env.RAILWAY_ENVIRONMENT_ID && req.get('x-forwarded-for')?.split(',').pop()?.trim()
  const ip = forwarded && isIP(forwarded) ? forwarded : req.ip || 'unknown'
  const now = Date.now()
  const current = attempts.get(ip)
  if (!current || current.until <= now) {
    if (attempts.size >= 10000) {
      for (const [key, entry] of attempts) if (entry.until <= now) attempts.delete(key)
      if (attempts.size >= 10000) throw new ApplicationError(429, 'Lütfen daha sonra tekrar deneyin.')
    }
    attempts.set(ip, { until: now + interval, count: 1 })
  } else if (++current.count > 25) {
    throw new ApplicationError(429, 'Çok fazla başvuru denemesi yapıldı. Lütfen 15 dakika sonra tekrar deneyin.')
  }
}

export function endpoint(handler: (req: Request, res: Response) => Promise<unknown>): RequestHandler {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const data = await handler(req, res)
      res.json({ success: true, data })
    } catch (error) {
      if (error instanceof ApplicationError) {
        res.status(error.status).json({ success: false, message: error.message })
        return
      }
      // Do not log submitted fields, database values or credentials.
      console.error('Bayi başvurusu işlenemedi', error instanceof Error ? error.name : 'UnknownError')
      res.status(500).json({ success: false, message: 'İşlem tamamlanamadı. Lütfen tekrar deneyin.' })
    }
  }
}

router.post('/', endpoint(async (req, res) => {
  checkRate(req)
  await submitApplication(req.body)
  res.status(201)
}))

export default router
