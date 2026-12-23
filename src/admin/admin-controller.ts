import { Request, Response } from 'express'
import { Prisma } from '../../generated/prisma'
import { EmployeeAssignmentService } from '../services/employee-assignment-service'
import { userService } from '../user-service'
import { passwordValidationError } from '../utils/password-validation'
import prisma from '../utils/prisma'

const employeeAssignmentService = new EmployeeAssignmentService()

async function activeAdmin(req: Request) {
  if (!req.user?.userId || req.user.userType !== 'admin') return false
  return !!await prisma.user.findFirst({
    where: { userId: req.user.userId, isActive: true, userType: { name: 'admin' } },
    select: { userId: true }
  })
}

export class AdminController {
  constructor() {
    this.getAllUsers = this.getAllUsers.bind(this)
    this.createUser = this.createUser.bind(this)
    this.updateUser = this.updateUser.bind(this)
    this.setUserPassword = this.setUserPassword.bind(this)
    this.deleteUser = this.deleteUser.bind(this)
    this.getUserById = this.getUserById.bind(this)
    this.assignUserToStore = this.assignUserToStore.bind(this)
    this.removeUserFromStore = this.removeUserFromStore.bind(this)
    this.getAllEmployees = this.getAllEmployees.bind(this)
    this.assignEmployeeToOrder = this.assignEmployeeToOrder.bind(this)
    this.getEmployeeStats = this.getEmployeeStats.bind(this)
    this.getAssignedEmployeeForOrder = this.getAssignedEmployeeForOrder.bind(this)
  }

