import { platformSecret } from '@/lib/platformSecrets'

export interface VisionSlipData {
  isSlip: boolean
  amount?: number
  transRef?: string
  date?: string
  time?: string
  senderName?: string
  receiverName?: string
  receiverAccount?: string
  bankName?: string
  rawNotes?: string
}

/**
 * Parses payment slip details from an image using Gemini Vision (multimodal).
 * Used as a fallback when traditional QR-based slip verification fails (e.g. no QR, blurry QR, web banking slip).
 */
export async function parseSlipWithGeminiVision({
  imageBase64,
  mimeType = 'image/jpeg',
}: {
  imageBase64: string
  mimeType?: string
}): Promise<VisionSlipData | null> {
  try {
    const apiKey = await platformSecret('GEMINI_API_KEY')
    if (!apiKey) {
      console.warn('[parseSlipWithGeminiVision] Missing GEMINI_API_KEY')
      return null
    }

    const cleanBase64 = imageBase64.replace(/^data:[^;]+;base64,/, '')
    const prompt = `คุณคือผู้เชี่ยวชาญการตรวจสอบสลิปการโอนเงินธนาคารของไทย (Thai Bank Transfer Slip OCR)
วิเคราะห์ภาพที่แนบมานี้ว่าเป็นสลิปโอนเงินจริงหรือไม่ และดึงข้อมูลสำคัญออกมาอย่างแม่นยำ

ตอบกลับเป็น JSON Format เดียวเท่านั้น โดยไม่มี markdown codeblock หรือคำบรรยายอื่น:
{
  "is_slip": boolean, // เป็นสลิปโอนเงินธนาคารใช่หรือไม่
  "amount": number, // จำนวนเงินที่โอน เช่น 590 หรือ 1250.00 (ใส่เฉพาะตัวเลข float/int)
  "trans_ref": string, // รหัสอ้างอิงธุรกรรม / เลขที่รายการ เช่น 20261209xxxx
  "date": string, // วันที่โอนในสลิป เช่น 2026-12-09 หรือ 9 ธ.ค. 69
  "time": string, // เวลาที่โอน เช่น 14:35
  "sender_name": string, // ชื่อผู้โอน (ถ้ามี)
  "receiver_name": string, // ชื่อผู้รับเงิน เช่น นาย สมชาย หรือ บริษัท ก้าวหน้า
  "receiver_account": string, // เลขบัญชีหรือพร้อมเพย์ผู้รับ (อาจมี mask เช่น xxx-123456-x)
  "bank_name": string // ธนาคาร เช่น กสิกรไทย, ไทยพาณิชย์, กรุงไทย
}`

    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [
              { text: prompt },
              {
                inline_data: {
                  mime_type: mimeType,
                  data: cleanBase64,
                },
              },
            ],
          },
        ],
        generationConfig: {
          temperature: 0.1,
          response_mime_type: 'application/json',
        },
      }),
    })

    if (!res.ok) {
      const errText = await res.text()
      console.error(`[parseSlipWithGeminiVision] Gemini API error (${res.status}):`, errText.slice(0, 300))
      return null
    }

    const data = await res.json()
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text
    if (!text) return null

    const parsed = JSON.parse(text)
    if (!parsed || parsed.is_slip === false) {
      return { isSlip: false }
    }

    return {
      isSlip: true,
      amount: Number(parsed.amount) || 0,
      transRef: parsed.trans_ref ? String(parsed.trans_ref).trim() : undefined,
      date: parsed.date ? String(parsed.date).trim() : undefined,
      time: parsed.time ? String(parsed.time).trim() : undefined,
      senderName: parsed.sender_name ? String(parsed.sender_name).trim() : undefined,
      receiverName: parsed.receiver_name ? String(parsed.receiver_name).trim() : undefined,
      receiverAccount: parsed.receiver_account ? String(parsed.receiver_account).trim() : undefined,
      bankName: parsed.bank_name ? String(parsed.bank_name).trim() : undefined,
      rawNotes: text,
    }
  } catch (err: any) {
    console.error('[parseSlipWithGeminiVision] Exception:', err)
    return null
  }
}
