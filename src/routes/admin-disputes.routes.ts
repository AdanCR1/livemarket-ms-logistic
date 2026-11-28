import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
import { auth, type AppEnv } from '../middleware/auth.js';
import { db } from '../lib/supabase.js';
import { ApiError } from '../lib/errors.js';
import { runEscrowSync } from './escrow-sync.routes.js';

const r = new Hono<AppEnv>();
r.use('*', auth);

r.use('*', async (c, next) => {
  const actor = c.get('actor');
  if (!actor || actor.role !== 'ADMIN') {
    throw new ApiError(404, 'NOT_FOUND', 'Ruta no encontrada');
  }
  await next();
});

r.get('/', async (c) => {
  const { data: disputes, error } = await db
    .from('delivery_disputes')
    .select(`
      id,
      delivery_id,
      customer_id,
      reason,
      status,
      resolution_notes,
      created_at,
      resolved_at,
      deliveries (
        id,
        order_id,
        store_id,
        customer_id,
        seller_user_id,
        driver_id,
        driver_name,
        status,
        last_latitude,
        last_longitude,
        dropoff_lat,
        dropoff_lng,
        route_geojson,
        started_at,
        delivered_at,
        orders (
          id,
          total,
          currency,
          status,
          payment_status,
          address_snapshot,
          notes,
          created_at,
          order_items (
            name_snapshot,
            quantity,
            unit_price,
            subtotal
          )
        )
      )
    `)
    .order('created_at', { ascending: false })
    .limit(50);

  if (error) {
    throw new ApiError(500, 'DB_ERROR', 'No se pudieron consultar las disputas');
  }

  return c.json({ success: true, data: disputes ?? [] });
});

const resolveSchema = z.object({
  decision: z.enum(['REFUND_TO_BUYER', 'RELEASE_TO_SELLER']),
  notes: z.string().min(5).max(1000),
});

r.post('/:disputeId/resolve', zValidator('json', resolveSchema), async (c) => {
  const disputeId = c.req.param('disputeId');
  if (!z.string().uuid().safeParse(disputeId).success) {
    throw new ApiError(400, 'INVALID_ID', 'ID de disputa inválido');
  }

  const actor = c.get('actor');
  const { decision, notes } = c.req.valid('json');

  const { data: dispute, error: findErr } = await db
    .from('delivery_disputes')
    .select('id, status, delivery_id, deliveries(id, order_id, seller_user_id)')
    .eq('id', disputeId)
    .maybeSingle();

  if (findErr || !dispute) {
    throw new ApiError(404, 'NOT_FOUND', 'Disputa no encontrada');
  }
  if (dispute.status !== 'OPEN') {
    throw new ApiError(409, 'ALREADY_RESOLVED', 'Esta disputa ya fue resuelta');
  }

  const deliv = Array.isArray(dispute.deliveries) ? dispute.deliveries[0] : dispute.deliveries;
  if (!deliv?.order_id) {
    throw new ApiError(409, 'INVALID_DELIVERY', 'Pedido asociado no encontrado');
  }

  if (!c.env.MS6_URL || !c.env.PAYMENTS_INTERNAL_KEY) {
    throw new ApiError(503, 'MS6_UNAVAILABLE', 'Servicio financiero no configurado');
  }

  // 1. MS6 ejecuta el movimiento contable primero; si falla, MS4 no cierra la disputa
  const ms6Res = await fetch(`${c.env.MS6_URL.replace(/\/+$/, '')}/api/internal/escrow/dispute`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Internal-Key': c.env.PAYMENTS_INTERNAL_KEY,
    },
    body: JSON.stringify({
      order_id: deliv.order_id,
      action: decision,
      seller_user_id: deliv.seller_user_id ?? null,
      reason: `[ADMIN ${actor.id.slice(0, 8)}] ${notes}`,
    }),
    signal: AbortSignal.timeout(10000),
  });

  const ms6Json = (await ms6Res.json().catch(() => null)) as { success?: boolean; error?: string } | null;
  if (!ms6Res.ok || !ms6Json?.success) {
    throw new ApiError(502, 'ESCROW_FAILED', ms6Json?.error || 'MS6 rechazó la liquidación');
  }

  // 2. Solo tras confirmación de MS6 se cierra la disputa en MS4
  const isRefund = decision === 'REFUND_TO_BUYER';
  await db
    .from('delivery_disputes')
    .update({
      status: isRefund ? 'RESOLVED' : 'REJECTED',
      resolution_notes: notes,
      resolved_at: new Date().toISOString(),
    })
    .eq('id', disputeId);

  await db
    .from('deliveries')
    .update({
      status: isRefund ? 'DISPUTED' : 'CONFIRMED_CUSTOMER',
      updated_at: new Date().toISOString(),
    })
    .eq('id', deliv.id);

  await db
    .from('orders')
    .update({
      status: isRefund ? 'CANCELLED' : 'COMPLETED',
      updated_at: new Date().toISOString(),
    })
    .eq('id', deliv.order_id);

  await db.from('order_events').insert({
    order_id: deliv.order_id,
    previous_status: 'DISPUTED',
    new_status: isRefund ? 'CANCELLED' : 'COMPLETED',
    actor_id: `ADMIN:${actor.id}`,
  });

  await runEscrowSync(c.env).catch(() => {});

  return c.json({ success: true, data: { decision, order_id: deliv.order_id } });
});

export default r;