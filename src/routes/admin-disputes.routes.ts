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
  const [deliveryRes, pickupRes] = await Promise.all([
    db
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
          dropoff_lat,
          dropoff_lng,
          route_geojson,
          started_at,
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
            pickup_deadline,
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
      .limit(50),
    db
      .from('orders')
      .select(`
        id,
        store_id,
        customer_id,
        total,
        currency,
        status,
        payment_status,
        delivery_type,
        address_snapshot,
        notes,
        pickup_deadline,
        created_at,
        updated_at,
        order_items (
          name_snapshot,
          quantity,
          unit_price,
          subtotal
        )
      `)
      .eq('delivery_type', 'PICKUP')
      .eq('status', 'DISPUTED')
      .order('updated_at', { ascending: false })
      .limit(50),
  ]);

  if (deliveryRes.error || pickupRes.error) {
    throw new ApiError(500, 'DB_ERROR', 'No se pudieron consultar las disputas');
  }

  const deliveryItems = (deliveryRes.data ?? []).map((item: any) => ({
    ...item,
    source: 'DELIVERY' as const,
  }));

  const pickupItems = (pickupRes.data ?? []).map((order: any) => ({
    id: order.id,
    source: 'PICKUP' as const,
    delivery_id: null,
    customer_id: order.customer_id,
    reason: order.notes || 'Disputa reportada en pedido de recogida en tienda (PICKUP)',
    status: 'OPEN' as const,
    resolution_notes: null,
    created_at: order.updated_at || order.created_at,
    resolved_at: null,
    deliveries: {
      id: null,
      order_id: order.id,
      store_id: order.store_id,
      customer_id: order.customer_id,
      seller_user_id: order.store_id,
      driver_name: null,
      status: 'PICKUP',
      last_latitude: null,
      last_longitude: null,
      dropoff_lat: null,
      dropoff_lng: null,
      orders: order,
    },
  }));

  const merged = [...deliveryItems, ...pickupItems].sort(
    (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)
  );

  return c.json({ success: true, data: merged });
});

const resolveSchema = z.object({
  decision: z.enum(['REFUND_TO_BUYER', 'RELEASE_TO_SELLER']),
  notes: z.string().min(5).max(1000),
  source: z.enum(['DELIVERY', 'PICKUP']).optional().default('DELIVERY'),
});

r.post('/:disputeId/resolve', zValidator('json', resolveSchema), async (c) => {
  const disputeId = c.req.param('disputeId');
  if (!z.string().uuid().safeParse(disputeId).success) {
    throw new ApiError(400, 'INVALID_ID', 'ID de disputa inválido');
  }

  const actor = c.get('actor');
  const { decision, notes, source } = c.req.valid('json');

  if (!c.env.MS6_URL || !c.env.PAYMENTS_INTERNAL_KEY) {
    throw new ApiError(503, 'MS6_UNAVAILABLE', 'Servicio financiero no configurado');
  }

  const isRefund = decision === 'REFUND_TO_BUYER';

  if (source === 'PICKUP') {
    const { data: order, error: ordErr } = await db
      .from('orders')
      .select('id, store_id, status, payment_status, delivery_type')
      .eq('id', disputeId)
      .maybeSingle();

    if (ordErr || !order || order.delivery_type !== 'PICKUP') {
      throw new ApiError(404, 'NOT_FOUND', 'Pedido PICKUP no encontrado');
    }
    if (order.status !== 'DISPUTED' || order.payment_status !== 'PAID') {
      throw new ApiError(409, 'ALREADY_RESOLVED', 'Este pedido no tiene una disputa abierta');
    }

    const ms6Res = await fetch(`${c.env.MS6_URL.replace(/\/+$/, '')}/api/internal/escrow/dispute`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Key': c.env.PAYMENTS_INTERNAL_KEY,
      },
      body: JSON.stringify({
        order_id: order.id,
        action: decision,
        seller_user_id: order.store_id,
        reason: `[ADMIN ${actor.id.slice(0, 8)}] ${notes}`,
      }),
      signal: AbortSignal.timeout(10000),
    });

    const ms6Json = (await ms6Res.json().catch(() => null)) as { success?: boolean; error?: string } | null;
    if (!ms6Res.ok || !ms6Json?.success) {
      throw new ApiError(502, 'ESCROW_FAILED', ms6Json?.error || 'MS6 rechazó la liquidación');
    }

    await db
      .from('orders')
      .update({
        status: isRefund ? 'CANCELLED' : 'COMPLETED',
        updated_at: new Date().toISOString(),
      })
      .eq('id', order.id);

    await db.from('order_events').insert({
      order_id: order.id,
      previous_status: 'DISPUTED',
      new_status: isRefund ? 'CANCELLED' : 'COMPLETED',
      actor_id: `ADMIN:${actor.id}`,
    });

    await runEscrowSync(c.env).catch(() => {});
    return c.json({ success: true, data: { decision, order_id: order.id, source: 'PICKUP' } });
  }

  // Flujo DELIVERY
  const { data: dispute, error: findErr } = await db
    .from('delivery_disputes')
    .select('id, status, delivery_id, deliveries(id, order_id, store_id, seller_user_id)')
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

  const ms6Res = await fetch(`${c.env.MS6_URL.replace(/\/+$/, '')}/api/internal/escrow/dispute`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Internal-Key': c.env.PAYMENTS_INTERNAL_KEY,
    },
    body: JSON.stringify({
      order_id: deliv.order_id,
      action: decision,
      seller_user_id: deliv.seller_user_id ?? deliv.store_id ?? null,
      reason: `[ADMIN ${actor.id.slice(0, 8)}] ${notes}`,
    }),
    signal: AbortSignal.timeout(10000),
  });

  const ms6Json = (await ms6Res.json().catch(() => null)) as { success?: boolean; error?: string } | null;
  if (!ms6Res.ok || !ms6Json?.success) {
    throw new ApiError(502, 'ESCROW_FAILED', ms6Json?.error || 'MS6 rechazó la liquidación');
  }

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

  return c.json({ success: true, data: { decision, order_id: deliv.order_id, source: 'DELIVERY' } });
});

export default r;