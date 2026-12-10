# 📞 AI Sales & Call Center Platform — Master Development Plan

> แผนพัฒนาแม่บท 3 เฟส สำหรับยกระดับ DealMee จาก "บอทขายของ" เป็น "ศูนย์รวมคอลเซ็นเตอร์ AI ครบวงจร"

---

## ✅ เฟสที่ 1: AI Support & Complaint Intelligence (ทักษะคอลเซ็นเตอร์ทางแชท)

> **สถานะ: ✅ สมบูรณ์และถูก merge เข้า main แล้ว** — commit `4281ef3` (10 Dec 2026)

### 1.1 Emotion & Frustration Detection — ✅ เสร็จ
- **ระบบตรวจจับอารมณ์ 3 ระดับ** (`src/lib/ai/callCenterSupport.ts`) — rule-based ไทย/อังกฤษ ไม่เรียก API เพิ่ม:
  - **Level 1 (หงุดหงิด/ถามซ้ำ):** ตอบกระชับตรงประเด็น ไม่เกิน 3 ประโยค ห้ามถามข้อมูลเดิมซ้ำ ห้ามขายของแทรก
  - **Level 2 (ตำหนิ/ตามของ/พัง):** ใช้หลัก **Empathy First** — ประโยคแรกต้องรับปัญหา+ขอโทษก่อนเสมอ ห้ามส่วนลดกลบปัญหา
  - **Level 3 (โกรธจัด):** ขอโทษสั้น → ขอเบอร์โทร → สรุปเคส → **ส่งต่อคนด่วนทันที** (บังคับในโค้ดผ่าน `applyGrounding` แม้ AI จะไม่เรียกเอง)
- ระดับอารมณ์บวมขึ้นตามประวัติแชท (โมโหต่อเนื่องหลายเทิร์น → ระดับสูงขึ้น)
- ทำงานคู่กับ `upsetSignal.ts` (เช็ค TypeSafe แบบเสียเงินสำหรับ alerting/เลือกโมเดล) โดยไม่ทับกัน

### 1.2 Multi-Turn Troubleshooting — ✅ เสร็จ
- เทิร์นที่เป็นปัญหา support/ออเดอร์/เทคนิค จะได้กติกา **"ถามเจาะจงทีละ 1 คำถาม"** จากสิ่งสำคัญที่สุดก่อน (เลขออเดอร์, error, ขั้นตอนที่ค้าง)
- ห้ามโยนคู่มือยาว/หลายคำถามในข้อความเดียว — จำกัดการวินิจฉัย 2–3 รอบ แล้วส่งต่อคน
- Level 3 ห้ามวินิจฉัยต่อ ส่งต่อทันที

### 1.3 Smart Handover Summary — ✅ เสร็จ
- **สรุปเคส 4 บรรทัด** ส่งให้แอดมินผ่าน `request_human_agent` (พารามิเตอร์ใหม่ `case_summary`): ปัญหา / เกิดอะไรขึ้นก่อนหน้า / อารมณ์ลูกค้า / ช่องทางติดต่อ
- แจ้งเตือนแอดมิน LINE: เคสด่วนขึ้นหัว **"🚨 ลูกค้าโกรธจัด ต้องการแอดมินด่วน"** พร้อม 📋 สรุปเคส อ่านจบรู้เรื่องไม่ต้องไล่อ่านทั้งแชท

**การตรวจสอบ:** เทส 10 เคสใหม่ใน `tests/callCenterSupport.test.ts` — ชุดทดสอบทั้งโปรเจค 438/438 pass, `tsc --noEmit` ผ่าน

---

## ✅ เฟสที่ 2: Helpdesk & Ticket Management System (ระบบจัดการหลังบ้านทีมคอลเซ็นเตอร์)

> **สถานะ: ✅ สมบูรณ์และถูก merge เข้า main แล้ว** (10 Dec 2026 — เปิดใช้งานต่อร้านผ่านสวิตช์ `features.helpdesk_tickets` ในหน้า Modules หลังรัน migration)

