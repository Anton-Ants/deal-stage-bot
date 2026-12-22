import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { BatchQueue, type BitrixError } from '../src/batch.ts';
import type { Bitrix } from '../src/bitrix.ts';
import { FakePortal, WEBHOOK } from './fakes.ts';

const timeout = (): never => {
  throw new DOMException('', 'TimeoutError');
};
const refuse = (error: string, status: number) => () => Response.json({ error }, { status });
const code = (expected: string) => (e: BitrixError) => e.code === expected;

/** A portal that is already read, so only the commands of the test are counted. */
async function ready() {
  const p = new FakePortal();
  const pauses: number[] = [];
  const sleep = async (ms: number) => {
    pauses.push(ms);
  };
  const crm = p.client(undefined, { sleep });
  await crm.portal();
  p.requests = [];
  pauses.length = 0;
  return { p, crm, pauses, sizes: () => p.requests.map((r) => r.length) };
}
const read = (crm: Bitrix, count: number) =>
  Promise.all(Array.from({ length: count }, (_, i) => crm.contact(String(i + 1))));

test('at most 20 commands in a batch and 2 seconds between the requests', async () => {
  const t = await ready();
  await read(t.crm, 45);
  assert.deepEqual(t.sizes(), [20, 20, 5]);
  assert.equal(t.pauses.length, 3);
  for (const ms of t.pauses) assert.ok(ms > 1500 && ms <= 2000, String(ms));
});

test('a timeout: the batch is split in two and sent once more', async () => {
  const t = await ready();
  t.p.failures = [timeout];
  await t.crm.job((crm) => read(crm, 5));
  assert.deepEqual(t.sizes(), [5, 3, 2]);
  assert.deepEqual([...(t.p.requests[1] ?? []), ...(t.p.requests[2] ?? [])], t.p.requests[0]);
});

test('a second timeout ends the message and leaves nothing in the queue', async () => {
  const t = await ready();
  t.p.failures = [timeout, timeout];
  await assert.rejects(
    t.crm.job((crm) => read(crm, 70)),
    code('TIMEOUT'),
  );
  await wait(20);
  assert.deepEqual(t.sizes(), [20, 10]);

  // One command cannot be split, so it is not repeated. A 504 is a timeout of the gateway.
  t.p.requests = [];
  t.p.failures = [() => new Response('<html>', { status: 504 })];
  await assert.rejects(t.crm.contact('1'), code('TIMEOUT'));
  assert.deepEqual(t.sizes(), [1]);
});

test('a failed message does not touch the other one', async () => {
  const t = await ready();
  t.p.failures = [refuse('SOMETHING', 400)];
  const bad = t.crm.job((crm) => read(crm, 30));
  const good = t.crm.job((crm) => read(crm, 3));
  await assert.rejects(bad, code('SOMETHING'));
  await good;
  assert.deepEqual(t.sizes(), [20, 3]);
});

test('the request limit: 10, 20, 40 seconds, then give up', async () => {
  const t = await ready();
  t.p.failures = Array.from({ length: 4 }, () => refuse('QUERY_LIMIT_EXCEEDED', 503));
  await assert.rejects(t.crm.contact('1'), code('QUERY_LIMIT_EXCEEDED'));
  assert.deepEqual(
    t.pauses.filter((ms) => ms > 2000),
    [10_000, 20_000, 40_000],
  );
  assert.equal(t.p.requests.length, 4);
});

test('the limit of execution time: give up at once', async () => {
  const inBatch = () =>
    Response.json({ result: { result: [], result_error: [{ error: 'OPERATION_TIME_LIMIT' }] } });
  for (const failure of [refuse('OPERATION_TIME_LIMIT', 429), inBatch]) {
    const t = await ready();
    t.p.failures = [failure];
    await assert.rejects(t.crm.contact('1'), code('OPERATION_TIME_LIMIT'));
    assert.equal(t.p.requests.length, 1);
  }
});

test('a message that takes too long is stopped, its commands are dropped', async () => {
  const p = new FakePortal();
  const crm = p.client(undefined, { jobMs: 30, sleep: () => wait(20) });
  await crm.portal();
  p.requests = [];
  await assert.rejects(
    crm.job((c) => read(c, 200)),
    (e: BitrixError) => e.tooSlow,
  );
  const sent = p.requests.length;
  assert.ok(sent < 10);
  await wait(60);
  assert.equal(p.requests.length, sent);
});

