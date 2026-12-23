import { OrderStatus, Order, OrderItem, Prisma } from '../generated/prisma';
import { v4 as uuidv4 } from 'uuid';
import { Decimal } from '@prisma/client/runtime/library';
import { roundCurrency, addCurrency } from './utils/number-utils';
import { $Enums } from '../generated/prisma';
import { qrCodeService } from './services/qr-code-service';
import { commonStockService, calculateAreaM2 } from './services/common-stock-service';
import { notificationService } from './services/notification-service';
import prisma from './utils/prisma';

// Fiyat listesi minimum eşik değeri - bu değerin altında kaldığında varsayılan listeye geçilir
const PRICE_LIST_MINIMUM_THRESHOLD = 1500;

export interface CreateOrderFromCartRequest {
  user_id: string;
  cart_id: number;
  address_id?: string;  // StoreAddress ID'si
  delivery_address?: string; // Geriye uyumluluk için
  store_name?: string;
  store_tax_number?: string;
  store_tax_office?: string;
  notes?: string;
}

export interface CreateOrderFromAdminCartRequest {
  user_id: string;
  admin_cart_id: number;
  address_id?: string;  // StoreAddress ID'si
  delivery_address?: string; // Geriye uyumluluk için
  store_name?: string;
  store_tax_number?: string;
  store_tax_office?: string;
  notes?: string;
}

export interface CreateOrderRequest {
  user_id: string;
  address_id?: string;  // StoreAddress ID'si
  delivery_address_id?: string; // Geriye uyumluluk için
  notes?: string;
  items: {
    product_id: string;
    quantity: number;
    width: number;
    height: number;
    has_fringe?: boolean;
    cut_type?: string;
    notes?: string;
  }[];
}

export interface CreateAdminOrderRequest {
  user_id: string;
  store_id: string;
  address_id?: string;  // StoreAddress ID'si
  notes?: string;
  items: {
    product_id: string;
    quantity: number;
    width: number;
    height: number;
    has_fringe?: boolean;
    cut_type?: string;
    notes?: string;
  }[];
}

export interface OrderValidationResult {
  isValid: boolean;
  message?: string;
  limitAmount?: number;
  canProceed?: boolean; // Ödeme gerekip gerekmediğini belirtir
  minimumPayment?: number; // Minimum ödeme tutarı
}

export class OrderService {
  constructor(private readonly db: Prisma.TransactionClient = prisma, private readonly inTransaction = false) {}

  private async atomic<T extends { success: boolean; message: string; order?: any }>(
    action: (service: OrderService) => Promise<T>
  ): Promise<T> {
    let failure: T | undefined;
    try {
      const result = await prisma.$transaction(async tx => {
        // Serialize order/accounting mutations until every ledger uses the same
        // row-lock ordering. This also protects shared price-list limits.
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(724091)::text`;
        const value = await action(new OrderService(tx, true));
        if (!value.success) { failure = value; throw new Error(value.message); }
        return value;
      }, { maxWait: 15000, timeout: 60000 });
      return result;
    } catch (error) {
      if (failure) return failure;
      throw error;
    }
  }

  private async notifyCreated(order: any) {
    try {
      const user = await prisma.user.findUnique({ where: { userId: order.user_id } });
      await notificationService.notifyNewOrder(order.id, order.user_id, Number(order.total_price), user ? `${user.name} ${user.surname}` : '');
    } catch (error) { console.error('Sipariş bildirimi oluşturulamadı:', error); }
  }


  /**
   * Address ID'den adres bilgisini alır ve delivery_address formatında döndürür
   */
  private async getDeliveryAddressFromId(addressId: string): Promise<string | null> {
    try {
      const address = await this.db.storeAddress.findUnique({
        where: { 
          id: addressId,
          is_active: true 
        }
      });

      if (!address) {
        return null;
      }

      // Adres bilgisini tek satırda birleştir
      const parts = [address.address];
      if (address.district) parts.push(address.district);
      if (address.city) parts.push(address.city);
      if (address.postal_code) parts.push(address.postal_code);

      return parts.join(', ');
    } catch (error) {
      console.error('Adres bilgisi alınamadı:', error);
      return null;
    }
  }

  /**
   * Mağazanın default adresini getirir
   */
  private async getDefaultStoreAddress(storeId: string): Promise<{ id: string; address: string } | null> {
    try {
      const defaultAddress = await this.db.storeAddress.findFirst({
        where: { 
          store_id: storeId,
          is_default: true,
          is_active: true 
        }
      });

      if (!defaultAddress) {
        // Default adres yoksa, ilk aktif adresi al
        const firstAddress = await this.db.storeAddress.findFirst({
          where: { 
            store_id: storeId,
            is_active: true 
          },
          orderBy: { created_at: 'asc' }
        });

        if (!firstAddress) {
          return null;
        }

        // İlk adresi default yap
        await this.db.storeAddress.update({
          where: { id: firstAddress.id },
          data: { is_default: true }
        });

        return {
          id: firstAddress.id,
          address: this.formatStoreAddress(firstAddress)
        };
      }

      return {
        id: defaultAddress.id,
        address: this.formatStoreAddress(defaultAddress)
      };
    } catch (error) {
      console.error('Default adres alırken hata:', error);
      return null;
    }
  }

  /**
   * StoreAddress nesnesini formatlanmış string'e çevirir
   */
  private formatStoreAddress(address: any): string {
    const parts = [address.address];
    if (address.district) parts.push(address.district);
    if (address.city) parts.push(address.city);
    if (address.postal_code) parts.push(address.postal_code);
    return parts.join(', ');
  }
  
  // Sepet limitlerini kontrol et (sadece validasyon)
  async validateCartLimits(userId: string, cartId: number): Promise<{
    success: boolean;
    message: string;
    requiresPayment?: boolean;
    limitAmount?: number;
    minimumPayment?: number;
  }> {
    try {
      // Kullanıcı ve mağaza bilgilerini al
      const user = await this.db.user.findUnique({
        where: { userId: userId },
        include: {
          Store: {
            include: {
              StorePriceList: {
                include: {
                  PriceList: true
                }
              }
            }
          }
        }
      });

      if (!user?.isActive || !user.Store?.is_active) {
        return { success: false, message: 'Kullanıcı veya mağaza bulunamadı' };
      }

      // Sepeti kontrol et
      const cart = await this.db.carts.findUnique({
        where: { 
          id: cartId,
          user_id: userId,
          is_active: true
        },
        include: {
          cart_items: {
            include: {
              Product: true
            }
          }
        }
      });

      if (!cart || cart.cart_items.length === 0) {
        return { success: false, message: 'Sepet bulunamadı veya boş' };
      }

      // Sepet tutarını hesapla
      const cartTotal = await this.calculateCartTotal(cart.cart_items, user.Store.store_id);
      
      // Sipariş limitlerini kontrol et
      const validation = await this.validateOrderLimits(user, cartTotal);
      if (!validation.isValid) {
        let message = validation.message!;
        
        // Fiyat listesi limiti aşıldığında limit tutarını mesaja ekle
        if (validation.message === 'PRICE_LIST_LIMIT_EXCEEDED') {
          message = `Size uygun fiyat listesinden fazla miktarda alışveriş yapamazsınız. Size özel fiyat listesi tutarı: ${validation.limitAmount} TL'dir.`;
        }
        // Bakiye + açık hesap limiti toplamı yetersiz olduğunda
        else if (validation.message === 'BALANCE_INSUFFICIENT') {
          message = `Bakiye + açık hesap limitiniz yetersiz. Toplam kullanılabilir tutarınız: ${validation.limitAmount} TL'dir. Minimum ödeme tutarı: ${validation.minimumPayment} TL'dir.`;
        }
        
        return { 
          success: false, 
          message: message,
          requiresPayment: !validation.canProceed,
          limitAmount: validation.limitAmount,
          minimumPayment: validation.minimumPayment
        };
      }

      return { success: true, message: 'Sepet limitleri uygun' };

    } catch (error) {
      console.error('Sepet limit kontrolü hatası:', error);
      return { success: false, message: 'Limit kontrolü yapılamadı' };
    }
  }

