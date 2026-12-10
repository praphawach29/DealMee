'use client'

import { useState } from 'react'
import { Bot, Share2, Store, CreditCard } from 'lucide-react'
import SettingsForm from './SettingsForm'
import ChannelsSettingsForm from './ChannelsSettingsForm'
import CompanySettingsForm from './CompanySettingsForm'
import PaymentShippingForm from './PaymentShippingForm'

type SettingsTab = 'bot' | 'channels' | 'company' | 'payment'
const TABS: SettingsTab[] = ['bot', 'channels', 'company', 'payment']

export default function SettingsTabs({ shop, initialTab }: { shop: any; initialTab?: string }) {
  const [activeTab, setActiveTab] = useState<SettingsTab>(
    TABS.includes(initialTab as SettingsTab) ? (initialTab as SettingsTab) : 'bot'
  )

  /**
   * Switching tabs swaps the panel inside the same page, so the browser keeps the old
   * scroll offset and the new tab opens mid-page (reported 11 Dec 2026). Jump back to the
   * top of the page on every switch, including the "ไปที่หน้าเชื่อมต่อช่องทางแชท" button.
   * `auto` (instant) rather than `smooth`: the panel is replaced in the same tick, so a
   * smooth scroll would animate over content that no longer exists.
   */
  function selectTab(tab: SettingsTab) {
    setActiveTab(tab)
    if (typeof window !== 'undefined') window.scrollTo({ top: 0 })
  }

  return (
    <div className="space-y-5 sm:space-y-6">
      {/* Navigation Tabs Header */}
      <div className="flex border-b border-outline-variant/40 gap-1.5 sm:gap-3 overflow-x-auto no-scrollbar -mx-4 px-4 sm:mx-0 sm:px-0">
        <button
          type="button"
          onClick={() => selectTab('bot')}
          className={`flex items-center gap-1.5 sm:gap-2 px-3 py-2.5 sm:px-4 sm:py-3 font-label-md text-xs sm:text-sm font-semibold border-b-2 transition-all whitespace-nowrap cursor-pointer shrink-0 ${
            activeTab === 'bot'
              ? 'border-electric-blue text-electric-blue bg-electric-blue/5 rounded-t-xl'
              : 'border-transparent text-on-surface-variant hover:text-on-surface hover:bg-surface-container-low rounded-t-xl'
          }`}
        >
          <Bot className="w-4 h-4 sm:w-5 sm:h-5 shrink-0" />
          <span className="sm:hidden">บอท AI</span>
          <span className="hidden sm:inline">บอท AI & บุคลิกภาพ</span>
        </button>

        <button
          type="button"
          onClick={() => selectTab('channels')}
          className={`flex items-center gap-1.5 sm:gap-2 px-3 py-2.5 sm:px-4 sm:py-3 font-label-md text-xs sm:text-sm font-semibold border-b-2 transition-all whitespace-nowrap cursor-pointer shrink-0 ${
            activeTab === 'channels'
              ? 'border-electric-blue text-electric-blue bg-electric-blue/5 rounded-t-xl'
              : 'border-transparent text-on-surface-variant hover:text-on-surface hover:bg-surface-container-low rounded-t-xl'
          }`}
        >
          <Share2 className="w-4 h-4 sm:w-5 sm:h-5 shrink-0" />
          <span className="sm:hidden">ช่องทางแชท</span>
          <span className="hidden sm:inline">เชื่อมต่อช่องทางแชท</span>
        </button>

        <button
          type="button"
          onClick={() => selectTab('company')}
          className={`flex items-center gap-1.5 sm:gap-2 px-3 py-2.5 sm:px-4 sm:py-3 font-label-md text-xs sm:text-sm font-semibold border-b-2 transition-all whitespace-nowrap cursor-pointer shrink-0 ${
            activeTab === 'company'
              ? 'border-electric-blue text-electric-blue bg-electric-blue/5 rounded-t-xl'
              : 'border-transparent text-on-surface-variant hover:text-on-surface hover:bg-surface-container-low rounded-t-xl'
          }`}
        >
          <Store className="w-4 h-4 sm:w-5 sm:h-5 shrink-0" />
          <span className="sm:hidden">ข้อมูลร้านค้า</span>
          <span className="hidden sm:inline">ข้อมูลร้านค้า & เอกสาร</span>
        </button>

        <button
          type="button"
          onClick={() => selectTab('payment')}
          className={`flex items-center gap-1.5 sm:gap-2 px-3 py-2.5 sm:px-4 sm:py-3 font-label-md text-xs sm:text-sm font-semibold border-b-2 transition-all whitespace-nowrap cursor-pointer shrink-0 ${
            activeTab === 'payment'
              ? 'border-electric-blue text-electric-blue bg-electric-blue/5 rounded-t-xl'
              : 'border-transparent text-on-surface-variant hover:text-on-surface hover:bg-surface-container-low rounded-t-xl'
          }`}
        >
          <CreditCard className="w-4 h-4 sm:w-5 sm:h-5 shrink-0" />
          <span className="sm:hidden">ชำระเงิน & จัดส่ง</span>
          <span className="hidden sm:inline">การชำระเงิน & จัดส่ง</span>
        </button>
      </div>

      {/* Tab Content */}
      {activeTab === 'bot' && <SettingsForm shop={shop} onNavigateToChannels={() => selectTab('channels')} />}
      {activeTab === 'channels' && <ChannelsSettingsForm shop={shop} />}
      {activeTab === 'company' && <CompanySettingsForm shop={shop} />}
      {activeTab === 'payment' && <PaymentShippingForm shop={shop} />}
    </div>
  )
}
