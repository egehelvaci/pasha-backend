export function passwordValidationError(newPassword: unknown, confirmPassword: unknown): string | null {
  if (typeof newPassword !== 'string' || typeof confirmPassword !== 'string' || !newPassword || !confirmPassword) {
    return 'Yeni şifre ve şifre onayı gereklidir.'
  }
  if (newPassword.length < 6 || !newPassword.trim()) {
    return 'Yeni şifre en az 6 karakter olmalı ve yalnızca boşluk içermemeli.'
  }
  if (Buffer.byteLength(newPassword, 'utf8') > 72) {
    return 'Yeni şifre 72 baytı aşamaz. Daha kısa bir şifre belirleyin.'
  }
  if (newPassword !== confirmPassword) return 'Yeni şifre ve onay şifresi eşleşmiyor.'
  return null
}