  // Sepetten sipariş oluşturma fonksiyonu
  async createOrderFromCart(orderData: CreateOrderFromCartRequest): Promise<{ 
    success: boolean; 
    message: string; 
    order?: Order;
    requiresPayment?: boolean;
    limitAmount?: number;
    minimumPayment?: number;
  }> {
    try {

      if (!this.inTransaction) {
        const result = await this.atomic(service => service.createOrderFromCart(orderData));
        if (result.success && result.order) await this.notifyCreated(result.order);
        return result;
      }
      await this.db.$queryRaw`SELECT id FROM carts WHERE id = ${orderData.cart_id} FOR UPDATE`;
      // Kullanıcı ve mağaza bilgilerini al
      const user = await this.db.user.findUnique({
        where: { userId: orderData.user_id },
        include: {
          Store: {
            include: {
              StorePriceList: {
                include: {
                  PriceList: true
                }
              }
            }
          }
        }
      });

      if (!user?.isActive || !user.Store?.is_active) {
        return { success: false, message: 'Kullanıcı veya mağaza bulunamadı' };
      }

      // Sepeti kontrol et
      const cart = await this.db.carts.findUnique({
        where: { 
          id: orderData.cart_id,
          user_id: orderData.user_id,
          is_active: true
        },
        include: {
          cart_items: {
            include: {
              Product: true
            }
          }
        }
      });

      if (!cart || cart.cart_items.length === 0) {
        return { success: false, message: 'Sepet bulunamadı veya boş' };
      }

      // Sepet tutarını hesapla
      const cartTotal = await this.calculateCartTotal(cart.cart_items, user.Store.store_id);
      
      // Sipariş limitlerini kontrol et
      const validation = await this.validateOrderLimits(user, cartTotal);
      if (!validation.isValid) {
        return { 
          success: false, 
          message: validation.message!,
          requiresPayment: !validation.canProceed,
          limitAmount: validation.limitAmount,
          minimumPayment: validation.minimumPayment
        };
      }

      // Seçilen adresi al ve delivery_address'i ayarla
      let deliveryAddress: string | null = null;
      let finalAddressId: string | null = orderData.address_id || null;
      
      if (orderData.address_id) {
        deliveryAddress = await this.getDeliveryAddressFromId(orderData.address_id);
      } else if (orderData.delivery_address) {
        deliveryAddress = orderData.delivery_address; // Geriye uyumluluk
      } else {
        // Adres belirtilmediyse default adresi kullan
        const defaultAddress = await this.getDefaultStoreAddress(user.Store.store_id);
        if (defaultAddress) {
          finalAddressId = defaultAddress.id;
          deliveryAddress = defaultAddress.address;
        }
      }

      // Sipariş oluştur
      const order = await this.db.order.create({
        data: {
          user_id: orderData.user_id,
          cart_id: orderData.cart_id,
          total_price: cartTotal,
          status: OrderStatus.PENDING,
          address_id: finalAddressId,
          notes: orderData.notes,
          
          // Adres sistemi artık store-based olarak değişti
          store_name: user.Store.kurum_adi,
          store_tax_number: user.Store.vergi_numarasi,
          store_tax_office: user.Store.vergi_dairesi,
          store_phone: user.Store.telefon,
          store_email: user.Store.eposta,
          store_fax: user.Store.faks_numarasi,
          
          // YENI - Currency tracking
          order_currency: user.Store.currency || 'TRY',
          payment_currency: user.Store.currency || 'TRY',
          original_amount: cartTotal,
          
          items: {
            create: cart.cart_items.map(item => ({
              product_id: item.product_id,
              quantity: item.quantity,
              unit_price: item.unit_price,
              total_price: item.total_price,
              has_fringe: item.has_fringe,
              width: item.width,
              height: item.height,
              cut_type: item.cut_type === 'rectangle' ? 'standart' : item.cut_type?.toString(),
              notes: item.notes
            }))
          }
        },
        include: {
          items: {
            include: {
              product: {
                include: {
                  collection: true
                }
              }
            }
          },
          user: { omit: { password: true } },
          cart: true,
          address: true
        }
      });

      // YENİ MANTIK: Sipariş oluşturulduğunda stok düşür
      await commonStockService.consumeOrder(order.id, this.db);

      // Sipariş sonrası işlemleri gerçekleştir (bakiye düşürme vs.)
      await this.processPostOrderOperations(user, cartTotal, order.id);

      // Sepeti pasif hale getir
      await this.db.carts.update({
        where: { id: orderData.cart_id },
        data: { is_active: false }
      });

      // Admin'e yeni sipariş bildirimi gönder
      try {
        const customerName = `${user.name} ${user.surname}`;
        if (!this.inTransaction) await this.notifyCreated(order);
        console.log('✅ Admin\'e yeni sipariş bildirimi gönderildi');
      } catch (notificationError) {
        console.error('❌ Admin sipariş bildirim hatası:', notificationError);
        // Bildirim hatası ana işlemi etkilemesin
      }

      return { success: true, message: 'Sipariş başarıyla oluşturuldu', order };

    } catch (error) {
      console.error('Sepetten sipariş oluşturma hatası:', error);
      return { success: false, message: 'Sipariş oluşturulurken bir hata oluştu' };
    }
  }

  /**
   * Admin sepetinden sipariş oluşturma fonksiyonu
   */
  async createOrderFromAdminCart(orderData: CreateOrderFromAdminCartRequest): Promise<{ 
    success: boolean; 
    message: string; 
    order?: Order;
    requiresPayment?: boolean;
    limitAmount?: number;
    minimumPayment?: number;
  }> {
    try {

      if (!this.inTransaction) {
        const result = await this.atomic(service => service.createOrderFromAdminCart(orderData));
        if (result.success && result.order) await this.notifyCreated(result.order);
        return result;
      }
      await this.db.$queryRaw`SELECT id FROM admin_carts WHERE id = ${orderData.admin_cart_id} FOR UPDATE`;
      // Kullanıcı ve mağaza bilgilerini al
      const user = await this.db.user.findUnique({
        where: { userId: orderData.user_id },
        include: {
          Store: {
            include: {
              StorePriceList: {
                include: {
                  PriceList: true
                }
              }
            }
          }
        }
      });

      if (!user?.isActive || !user.Store?.is_active) {
        return { success: false, message: 'Kullanıcı veya mağaza bulunamadı' };
      }

      // Admin sepeti kontrol et
      const adminCart = await this.db.admin_carts.findUnique({
        where: { 
          id: orderData.admin_cart_id,
          is_active: true
        },
        include: {
          admin_cart_items: {
            include: {
              Product: true
            }
          }
        }
      });

      if (!adminCart || adminCart.admin_cart_items.length === 0) {
        return { success: false, message: 'Admin sepet bulunamadı veya boş' };
      }

      // Bu admin sepet ID'si ile daha önce sipariş oluşturulmuş mu kontrol et
      const existingOrder = await this.db.order.findFirst({
        where: { admin_cart_id: orderData.admin_cart_id }
      });

      if (existingOrder) {
        console.error(`❌ Admin sepet ID ${orderData.admin_cart_id} ile daha önce sipariş oluşturulmuş:`, {
          existingOrderId: existingOrder.id,
          existingOrderDate: existingOrder.created_at,
          adminCartId: orderData.admin_cart_id,
          adminCartActive: adminCart.is_active
        });
        
        return { 
          success: false, 
          message: `Bu admin sepeti (ID: ${orderData.admin_cart_id}) ile daha önce sipariş oluşturulmuş. Sipariş ID: ${existingOrder.id}. Lütfen yeni ürün ekleyerek sepeti yenileyin.` 
        };
      }

      // Admin sepet tutarını hesapla
      const cartTotal = await this.calculateCartTotal(adminCart.admin_cart_items, user.Store.store_id);
      
      // Sipariş limitlerini kontrol et
      const validation = await this.validateOrderLimits(user, cartTotal);
      if (!validation.isValid) {
        return { 
          success: false, 
          message: validation.message!,
          requiresPayment: !validation.canProceed,
          limitAmount: validation.limitAmount,
          minimumPayment: validation.minimumPayment
        };
      }

      // Seçilen adresi al ve delivery_address'i ayarla
      let deliveryAddress: string | null = null;
      if (orderData.address_id) {
        deliveryAddress = await this.getDeliveryAddressFromId(orderData.address_id);
      } else if (orderData.delivery_address) {
        deliveryAddress = orderData.delivery_address; // Geriye uyumluluk
      }

      // Sipariş oluşturr
      const order = await this.db.order.create({
        data: {
          user_id: orderData.user_id,
          admin_cart_id: orderData.admin_cart_id, // Admin sepet ID'sini admin_cart_id alanında kullan
          total_price: cartTotal,
          status: OrderStatus.PENDING,
          address_id: orderData.address_id || null,
          notes: orderData.notes,
          
          // Adres sistemi artık store-based olarak değişti
          store_name: orderData.store_name || user.Store.kurum_adi,
          store_tax_number: orderData.store_tax_number || user.Store.vergi_numarasi,
          store_tax_office: orderData.store_tax_office || user.Store.vergi_dairesi,
          store_phone: user.Store.telefon,
          store_email: user.Store.eposta,
          store_fax: user.Store.faks_numarasi,
          
          // YENI - Currency tracking
          order_currency: user.Store.currency || 'TRY',
          payment_currency: user.Store.currency || 'TRY',
          original_amount: cartTotal,
          
          items: {
            create: adminCart.admin_cart_items.map(item => ({
              product_id: item.product_id,
              quantity: item.quantity,
              unit_price: item.unit_price,
              total_price: item.total_price,
              has_fringe: item.has_fringe,
              width: item.width,
              height: item.height,
              cut_type: item.cut_type === 'rectangle' ? 'standart' : item.cut_type?.toString(),
              notes: item.notes
            }))
          }
        },
        include: {
          items: {
            include: {
              product: {
                include: {
                  collection: true
                }
              }
            }
          },
          user: { omit: { password: true } },
          cart: true,
          address: true
        }
      });

      // YENİ MANTIK: Sipariş oluşturulduğunda stok düşür
      await commonStockService.consumeOrder(order.id, this.db);

      // Admin sipariş sonrası işlemleri gerçekleştir (bakiye düşürme vs.)
      await this.processAdminOrderOperations(user, cartTotal, order.id);

      // Admin sepeti pasif hale getir ve yeni aktif sepet oluştur
      await this.db.admin_carts.update({
        where: { id: orderData.admin_cart_id },
        data: { is_active: false }
      });

      // Yeni aktif admin sepet oluştur (sonraki siparişler için)
      try {
        await this.db.admin_carts.create({
          data: {
            target_user_id: orderData.user_id,
            admin_user_id: adminCart.admin_user_id,
            store_id: adminCart.store_id,
            is_active: true
          }
        });
        console.log(`✅ Yeni aktif admin sepet oluşturuldu (kullanıcı: ${orderData.user_id})`);
      } catch (newCartError) {
        console.error('❌ Yeni admin sepet oluşturma hatası:', newCartError);
        throw newCartError;
      }

      // Admin'e yeni sipariş bildirimi gönder
      try {
        const customerName = `${user.name} ${user.surname}`;
        if (!this.inTransaction) await this.notifyCreated(order);
        console.log('✅ Admin\'e yeni sipariş bildirimi gönderildi (Admin sepeti)');
      } catch (notificationError) {
        console.error('❌ Admin sipariş bildirim hatası (Admin sepeti):', notificationError);
        // Bildirim hatası ana işlemi etkilemesin
      }

      return { 
        success: true, 
        message: 'Admin sepetinden sipariş başarıyla oluşturuldu', 
        order,
        requiresPayment: !validation.canProceed,
        limitAmount: validation.limitAmount,
        minimumPayment: validation.minimumPayment
      };

    } catch (error) {
      console.error('Admin sepetinden sipariş oluşturma hatası:', error);
      return { success: false, message: 'Sipariş oluşturulurken bir hata oluştu' };
    }
  }

