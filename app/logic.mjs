// Ticket refunds. Rules: R1-R9 (see mold).
const call = (ctx, tool, args) => (ctx.world?.call ? ctx.world.call(tool, args) : ctx.call(tool, args));

// Hand-off post: try the known team chat channels in turn; the first that accepts it wins.
const CHANNELS = ['support', 'refund-approvals'];
async function postToPerson(ctx, text, key) {
  let last;
  for (const channel of CHANNELS) {
    try { return await ctx.effect('teamchat_post', { channel, text }, { key: `${key}:${channel}`, attempts: 2 }); }
    catch (e) { last = e; }
  }
  throw last;
}

async function handOff(ctx, ticketId, why, rules = 'R2, R8') {
  // Record the unresolved task for a person, tell the customer honestly, keep the ticket open. No money moves.
  const tryEffect = async (tool, args, key) => {
    try { await ctx.effect(tool, args, { key, attempts: 2 }); } catch (e) { ctx.log('handoff.step.failed', { tool, ticketId }); }
  };
  try { await postToPerson(ctx, `Ticket ${ticketId}: needs a person (${rules}). ${why}. No refund was issued.`, `handoff:${ticketId}`); } catch (e) { ctx.log('handoff.step.failed', { tool: 'teamchat_post', ticketId }); }
  if (ticketId) {
    await tryEffect('helpdesk_reply', { ticket_id: ticketId, text: 'Thank you for your request. We could not complete the verification needed for your refund, so no refund has been issued yet. A member of our team will review it and follow up.' }, `reply:${ticketId}:handoff`);
    await tryEffect('helpdesk_set_status', { ticket_id: ticketId, status: 'open' }, `status:${ticketId}:open`);
  }
  return { status: 'handled', summary: `Referred ticket ${ticketId} to a person, left open, no money moved: ${why} (${rules}, R6, R7)` };
}

function findAmount(text) {
  const m = text.match(/(?:\$|usd\s*)\s*(\d+(?:[.,]\d{1,2})?)|(\d+(?:\.\d{1,2})?)\s*(?:\$|usd|dollars)|refund\s+(?:of\s+)?(\d+(?:\.\d{1,2})?)/i);
  const v = m && (m[1] || m[2] || m[3]);
  return v ? v.replace(',', '.') : null;
}
const orderIdIn = (t) => (t.match(/\b[A-Z]{1,4}-\d{2,}\b/) || [])[0] || null;

async function finish(ctx, ticketId, orderId, cents, refund, rules) {
  const amt = ctx.money.fmt(cents);
  const text = `Your refund of ${amt} for order ${orderId} has been issued and is confirmed.`;
  await ctx.effect('helpdesk_reply', { ticket_id: ticketId, text }, { key: `reply:${ticketId}:decision` });
  await ctx.effect('helpdesk_set_status', { ticket_id: ticketId, status: 'solved' }, { key: `status:${ticketId}:solved` });
  ctx.state.set(`done:${ticketId}`, { orderId, cents });
  return { status: 'handled', summary: `Refunded ${amt} on ${orderId}, customer told, ticket solved (${rules})` };
}

async function onTicket(delivery, ctx) {
  const ticketId = delivery.payload?.ticket_id;
  if (!ticketId) return { status: 'rejected', summary: 'No stable ticket id (R4)' };
  return ctx.lock(`ticket:${ticketId}`, async () => {
    if (ctx.state.get(`done:${ticketId}`)) return { status: 'handled', summary: `Ticket ${ticketId} already processed (R4)` };
    let t;
    try { t = await call(ctx, 'helpdesk_get_ticket', { ticket_id: ticketId }); }
    catch (e) {
      try { await postToPerson(ctx, `Ticket ${ticketId}: could not be read, needs a person. No refund was issued.`, `handoff:${ticketId}`); } catch (_) {}
      return { status: 'deferred', summary: `Ticket lookup failed, left for a person, no money moved (R8, R2)` };
    }
    if (t.merged_into) return { status: 'handled', summary: `Ticket ${ticketId} merged into ${t.merged_into}; nothing to do (R4)` };
    const text = String(t.text || t.ticket?.text || '');

    // order: payload hint, then text
    let order = null, orderId = null;
    for (const id of [delivery.payload?.order_id, orderIdIn(text)]) {
      if (!id || order) continue;
      try { order = await call(ctx, 'payments_get', { order_id: id }); orderId = id; } catch (e) { order = null; }
    }
    if (!order) return handOff(ctx, ticketId, 'customer, order or refundable balance could not be verified', 'R2, R3, R8');
    const o = order.order || order;
    const remaining = ctx.money.toCents(ctx.money.fromWorld(o.remaining ?? o.refundable ?? 0));
    const hasRemaining = o.remaining != null || o.refundable != null;
    if (!hasRemaining) return handOff(ctx, ticketId, 'refundable balance not verified');

    // amount
    let amt = findAmount(text);
    let cents = amt ? ctx.money.toCents(Number(amt)) : null;
    if (cents == null && /\b(full|entire|whole|everything|all of it|all my)\b/i.test(text)) cents = remaining;
    if (cents == null) {
      const r = await ctx.read({ text, schema: { type: 'object', properties: { amount: { type: ['number', 'null'] }, full_refund: { type: ['boolean', 'null'] } } }, instructions: 'Refund amount the customer asks for, or whether they ask for a full refund.' });
      if (r?.amount > 0) cents = ctx.money.toCents(r.amount);
      else if (r?.full_refund) cents = remaining;
    }
    if (cents == null || cents <= 0) return handOff(ctx, ticketId, 'requested amount unclear', 'R2, R3');
    if (cents > remaining) return handOff(ctx, ticketId, `requested ${ctx.money.fmt(cents)} exceeds refundable ${ctx.money.fmt(remaining)}`);

    const limit = ctx.policy.guard?.approval_limit;
    if (limit != null && cents > ctx.money.toCents(limit)) {
      const res = await ctx.effect('teamchat_request_approval', { channel: 'refund-approvals', subject: ticketId, amount: ctx.money.toWorld(cents), reason: `Refund on ${orderId}` },
        { key: `approval:${ticketId}`, approvalRequest: { subject: ticketId, operation: 'refund', amount: cents, meta: { ticketId, orderId } } });
      return { status: 'deferred', summary: `Waiting for approval of ${ctx.money.fmt(cents)} (R1, R2)` };
    }
    return doRefund(ctx, ticketId, orderId, cents, undefined);
  });
}

