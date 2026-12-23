import express from 'express';
import { authMiddleware, authorizeRoles } from '../auth/auth-middleware';
import { requirePriceAccess } from '../utils/price-visibility';
import {
  assignPriceListToStore,
  createPriceList,
  deletePriceList,
  getAllPriceLists,
  getPriceList,
  getStorePriceLists,
  getUserStorePriceLists,
  updatePriceList
} from '../controllers/priceListController';

const router = express.Router();

// Tüm rotalar için kimlik doğrulama gerekli
router.use(authMiddleware);

// Fiyat listelerini getir - admin ve editör erişebilir
router.get('/', authorizeRoles('admin', 'editor'), getAllPriceLists);

// Fiyat listesi detaylarına yalnızca fiyat görme yetkisi olan kullanıcılar erişebilir.
router.get('/:id', requirePriceAccess, getPriceList);

// Kullanıcının Mağazasının Fiyat Listesini Getir - token'dan store_id alınır
router.get('/my-store/price-list', requirePriceAccess, getUserStorePriceLists);

// Mağazanın fiyat listesi atamasını getir
router.get('/store-assignments/:storeId', requirePriceAccess, getStorePriceLists);

// Yeni fiyat listesi oluştur - admin ve editör erişebilir
router.post('/', authorizeRoles('admin', 'editor'), createPriceList);

// Fiyat listesini güncelle - admin ve editör erişebilir
router.put('/:id', authorizeRoles('admin', 'editor'), updatePriceList);

// Fiyat listesini sil - admin ve editör erişebilir
router.delete('/:id', authorizeRoles('admin', 'editor'), deletePriceList);

// Mağaza-fiyat listesi ilişkileri rotaları (oluşturma ve silme) - admin ve editör erişebilir
router.post('/store-assignments', authorizeRoles('admin', 'editor'), assignPriceListToStore);

export default router;