  /**
   * Admin için özel sipariş oluşturma fonksiyonu
   * Açık hesap limiti kontrolü yapmaz, doğrudan mağaza bakiyesinden düşer
   */
  async createAdminOrder(orderData: CreateAdminOrderRequest): Promise<{ 
    success: boolean; 
    message: string; 
    order?: Order;
  }> {
    try {

      if (!this.inTransaction) {
        const result = await this.atomic(service => service.createAdminOrder(orderData));
        if (result.success && result.order) await this.notifyCreated(result.order);
        return result;
      }
      // Kullanıcı ve mağaza bilgilerini al
      const user = await this.db.user.findUnique({
        where: { userId: orderData.user_id },
        include: {
          Store: {
            include: {
              StorePriceList: {
                include: {
                  PriceList: true
                }
              }
            }
          }
        }
      });

      if (!user?.isActive || !user.Store) {
        return { success: false, message: 'Kullanıcı veya mağaza bulunamadı' };
      }

      // Kullanıcının belirtilen mağazaya ait olup olmadığını kontrol et
      if (user.store_id !== orderData.store_id) {
        return { success: false, message: 'Kullanıcı belirtilen mağazaya ait değil' };
      }

      // Mağaza aktiflik kontrolü
      if (!user.Store.is_active) {
        return { success: false, message: 'Mağaza aktif değil' };
      }

      // Adres sistemi artık store-based olarak değişti - kontrol kaldırıldı

      // Sipariş items'larını kontrol et
      if (!orderData.items || orderData.items.length === 0) {
        return { success: false, message: 'Sipariş öğeleri belirtilmedi' };
      }

      // Cut type mapping - string'i enum'a çevir
      const cutTypeMapping: { [key: string]: $Enums.cut_type_enum } = {
        'standart': $Enums.cut_type_enum.rectangle,
        'dikdörtgen': $Enums.cut_type_enum.rectangle,
        'rectangle': $Enums.cut_type_enum.rectangle,
        'daire': $Enums.cut_type_enum.round,
        'round': $Enums.cut_type_enum.round,
        'circle': $Enums.cut_type_enum.round,
        'oval': $Enums.cut_type_enum.oval,
        'custom': $Enums.cut_type_enum.custom,
        'özel': $Enums.cut_type_enum.custom
      };

      // Sipariş öğelerini hazırla ve toplam tutarı hesapla
      const orderItems = await this.prepareOrderItems(orderData.items, user.Store.store_id);
      
      if (orderItems.length === 0) {
        return { success: false, message: 'Geçerli sipariş öğesi bulunamadı' };
      }

      // Sipariş tutarını hesapla
      const orderTotal = orderItems.reduce((total, item) => total + item.total_price, 0);

      // Geçici bir sepet oluştur (admin siparişi için)
      const tempCart = await this.db.carts.create({
        data: {
          user_id: orderData.user_id,
          is_active: false // Admin siparişi için hemen pasif
        }
      });

      // Sepet öğelerini oluştur - cut_type mapping ile
      await this.db.cart_items.createMany({
        data: orderItems.map(item => {
          const mappedCutType = cutTypeMapping[item.cut_type?.toLowerCase() || 'standart'] || $Enums.cut_type_enum.rectangle;
          
          return {
            cart_id: tempCart.id,
            product_id: item.product_id,
            quantity: item.quantity,
            width: item.width,
            height: item.height,
            area_m2: item.area_m2,
            unit_price: item.unit_price,
            total_price: item.total_price,
            has_fringe: item.has_fringe,
            cut_type: mappedCutType,
            notes: item.notes
          };
        })
      });

      // Seçilen adresi al ve delivery_address'i ayarla
      let deliveryAddress: string | null = null;
      if (orderData.address_id) {
        deliveryAddress = await this.getDeliveryAddressFromId(orderData.address_id);
      }

      // Sipariş oluştur
      const order = await this.db.order.create({
        data: {
          user_id: orderData.user_id,
          cart_id: tempCart.id,
          total_price: orderTotal,
          status: OrderStatus.PENDING,
          address_id: orderData.address_id || null,
          notes: orderData.notes,
          
          // Adres sistemi artık store-based olarak değişti
          store_name: user.Store.kurum_adi,
          store_tax_number: user.Store.vergi_numarasi,
          store_tax_office: user.Store.vergi_dairesi,
          store_phone: user.Store.telefon,
          store_email: user.Store.eposta,
          store_fax: user.Store.faks_numarasi,
          
          // YENI - Currency tracking
          order_currency: user.Store.currency || 'TRY',
          payment_currency: user.Store.currency || 'TRY',
          original_amount: orderTotal,
          
          items: {
            create: orderItems.map(item => ({
              product_id: item.product_id,
              quantity: item.quantity,
              unit_price: item.unit_price,
              total_price: item.total_price,
              has_fringe: item.has_fringe,
              width: item.width,
              height: item.height,
              cut_type: item.cut_type?.toString(),
              notes: item.notes
            }))
          }
        },
        include: {
          items: {
            include: {
              product: {
                include: {
                  collection: true
                }
              }
            }
          },
          user: { omit: { password: true } },
          cart: true,
          address: true
        }
      });

      // YENİ MANTIK: Admin siparişi oluşturulduğunda stok düşür
      await commonStockService.consumeOrder(order.id, this.db);

      // Admin siparişi için özel işlemler - AÇIK HESAP LİMİTİ KONTROLÜ YOK
      await this.processAdminOrderOperations(user, orderTotal, order.id);

      // Admin'e yeni sipariş bildirimi gönder
      try {
        const customerName = `${user.name} ${user.surname}`;
        if (!this.inTransaction) await this.notifyCreated(order);
        console.log('✅ Admin\'e yeni sipariş bildirimi gönderildi (Direct admin sipariş)');
      } catch (notificationError) {
        console.error('❌ Admin sipariş bildirim hatası (Direct admin sipariş):', notificationError);
        // Bildirim hatası ana işlemi etkilemesin
      }

      return { 
        success: true, 
        message: 'Admin siparişi başarıyla oluşturuldu', 
        order 
      };

    } catch (error) {
      console.error('Admin sipariş oluşturma hatası:', error);
      return { success: false, message: 'Admin siparişi oluşturulurken bir hata oluştu' };
    }
  }

