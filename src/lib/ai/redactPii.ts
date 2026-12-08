/**
 * Masks customer personal data before text is stored or sent to a model.
 * Shop catalog prices and short counts are left alone. This cannot reliably
 * detect a person's name in free text.
 */
export interface RedactOptions {
  /**
   * Keep order/booking/quotation numbers (ORD-2026-0412). They are the shop's own references,
   * not personal data, and a replay that hides them cannot look an order up: the model saw
   * "[เลขที่เอกสาร]-0412" and sometimes repeated it to the customer. Text that is stored or
   * learned from (skills, samples) still masks them.
   */
  keepDocumentNumbers?: boolean
}

export function redactPii(text: string, options: RedactOptions = {}): string {
  if (!text) return ''
  const masked = text
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '[อีเมล]')
    .replace(/\bU[0-9a-f]{32}\b/gi, '[LINE ID]')
    .replace(/\+66(?:[\s.-]?\d){8,9}\b/g, '[เบอร์โทร]')
    .replace(/\b0\d{1,2}[\s.-]\d{3}[\s.-]\d{4}\b/g, '[เบอร์โทร]')
    .replace(/\b0\d{8,9}\b/g, '[เบอร์โทร]')
    .replace(/\b\d-\d{4}-\d{5}-\d{2}-\d\b/g, '[เลขบัตรประชาชน]')
    .replace(/\b\d{13}\b/g, '[เลขบัตรประชาชน]')
    .replace(/\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g, '[เลขบัตร]')
    .replace(/\b\d{15,16}\b/g, '[รหัสผู้ใช้]')
    .replace(/\b\d{10,12}\b/g, '[เลขบัญชี]')
  return options.keepDocumentNumbers ? masked : masked.replace(DOCUMENT_NUMBER, '[เลขที่เอกสาร]')
}

// The whole reference, including later segments: ORD-2026-0412, not just ORD-2026.
const DOCUMENT_NUMBER = /\b(?:ORD|BK|QT|INV|SO)(?:-[A-Z0-9]+)+\b/gi
