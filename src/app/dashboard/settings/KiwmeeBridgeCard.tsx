'use client'

import { useState } from 'react'
import { CalendarCheck2, CheckCircle2, AlertCircle, RefreshCw, PlugZap, Save } from 'lucide-react'
import { testKiwmeeConnection, updateKiwmeeSettings } from './actions'

interface KiwmeeBridgeCardProps {
  initialEnabled?: boolean
  initialAiContextUrl?: string
  initialBrandName?: string
}

export default function KiwmeeBridgeCard({
  initialEnabled = false,
  initialAiContextUrl = '',
  initialBrandName = '',
}: KiwmeeBridgeCardProps) {
  const [enabled, setEnabled] = useState(initialEnabled)
  const [aiContextUrl, setAiContextUrl] = useState(initialAiContextUrl)
  const [brandName, setBrandName] = useState(initialBrandName)
  const [testing, setTesting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null)
  const [branchesPreview, setBranchesPreview] = useState<Array<{ slug: string; name: string; offeringsCount: number }>>([])

  async function handleTest() {
    setTesting(true)
    setFeedback(null)
    try {
      const res = await testKiwmeeConnection(aiContextUrl)
      if (res.error) {
        setFeedback({ type: 'error', text: res.error })
        setBranchesPreview([])
      } else {
        setFeedback({ type: 'success', text: res.success || 'เชื่อมต่อสำเร็จ' })
        if (res.brandName) setBrandName(res.brandName)
        setBranchesPreview(res.branches || [])
      }
    } catch {
      setFeedback({ type: 'error', text: 'เกิดข้อผิดพลาดระหว่างทดสอบการเชื่อมต่อ' })
    } finally {
      setTesting(false)
    }
  }

  async function handleSave() {
    setSaving(true)
    setFeedback(null)
    try {
      const res = await updateKiwmeeSettings({ enabled, aiContextUrl })
      if (res.error) {
        setFeedback({ type: 'error', text: res.error })
      } else {
        if (res.brandName) setBrandName(res.brandName)
        setFeedback({ type: 'success', text: res.success || 'บันทึกเรียบร้อยแล้ว' })
      }
    } catch {
      setFeedback({ type: 'error', text: 'บันทึกการตั้งค่าไม่สำเร็จ' })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="pt-3 border-t border-outline-variant/30 space-y-3">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div className="flex items-start gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-violet-500/10 text-violet-600 flex items-center justify-center shrink-0 mt-0.5">
            <CalendarCheck2 className="w-4 h-4" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-xs sm:text-sm font-bold text-on-surface">
                เชื่อมระบบจองคิว Kiwmee (AI แนะนำบริการ + เช็กคิวว่าง)
              </h3>
              {enabled && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/10 text-emerald-700">
                  เปิดใช้งานอยู่{brandName ? ` · ${brandName}` : ''}
                </span>
              )}
            </div>
            <p className="text-[11px] text-on-surface-variant leading-relaxed mt-0.5">
              ให้บอทพนักงานขายของ DealMee ดึงสาขา บริการ ราคา และเวลาว่างสดจาก Kiwmee มาแนะนำลูกค้า พร้อมส่งปุ่มเปิดหน้าจอง Kiwmee LIFF โดยไม่เก็บข้อมูลคิวปนใน DealMee
            </p>
          </div>
        </div>

        <label className="inline-flex items-center gap-2 cursor-pointer shrink-0 self-start sm:self-center">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
            className="w-4 h-4 rounded border-outline-variant accent-violet-600 cursor-pointer"
          />
          <span className="text-xs font-semibold text-on-surface">เปิดใช้งาน</span>
        </label>
      </div>

      <div className="space-y-2">
        <label className="block text-[11px] font-medium text-on-surface-variant">
          Kiwmee AI Context URL (คัดลอกได้จากหน้า Kiwmee → ตั้งค่าร้าน → LINE OA แบรนด์)
        </label>
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            type="url"
            value={aiContextUrl}
            onChange={(e) => setAiContextUrl(e.target.value)}
            placeholder="https://kiwmee.up.railway.app/api/b/brand/<brandId>/ai-context"
            className="flex-1 rounded-xl border border-outline-variant/60 bg-surface-container-lowest px-3 py-2 text-xs text-on-surface focus:outline-none focus:ring-2 focus:ring-violet-500/30"
          />
          <button
            type="button"
            onClick={handleTest}
            disabled={testing || !aiContextUrl.trim()}
            className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl border border-outline-variant/60 bg-surface-container-low hover:bg-surface-container text-xs font-semibold text-on-surface transition disabled:opacity-50 cursor-pointer shrink-0"
          >
            {testing ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <PlugZap className="w-3.5 h-3.5 text-violet-600" />}
            <span>{testing ? 'กำลังทดสอบ...' : 'ทดสอบการเชื่อมต่อ'}</span>
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-violet-600 hover:bg-violet-700 text-white text-xs font-semibold transition disabled:opacity-50 cursor-pointer shrink-0"
          >
            {saving ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
            <span>{saving ? 'กำลังบันทึก...' : 'บันทึก Kiwmee'}</span>
          </button>
        </div>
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

      {branchesPreview.length > 0 && (
        <div className="rounded-xl bg-surface-container-low/70 border border-outline-variant/40 px-3 py-2 text-[11px] text-on-surface-variant space-y-1">
          <div className="font-semibold text-on-surface">สาขาที่พบใน Kiwmee:</div>
          <ul className="list-disc list-inside space-y-0.5">
            {branchesPreview.map((b) => (
              <li key={b.slug}>
                <span className="font-medium text-on-surface">{b.name}</span> ({b.slug}) · {b.offeringsCount} บริการ
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