// ---------- The only write (SPEC §8) ----------

test('only `crm.deal.update` with only `STAGE_ID` can be sent', async () => {
  const p = new FakePortal();
  const id = p.person('Петренко Олег', '5', 'АВТОБУС');
  const queue = new BatchQueue({ webhook: WEBHOOK, log: () => {}, fetch: p.fetch, writes: true });
  const refused = [
    'crm.deal.delete?id=1',
    'crm.deal.add?fields%5BTITLE%5D=x',
    'crm.contact.update?id=1&fields%5BNAME%5D=x',
    `crm.deal.update?id=${id}&fields%5BSTAGE_ID%5D=7&fields%5BTITLE%5D=x`,
    `crm.deal.update?id=${id}&fields%5BTITLE%5D=x`,
    `crm.deal.update?id=${id}&fields%5BSTAGE_ID%5D=7&params%5BREGISTER_SONET_EVENT%5D=Y`,
    `crm.deal.update?id=${id}&fields%5BSTAGE_ID%5D=7%26fields%5BTITLE%5D%3Dx`,
    'batch?cmd%5B0%5D=crm.deal.delete',
  ];
  for (const command of refused)
    await assert.rejects(queue.call(command), code('METHOD_NOT_ALLOWED'), command);
  assert.deepEqual(p.requests, []);

  // The client: a stage of the portal and a number of a deal, nothing else.
  const crm = p.client(undefined, { writes: true });
  await assert.rejects(crm.setStage(id, 'C1:NEW'), code('WRITE_NOT_ALLOWED'));
  await assert.rejects(crm.setStage(id, 'ОФОРМЛЕН'), code('WRITE_NOT_ALLOWED'));
  await assert.rejects(crm.setStage(`${id}&fields[TITLE]=x`, '7'), code('WRITE_NOT_ALLOWED'));
  assert.deepEqual(p.updates, []);
  await crm.setStage(id, '7');
  assert.deepEqual(p.updates, [{ id, fields: { STAGE_ID: '7' } }]);
  assert.deepEqual(p.requests.at(-1), [`crm.deal.update?id=${id}&fields%5BSTAGE_ID%5D=7`]);
});

test('25 moves: batches of at most 20, one request in 2 seconds, apart from the reads', async () => {
  const p = new FakePortal();
  const ids = Array.from({ length: 25 }, (_, i) => p.person(`Петренко Олег Номер${i}`, '5', 'АВТОБУС'));
  const pauses: number[] = [];
  const crm = p.client(undefined, {
    writes: true,
    sleep: async (ms) => {
      pauses.push(ms);
    },
  });
  await crm.portal();
  p.requests = [];
  pauses.length = 0;
  await crm.job((c) => Promise.all([c.deal(ids[0] ?? ''), ...ids.map((id) => c.setStage(id, '7'))]));
  assert.deepEqual(
    p.requests.map((r) => [r.length, r.every((c) => c.startsWith('crm.deal.update'))]),
    [
      [1, false],
      [20, true],
      [5, true],
    ],
  );
  assert.equal(pauses.length, 3);
  for (const ms of pauses) assert.ok(ms > 1500 && ms <= 2000, String(ms));
  assert.equal(p.updates.length, 25);
});

test('a write is sent once: no half of the batch after a timeout, no retry after a busy portal', async () => {
  for (const failure of [
    timeout,
    refuse('QUERY_LIMIT_EXCEEDED', 503),
    refuse('INTERNAL_SERVER_ERROR', 500),
  ]) {
    const p = new FakePortal();
    const ids = [p.person('Петренко Олег', '5', 'АВТОБУС'), p.person('Зорин Глеб', '5', 'АВТОБУС')];
    const crm = p.client(undefined, { writes: true });
    await crm.portal();
    p.requests = [];
    p.failWrites = [failure];
    await assert.rejects(crm.job((c) => Promise.all(ids.map((id) => c.setStage(id, '7')))));
    await wait(20);
    assert.equal(p.requests.length, 1);
    assert.deepEqual(p.updates, []);
  }
});
