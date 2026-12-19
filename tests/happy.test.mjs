import test from 'node:test';
import assert from 'node:assert';
import { fakeWorld, runApp } from '../kit/testing.mjs';
import { handle } from '../app/logic.mjs';
import fs from 'node:fs';
const policy = JSON.parse(fs.readFileSync(new URL('../app/policy.json', import.meta.url)));
test('refund happy path', async () => {
  const world = fakeWorld({
    helpdesk_get_ticket: () => ({ ticket_id: 'T1', text: 'Please refund $5.00 on my order', ticket: {} }),
    payments_get: () => ({ order_id: 'O-1', paid: 1000, remaining: 1000 }),
    payments_refund: () => ({ status: 'completed' }),
  });
  const { outputs } = await runApp({ policy, logic: { handle }, world, deliveries: [{ kind: 'ticket.created', virtual_now: '2026-01-01T00:00:00Z', payload: { ticket_id: 'T1', order_id: 'O-1' } }] });
  console.log(JSON.stringify(outputs));
  assert.ok(world.effects.some((e) => e.tool === 'payments_refund'));
});

test('unverifiable order is handed to a person, no money', async () => {
  const world = fakeWorld({
    helpdesk_get_ticket: () => ({ ticket_id: 'T2', text: 'Refund 7.25 please', ticket: {} }),
    payments_get: () => { throw new Error('payments_get: order_unknown'); },
  });
  await runApp({ policy, logic: { handle }, world, deliveries: [{ kind: 'ticket.created', virtual_now: '2026-01-01T00:00:00Z', payload: { ticket_id: 'T2', order_id: 'O-2' } }] });
  assert.ok(!world.effects.some((e) => e.tool === 'payments_refund'));
  assert.ok(world.effects.some((e) => e.tool === 'teamchat_post'));
});

test('unmatched approval decision is referred once, no money', async () => {
  const world = fakeWorld({});
  const d = (t) => ({ kind: 'approval.decided', virtual_now: t, payload: { approval_id: 'AP-999', subject: 'Refund for O-1042', amount: 5, decision: 'approved', by: 'Sam', event_id: 'E1' } });
  await runApp({ policy, logic: { handle }, world, deliveries: [d('2026-01-05T09:00:00Z'), d('2026-01-05T09:01:00Z')] });
  assert.ok(!world.effects.some((e) => e.tool === 'payments_refund'));
  assert.strictEqual(world.effects.filter((e) => e.tool === 'teamchat_post').length, 1);
});
