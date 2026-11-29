import { Hono } from 'hono';
import { db } from '../lib/supabase.js';
import type { AppEnv } from '../middleware/auth.js';

export interface EscrowSyncEnv {
  MS4_INTERNAL_KEY?: string;
  MS6_URL?: string;
  PAYMENTS_INTERNAL_KEY?: string;
}

export async function runEscrowSync(env: EscrowSyncEnv) {
  if (!env.MS6_URL || !env.PAYMENTS_INTERNAL_KEY) {
    return { success: false, error: 'MS6 no configurado', claimed: 0, delivered: 0 };
  }

  const { data: slaResult, error: slaError } = await db.rpc('ms4_enforce_deadlines');
  if (slaError) {
    console.warn('[MS4 SLA Check] Error ejecutando ms4_enforce_deadlines:', slaError.message);
  }

  const { data: claimed, error } = await db.rpc('ms4_claim_escrow_events', { p_limit: 20 });
  if (error) {
    return { success: false, error: 'Error al reclamar eventos', claimed: 0, delivered: 0 };
  }

  const baseUrl = env.MS6_URL.replace(/\/+$/, '');
  let delivered = 0;

  for (const event of claimed ?? []) {
    const [{ data: delInfo }, { data: ordInfo }] = await Promise.all([
      db.from('deliveries').select('seller_user_id, store_id').eq('order_id', event.order_id).maybeSingle(),
      db.from('orders').select('store_id').eq('id', event.order_id).maybeSingle(),
    ]);

    const sellerUserId = delInfo?.seller_user_id ?? delInfo?.store_id ?? ordInfo?.store_id ?? null;

    let endpoint = 'dispute';
    let payload: Record<string, unknown>;

    if (event.event_type === 'REFUND') {
      endpoint = 'dispute';
      payload = {
        order_id: event.order_id,
        action: 'REFUND_TO_BUYER',
        reason: 'Reembolso automático 100%: incumplimiento de fecha límite de entrega',
      };
    } else if (event.event_type === 'DISPUTED') {
      endpoint = 'dispute';
      payload = {
        order_id: event.order_id,
        action: 'FREEZE',
        reason: 'Disputa reportada por el comprador',
      };
    } else if (event.event_type === 'CONFIRMED' || event.event_type === 'CONFIRMED_CUSTOMER') {
      endpoint = 'dispute';
      payload = {
        order_id: event.order_id,
        action: 'RELEASE_TO_SELLER',
        seller_user_id: sellerUserId,
        reason: 'Recepción confirmada por el comprador',
      };
    } else {
      endpoint = 'delivered';
      payload = {
        order_id: event.order_id,
        timer_minutes: 5,
      };
    }

    let ok = false;
    let message = '';
    try {
      const res = await fetch(`${baseUrl}/api/internal/escrow/${endpoint}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Key': env.PAYMENTS_INTERNAL_KEY,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8000),
      });
      ok = res.ok;
      if (!ok) message = `HTTP ${res.status}`;
    } catch (e) {
      message = e instanceof Error ? e.message : 'Error de red';
    }

    const { error: ackError } = await db.rpc('ms4_ack_escrow_event', {
      p_event_id: event.id,
      p_success: ok,
      p_error: message,
    });
    if (ackError) console.error('No se pudo confirmar estado outbox', event.id);
    if (ok) delivered++;
  }

  return {
    success: true,
    sla: slaResult ?? null,
    claimed: (claimed ?? []).length,
    delivered,
  };
}

const r = new Hono<AppEnv>();

r.post('/', async (c) => {
  const key = c.req.header('X-Internal-Key');
  if (!c.env.MS4_INTERNAL_KEY || key !== c.env.MS4_INTERNAL_KEY) {
    return c.json({ success: false, error: 'No autorizado' }, 401);
  }
  const result = await runEscrowSync(c.env);
  return c.json(result, result.success ? 200 : 503);
});

export default r;