  // Sipariş limitlerini kontrol et
  private async validateOrderLimits(user: any, orderTotal: number): Promise<OrderValidationResult> {
    const store = user.Store;
    
    console.log(`🔍 Limit kontrolü başlatılıyor:`)
    console.log(`  - Mağaza: ${store.kurum_adi}`)
    console.log(`  - Sipariş tutarı: ${orderTotal} TL`)
    console.log(`  - Açık hesap tutarı: ${store.acik_hesap_tutari} TL`)
    console.log(`  - Sınırsız açık hesap: ${store.limitsiz_acik_hesap}`)
    
    // Kullanıcıya ait fiyat listesi var mı kontrol et
    const userPriceList = store.StorePriceList.find((spl: any) => spl.PriceList);
    
    if (userPriceList && userPriceList.PriceList.limit_amount && !userPriceList.PriceList.is_default) {
      console.log(`📋 Fiyat listesi limiti kontrolü:`)
      console.log(`  - Fiyat listesi limiti: ${userPriceList.PriceList.limit_amount} TL`)
      console.log(`  - Mevcut sipariş tutarı: ${orderTotal} TL`)
      
      // Fiyat listesi limiti kontrol et - sadece mevcut sipariş tutarı
      if (orderTotal > Number(userPriceList.PriceList.limit_amount)) {
        console.log(`❌ Fiyat listesi limiti aşıldı!`)
        console.log(`  - Fiyat listesi limiti: ${userPriceList.PriceList.limit_amount} TL`)
        console.log(`  - Sipariş tutarı: ${orderTotal} TL`)
        console.log(`  - Aşan miktar: ${orderTotal - Number(userPriceList.PriceList.limit_amount)} TL`)
        return {
          isValid: false,
          message: 'PRICE_LIST_LIMIT_EXCEEDED',
          limitAmount: roundCurrency(userPriceList.PriceList.limit_amount),
          canProceed: false
        };
      }
      console.log(`✅ Fiyat listesi limiti uygun`)
    }

    // Mağaza açık hesap limiti kontrol et
    if (store.limitsiz_acik_hesap) {
      console.log(`✅ Sınırsız açık hesap - bakiye kontrolü yapılmadan sipariş verilebilir`)
      console.log(`  - Not: Bakiye sipariş sonrası düşürülecek (negatife gidebilir)`)
      return { isValid: true, canProceed: true };
    }

    // Bakiye + açık hesap limiti toplamı kontrolü
    const currentBalance = roundCurrency(store.bakiye || 0);
    const currentOpenAccountLimit = roundCurrency(store.acik_hesap_tutari || 0);
    const totalAvailableAmount = addCurrency(currentBalance, currentOpenAccountLimit);
    
    console.log(`💰 Bakiye + açık hesap limiti kontrolü:`)
    console.log(`  - Mevcut bakiye: ${currentBalance} TL`)
    console.log(`  - Açık hesap limiti: ${currentOpenAccountLimit} TL`)
    console.log(`  - Toplam kullanılabilir tutar: ${totalAvailableAmount} TL`)
    console.log(`  - Sipariş tutarı: ${orderTotal} TL`)
    
    if (orderTotal > totalAvailableAmount) {
      const minimumPayment = Math.ceil(orderTotal - totalAvailableAmount);
      console.log(`❌ Bakiye + açık hesap limiti yetersiz!`)
      console.log(`  - Yetersiz: ${minimumPayment} TL`)
      console.log(`  - Minimum ödeme tutarı: ${minimumPayment} TL`)
      return {
        isValid: false,
        message: 'BALANCE_INSUFFICIENT',
        limitAmount: totalAvailableAmount,
        minimumPayment: minimumPayment,
        canProceed: false
      };
    }

    console.log(`✅ Bakiye + açık hesap limiti yeterli`)
    return { isValid: true, canProceed: true };
  }