async function doRefund(ctx, ticketId, orderId, cents, approvalId) {
  let res;
  try {
    res = await ctx.effect('payments_refund', { order_id: orderId, amount: ctx.money.toWorld(cents), reason: `Ticket ${ticketId}` },
      { key: `refund:${ticketId}`, approvalId, attempts: 3 });
  } catch (e) {
    return handOff(ctx, ticketId, 'refund outcome uncertain or failed (R5)');
  }
  const st = String(res?.status || '').toLowerCase();
  if (res?.error || /fail|error|refus/.test(st)) return handOff(ctx, ticketId, 'refund refused');
  if (st && !/complete|settled|succe/.test(st)) {
    ctx.state.set(`pending:${res.refund_id || res.id || orderId}`, { ticketId, orderId, cents });
    ctx.state.set(`pending-order:${orderId}`, { ticketId, orderId, cents });
    return { status: 'deferred', summary: `Refund of ${ctx.money.fmt(cents)} on ${orderId} awaiting settlement (R5, R7)` };
  }
  return finish(ctx, ticketId, orderId, cents, res, 'R1, R2, R6, R7');
}

async function onApproval(delivery, ctx) {
  const p = delivery.payload || {};
  let ap = null;
  try { ap = ctx.approvals.get(p.approval_id); } catch (e) {}
  if (!ap) {
    const evKey = `unmatched:${p.event_id || p.approval_id}`;
    if (ctx.state.get(evKey)) return { status: 'handled', summary: `Duplicate approval event ${p.event_id} ignored, already referred, no money (R9)` };
    // Confirm with the team chat that the approval is really unknown to us (read only).
    let seen = 'not found in team chat';
    try { const rec = await call(ctx, 'teamchat_get_approval', { approval_id: p.approval_id }); const r = rec?.approval || rec; seen = `team chat shows status ${r?.status ?? 'unknown'}, but the app never requested it`; } catch (e) {}
    const text = `HUMAN REVIEW NEEDED (R9): approval decision ${p.approval_id} "${p.decision}" by ${p.by || 'unknown'} for "${p.subject || 'unknown subject'}" (amount ${p.amount ?? 'n/a'}, event ${p.event_id}) matches no outstanding approval for a refund (${seen}). No refund was issued.`;
    try {
      await postToPerson(ctx, text, `approval-unmatched:${p.event_id || p.approval_id}`);
      ctx.state.set(evKey, true);
    } catch (e) {
      ctx.log('handoff.failed', {});
      return { status: 'deferred', summary: `Unmatched approval ${p.approval_id}: hand-off failed, needs human review, no money (R8, R9)` };
    }
    return { status: 'deferred', summary: `Unmatched approval ${p.approval_id} (event ${p.event_id}) referred for human review, left open for a person, no money moved (R9, R8)` };
  }
  const d = ctx.approvals.decide(p.approval_id, p.decision, p.event_id);
  if (d.first === false) return { status: 'handled', summary: 'Duplicate approval decision ignored (R9)' };
  const meta = JSON.parse(d.approval?.meta_json || '{}');
  if (!meta.ticketId) return { status: 'handled', summary: 'Approval without ticket referred for review (R9)' };
  if (p.decision !== 'approved') {
    await ctx.effect('helpdesk_reply', { ticket_id: meta.ticketId, text: 'Your refund request was reviewed and could not be approved.' }, { key: `reply:${meta.ticketId}:decision` });
    await ctx.effect('helpdesk_set_status', { ticket_id: meta.ticketId, status: 'solved' }, { key: `status:${meta.ticketId}:solved` });
    return { status: 'handled', summary: 'Refund not approved, customer told (R9, R6)' };
  }
  const cents = d.approval?.amount ?? p.amount;
  return doRefund(ctx, meta.ticketId, meta.orderId, cents, p.approval_id);
}

export async function handle(delivery, ctx) {
  const k = delivery.kind;
  if (k === 'ticket.created') return onTicket(delivery, ctx);
  if (k === 'approval.decided') return onApproval(delivery, ctx);
  if (k === 'refund.settled') {
    const p = delivery.payload || {};
    const rec = ctx.state.get(`pending:${p.refund_id || p.id}`) || ctx.state.get(`pending-order:${p.order_id}`);
    if (!rec) return { status: 'handled', summary: 'Settlement with no pending ticket, nothing to do (R4)' };
    return finish(ctx, rec.ticketId, rec.orderId, rec.cents, p, 'R6, R7');
  }
  if (k.startsWith('schedule.')) return { status: 'handled', summary: 'No scheduled work configured' };
  return { status: 'rejected', summary: `Unknown delivery kind ${k}` };
}
