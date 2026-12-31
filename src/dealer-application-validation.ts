import { Currency, StoreType } from '../generated/prisma'

export class ApplicationError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

export function fields(body: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !allowed.includes(key))) {
    throw new ApplicationError(400, 'Geçersiz form alanı.')
  }
  return body as Record<string, unknown>
}

function required(value: unknown, label: string, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) {
    throw new ApplicationError(400, label + ' alanını kontrol edin.')
  }
  return value.trim()
}

export const dealerProfileFields = [
  'kurum_adi', 'vergi_numarasi', 'vergi_dairesi', 'yetkili_adi', 'yetkili_soyadi',
  'tckn', 'telefon', 'eposta', 'store_type', 'city', 'district', 'address', 'username'
] as const

export function parseDeliveryType(value: unknown): StoreType {
  if (typeof value !== 'string' || !Object.values(StoreType).includes(value as StoreType)) {
    throw new ApplicationError(400, 'Teslimat şeklini seçin.')
  }
  return value as StoreType
}

export function parseDealerProfile(data: Record<string, unknown>) {
  const username = required(data.username, 'Kullanıcı adı', 40)
  const vergi_numarasi = required(data.vergi_numarasi, 'Vergi numarası', 10)
  const tckn = required(data.tckn, 'T.C. kimlik numarası', 11)
  const eposta = required(data.eposta, 'E-posta', 254).toLowerCase()
  const phone = required(data.telefon, 'Cep telefonu', 25).replace(/[\s()-]/g, '')
  const address = required(data.address, 'Adres', 500)
  if (!/^[a-zA-Z0-9._-]{3,40}$/.test(username)) {
    throw new ApplicationError(400, 'Kullanıcı adı 3–40 karakter olmalıdır.')
  }
  if (!/^\d{10}$/.test(vergi_numarasi) || !/^\d{11}$/.test(tckn)) {
    throw new ApplicationError(400, 'Vergi numarası 10, T.C. kimlik numarası 11 haneli olmalıdır.')
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(eposta) || !/^(?:\+90|0)?5\d{9}$/.test(phone)) {
    throw new ApplicationError(400, 'E-posta adresinizi ve cep telefonu numaranızı kontrol edin.')
  }
  if (address.length < 5) {
    throw new ApplicationError(400, 'Teslimat bilgilerinizi kontrol edin.')
  }

  return {
    username,
    address: {
      address,
      city: required(data.city, 'İl', 80),
      district: required(data.district, 'İlçe', 80)
    },
    store: {
      kurum_adi: required(data.kurum_adi, 'Kurum adı', 255),
      vergi_dairesi: required(data.vergi_dairesi, 'Vergi dairesi', 100),
      yetkili_adi: required(data.yetkili_adi, 'Yetkili adı', 100),
      yetkili_soyadi: required(data.yetkili_soyadi, 'Yetkili soyadı', 100),
      telefon: '0' + phone.slice(-10),
      eposta, vergi_numarasi, tckn
    }
  }
}

export function parseRegistration(body: unknown) {
  const data = fields(body, [...dealerProfileFields, 'password', 'passwordConfirm', 'whatsappOptIn'])
  const profile = parseDealerProfile(data)
  const { password, passwordConfirm, whatsappOptIn } = data
  if (typeof password !== 'string' || password.length < 8 || !password.trim() ||
      password.includes('\0') || Buffer.byteLength(password) > 72 || password !== passwordConfirm) {
    throw new ApplicationError(400, 'Şifreler eşleşmeli ve en az 8 karakter, en fazla 72 bayt olmalıdır.')
  }
  if (whatsappOptIn !== true) {
    throw new ApplicationError(400, 'Kaydı tamamlamak için başvuru sonucunuzun WhatsApp üzerinden bildirilmesine izin verin.')
  }
  // Older open registration forms may still send store_type. Ignore it and
  // explicitly bypass the Store default: delivery is decided only by an admin.
  return { ...profile, store: { ...profile.store, store_type: null }, password, whatsappOptIn }
}

function money(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value) ||
      !/^-?\d{1,13}(\.\d{1,2})?$/.test(String(value))) {
    throw new ApplicationError(400, 'Tutarlar en fazla iki ondalık basamak içermelidir.')
  }
  return value
}

export function parseTerms(body: unknown) {
  const data = fields(body, [
    'currency', 'bakiye', 'acik_hesap_tutari', 'limitsiz_acik_hesap', 'maksimum_taksit', 'canSeePrice', 'edits'
  ])
  const { currency, maksimum_taksit, limitsiz_acik_hesap, canSeePrice = true } = data
  const edits = fields(data.edits ?? {}, dealerProfileFields)
  const store_type = parseDeliveryType(edits.store_type)
  if (typeof canSeePrice !== 'boolean') {
    throw new ApplicationError(400, 'Ürün fiyatlarını görüntüleme seçimini kontrol edin.')
  }
  const limit = money(data.acik_hesap_tutari)
  if ((currency !== Currency.TRY && currency !== Currency.USD) ||
      typeof limitsiz_acik_hesap !== 'boolean' || limit < 0) {
    throw new ApplicationError(400, 'Para birimini ve açık hesap limitini kontrol edin.')
  }
  if (typeof maksimum_taksit !== 'number' || !Number.isInteger(maksimum_taksit) ||
      maksimum_taksit < 1 || maksimum_taksit > 48) {
    throw new ApplicationError(400, 'Kredi kartı taksit sayısı 1 ile 48 arasında olmalıdır.')
  }
  return {
    currency, maksimum_taksit, limitsiz_acik_hesap, canSeePrice, edits: { ...edits, store_type }, bakiye: money(data.bakiye),
    acik_hesap_tutari: limitsiz_acik_hesap ? 0 : limit
  }
}