  /**
   * Tüm kullanıcıları listele
   */
  async getAllUsers(req: Request, res: Response) {
    try {
      const users = await userService.getAllUsers()
      
      return res.status(200).json({
        success: true,
        data: users
      })
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || 'Kullanıcılar getirilemedi'
      })
    }
  }

  /**
   * Belirli bir kullanıcının bilgilerini getir
   */
  async getUserById(req: Request, res: Response) {
    try {
      const { userId } = req.params
      
      const user = await prisma.user.findUnique({
        omit: { password: true },
        where: { userId },
        include: { 
          userType: true,
          Store: true
        }
      })
      
      if (!user) {
        return res.status(404).json({
          success: false,
          message: 'Kullanıcı bulunamadı'
        })
      }
      
      return res.status(200).json({
        success: true,
        data: user
      })
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Kullanıcı bilgileri alınırken bir hata oluştu'
      
      return res.status(500).json({
        success: false,
        message: errorMessage
      })
    }
  }

  /**
   * Yeni kullanıcı oluştur
   */
  async createUser(req: Request, res: Response) {
    try {
      const { 
        username, 
        email, 
        password, 
        name, 
        surname, 
        phoneNumber, 
        userTypeId, 
        userTypeName, 
        storeId, 
        store_id,
        adres,
        canSeePrice
      } = req.body
      
      // Zorunlu alanları kontrol et
      if (!username || !email || !password || !name || !surname) {
        return res.status(400).json({
          success: false,
          message: 'Username, email, password, name ve surname zorunlu alanlarıdır'
        })
      }

      // UserType ID'sini belirle (userTypeName varsa name'e göre ID bul)
      let finalUserTypeId = userTypeId;
      if (userTypeName && !userTypeId) {
        const userType = await prisma.userType.findFirst({
          where: { name: userTypeName }
        });
        
        if (!userType) {
          return res.status(400).json({
            success: false,
            message: `Geçersiz kullanıcı tipi: ${userTypeName}`
          });
        }
        
        finalUserTypeId = userType.id;
      }

      if (!finalUserTypeId) {
        return res.status(400).json({
          success: false,
          message: 'userTypeId veya userTypeName belirtilmelidir'
        });
      }

      const role = await prisma.userType.findUnique({
        where: { id: parseInt(finalUserTypeId) }, select: { name: true }
      })
      if (role?.name === 'admin' && !await activeAdmin(req)) {
        return res.status(403).json({ success: false, message: 'Yalnızca yöneticiler yönetici hesabı oluşturabilir.' })
      }
      
      // Bekleyen ve reddedilen başvurular da kullanıcı adı ve e-posta ayırır.
      const existingUser = await prisma.user.findFirst({
        where: {
          OR: [{ username }, { email }]
        },
        select: { userId: true }
      })
      
      if (existingUser) {
        return res.status(400).json({
          success: false,
          message: 'Bu kullanıcı adı veya email zaten kullanılıyor'
        })
      }
      
      // Şifreyi hashle
      const hashedPassword = await userService.hashPassword(password)
      
      // Store ID'sini belirle (hem storeId hem store_id desteği)
      const finalStoreId = storeId || store_id || null;
      
      // Yeni kullanıcı oluştur
      const newUser = await prisma.user.create({
        omit: { password: true },
        data: {
          username,
          email,
          password: hashedPassword,
          name,
          surname,
          phoneNumber: phoneNumber || null,
          userTypeId: parseInt(finalUserTypeId),
          store_id: finalStoreId,
          canSeePrice: canSeePrice !== undefined ? canSeePrice : true
        },
        include: {
          userType: true,
          Store: true
        }
      })
      
      return res.status(201).json({
        success: true,
        data: newUser
      })
    } catch (error: any) {
      console.error('Kullanıcı oluşturma hatası:', error);
      return res.status(500).json({
        success: false,
        message: error.message || 'Kullanıcı oluşturulamadı'
      })
    }
  }
  
  /**
   * Kullanıcı bilgilerini güncelle
   */
  async updateUser(req: Request, res: Response) {
    try {
      const { userId } = req.params
      if (['password', 'currentPassword', 'newPassword', 'confirmPassword'].some(key => key in (req.body ?? {}))) {
        return res.status(400).json({ success: false, message: 'Şifreyi değiştirmek için ayrı şifre işlemini kullanın.' })
      }
      const { 
        username, 
        email, 
        name, 
        surname, 
        phoneNumber, 
        userTypeId, 
        userTypeName,
        store_id, 
        storeId,
        canSeePrice
      } = req.body
      
      // Username ve email benzersizlik kontrolü (kendisi hariç)
      if (username || email) {
        const conflictingUser = await prisma.user.findFirst({
          where: {
            AND: [
              {
                OR: [
                  ...(username ? [{ username }] : []),
                  ...(email ? [{ email }] : [])
                ]
              },
              { userId: { not: userId } }
            ]
          }
        })
        
        if (conflictingUser) {
          return res.status(400).json({
            success: false,
            message: 'Bu kullanıcı adı veya email başka bir kullanıcı tarafından kullanılıyor'
          })
        }
      }
      
      // Güncellenecek verileri hazırla
      const updateData: any = {}
      if (username !== undefined) updateData.username = username
      if (email !== undefined) updateData.email = email
      if (name !== undefined) updateData.name = name
      if (surname !== undefined) updateData.surname = surname
      if (phoneNumber !== undefined) updateData.phoneNumber = phoneNumber
      if (userTypeId !== undefined) updateData.userTypeId = parseInt(userTypeId)
      if (store_id !== undefined) updateData.store_id = store_id
      if (storeId !== undefined) updateData.store_id = storeId
      if (canSeePrice !== undefined) updateData.canSeePrice = canSeePrice
      
      // UserType name'e göre ID bul
      if (userTypeName && !userTypeId) {
        const userType = await prisma.userType.findFirst({
          where: { name: userTypeName }
        });
        
        if (userType) {
          updateData.userTypeId = userType.id;
        }
      }
      
      if (updateData.userTypeId !== undefined) {
        const adminRole = await prisma.userType.findUnique({ where: { name: 'admin' }, select: { id: true } })
        const target = await prisma.user.findUnique({ where: { userId }, select: { userTypeId: true } })
        if (target && target.userTypeId !== updateData.userTypeId &&
            (adminRole?.id === target.userTypeId || adminRole?.id === updateData.userTypeId) && !await activeAdmin(req)) {
          return res.status(403).json({ success: false, message: 'Yönetici yetkisini yalnızca bir yönetici değiştirebilir.' })
        }
      }
      
      const updatedUser = await prisma.user.update({
        omit: { password: true },
        where: { userId },
        data: updateData,
        include: {
          userType: true,
          Store: true
        }
      })
      
      return res.status(200).json({
        success: true,
        data: updatedUser
      })
    } catch (error: any) {
      console.error('Kullanıcı güncelleme hatası:', error)
      return res.status(500).json({
        success: false,
        message: error.message || 'Kullanıcı güncellenemedi'
      })
    }
  }
  
  async setUserPassword(req: Request, res: Response) {
    try {
      const { userId } = req.params
      if (userId === req.user?.userId || !await activeAdmin(req)) {
        return res.status(403).json({ success: false, message: 'Bu hesabın şifresini buradan değiştiremezsiniz.' })
      }
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) ||
          Object.keys(req.body).some(key => key !== 'newPassword' && key !== 'confirmPassword')) {
        return res.status(400).json({ success: false, message: 'Geçersiz şifre alanları.' })
      }
      const { newPassword, confirmPassword } = req.body
      const error = passwordValidationError(newPassword, confirmPassword)
      if (error) return res.status(400).json({ success: false, message: error })

      const target = await prisma.user.findUnique({
        where: { userId },
        select: { isActive: true, userTypeId: true, userType: { select: { name: true } } }
      })
      if (!target) return res.status(404).json({ success: false, message: 'Kullanıcı bulunamadı.' })
      if (target.userType.name === 'admin') {
        return res.status(403).json({ success: false, message: 'Yönetici hesaplarının şifresi buradan değiştirilemez.' })
      }
      if (!target.isActive) {
        return res.status(409).json({ success: false, message: 'Etkin olmayan hesabın şifresi değiştirilemez.' })
      }

      // Hashing takes time. Only write if the account is still active and has the same role.
      const password = await userService.hashPassword(newPassword)
      await prisma.user.update({
        where: { userId, isActive: true, userTypeId: target.userTypeId },
        data: {
          password,
          passwordResetTokens: { updateMany: { where: { isUsed: false }, data: { isUsed: true } } }
        },
        select: { userId: true }
      })
      return res.status(200).json({ success: true, message: 'Kullanıcının şifresi değiştirildi.' })
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        return res.status(409).json({ success: false, message: 'Kullanıcı bilgileri değişti. Sayfayı yenileyin.' })
      }
      return res.status(500).json({ success: false, message: 'Kullanıcının şifresi değiştirilemedi.' })
    }
  }

  /**
   * Kullanıcıyı kalıcı olarak sil
   */
  async deleteUser(req: Request, res: Response) {
    try {
      const { userId } = req.params
      
      // Önce kullanıcının mevcut bilgilerini al
      const existingUser = await prisma.user.findUnique({
        where: { userId }
      })
      
      if (!existingUser) {
        return res.status(404).json({
          success: false,
          message: 'Kullanıcı bulunamadı'
        })
      }
      
      // Username ve email'i değiştir (gelecekte aynı bilgilerle yeni kullanıcı oluşturulabilsin)
      const timestamp = Date.now()
      await prisma.user.update({
        where: { userId },
        data: {
          username: `${existingUser.username}_deleted_${timestamp}`,
          email: `${existingUser.email}_deleted_${timestamp}`,
          isActive: false
        }
      })
      
      // Kullanıcıyı kalıcı olarak sil
      await prisma.user.delete({
        where: { userId }
      })
      
      return res.status(200).json({
        success: true,
        message: 'Kullanıcı kalıcı olarak silindi'
      })
    } catch (error: any) {
      console.error('Kullanıcı silme hatası:', error)
      return res.status(500).json({
        success: false,
        message: error.message || 'Kullanıcı silinemedi'
      })
    }
  }

  /**
   * Kullanıcıyı mağazaya ata
   */
  async assignUserToStore(req: Request, res: Response) {
    try {
      const { userId } = req.params
      const { storeId } = req.body
      
      if (!storeId) {
        return res.status(400).json({
          success: false,
          message: 'Mağaza ID gereklidir'
        })
      }
      
      // Kullanıcıyı mağazaya ata
      const updatedUser = await userService.assignUserToStore(userId, storeId)
      
      return res.status(200).json({
        success: true,
        data: updatedUser
      })
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || 'Kullanıcı mağazaya atanamadı'
      })
    }
  }
  
  /**
   * Kullanıcıyı mağazadan kaldır
   */
  async removeUserFromStore(req: Request, res: Response) {
    try {
      const { userId } = req.params
      
      // Kullanıcıyı mağazadan kaldır
      const updatedUser = await userService.removeUserFromStore(userId)
      
      return res.status(200).json({
        success: true,
        data: updatedUser
      })
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        message: error.message || 'Kullanıcı mağazadan kaldırılamadı'
      })
    }
  }

  /**
   * Tüm employee'leri getir
   */
  async getAllEmployees(req: Request, res: Response) {
    try {
      const result = await employeeAssignmentService.getAllEmployees()
      
      return res.status(200).json({
        success: true,
        data: result.employees
      })
    } catch (error: any) {
      return res.status(400).json({
        success: false,
        message: error.message
      })
    }
  }

  /**
   * Sipariş için employee ata
   */
  async assignEmployeeToOrder(req: Request, res: Response) {
    try {
      const { orderId, employeeId } = req.body

      if (!orderId || !employeeId) {
        return res.status(400).json({
          success: false,
          message: 'orderId ve employeeId gerekli'
        })
      }

      const result = await employeeAssignmentService.assignEmployeeToOrder(orderId, employeeId)
      
      return res.status(200).json({
        success: true,
        message: result.message,
        data: result.assignment
      })
    } catch (error: any) {
      return res.status(400).json({
        success: false,
        message: error.message
      })
    }
  }

  /**
   * Employee istatistiklerini getir
   */
  async getEmployeeStats(req: Request, res: Response) {
    try {
      const { employeeId } = req.params

      const result = await employeeAssignmentService.getEmployeeStats(employeeId || undefined)
      
      return res.status(200).json({
        success: true,
        data: {
          stats: result.stats,
          totalStats: result.totalStats
        }
      })
    } catch (error: any) {
      return res.status(400).json({
        success: false,
        message: error.message
      })
    }
  }

  /**
   * Sipariş için atanmış employee'yi getir
   */
  async getAssignedEmployeeForOrder(req: Request, res: Response) {
    try {
      const { orderId } = req.params

      if (!orderId) {
        return res.status(400).json({
          success: false,
          message: 'orderId gerekli'
        })
      }

      const result = await employeeAssignmentService.getAssignedEmployeeForOrder(orderId)
      
      return res.status(200).json({
        success: true,
        data: result.assignment
      })
    } catch (error: any) {
      return res.status(400).json({
        success: false,
        message: error.message
      })
    }
  }
}
