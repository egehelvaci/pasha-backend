import { DealerApplicationStatus, Prisma } from '../generated/prisma'
import { ApplicationError, parseRegistration, parseTerms } from './dealer-application-validation'
import { prepareDealerEdits } from './dealer-application-edits'
import { userService } from './user-service'
import prisma from './utils/prisma'

type Tx = Prisma.TransactionClient
type Terms = ReturnType<typeof parseTerms>
const conflict = 'Bu bilgilerle kayıtlı bir mağaza, kullanıcı veya başvuru bulunuyor. Lütfen Paşa Home ile iletişime geçin.'

// VKN alanında eski, boşluk veya ayraç içeren kayıtları da kontrol et.
// Yeni başvuru hiçbir koşulda mevcut bir kullanıcıya ya da mağazaya bağlanmaz.
async function assertNewCustomer(tx: Tx, vkn: string, tckn: string, email: string, username: string,
  current?: { storeId: string, userId: string }) {
  const [match] = await tx.$queryRaw<{ found: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM "Store"
      WHERE (regexp_replace(vergi_numarasi, '[^0-9]', '', 'g') IN (${vkn}, ${tckn})
        OR tckn = ${tckn} OR lower(trim(eposta)) = lower(${email}))
        AND store_id IS DISTINCT FROM ${current?.storeId ?? null}::uuid
      UNION ALL
      SELECT 1 FROM "User"
      WHERE (lower(trim(username)) = lower(${username}) OR lower(trim(email)) = lower(${email}))
        AND user_id IS DISTINCT FROM ${current?.userId ?? null}
    ) AS found`
  if (match.found) throw new ApplicationError(409, conflict)
}

// Serializable protects normalized identity checks, which also cover legacy stores
// without a unique tax-number constraint. Retry serialization conflicts only.
async function transaction<T>(work: (tx: Tx) => Promise<T>) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await prisma.$transaction(work, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === 'P2034' && attempt < 2) continue
        if (error.code === 'P2034') throw new ApplicationError(409, 'Kayıt değişti. Lütfen tekrar deneyin.')
        if (error.code === 'P2002') throw new ApplicationError(409, conflict)
      }
      throw error
    }
  }
}

export async function submitApplication(body: unknown) {
  const { store, address, username, password, whatsappOptIn } = parseRegistration(body)
  const hash = await userService.hashPassword(password)
  await transaction(async tx => {
    await assertNewCustomer(tx, store.vergi_numarasi, store.tckn, store.eposta, username)
    const role = await tx.userType.findUnique({ where: { name: 'viewer' }, select: { id: true } })
    if (!role) throw new ApplicationError(503, 'Başvuru hizmeti şu anda kullanılamıyor.')
    const { store_id } = await tx.store.create({
      data: {
        ...store, adres: address.address, is_active: false,
        addresses: { create: { ...address, title: 'Mağaza', is_default: true } }
      },
      select: { store_id: true }
    })
    const { userId } = await tx.user.create({
      data: {
        store_id, username, password: hash, userTypeId: role.id, isActive: false, canSeePrice: true,
        name: store.yetkili_adi, surname: store.yetkili_soyadi, phoneNumber: store.telefon, email: store.eposta
      },
      select: { userId: true }
    })
    await tx.dealerApplication.create({
      data: { storeId: store_id, userId, whatsappOptIn, whatsappPhone: whatsappOptIn ? store.telefon : null }
    })
  })
}

const summary = {
  id: true, status: true, createdAt: true,
  user: { select: { username: true } },
  store: { select: { kurum_adi: true, yetkili_adi: true, yetkili_soyadi: true, telefon: true } }
} as const

const detail = {
  ...summary, reviewedAt: true, whatsappOptIn: true, whatsappPhone: true, storeId: true, userId: true,
  user: { select: {
    ...summary.user.select, isActive: true, store_id: true, phoneNumber: true, email: true, canSeePrice: true,
    userType: { select: { name: true } }
  } },
  store: { select: {
    ...summary.store.select, vergi_numarasi: true, tckn: true, vergi_dairesi: true,
    store_type: true, eposta: true, is_active: true,
    addresses: {
      where: { is_active: true, is_default: true }, take: 1,
      select: { id: true, address: true, city: true, district: true }
    }
  } }
} as const

type Application = Prisma.DealerApplicationGetPayload<{ select: typeof detail }>

function toSummary(row: Prisma.DealerApplicationGetPayload<{ select: typeof summary }>) {
  return {
    id: row.id, status: row.status, createdAt: row.createdAt, username: row.user.username,
    kurum_adi: row.store.kurum_adi, yetkili_adi: row.store.yetkili_adi ?? '',
    yetkili_soyadi: row.store.yetkili_soyadi ?? '', telefon: row.store.telefon ?? ''
  }
}

function toDetail(row: Application) {
  const { store, user } = row
  const [address] = store.addresses
  const mask = (value: string | null) => value ? value.replace(/.(?=.{3})/g, '*') : ''
  return {
    ...toSummary(row), reviewedAt: row.reviewedAt, canSeePrice: user.canSeePrice,
    whatsappOptIn: row.whatsappOptIn && row.whatsappPhone === store.telefon &&
      user.phoneNumber === store.telefon && user.store_id === row.storeId &&
      (row.status !== 'APPROVED' || (user.isActive && store.is_active === true)),
    vergi_numarasi: mask(store.vergi_numarasi), tckn: mask(store.tckn),
    vergi_dairesi: store.vergi_dairesi, eposta: store.eposta, store_type: store.store_type,
    city: address?.city ?? '', district: address?.district ?? '', address: address?.address ?? ''
  }
}

export async function listApplications(status: DealerApplicationStatus, page: number) {
  const pageSize = 20
  const [items, total] = await prisma.$transaction([
    prisma.dealerApplication.findMany({
      where: { status }, select: summary, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: pageSize, skip: (page - 1) * pageSize
    }),
    prisma.dealerApplication.count({ where: { status } })
  ])
  return { items: items.map(toSummary), total, pageSize }
}

async function loadApplication(tx: Tx, id: string) {
  const row = await tx.dealerApplication.findUnique({ where: { id }, select: detail })
  if (!row) throw new ApplicationError(404, 'Başvuru bulunamadı.')
  return row
}

export async function getApplication(id: string) {
  return toDetail(await loadApplication(prisma, id))
}

async function activate(tx: Tx, row: Application, terms: Terms, now: Date) {
  const { user, store, storeId, userId } = row
  const [address] = store.addresses
  if (user.isActive || user.store_id !== storeId || user.userType.name !== 'viewer' ||
      store.is_active !== false || !store.tckn || !store.vergi_numarasi || store.eposta !== user.email ||
      !address?.address || !address.city || !address.district ||
      await tx.user.count({ where: { store_id: storeId } }) !== 1) {
    throw new ApplicationError(409, 'Mağaza, kullanıcı veya adres bilgileri değişti. Başvuruyu kontrol edin.')
  }
  const { canSeePrice, edits, ...storeTerms } = terms
  const amended = edits === undefined ? null : prepareDealerEdits(edits, {
    kurum_adi: store.kurum_adi, vergi_numarasi: store.vergi_numarasi, vergi_dairesi: store.vergi_dairesi ?? '',
    yetkili_adi: store.yetkili_adi ?? '', yetkili_soyadi: store.yetkili_soyadi ?? '',
    tckn: store.tckn, telefon: store.telefon ?? '', eposta: user.email, store_type: store.store_type ?? '',
    city: address.city, district: address.district, address: address.address, username: user.username
  })
  await assertNewCustomer(tx, amended?.store.vergi_numarasi ?? store.vergi_numarasi,
    amended?.store.tckn ?? store.tckn, amended?.store.eposta ?? user.email, amended?.username ?? user.username, row)
  if (await tx.storePriceList.count({ where: { store_id: storeId } })) {
    throw new ApplicationError(409, 'Mağazanın fiyat listesi ataması değişti. Başvuruyu kontrol edin.')
  }
  const priceList = await tx.priceList.findFirst({
    where: {
      is_default: true, is_active: true,
      AND: [
        { OR: [{ valid_from: null }, { valid_from: { lte: now } }] },
        { OR: [{ valid_to: null }, { valid_to: { gte: now } }] }
      ]
    },
    orderBy: { updated_at: 'desc' }, select: { price_list_id: true, currency: true }
  })
  if (!priceList) throw new ApplicationError(409, 'Onay için geçerli bir varsayılan fiyat listesi tanımlayın.')
  if (priceList.currency !== terms.currency) {
    throw new ApplicationError(409, `Varsayılan fiyat listesi ${priceList.currency} cinsinde. Mağazanın para birimiyle eşleşmelidir.`)
  }
  await tx.storePriceList.create({ data: { store_id: storeId, price_list_id: priceList.price_list_id } })
  if (amended) {
    await tx.storeAddress.update({ where: { id: address.id }, data: amended.address })
    // A correction cannot transfer the applicant's permission to a different number.
    if (amended.store.telefon !== store.telefon || amended.store.telefon !== user.phoneNumber) {
      await tx.dealerApplication.update({
        where: { id: row.id }, data: { whatsappOptIn: false, whatsappPhone: null }
      })
    }
  }
  await tx.store.update({ where: { store_id: storeId }, data: {
    ...(amended && { ...amended.store, adres: amended.address.address }),
    ...storeTerms, is_active: true, updated_at: now
  } })
  await tx.user.update({ where: { userId }, data: {
    ...(amended && {
      username: amended.username, name: amended.store.yetkili_adi, surname: amended.store.yetkili_soyadi,
      email: amended.store.eposta, phoneNumber: amended.store.telefon
    }),
    isActive: true, canSeePrice
  } })
}

export function reviewApplication(id: string, reviewedBy: string, terms: Terms | null) {
  return transaction(async tx => {
    const now = new Date()
    const decision = await tx.dealerApplication.updateMany({
      where: { id, status: 'PENDING' },
      data: { status: terms ? 'APPROVED' : 'REJECTED', reviewedAt: now, reviewedBy }
    })
    const row = await loadApplication(tx, id)
    if (!decision.count) throw new ApplicationError(409, 'Bu başvuru daha önce sonuçlandırılmış.')
    if (!terms) return toDetail(row)
    await activate(tx, row, terms, now)
    return toDetail(await loadApplication(tx, id))
  })
}
