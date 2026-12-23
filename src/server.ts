import express from 'express'
import cors from 'cors'
import compression from 'compression'
import dotenv from 'dotenv'

import productRoutes from './routes/productRoutes'
import collectionRoutes from './routes/collectionRoutes'
import priceListRoutes from './routes/priceListRoutes'
import cartRoutes from './routes/cartRoutes'
import orderRoutes from './routes/orderRoutes'
import adminRoutes from './admin/admin-routes'
import dealerApplicationRoutes from './routes/dealerApplicationRoutes'
import dealerReviewRoutes from './admin/dealer-application-routes'
import authRoutes from './auth/auth-routes'
import storeRoutes from './admin/store-routes'
import storeStatisticsRoutes from './routes/storeStatisticsRoutes'
import userProfileRoutes from './routes/userProfileRoutes'
import storeAddressRoutes from './routes/storeAddressRoutes'
import paymentRoutes from './routes/paymentRoutes'
import employeeAssignmentRoutes from './routes/employeeAssignmentRoutes'
import employeeStatsRoutes from './routes/employeeStatsRoutes'
import loginAssetsRoutes from './routes/loginAssetsRoutes'
import { publicSiteSettingsRouter, adminSiteSettingsRouter } from './routes/siteSettingsRoutes'
import notificationRoutes from './routes/notificationRoutes'
import usdMuhasebeRoutes from './routes/usdMuhasebeRoutes'
import publicCatalogRoutes from './routes/publicCatalogRoutes'
import contactFormRoutes from './routes/contactFormRoutes'
import contactFormAdminRoutes from './admin/contact-form-routes'
import purchasePriceListRoutes from './routes/purchasePriceListRoutes'
import path from 'path'
import multer from 'multer'
import { installSwagger } from './docs/swagger'


// .env dosyasını ana dizinden yükle
dotenv.config({ path: path.join(__dirname, '../.env') })

// Express uygulaması oluştur
const app = express()
const PORT = parseInt(process.env.PORT || '3001', 10)

// Ortam değişkenlerini logla
console.log("Çevre Değişkenleri:")
console.log(`PORT: ${process.env.PORT}`)
console.log(`DATABASE_URL: ${process.env.DATABASE_URL ? 'Mevcut' : 'Tanımlı değil'}`)
console.log(`PUBLIC_URL: ${process.env.PUBLIC_URL || 'Tanımlı değil'}`)
console.log(`NODE_ENV: ${process.env.NODE_ENV || 'Tanımlı değil'}`)
console.log(`BUNNY_STORAGE_ZONE: ${process.env.BUNNY_STORAGE_ZONE ? 'Mevcut' : 'Tanımlı değil'}`)
console.log(`BUNNY_STORAGE_PASSWORD: ${process.env.BUNNY_STORAGE_PASSWORD ? 'Mevcut' : 'Tanımlı değil'}`)
console.log(`BUNNY_CDN_HOSTNAME: ${process.env.BUNNY_CDN_HOSTNAME || 'Tanımlı değil'}`)

// Middleware'ler
app.use(cors())
// Büyük JSON yanıtlarını (özellikle sipariş listeleri) gzip ile sıkıştır;
// istemci tarafında değişiklik gerektirmez (Accept-Encoding otomatik)
app.use(compression())
app.use(express.json())
app.use(express.urlencoded({ extended: true }))
installSwagger(app)

// Statik dosyalar için klasör tanımı
app.use('/uploads', express.static(path.join(__dirname, '../uploads')))

// Multer ayarları - dosya yükleme için
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, path.join(__dirname, '../uploads/'))
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9)
    const extension = path.extname(file.originalname)
    cb(null, file.fieldname + '-' + uniqueSuffix + extension)
  }
})

const upload = multer({ storage: storage })

// Routes
app.use('/api/products', productRoutes)
app.use('/api/collections', collectionRoutes)
app.use('/api/price-lists', priceListRoutes)
app.use('/api/cart', cartRoutes)
app.use('/api/orders', orderRoutes)
app.use('/api/dealer-applications', dealerApplicationRoutes)
app.use('/api/admin/dealer-applications', dealerReviewRoutes)
app.use('/api/admin', adminRoutes)
app.use('/api/auth', authRoutes)
app.use('/api/stores', storeRoutes)
app.use('/api/profile', userProfileRoutes)
app.use('/api/store-addresses', storeAddressRoutes)
app.use('/api/my-statistics', storeStatisticsRoutes)
app.use('/api/payments', paymentRoutes)
app.use('/api/employee-assignment', employeeAssignmentRoutes)
app.use('/api/employee-stats', employeeStatsRoutes)
app.use('/api/login-assets', loginAssetsRoutes)
app.use('/api/site-settings', publicSiteSettingsRouter)
app.use('/api/admin/site-settings', adminSiteSettingsRouter)
app.use('/api/notifications', notificationRoutes)
app.use('/api/admin/usd-muhasebe', usdMuhasebeRoutes)
app.use('/api/admin/purchase-management', purchasePriceListRoutes)

