// Business templates offered at onboarding. `type` becomes shops.business_type.
export const TEMPLATES = [
  { id: 'beauty', emoji: '💄', label: 'ความงาม & เครื่องสำอาง', type: 'retail', description: 'ร้านขายสกินแคร์, เครื่องสำอาง, เวชสำอาง' },
  { id: 'food', emoji: '🍜', label: 'อาหาร & เครื่องดื่ม', type: 'restaurant', description: 'ร้านอาหาร, ร้านเครื่องดื่ม, เดลิเวอรี่' },
  { id: 'fashion', emoji: '👕', label: 'เสื้อผ้า & แฟชั่น', type: 'retail', description: 'ร้านเสื้อผ้า, แบรนด์แฟชั่น, อุปกรณ์เสริม' },
  { id: 'it', emoji: '💻', label: 'ไอที & อิเล็กทรอนิกส์', type: 'retail', description: 'ร้านคอมพิวเตอร์, มือถือ, อุปกรณ์ IT' },
  { id: 'retail', emoji: '📦', label: 'ร้านค้าทั่วไป', type: 'retail', description: 'ร้านค้าออนไลน์, ขายสินค้าทั่วไป' },
]

export function businessTypeForTemplate(templateId: string | null | undefined): string {
  return TEMPLATES.find((t) => t.id === templateId)?.type || 'retail'
}
