'use client'

import { useState } from 'react'
import { Clock, CheckCircle2, AlertCircle, RefreshCw, PlugZap, Save } from 'lucide-react'
import { testHrBridgeConnection, updateHrBridgeSettings } from './actions'

interface HrBridgeCardProps {
  initialEnabled?: boolean
  initialBridgeUrl?: string
  initialApiKeyPrefix?: string
  initialCompanyName?: string
}

export default function HrBridgeCard({
  initialEnabled = false,
  initialBridgeUrl = '',
  initialApiKeyPrefix = '',
  initialCompanyName = '',
}: HrBridgeCardProps) {
  const [enabled, setEnabled] = useState(initialEnabled)
  const [bridgeUrl, setBridgeUrl] = useState(initialBridgeUrl)
  const [apiKey, setApiKey] = useState('')
  const [apiKeyPrefix, setApiKeyPrefix] = useState(initialApiKeyPrefix)
  const [companyName, setCompanyName] = useState(initialCompanyName)
  const [testing, setTesting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null)
  const [locationsPreview, setLocationsPreview] = useState<Array<{ id: string; name: string }>>([])

  async function handleTest() {
    setTesting(true)
    setFeedback(null)
    try {
      const res = await testHrBridgeConnection({ bridgeUrl, apiKey })
      if (res.error) {
        setFeedback({ type: 'error', text: res.error })
        setLocationsPreview([])
      } else {
        setFeedback({ type: 'success', text: res.success || 'เชื่อมต่อสำเร็จ' })
        if (res.companyName) setCompanyName(res.companyName)
        setLocationsPreview(res.locations || [])
      }
    } catch {
      setFeedback({ type: 'error', text: 'เกิดข้อผิดพลาดระหว่างทดสอบการเชื่อมต่อระบบลงเวลา' })
    } finally {
      setTesting(false)
    }
  }

  async function handleSave() {
    setSaving(true)
    setFeedback(null)
    try {
      const res = await updateHrBridgeSettings({ enabled, bridgeUrl, apiKey })
      if (res.error) {
        setFeedback({ type: 'error', text: res.error })
      } else {
        if (res.companyName) setCompanyName(res.companyName)
        if (res.apiKeyPrefix) setApiKeyPrefix(res.apiKeyPrefix)
        setApiKey('')
        setFeedback({ type: 'success', text: res.success || 'บันทึกเรียบร้อยแล้ว' })
      }
    } catch {
      setFeedback({ type: 'error', text: 'บันทึกการตั้งค่าระบบลงเวลาไม่สำเร็จ' })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="pt-3 border-t border-outline-variant/30 space-y-3">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div className="flex items-start gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-teal-500/10 text-teal-600 flex items-center justify-center shrink-0 mt-0.5">
            <Clock className="w-4 h-4" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-xs sm:text-sm font-bold text-on-surface">
                ระบบลงเวลาเข้างาน / HR ภายนอก (AI HR Bridge)
              </h3>
              {enabled ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/10 text-emerald-700">
                  เปิดใช้งานอยู่{companyName ? ` · ${companyName}` : ''}
                </span>
              ) : bridgeUrl.trim() ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-500/10 text-amber-700">
                  ยังไม่เปิดใช้งาน (ติ๊กเปิดใช้งานแล้วกดบันทึก)
                </span>
              ) : null}
            </div>
            <p className="text-[11px] text-on-surface-variant leading-relaxed mt-0.5">
              ให้บอท AI ดึงข้อมูลจุดลงเวลา กติกาวันลา และเช็กเวลาเข้างาน/วันลาคงเหลือรายบุคคลตาม LINE User ID แบบเรียลไทม์ โดยไม่เก็บข้อมูล HR ไว้ใน DealMee
            </p>
          </div>
        </div>

        <label className="inline-flex items-center gap-2 cursor-pointer shrink-0 self-start sm:self-center">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
            className="w-4 h-4 rounded border-outline-variant accent-teal-600 cursor-pointer"
          />
          <span className="text-xs font-semibold text-on-surface">เปิดใช้งาน</span>
        </label>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div className="space-y-1">
          <label className="block text-[11px] font-medium text-on-surface-variant">
            HR Bridge URL (คัดลอกได้จากหน้าตั้งค่า LINE ของระบบลงเวลา)
          </label>
          <input
            type="url"
            value={bridgeUrl}
            onChange={(e) => setBridgeUrl(e.target.value)}
            placeholder="https://xxxx.supabase.co/functions/v1/ai-bridge?company_id=..."
            className="w-full rounded-xl border border-outline-variant/60 bg-surface-container-lowest px-3 py-2 text-xs text-on-surface focus:outline-none focus:ring-2 focus:ring-teal-500/30"
          />
        </div>

        <div className="space-y-1">
          <label className="block text-[11px] font-medium text-on-surface-variant">
            HR Bridge API Key {apiKeyPrefix ? `(บันทึกแล้ว: ${apiKeyPrefix})` : ''}
          </label>
          <input
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={apiKeyPrefix ? 'เว้นว่างไว้เพื่อใช้ Key เดิม หรือวาง Key ใหม่' : 'cm_ai_...'}
            className="w-full rounded-xl border border-outline-variant/60 bg-surface-container-lowest px-3 py-2 text-xs text-on-surface focus:outline-none focus:ring-2 focus:ring-teal-500/30"
          />
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={handleTest}
          disabled={testing || !bridgeUrl.trim()}
          className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl border border-outline-variant/60 bg-surface-container-low hover:bg-surface-container text-xs font-semibold text-on-surface transition disabled:opacity-50 cursor-pointer"
        >
          {testing ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <PlugZap className="w-3.5 h-3.5 text-teal-600" />}
          <span>{testing ? 'กำลังทดสอบ...' : 'ทดสอบการเชื่อมต่อ'}</span>
        </button>
        <button
          type="button"
          onClick={handleSave}
          disabled={saving}
          className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-semibold transition disabled:opacity-50 cursor-pointer"
        >
          {saving ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
          <span>{saving ? 'กำลังบันทึก...' : 'บันทึกระบบลงเวลา'}</span>
        </button>
      </div>

      {feedback && (
        <div
          className={`flex items-start gap-2 rounded-xl px-3 py-2 text-xs ${
            feedback.type === 'success'
              ? 'bg-emerald-500/10 text-emerald-700 border border-emerald-500/20'
              : 'bg-red-500/10 text-red-600 border border-red-500/20'
          }`}
        >
          {feedback.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
          ) : (
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          )}
          <span>{feedback.text}</span>
        </div>
      )}

      {locationsPreview.length > 0 && (
        <div className="rounded-xl bg-surface-container-low/70 border border-outline-variant/40 px-3 py-2 text-[11px] text-on-surface-variant space-y-1">
          <div className="font-semibold text-on-surface">จุดลงเวลาที่พบ:</div>
          <ul className="list-disc list-inside space-y-0.5">
            {locationsPreview.map((l) => (
              <li key={l.id} className="text-on-surface">
                {l.name}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