// Public routes - TOKEN GEREKTİRMEZ
app.use('/api/public/catalog', publicCatalogRoutes)
app.use('/api/contact', contactFormRoutes)

// Admin contact form routes
app.use('/api/admin/contact-forms', contactFormAdminRoutes)

// Kök rota - Railway proxy için basit yanıt
app.get('/', (req, res) => {
  console.log('Kök dizin isteği alındı:', new Date().toISOString())
  return res.status(200).send({
    message: 'Pasha Backend API v1.0',
    status: 'OK',
    timestamp: new Date().toISOString()
  })
})

// Railway healthcheck için ek endpoint
app.get('/healthz', (req, res) => {
  console.log('Health check isteği alındı:', new Date().toISOString())
  return res.status(200).send('OK')
})

// API rota kontrolü
app.get('/api', (req, res) => {
  console.log('API isteği alındı:', new Date().toISOString())
  return res.status(200).send({
    message: 'Pasha Backend API Gateway',
    status: 'OK',
    timestamp: new Date().toISOString()
  })
})

// 404 handler - en sonda
app.use((req, res) => {
  console.log('404 - İstenen sayfa bulunamadı:', req.originalUrl)
  return res.status(404).send({
    success: false,
    message: 'İstenen sayfa bulunamadı',
    path: req.originalUrl
  })
})

// Error handler - tüm hataları yakala
app.use((err: any, req: any, res: any, next: any) => {
  // JSON parser errors can carry the entire original body, including the password.
  if (/^\/api\/(admin\/)?dealer-applications(?:\/|$)/i.test(req.path)) {
    const status = err.status === 413 ? 413 : err.status === 400 ? 400 : 500
    return res.status(status).json({ success: false, message: 'Başvuru isteği işlenemedi.' })
  }
  if (/^\/api\/(admin\/users|profile\/change-password)(?:\/|$)/i.test(req.path)) {
    const status = err.status === 413 ? 413 : err.status === 400 ? 400 : 500
    return res.status(status).json({ success: false, message: 'Kullanıcı isteği işlenemedi.' })
  }
  console.error('Sunucu hatası:', err)
  return res.status(500).send({
    success: false,
    message: 'Sunucu hatası',
    error: process.env.NODE_ENV === 'production' ? {} : err
  })
})

// Memory optimization for large catalogss
if (global.gc) {
  setInterval(() => {
    global.gc!();
  }, 300000); // Force GC every 5 minutes
}

// Sunucuyu başlat - PORT'a dikkat et
try {
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Sunucu ${process.env.PUBLIC_URL || `http://0.0.0.0:${PORT}`} adresinde çalışıyor (port: ${PORT})`)
    console.log(`📊 Memory limit: ${process.env.NODE_OPTIONS || 'default'}`)
    console.log(`🔧 Large catalog support enabled`)
  })
  
  // Set server timeout for large catalogs (15 minutes)
  server.timeout = 900000;
  server.keepAliveTimeout = 900000;
  server.headersTimeout = 900000;
  
  // İşlem sonlandırma sinyallerini yakala
  process.on('SIGTERM', async () => {
    console.log('SIGTERM sinyali alındı, sunucu kapatılıyor...')
    server.close(() => {
      console.log('Sunucu kapatıldı')
      process.exit(0)
    })
  })
  
  process.on('SIGINT', async () => {
    console.log('SIGINT sinyali alındı, sunucu kapatılıyor...')
    server.close(() => {
      console.log('Sunucu kapatıldı')
      process.exit(0)
    })
  })
  
  // Memory monitoring
  process.on('warning', (warning) => {
    console.warn('⚠️ Node.js Warning:', warning.name, warning.message);
  });
  
} catch (error) {
  console.error('Sunucu başlatılamadı:', error)
}

export default app