### 2.1 Ticket Lifecycle & Auto-tagging — ✅ เสร็จ
- **ฐานข้อมูล & RLS** (`supabase/migrations/20261210000000_helpdesk_tickets.sql`): ตาราง `helpdesk_tickets` จำกัด 1 เคสที่ยังไม่ปิดต่อ 1 ห้องแชท (unique partial index), composite FK ป้องกันข้ามร้าน, RLS ให้แต่ละร้านอ่านได้เฉพาะเคสของตัวเอง
- **Auto-tagging & Atomic Open** (`src/lib/inbox/helpdeskHandoff.ts`, RPC `helpdesk_open`): แปลงการส่งต่อจาก `request_human_agent` และคำสั่ง `/admin` (LINE + Messenger) เป็น Ticket พร้อมแท็กอัตโนมัติ `#ตามพัสดุ`, `#สินค้ามีปัญหา`, `#ขอคืนเงิน`, สรุปเคส 4 บรรทัด, ระดับความด่วน (`urgent`/`normal`) และหยุดบอทแบบ atomic ก่อนส่งแจ้งเตือน

### 2.2 Admin Takeover & Auto-Resume — ✅ เสร็จ
- **Inbox UI & Actions** (`src/app/dashboard/inbox/InboxView.tsx`, `actions.ts`, `page.tsx`, RPC `helpdesk_action`): กรองเคสตามสถานะ (`รอรับเรื่อง`, `กำลังดูแล`, `ปิดแล้ว`), นับเปิดอ่าน (`read`) เมื่อคลิกเปิดแชทจริงเท่านั้น (ไม่นับตอนโหลดลิสต์), แอดมินพิมพ์ตอบ = รับเรื่อง (`claim`) อัตโนมัติ, ปุ่ม **รับเรื่อง** และ **ปิดเคสและคืนให้ AI**
- **DB Trigger Guard** (`helpdesk_guard_pause`) + `adminPause.ts` + Webhooks: ระหว่างที่มีเคสเปิดอยู่ บอทจะไม่หลุดมาตอบแทรกแม้ครบ 1 ชั่วโมงหรือลูกค้าพิมพ์ `/ai` จนกว่าแอดมินจะกดปิดเคส ซึ่งจะคืนงานให้บอทอัตโนมัติใน transaction เดียวกัน

### 2.3 SLA & Escalation Alert — ✅ เสร็จ
- **SLA Cron & Lease Worker** (`src/app/api/cron/helpdesk-sla/route.ts`, `src/lib/helpdesk/slaWorker.ts`, RPC `helpdesk_claim_sla`, migration `20261210001000_helpdesk_sla_scheduler.sql`): รันทุก 2 นาทีผ่าน `pg_cron`/`pg_net` จับเคสด่วนที่ยังไม่มีคนเปิดอ่านครบ 15 นาทีพร้อม lease 5 นาทีกันส่งซ้ำ ตรวจซ้ำก่อนยิงแจ้งเตือนผ่าน LINE แอดมินของร้าน และบันทึก `sla_alerted_at` เมื่อส่งสำเร็จเท่านั้น *(Telegram ยังไม่ได้เพิ่ม — รองรับ LINE ของร้านก่อน)*

**การตรวจสอบ:** เทสใหม่ 12 unit tests (`helpdeskHandoff.test.ts`, `helpdeskSlaCron.test.ts`, `inboxTakeover.test.ts`) + 7 PostgreSQL integration tests จริงบน PGlite (`tests/sql/helpdesk.mjs`) — ชุดทดสอบทั้งโปรเจค 450/450 pass, `tsc --noEmit` ผ่าน, `next build` compile + TypeScript ผ่าน

---

## ⏳ เฟสที่ 3: Gemini Live Audio Integration (ระบบเสียง Voice Call Center)

> **สถานะ: ⏳ ยังไม่เริ่ม**

- **Gemini Live API (Bidirectional WebSocket):** คุยเสียง real-time ความหน่วง < 1 วินาที
- **Native Barge-in:** ลูกค้าพูดแทรกได้ทันที AI หยุดฟังเหมือนคนจริง
- **Live Function Calling & Call Transfer:** เรียกดูออเดอร์ระหว่างคุยสาย หรือโอนสายไปเบอร์จริง

---

## สถานะโดยรวม

| เฟส | ชื่อ | สถานะ | Commit |
|---|---|---|---|
| 1 | AI Support & Complaint Intelligence | ✅ เสร็จ | `4281ef3` |
| 2 | Helpdesk & Ticket Management | ✅ เสร็จ | `feat/helpdesk-phase-2` → `main` |
| 3 | Gemini Live Audio | ⏳ ยังไม่เริ่ม | — |
