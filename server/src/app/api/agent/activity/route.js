import { deviceFromRequest } from '@/lib/auth.js';
import { employeeDetail } from '@/lib/overview.js';
import { detailOptions } from '@/lib/client-features.js';
import { todayForDevice } from '@/lib/today.js';
export const dynamic = 'force-dynamic';
export async function GET(request) {
  const device = await deviceFromRequest(request);
  if (!device) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const query = new URL(request.url).searchParams;
  const headers = { 'cache-control': 'no-store' };
  if (query.get('scope') === 'today') {
    return Response.json(await todayForDevice(device), { headers });
  }
  const { options } = detailOptions(request);
  const detail = await employeeDetail(device.userId, options);
  return Response.json(detail, { status: detail.error === 'Choose a valid day' ? 400 : 200, headers });
}
