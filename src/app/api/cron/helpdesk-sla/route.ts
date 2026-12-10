import { runHelpdeskSla } from '@/lib/helpdesk/slaWorker'

export const maxDuration = 60

export async function POST(request: Request) {
  const secret = process.env.CRON_SECRET?.trim()
  if (!secret) return Response.json({ error: 'CRON_SECRET is not configured' }, { status: 503 })
  if (request.headers.get('authorization') !== `Bearer ${secret}`) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }
  try {
    const result = await runHelpdeskSla()
    return Response.json(result, { status: result.failed || result.unconfirmed ? 502 : 200 })
  } catch {
    return Response.json({ error: 'Unable to claim SLA tickets' }, { status: 503 })
  }
}
