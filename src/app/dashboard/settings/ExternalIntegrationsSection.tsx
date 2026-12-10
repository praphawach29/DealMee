'use client'

import { Blocks } from 'lucide-react'
import KiwmeeBridgeCard from './KiwmeeBridgeCard'
import HrBridgeCard from './HrBridgeCard'

interface ExternalIntegrationsSectionProps {
  features?: Record<string, any> | null
}

/**
 * Unified "เชื่อมต่อแอปภายนอก (Integrations)" hub in DealMee Settings.
 * Houses pre-built connectors (Kiwmee, CheckMee) and leaves room for custom external APIs.
 */
export default function ExternalIntegrationsSection({ features }: ExternalIntegrationsSectionProps) {
  const kiwmee = features?.kiwmee_integration || {}
  const hrBridge = features?.hr_bridge_integration || {}
  const activeCount = [Boolean(kiwmee.enabled), Boolean(hrBridge.enabled)].filter(Boolean).length

  return (
    <section className="bg-surface border border-outline-variant/40 rounded-xl sm:rounded-2xl p-3.5 sm:p-6 shadow-sm space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-outline-variant/30 pb-3 sm:pb-4">
        <div className="flex items-center gap-2.5 sm:gap-3">
          <div className="w-9 h-9 sm:w-11 sm:h-11 rounded-xl sm:rounded-2xl bg-indigo-500/10 flex items-center justify-center text-indigo-600 shrink-0">
            <Blocks className="w-5 h-5 sm:w-6 sm:h-6" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm sm:text-lg font-bold text-on-surface font-headline-sm">
                เชื่อมต่อแอปภายนอก (Integrations)
              </h2>
              {activeCount > 0 && (
                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/10 text-emerald-700">
                  เชื่อมต่ออยู่ {activeCount} ระบบ
                </span>
              )}
            </div>
            <p className="text-[11px] sm:text-xs text-on-surface-variant mt-0.5">
              เชื่อม DealMee เข้ากับระบบภายนอกเพื่อให้บอท AI ดึงข้อมูลจริงมาตอบลูกค้าและพนักงานได้ทุกช่องทางแชท
            </p>
          </div>
        </div>
      </div>

      <div className="space-y-4">
        <KiwmeeBridgeCard
          initialEnabled={Boolean(kiwmee.enabled)}
          initialAiContextUrl={kiwmee.aiContextUrl || ''}
          initialBrandName={kiwmee.brandName || ''}
        />

        <HrBridgeCard
          initialEnabled={Boolean(hrBridge.enabled)}
          initialBridgeUrl={hrBridge.bridgeUrl || ''}
          initialApiKeyPrefix={hrBridge.apiKeyPrefix || ''}
          initialCompanyName={hrBridge.companyName || ''}
        />

        <div className="pt-3 border-t border-outline-variant/30 flex flex-wrap items-center justify-between gap-2 text-[11px] text-on-surface-variant">
          <span>เชื่อมต่อ API / Webhook ภายนอกแบบกำหนดเอง (POS, CRM, เว็บไซต์ร้าน)</span>
          <span className="px-2 py-0.5 rounded-full bg-surface-container text-[10px] font-semibold">เร็ว ๆ นี้</span>
        </div>
      </div>
    </section>
  )
}
