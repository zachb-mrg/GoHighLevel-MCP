import http from 'http';
import { AddressInfo } from 'net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Client as NewClient, StreamableHTTPClientTransport as NewTransport } from '@modelcontextprotocol/client';
import { GHLApiClient } from '../src/clients/ghl-api-client';
import { assertSameLocation, buildRegistry, createApp } from '../src/secure-server';

const LOC = 'LOC_BURNSIDE';
const KEY = 'k'.repeat(32);
const seen: { method?: string; url?: string; body: any }[] = [];
let ghl: http.Server, app: http.Server, base = '';
const listen = (s: http.Server) => new Promise<number>(r => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));

beforeAll(async () => {
  ghl = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => (raw += d));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : undefined });
      const id = (req.url || '').match(/^\/contacts\/([\w-]+)/)?.[1];
      const reply = (o: any) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };
      if (id) { setTimeout(() => reply({ contact: { id } }), id === 'slow' ? 300 : 5); return; }
      if (req.url?.startsWith('/locations/')) { reply({ location: { id: LOC, name: 'Burnside Companies' } }); return; }
      reply({ record: {}, data: [] });
    });
  });
  const gp = await listen(ghl);
  const client = new GHLApiClient({ accessToken: 't', baseUrl: `http://127.0.0.1:${gp}`, version: '2021-07-28', locationId: LOC });
  app = http.createServer(createApp(buildRegistry(client, LOC, 'Burnside Companies'), KEY, 'Burnside Companies'));
  base = `http://127.0.0.1:${await listen(app)}`;
});
afterAll(() => { ghl.close(); app.close(); });

const connect = async (url: string, headers?: Record<string, string>) => {
  const c = new Client({ name: 't', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  return c;
};
const text = (r: any) => r.content[0].text as string;

test('rejects a missing or wrong key, on every route', async () => {
  for (const p of ['/wrong/mcp', '/sse', '/tools', '/calendar', '/api/cal/tasks', `/${KEY}/sse`]) {
    const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(r.status).toBe(404);
  }
  for (const headers of [{}, { Authorization: 'Bearer nope' }] as Record<string, string>[]) {
    expect((await fetch(`${base}/mcp`, { method: 'POST', headers })).status).toBe(401);
  }
  expect((await fetch(`${base}/health`)).status).toBe(200);
});

test('accepts the key in the path or the header', async () => {
  await (await connect(`${base}/${KEY}/mcp`)).close();
  await (await connect(`${base}/mcp`, { Authorization: `Bearer ${KEY}` })).close();
});

test('tool list: no agency tools, no money movement', async () => {
  const c = await connect(`${base}/${KEY}/mcp`);
  const { tools } = await c.listTools();
  const names = tools.map(t => t.name);
  expect(new Set(names).size).toBe(names.length);
  for (const bad of ['search_locations', 'create_location', 'delete_location', 'send_invoice', 'send_estimate',
    'create_custom_provider_config', 'create_coupon', 'create_order_fulfillment']) expect(names).not.toContain(bad);
  for (const good of ['which_sub_account', 'list_invoices', 'list_transactions', 'create_contact', 'send_sms']) expect(names).toContain(good);
  expect(tools.every(t => t.description?.startsWith('[Burnside Companies sub-account only]'))).toBe(true);
  console.log(`tools exposed: ${names.length}`);
  await c.close();
});

test('refuses another sub-account before anything reaches GHL', async () => {
  const c = await connect(`${base}/${KEY}/mcp`);
  const n = seen.length;
  for (const args of [{ locationId: 'LOC_OTHER' }, { altId: 'other' }]) {
    const r: any = await c.callTool({ name: 'list_transactions', arguments: args });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('Blocked');
  }
  expect(seen.length).toBe(n);
  expect(() => assertSameLocation({ a: [{ b: { locationId: 'x' } }] }, LOC)).toThrow('Blocked');
  expect(() => assertSameLocation({ altType: 'company' }, LOC)).toThrow('Blocked');
  await c.close();
});

test('fills in the locked sub-account by itself', async () => {
  const c = await connect(`${base}/${KEY}/mcp`);
  await c.callTool({ name: 'list_transactions', arguments: {} });
  expect(seen[seen.length - 1].url).toContain(`altId=${LOC}`);
  expect(text(await c.callTool({ name: 'which_sub_account', arguments: {} }))).toContain('"match": true');
  await c.close();
});

test('two chats at once each get their own answer', async () => {
  const [a, b] = await Promise.all([connect(`${base}/${KEY}/mcp`), connect(`${base}/${KEY}/mcp`)]);
  const [ra, rb] = await Promise.all([
    a.callTool({ name: 'get_contact', arguments: { contactId: 'slow' } }),
    b.callTool({ name: 'get_contact', arguments: { contactId: 'fast' } })
  ]);
  expect(text(ra)).toContain('slow'); expect(text(rb)).toContain('fast');
  await a.close(); await b.close();
});

test('object record updates keep locationId out of the body; contact custom fields go through', async () => {
  const c = await connect(`${base}/${KEY}/mcp`);
  await c.callTool({ name: 'update_object_record', arguments: { schemaKey: 'custom_objects.units', recordId: 'r1', properties: { rent: 1 } } });
  let last = seen[seen.length - 1];
  expect(last.method).toBe('PUT'); expect(last.body.locationId).toBeUndefined(); expect(last.url).toContain(`locationId=${LOC}`);
  await c.callTool({ name: 'update_contact', arguments: { contactId: 'c1', customFields: [{ id: 'f', field_value: 'v' }] } });
  last = seen[seen.length - 1];
  expect(last.body.customFields).toEqual([{ id: 'f', field_value: 'v' }]);
  await c.close();
});

test('works with the 2026-07-28 protocol that Claude opens with', async () => {
  for (const mode of ['auto', { pin: '2026-07-28' }] as any[]) {
    const c = new NewClient({ name: 't', version: '1' }, { versionNegotiation: { mode } } as any);
    await c.connect(new NewTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${KEY}` } } }));
    expect((await c.listTools()).tools.length).toBe(227);
    expect(text(await c.callTool({ name: 'which_sub_account', arguments: {} }))).toContain('"match": true');
    const r: any = await c.callTool({ name: 'list_transactions', arguments: { altId: 'other' } });
    expect(r.isError).toBe(true);
    await c.close();
  }
});

test('accepts a hello message with spare or null fields', async () => {
  const params = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'c', version: '1' } };
  const ok = { jsonrpc: '2.0', id: 0, method: 'initialize', params };
  for (const body of [ok, { ...ok, extra: 1 }, { ...ok, params: { ...params, _meta: null } },
    { ...ok, params: { ...params, _meta: { progressToken: null } } }, { id: 0, method: 'initialize', params }]) {
    const r = await fetch(`${base}/mcp`, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', Authorization: `Bearer ${KEY}` }
    });
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('"serverInfo"');
  }
});