  // Sipariş tutarını hesapla
  private async calculateOrderTotal(items: CreateOrderRequest['items'], storeId: string): Promise<number> {
    let total = 0;

    for (const item of items) {
      const product = await this.db.product.findUnique({
        where: { productId: item.product_id },
        include: {
          collection: {
            include: {
              PriceListDetail: {
                include: {
                  PriceList: {
                    include: {
                      StorePriceList: {
                        where: { store_id: storeId }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      });

      if (product) {
        const area = (item.width * item.height) / 10000; // m2'ye çevir
        const priceDetail = product.collection.PriceListDetail.find(pld => 
          pld.PriceList.StorePriceList.length > 0
        );
        
        if (priceDetail) {
          const unitPrice = Number(priceDetail.price_per_square_meter);
          const itemTotal = unitPrice * area * item.quantity;
          total += itemTotal;
        }
      }
    }

    return total;
  }

  // Sepet tutarını hesapla
  private async calculateCartTotal(cartItems: any[], storeId: string): Promise<number> {
    let total = 0;

    for (const item of cartItems) {
      total += Number(item.total_price);
    }

    return total;
  }

  // Sipariş öğelerini hazırla
  private async prepareOrderItems(items: CreateOrderRequest['items'], storeId: string) {
    const orderItems = [];

    for (const item of items) {
      const product = await this.db.product.findUnique({
        where: { productId: item.product_id },
        include: {
          collection: {
            include: {
              PriceListDetail: {
                include: {
                  PriceList: {
                    include: {
                      StorePriceList: {
                        where: { store_id: storeId }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      });

      if (product) {
        const area = (item.width * item.height) / 10000; // m2'ye çevir
        const priceDetail = product.collection.PriceListDetail.find(pld => 
          pld.PriceList.StorePriceList.length > 0
        );
        
        if (priceDetail) {
          const unitPrice = Number(priceDetail.price_per_square_meter);
          const totalPrice = unitPrice * area * item.quantity;

          orderItems.push({
            product_id: item.product_id,
            quantity: item.quantity,
            width: item.width,
            height: item.height,
            area_m2: area,
            unit_price: unitPrice,
            total_price: totalPrice,
            has_fringe: item.has_fringe || false,
            cut_type: item.cut_type as any || 'standart',
            notes: item.notes
          });
        }
      }
    }

    return orderItems;
  }



  // Mağazanın mevcut toplam sipariş tutarını getir
  private async getStoreCurrentOrdersTotal(storeId: string): Promise<number> {
    const result = await this.db.order.aggregate({
      where: {
        user: {
          store_id: storeId
        },
        status: {
          in: [OrderStatus.PENDING, OrderStatus.CONFIRMED, OrderStatus.SHIPPED]
        }
      },
      _sum: {
        total_price: true
      }
    });

    return Number(result._sum.total_price || 0);
  }

  // Sipariş detayını getir
  async getOrderById(orderId: string): Promise<{ success: boolean; order?: Order; message?: string }> {
    try {
      const order = await this.db.order.findUnique({
        where: { id: orderId },
        include: {
          items: {
            include: {
              product: {
                include: {
                  collection: true
                }
              }
            }
          },
          user: { omit: { password: true } },
          cart: true,
          address: true
        }
      });

      if (!order) {
        return { success: false, message: 'Sipariş bulunamadı' };
      }

      return { success: true, order };
    } catch (error) {
      console.error('Sipariş getirme hatası:', error);
      return { success: false, message: 'Sipariş getirilemedi' };
    }
  }

  // Kullanıcının siparişlerini listele
  async getUserOrders(userId: string, page: number = 1, limit: number = 10, filters?: {
    status?: string;
    receiptPrinted?: boolean;
  }) {
    try {
      const skip = (page - 1) * limit;
      
      // Önce kullanıcının mağaza bilgisini al
      const user = await this.db.user.findUnique({
        where: { userId },
        select: { store_id: true, userType: { select: { name: true } } }
      });

      if (!user) {
        throw new Error('Kullanıcı bulunamadı');
      }

      let whereCondition: any = {};

      // Eğer kullanıcı bir mağazaya bağlıysa, o mağazadaki tüm siparişleri getir
      // (ayrı kullanıcı listesi sorgusu yerine ilişki üzerinden tek sorguda filtrelenir)
      if (user.store_id) {
        whereCondition.user = {
          store_id: user.store_id
        };
      } else {
        // Kullanıcı mağazaya bağlı değilse sadece kendi siparişlerini getir
        whereCondition.user_id = userId;
      }

      // Filtreleri uygula
      if (filters?.status) {
        whereCondition.status = filters.status;
      }

      // Fiş yazdırma filtresi - sadece DELIVERED siparişler için geçerli
      if (filters?.receiptPrinted !== undefined) {
        whereCondition.status = 'DELIVERED';
        whereCondition.receipt_printed = filters.receiptPrinted;
      }
      
      // Liste ve toplam sayıyı paralel çek
      const [orders, totalCount] = await Promise.all([
        this.db.order.findMany({
          where: whereCondition,
          include: {
            items: {
              include: {
                product: {
                  include: {
                    collection: true
                  }
                }
              }
            },
            user: {
              select: {
                name: true,
                surname: true,
                email: true,
                username: true
              }
            },
            address: true
          },
          orderBy: { created_at: 'desc' },
          skip,
          take: limit
        }),
        this.db.order.count({
          where: whereCondition
        })
      ]);

      return {
        orders,
        pagination: {
          page,
          limit,
          total: totalCount,
          totalPages: Math.ceil(totalCount / limit)
        }
      };
    } catch (error) {
      console.error('Kullanıcı siparişleri getirme hatası:', error);
      throw error;
    }
  }

  // Admin için siparişleri listele
  async getOrdersForAdmin(page: number = 1, limit: number = 20, status?: OrderStatus) {
    try {
      const skip = (page - 1) * limit;
      
      const where = status ? { status } : {};
      
      const [orders, total] = await Promise.all([
        this.db.order.findMany({
          where,
          include: {
            user: {
              select: {
                name: true,
                surname: true,
                email: true
              }
            },
            items: {
              include: {
                product: {
                  select: {
                    name: true,
                    productImage: true
                  }
                }
              }
            }
          },
          orderBy: {
            created_at: 'desc'
          },
          skip,
          take: limit
        }),
        this.db.order.count({ where })
      ]);

      return {
        success: true,
        data: orders,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit)
        }
      };

    } catch (error) {
      console.error('Siparişleri getirme hatası:', error);
      return { success: false, message: 'Siparişler getirilirken bir hata oluştu' };
    }
  }

  // Kullanıcı için siparişleri listele
  async getOrdersForUser(userId: string, page: number = 1, limit: number = 20) {
    try {
      const skip = (page - 1) * limit;
      
      const [orders, total] = await Promise.all([
        this.db.order.findMany({
          where: { user_id: userId },
          include: {
            items: {
              include: {
                product: {
                  select: {
                    name: true,
                    productImage: true
                  }
                }
              }
            }
          },
          orderBy: {
            created_at: 'desc'
          },
          skip,
          take: limit
        }),
        this.db.order.count({ where: { user_id: userId } })
      ]);

      return {
        success: true,
        data: orders,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit)
        }
      };

    } catch (error) {
      console.error('Kullanıcı siparişleri getirme hatası:', error);
      return { success: false, message: 'Siparişler getirilirken bir hata oluştu' };
    }
  }

  // Mağaza limitini artır (ödeme sonrası)
  async increaseStoreLimit(storeId: string, amount: number): Promise<{ success: boolean; message: string }> {
    try {
      await this.db.store.update({
        where: { store_id: storeId },
        data: {
          acik_hesap_tutari: {
            increment: amount
          }
        }
      });

      return { success: true, message: 'Mağaza limiti başarıyla artırıldı' };

    } catch (error) {
      console.error('Mağaza limiti artırma hatası:', error);
      return { success: false, message: 'Mağaza limiti artırılırken bir hata oluştu' };
    }
  }

  // Sipariş sonrası işlemler
  private async processPostOrderOperations(user: any, orderTotal: number, orderId?: string): Promise<void> {
    const store = user.Store;
    const currency = store.currency || 'TRY';
    
    try {
      // 1. YENİ MANTIK: Sadece bakiyeden düş, açık hesap limiti değişmez
      // Bakiye + açık hesap limiti toplam kontrol zaten yapıldı, güvenle bakiyeden düşebiliriz
      // Tüm mağazalar için bakiye işlemi yap (limitsiz açık hesap olsa bile)
      if (true) {
        const currentBalance = Number(store.bakiye || 0);
        const currentOpenAccountLimit = Number(store.acik_hesap_tutari || 0);
        
        // Bakiyeden sipariş tutarını düş
        // Limitsiz açık hesap olan mağazalar için özel mantık
        let newBalance;
        if (currency === 'USD') {
          // USD mağazalar: Direkt bakiyeden düş (negatife gidebilir)
          newBalance = currentBalance - orderTotal;
        } else if (store.limitsiz_acik_hesap) {
          // Limitsiz açık hesap olan TRY mağazalar: Direkt bakiyeden düş (negatife gidebilir)
          newBalance = currentBalance - orderTotal;
        } else {
          // Normal TRY mağazalar: Bakiye negatif olmayacak şekilde sınırla (en fazla açık hesap limiti kadar düşebilir)
          newBalance = Math.max(currentBalance - orderTotal, -currentOpenAccountLimit);
        }
        
        await this.db.store.update({
          where: { store_id: store.store_id },
          data: {
            bakiye: { decrement: orderTotal }
            // açık hesap limiti değişmez
          }
        });

        console.log(`💰 Bakiye güncellendi:`)
        console.log(`  - Önceki bakiye: ${currentBalance} ${currency}`)
        console.log(`  - Sipariş tutarı: ${orderTotal} ${currency}`)
        console.log(`  - Yeni bakiye: ${newBalance} ${currency}`)
        console.log(`  - Limitsiz açık hesap: ${store.limitsiz_acik_hesap ? 'Evet' : 'Hayır'}`)
        console.log(`  - Açık hesap limiti: ${currentOpenAccountLimit} ${currency} (değişmez)`)
        
        // Currency'e göre admin kasa bakiyesini güncelle
        if (currency === 'USD') {
          // USD mağazalar için ayrı admin varlıkları yönetimi
          const usdAdminVarliklar = await this.db.adminVarliklari.findFirst({
            where: { id: 2 } // USD için ID 2
          });
          
          if (!usdAdminVarliklar) {
            await this.db.adminVarliklari.create({
              data: {
                id: 2,
                kasaBakiyesi: orderTotal
              }
            });
          } else {
            await this.db.adminVarliklari.update({
              where: { id: 2 },
              data: {
                kasaBakiyesi: {
                  increment: orderTotal
                }
              }
            });
          }
          
          console.log(`💰 USD Admin kasa bakiyesi güncellendi: +${orderTotal} USD`);
        } else {
          // TRY mağazalar için mevcut sistem
          const adminVarliklar = await this.db.adminVarliklari.findFirst({
            where: { id: 1 }
          });
          
          if (!adminVarliklar) {
            await this.db.adminVarliklari.create({
              data: {
                id: 1,
                kasaBakiyesi: orderTotal
              }
            });
          } else {
            await this.db.adminVarliklari.update({
              where: { id: 1 },
              data: {
                kasaBakiyesi: {
                  increment: orderTotal
                }
              }
            });
          }
          
          console.log(`💰 TRY Admin kasa bakiyesi güncellendi: +${orderTotal} TRY`);
        }
        
        // Muhasebe hareketi oluştur
        await this.db.muhasebeHareketleri.create({
          data: {
            storeId: store.store_id,
            islemTuru: 'Satış',
            tutar: orderTotal,
            harcama: false, // Gelir
            tarih: new Date(),
            aciklama: `Sipariş #${orderId || 'N/A'} - ${store.kurum_adi} mağazası tarafından verilen sipariş`,
            currency: currency,
            original_currency: currency,
            original_amount: orderTotal,
            order_id: orderId // SİPARİŞ ID'Sİ EKLENDİ!
          }
        });
        
        console.log(`📋 ${currency} Muhasebe hareketi oluşturuldu: Sipariş #${orderId || 'N/A'}`);
      }

      // 2. Fiyat listesi limitini güncelle
      const storePriceList = store.StorePriceList.find((spl: any) => spl.PriceList);
      if (storePriceList && storePriceList.PriceList.limit_amount) {
        const currentLimit = Number(storePriceList.PriceList.limit_amount);
        const newLimit = currentLimit - orderTotal;

        // Fiyat listesi limitini güncelle
        await this.db.priceList.update({
          where: { price_list_id: storePriceList.PriceList.price_list_id },
          data: {
            limit_amount: Math.max(0, newLimit) // Negatif olmayacak şekilde
          }
        });

        // 3. Limit bittiğinde veya çok az kaldığında varsayılan fiyat listesine geç
        
        if (newLimit <= 0) {
          console.log(`📋 Fiyat listesi limiti tamamen bitti (${newLimit} TL) - Varsayılan fiyat listesine geçiliyor`);
          
          // Mevcut fiyat listesi atamasını kaldır
          await this.db.storePriceList.delete({
            where: {
              store_price_list_id: storePriceList.store_price_list_id
            }
          });

          // Varsayılan fiyat listesini bul ve ata
          const defaultPriceList = await this.db.priceList.findFirst({
            where: { 
              is_default: true,
              is_active: true 
            }
          });

          if (defaultPriceList) {
            await this.db.storePriceList.create({
              data: {
                store_id: store.store_id,
                price_list_id: defaultPriceList.price_list_id
              }
            });
            console.log(`✅ Varsayılan fiyat listesi atandı: ${defaultPriceList.name}`);
          }
        } else if (newLimit > 0 && newLimit <= PRICE_LIST_MINIMUM_THRESHOLD) {
          console.log(`📋 Fiyat listesi limiti çok az kaldı (${newLimit} TL) - Minimum eşik: ${PRICE_LIST_MINIMUM_THRESHOLD} TL`);
          console.log(`📋 Kalan limit çok düşük olduğu için varsayılan fiyat listesine geçiliyor`);
          
          // Mevcut fiyat listesi atamasını kaldır
          await this.db.storePriceList.delete({
            where: {
              store_price_list_id: storePriceList.store_price_list_id
            }
          });

          // Varsayılan fiyat listesini bul ve ata
          const defaultPriceList = await this.db.priceList.findFirst({
            where: { 
              is_default: true,
              is_active: true 
            }
          });

          if (defaultPriceList) {
            await this.db.storePriceList.create({
              data: {
                store_id: store.store_id,
                price_list_id: defaultPriceList.price_list_id
              }
            });
            console.log(`✅ Varsayılan fiyat listesi atandı: ${defaultPriceList.name}`);
          }
        } else {
          console.log(`📋 Fiyat listesi limiti güncellendi: ${currentLimit} TL -> ${newLimit} TL`);
        }
      }

    } catch (error) {
      console.error('Sipariş sonrası işlemler hatası:', error);
      throw error;
    }
  }

  // Admin siparişi sonrası işlemler - Açık hesap limiti kontrolsüz
  private async processAdminOrderOperations(user: any, orderTotal: number, orderId?: string): Promise<void> {
    const store = user.Store;
    const currency = store.currency || 'TRY';
    
    try {
      console.log(`🔧 ADMİN SİPARİŞİ: Bakiye işlemleri başlatılıyor`)
      console.log(`  - Mağaza: ${store.kurum_adi}`)
      console.log(`  - Sipariş tutarı: ${orderTotal} ${currency}`)
      console.log(`  - Mevcut bakiye: ${store.bakiye} ${currency}`)
      console.log(`  - Açık hesap kontrolü: YAPILMAYACAK (Admin siparişi)`)
      
      // Admin siparişi - Açık hesap limiti kontrolü yapılmaz
      // Doğrudan bakiyeden düşülür
      const currentBalance = Number(store.bakiye || 0);
      const newBalance = currentBalance - orderTotal;
      
      await this.db.store.update({
        where: { store_id: store.store_id },
        data: {
          bakiye: { decrement: orderTotal }
          // açık hesap limiti değişmez
        }
      });

      console.log(`💰 ADMİN SİPARİŞİ: Bakiye güncellendi`)
      console.log(`  - Önceki bakiye: ${currentBalance} ${currency}`)
      console.log(`  - Sipariş tutarı: ${orderTotal} ${currency}`)
      console.log(`  - Yeni bakiye: ${newBalance} ${currency}`)
      console.log(`  - Açık hesap limiti: DEĞİŞMEDİ (Admin siparişi)`)
      
      // Currency'e göre admin kasa bakiyesini güncelle
      if (currency === 'USD') {
        // USD mağazalar için ayrı admin varlıkları yönetimi
        const usdAdminVarliklar = await this.db.adminVarliklari.findFirst({
          where: { id: 2 } // USD için ID 2
        });
        
        if (!usdAdminVarliklar) {
          await this.db.adminVarliklari.create({
            data: {
              id: 2,
              kasaBakiyesi: orderTotal
            }
          });
        } else {
          await this.db.adminVarliklari.update({
            where: { id: 2 },
            data: {
              kasaBakiyesi: {
                increment: orderTotal
              }
            }
          });
        }
        
        console.log(`💰 USD Admin kasa bakiyesi güncellendi: +${orderTotal} USD`);
      } else {
        // TRY mağazalar için mevcut sistem
        const adminVarliklar = await this.db.adminVarliklari.findFirst({
          where: { id: 1 }
        });
        
        if (!adminVarliklar) {
          await this.db.adminVarliklari.create({
            data: {
              id: 1,
              kasaBakiyesi: orderTotal
            }
          });
        } else {
          await this.db.adminVarliklari.update({
            where: { id: 1 },
            data: {
              kasaBakiyesi: {
                increment: orderTotal
              }
            }
          });
        }
        
        console.log(`💰 TRY Admin kasa bakiyesi güncellendi: +${orderTotal} TRY`);
      }
      
      // Muhasebe hareketi oluştur
      await this.db.muhasebeHareketleri.create({
        data: {
          storeId: store.store_id,
          islemTuru: 'Satış',
          tutar: orderTotal,
          harcama: false, // Gelir
          tarih: new Date(),
          aciklama: `Admin Siparişi #${orderId || 'N/A'} - ${store.kurum_adi} mağazası için admin tarafından oluşturulan sipariş`,
          currency: currency,
          original_currency: currency,
          original_amount: orderTotal,
          order_id: orderId // SİPARİŞ ID'Sİ EKLENDİ!
        }
      });
      
      console.log(`📋 ${currency} Muhasebe hareketi oluşturuldu: Admin Siparişi #${orderId || 'N/A'}`);

      // Fiyat listesi limitini güncelle (eğer varsa)
      const storePriceList = store.StorePriceList.find((spl: any) => spl.PriceList);
      if (storePriceList && storePriceList.PriceList.limit_amount) {
        const currentLimit = Number(storePriceList.PriceList.limit_amount);
        const newLimit = currentLimit - orderTotal;

        // Fiyat listesi limitini güncelle
        await this.db.priceList.update({
          where: { price_list_id: storePriceList.PriceList.price_list_id },
          data: {
            limit_amount: Math.max(0, newLimit) // Negatif olmayacak şekilde
          }
        });

        console.log(`📋 ADMİN SİPARİŞİ: Fiyat listesi limiti güncellendi: ${currentLimit} TL -> ${newLimit} TL`);

        // Limit bittiğinde varsayılan fiyat listesine geç
        if (newLimit <= 0) {
          console.log(`📋 ADMİN SİPARİŞİ: Fiyat listesi limiti bitti - Varsayılan fiyat listesine geçiliyor`);
          
          // Mevcut fiyat listesi atamasını kaldır
          await this.db.storePriceList.delete({
            where: {
              store_price_list_id: storePriceList.store_price_list_id
            }
          });

          // Varsayılan fiyat listesini bul ve ata
          const defaultPriceList = await this.db.priceList.findFirst({
            where: { 
              is_default: true,
              is_active: true 
            }
          });

          if (defaultPriceList) {
            await this.db.storePriceList.create({
              data: {
                store_id: store.store_id,
                price_list_id: defaultPriceList.price_list_id
              }
            });
            console.log(`✅ ADMİN SİPARİŞİ: Varsayılan fiyat listesi atandı: ${defaultPriceList.name}`);
          }
        }
      }

    } catch (error) {
      console.error('Admin sipariş sonrası işlemler hatası:', error);
      throw error;
    }
  }

  // Mağaza limitini artır (ödeme sonrası) - deliveryAddress tablosu şemada yok, kaldırıldı

  // Siparişi iptal et (kullanıcılar için PENDING, adminler için tüm durumlar)
  async cancelOrder(orderId: string, userId: string, reason?: string, isAdmin?: boolean): Promise<{
    success: boolean;
    message: string;
    statusCode?: number;
    order?: any;
  }> {
    try {

      if (!this.inTransaction) {
        const result = await this.atomic(service => service.cancelOrder(orderId, userId, reason, isAdmin));
        if (result.success) {
          try { await notificationService.notifyOrderCanceled(orderId, userId, orderId.substring(0, 8), reason); }
          catch (error) { console.error('İptal bildirimi oluşturulamadı:', error); }
        }
        return result;
      }
      // Siparişi bul
      const order = await this.db.order.findUnique({
        where: { id: orderId },
        include: {
          user: {
            include: {
              Store: {
                include: {
                  StorePriceList: {
                    include: {
                      PriceList: true
                    }
                  }
                }
              }
            }
          },
          items: {
            include: {
              product: {
                include: {
                  productvariations: true,
                  productrules: {
                    include: {
                      productsizeoptions: true
                    }
                  }
                }
              }
            }
          }
        }
      });

      if (!order) {
        return { 
          success: false, 
          message: 'Sipariş bulunamadı',
          statusCode: 404
        };
      }

      // Admin değilse, kullanıcı sadece kendi siparişini iptal edebilir
      if (!isAdmin && order.user_id !== userId) {
        return { 
          success: false, 
          message: 'Bu siparişi iptal etme yetkiniz yok',
          statusCode: 403
        };
      }

      // Admin değilse, sadece PENDING durumundaki siparişler iptal edilebilir
      if (!isAdmin && order.status !== 'PENDING') {
        return { 
          success: false, 
          message: `${order.status} durumundaki sipariş iptal edilemez. Sadece onay bekleyen (PENDING) siparişler iptal edilebilir.`,
          statusCode: 400
        };
      }

      // Admin ise CANCELED durumunu kontrol et (DELIVERED artık iptal edilebilir)
      if (isAdmin && order.status === 'CANCELED') {
        return { 
          success: false, 
          message: 'Bu sipariş zaten iptal edilmiş.',
          statusCode: 400
        };
      }

      // Admin artık PENDING, CONFIRMED, READY ve DELIVERED durumlarını iptal edebilir
      if (isAdmin && !['PENDING', 'CONFIRMED', 'READY', 'DELIVERED'].includes(order.status)) {
        return { 
          success: false, 
          message: `Admin sadece PENDING, CONFIRMED, READY ve DELIVERED durumundaki siparişleri iptal edebilir. Bu sipariş durumu: ${order.status}`,
          statusCode: 400
        };
      }

      const orderTotal = Number(order.total_price);
      const store = order.user.Store;

      // Transaction içinde tüm işlemleri yap
      const result = await (async (tx: Prisma.TransactionClient) => {
        // 1. Siparişi iptal et
        const canceledOrder = await tx.order.update({
          where: { id: orderId },
          data: {
            status: 'CANCELED',
            updated_at: new Date()
          }
        });

        // 2. Stokları geri yükle (stok sipariş oluşturulduğunda düşürülmüştü)
        console.log(`📦 Sipariş iptal ediliyor: ${orderId} - Durum: ${order.status}`);
        
        for (const item of order.items) {
          const canonicalStock = await commonStockService.getSnapshot(item.product_id, tx, Number(item.width));
          if (canonicalStock.enabled) {
            await commonStockService.addStock({
              productId: item.product_id,
              areaM2: calculateAreaM2(Number(item.width), Number(item.height), item.quantity),
              movementType: 'ORDER_RETURN',
              referenceKey: `order:${orderId}:item:${item.id}:return`,
              orderId,
              orderItemId: item.id,
              quantity: item.quantity,
              width: Number(item.width || 0),
              height: Number(item.height || 0),
              metadata: { hasFringe: item.has_fringe, cutType: item.cut_type }
            }, tx);
            continue;
          }

          const itemWidth = item.width ? Math.round(Number(item.width)) : 0
          const itemHeight = item.height ? Math.round(Number(item.height)) : 0
          const itemHasFringe = item.has_fringe || false

          // Kullanılacak varyasyon boyutunu belirle (stok düşürme mantığıyla aynı)
          let targetWidth = itemWidth
          let targetHeight = itemHeight

          // Ürün kuralını kontrol et
          if (item.product.rule_id && item.product.productrules) {
            const sizeOptions = item.product.productrules.productsizeoptions
            
            // Bu genişlik için opsiyonel yükseklik seçeneği var mı?
            const widthOption = sizeOptions.find((opt: any) => opt.width === itemWidth)
            
            if (widthOption && widthOption.is_optional_height) {
              // Opsiyonel yükseklik kuralı var - maksimum yükseklik değerini kullan
              targetHeight = widthOption.height
              console.log(`📏 İptal - Opsiyonel yükseklik kuralı: ${itemWidth}x${itemHeight} → ${targetWidth}x${targetHeight} varyasyonu kullanılacak`)
            }
          }

          // Varyasyonu bul (doğru target boyutları ile)
          // Cut type ve fringe kontrolleri daha esnek yapıldı
          const variation = item.product.productvariations.find((v: any) => 
            v.width === targetWidth && 
            v.height === targetHeight
            // has_fringe ve cut_type_id kontrollerini kaldırdık çünkü kesim ürünlerde genellikle farklı olabiliyor
          );

          if (variation) {
            // Opsiyonel yükseklik kontrolü (target width ile)
            const sizeOptions = item.product.productrules?.productsizeoptions || []
            const isOptionalHeight = sizeOptions.some((so: any) => 
              so.width === targetWidth && so.is_optional_height
            )

            const areaM2 = (Number(item.width) * Number(item.height)) / 10000;
            const totalAreaM2 = areaM2 * item.quantity;

            let updateData: any = {}

            if (isOptionalHeight) {
              // Opsiyonel yükseklik: Sadece m² iade et
              updateData.stock_area_m2 = Number(variation.stock_area_m2 || 0) + totalAreaM2;
              console.log(`📦 Opsiyonel yükseklik stok iadesi: ${item.product.name} - ${totalAreaM2.toFixed(2)} m²`);
            } else {
              // Hazır kesim: Sadece adet iade et
              updateData.stock_quantity = variation.stock_quantity + item.quantity;
              console.log(`📦 Hazır kesim stok iadesi: ${item.product.name} - ${item.quantity} adet`);
            }

            await tx.productvariations.update({
              where: { id: variation.id },
              data: updateData
            });

          } else {
            console.warn(`⚠️ Stok varyasyonu bulunamadı: ${item.product.name} - ${targetWidth}x${targetHeight} (aranan varyasyon)`);
            console.warn(`   Orijinal item ebatı: ${item.width}x${item.height}`);
          }
        }

        // 3. Bakiyeyi iade et
        if (store) {
          const currentBalance = Number(store.bakiye || 0);
          const newBalance = currentBalance + orderTotal;

          await tx.store.update({
            where: { store_id: store.store_id },
            data: {
              bakiye: { increment: orderTotal }
            }
          });

          console.log(`💰 Bakiye iade edildi:`);
          console.log(`  - Önceki bakiye: ${currentBalance} TL`);
          console.log(`  - İade tutarı: ${orderTotal} TL`);
          console.log(`  - Yeni bakiye: ${newBalance} TL`);
          
          // Admin kasa bakiyesini güncelle (sipariş iptal edildiği için kasadan düşülür)
          // Sipariş oluşturmayla aynı mantık: TRY kasası ID 1, USD kasası ID 2
          const adminKasaId = (store.currency === 'USD') ? 2 : 1;
          const adminVarliklar = await tx.adminVarliklari.findFirst({
            where: { id: adminKasaId }
          });
          
          if (adminVarliklar) {
            await tx.adminVarliklari.update({
              where: { id: adminKasaId },
              data: {
                kasaBakiyesi: {
                  decrement: orderTotal
                }
              }
            });
            console.log(`💰 Admin kasa bakiyesi güncellendi: -${orderTotal} ${store.currency || 'TRY'}`);
          }

          // 4. Fiyat listesi limitini geri yükle (eğer varsa)
          const storePriceList = store.StorePriceList.find((spl: any) => spl.PriceList);
          if (storePriceList && storePriceList.PriceList.limit_amount !== null) {
            const currentLimit = Number(storePriceList.PriceList.limit_amount);
            const newLimit = currentLimit + orderTotal;

            await tx.priceList.update({
              where: { price_list_id: storePriceList.PriceList.price_list_id },
              data: {
                limit_amount: newLimit
              }
            });

            console.log(`📋 Fiyat listesi limiti geri yüklendi: ${currentLimit} TL -> ${newLimit} TL`);
          }
        }

        // 5. Muhasebe kaydı oluştur (iptal kaydı)
        if (store) {
          await tx.muhasebeHareketleri.create({
            data: {
              storeId: store.store_id,
              islemTuru: 'Diğer Giderler', // İptal/İade işlemi
              tutar: orderTotal,
              harcama: true, // İade olduğu için harcama olarak kaydet (admin para iade ediyor)
              tarih: new Date(),
              aciklama: `Sipariş İptali #${orderId} - ${store.kurum_adi} mağazasının siparişi ${isAdmin ? 'admin tarafından' : 'müşteri tarafından'} iptal edildi. ${reason ? `Sebep: ${reason}` : ''}`,
              currency: store.currency || 'TRY',
              original_currency: store.currency || 'TRY',
              original_amount: orderTotal
            }
          });
          console.log(`📋 Muhasebe hareketi oluşturuldu: Sipariş İptali #${orderId}`);
        }

        return canceledOrder;
      })(this.db);

      // 6. Bildirim oluştur (transaction dışında: bildirim hatası iptali geri almasın)
      try {
        if (!this.inTransaction) await notificationService.notifyOrderCanceled(
          orderId,
          userId,
          orderId.substring(0, 8),
          reason
        );
      } catch (notificationError) {
        console.error('Sipariş iptal bildirimi oluşturulamadı:', notificationError);
      }

      return {
        success: true,
        message: `Sipariş başarıyla iptal edildi. ${orderTotal.toFixed(2)} TL bakiyenize iade edildi.`,
        order: result
      };

    } catch (error: any) {
      console.error('Sipariş iptal hatası:', error);
      return {
        success: false,
        message: error.message || 'Sipariş iptal edilirken bir hata oluştu',
        statusCode: 500
      };
    }
  }

  // Sipariş fişi al (onaylanan ve teslim edilenler için)
  async getOrderReceipt(orderId: string, userId: string, isAdmin?: boolean, db: Prisma.TransactionClient = prisma): Promise<{
    success: boolean;
    message: string;
    statusCode?: number;
    receipt?: any;
  }> {
    try {
      // Siparişi detaylı bilgilerle al
      const order = await db.order.findUnique({
        where: { id: orderId },
        include: {
          user: {
            include: {
              Store: true
            }
          },
          items: {
            include: {
              product: {
                include: {
                  collection: true
                }
              }
            }
          },
          address: true
        }
      });

      if (!order) {
        return { 
          success: false, 
          message: 'Sipariş bulunamadı',
          statusCode: 404
        };
      }

      // Admin değilse, kullanıcı sadece kendi siparişinin fişini alabilir
      if (!isAdmin && order.user_id !== userId) {
        return { 
          success: false, 
          message: 'Bu siparişin fişini alma yetkiniz yok',
          statusCode: 403
        };
      }

      // Admin değilse, sadece onaylanan veya teslim edilen siparişlerin fişi alınabilir
      if (!isAdmin && !['CONFIRMED', 'SHIPPED', 'DELIVERED', 'READY'].includes(order.status)) {
        return { 
          success: false, 
          message: `${order.status} durumundaki siparişin fişi alınamaz. Sadece onaylanmış veya teslim edilmiş siparişlerin fişi alınabilir.`,
          statusCode: 400
        };
      }

      const store = order.user.Store;
      const orderTotal = Number(order.total_price);

      // Sipariş öncesi bakiyeyi hesapla (mevcut bakiye + sipariş tutarı)
      const currentBalance = Number(store?.bakiye || 0);
      const previousBalance = currentBalance + orderTotal;

      // Muhasebe hareketlerinden sipariş tarihindeki bakiye bilgilerini al
      const muhasebeHareketi = await db.muhasebeHareketleri.findFirst({
        where: {
          storeId: store?.store_id,
          aciklama: {
            contains: orderId
          }
        },
        orderBy: {
          createdAt: 'desc'
        }
      });

      // Mağaza türüne göre fiş formatını belirle
      const storeType = store?.store_type || 'KARGO';
      const receipt = this.formatReceiptByStoreType(order, store, orderTotal, muhasebeHareketi, storeType, isAdmin);

      return {
        success: true,
        message: 'Sipariş fişi başarıyla hazırlandı',
        receipt
      };

    } catch (error: any) {
      console.error('Sipariş fişi hazırlama hatası:', error);
      return {
        success: false,
        message: error.message || 'Sipariş fişi hazırlanırken bir hata oluştu',
        statusCode: 500
      };
    }
  }

  /**
   * Mağaza türüne göre fiş formatını belirle
   */
  private formatReceiptByStoreType(order: any, store: any, orderTotal: number, muhasebeHareketi: any, storeType: string, isAdmin?: boolean) {
    const currentBalance = Number(store?.bakiye || 0);
    const previousBalance = currentBalance + orderTotal;

    // Ortak sipariş bilgileri
    const commonData = {
      siparis: {
        id: order.id,
        siparisNumarasi: order.id.substring(0, 8).toUpperCase(),
        durum: order.status,
        olusturmaTarihi: order.created_at,
        guncellemeTarihi: order.updated_at,
        toplamTutar: orderTotal
      },
      fis: {
        fisNumarasi: `${isAdmin ? 'ADM-' : ''}FIS-${order.id.substring(0, 8).toUpperCase()}`,
        olusturmaTarihi: new Date(),
        gecerlilikTarihi: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
        adminFisi: isAdmin || false,
        magazaTuru: storeType
      }
    };

    switch (storeType) {
      case 'KARGO':
      case 'AMBAR':
        // Kargo ve Ambar: adres, telefon ve ürün bilgileri
        return {
          ...commonData,
          magaza: store ? {
            kurumAdi: store.kurum_adi,
            telefon: store.telefon,
            adres: store.adres,
            vergiNumarasi: store.vergi_numarasi,
            vergiDairesi: store.vergi_dairesi
          } : null,
          teslimatBilgileri: {
            adres: order.address ? `${order.address.title}: ${order.address.address}, ${order.address.district || ''} ${order.address.city || ''}`.trim() : null,
            telefon: store?.telefon
          },
          urunler: order.items.map((item: any) => ({
            urunAdi: item.product.name,
            koleksiyon: item.product.collection.name,
            miktar: item.quantity,
            birimFiyat: Number(item.unit_price),
            toplamFiyat: Number(item.total_price),
            olculer: {
              en: item.width ? Number(item.width) : null,
              boy: item.height ? Number(item.height) : null,
              ebat: `${item.width || 0}x${item.height || 0}`
            }
          })),
          bakiye: {
            siparisOncesi: previousBalance,
            siparisSonrasi: currentBalance,
            siparisKesintisi: orderTotal,
            tarih: new Date()
          },
          ozet: {
            toplamUrunSayisi: order.items.length,
            toplamMiktar: order.items.reduce((sum: number, item: any) => sum + item.quantity, 0),
            toplamTutar: orderTotal
          }
        };

      case 'SERVIS':
      case 'KENDI_ALAN':
        // Servis ve Kendi Alan: müşteri adı, ürün adı, ebat, kesim türü
        return {
          ...commonData,
          musteri: {
            ad: order.user.name,
            soyad: order.user.surname,
            tamAd: `${order.user.name} ${order.user.surname}`,
            email: order.user.email,
            telefon: order.user.phoneNumber
          },
          magaza: store ? {
            kurumAdi: store.kurum_adi,
            telefon: store.telefon,
            magazaTuru: storeType
          } : null,
          urunler: order.items.map((item: any) => ({
            urunAdi: item.product.name,
            koleksiyon: item.product.collection.name,
            miktar: item.quantity,
            birimFiyat: Number(item.unit_price),
            toplamFiyat: Number(item.total_price),
            olculer: {
              en: item.width ? Number(item.width) : null,
              boy: item.height ? Number(item.height) : null,
              ebat: `${item.width || 0}x${item.height || 0}`,
              alanM2: item.width && item.height ? (Number(item.width) * Number(item.height)) / 10000 : null
            },
            ozellikler: {
              kesimTuru: item.cut_type || 'rectangle',
              sasakVar: item.has_fringe ? 'Var' : 'Yok'
            }
          })),
          bakiye: {
            siparisOncesi: previousBalance,
            siparisSonrasi: currentBalance,
            siparisKesintisi: orderTotal,
            tarih: new Date()
          },
          ozet: {
            toplamUrunSayisi: order.items.length,
            toplamMiktar: order.items.reduce((sum: number, item: any) => sum + item.quantity, 0),
            toplamAlanM2: order.items.reduce((sum: number, item: any) => {
              if (item.width && item.height) {
                const alanM2 = (Number(item.width) * Number(item.height)) / 10000;
                return sum + (alanM2 * item.quantity);
              }
              return sum;
            }, 0),
            toplamTutar: orderTotal
          }
        };

      default:
        // Varsayılan format (KARGO gibi)
        return {
          ...commonData,
          magaza: store ? {
            kurumAdi: store.kurum_adi,
            telefon: store.telefon,
            adres: store.adres
          } : null,
          urunler: order.items.map((item: any) => ({
            urunAdi: item.product.name,
            koleksiyon: item.product.collection.name,
            miktar: item.quantity,
            toplamFiyat: Number(item.total_price)
          }))
        };
    }
  }

  /**
   * Fiş yazdırma durumunu güncelle
   */
  async markReceiptPrinted(orderId: string, userId: string, isAdmin: boolean = false) {
    try {
      // Siparişi kontrol et
      const order = await this.db.order.findUnique({
        where: { id: orderId },
        select: {
          id: true,
          user_id: true,
          status: true,
          receipt_printed: true,
          receipt_printed_at: true
        }
      });

      if (!order) {
        return { 
          success: false, 
          message: 'Sipariş bulunamadı',
          statusCode: 404
        };
      }

      // Sadece admin kullanıcıları fiş yazdırma durumunu güncelleyebilir
      if (!isAdmin) {
        return { 
          success: false, 
          message: 'Fiş yazdırma işlemi sadece admin kullanıcıları tarafından yapılabilir',
          statusCode: 403
        };
      }

      // Sadece teslim edilen siparişlerin fişi yazdırılabilir
      if (order.status !== 'DELIVERED') {
        return { 
          success: false, 
          message: `${order.status} durumundaki siparişin fişi yazdırılamaz. Sadece teslim edilmiş (DELIVERED) siparişlerin fişi yazdırılabilir.`,
          statusCode: 400
        };
      }

      // Zaten yazdırılmışsa uyarı ver
      if (order.receipt_printed) {
        return { 
          success: false, 
          message: 'Bu siparişin fişi zaten yazdırılmış',
          statusCode: 400
        };
      }

      // Fiş yazdırma durumunu güncelle
      const updatedOrder = await this.db.order.update({
        where: { id: orderId },
        data: {
          receipt_printed: true,
          receipt_printed_at: new Date()
        },
        select: {
          id: true,
          status: true,
          receipt_printed: true,
          receipt_printed_at: true,
          total_price: true,
          created_at: true
        }
      });

      return {
        success: true,
        message: 'Fiş yazdırma durumu başarıyla güncellendi',
        order: updatedOrder
      };

    } catch (error: any) {
      console.error('Fiş yazdırma durumu güncelleme hatası:', error);
      return {
        success: false,
        message: error.message || 'Fiş yazdırma durumu güncellenirken bir hata oluştu',
        statusCode: 500
      };
    }
  }

}

export const orderService = new OrderService();
