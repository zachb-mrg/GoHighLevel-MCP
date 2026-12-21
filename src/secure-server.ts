/**
 * Locked, single sub-account GoHighLevel MCP server.
 *
 * Used by the Burnside Companies service. The M3 Team service keeps running
 * src/http-server.ts from the main branch and is not affected by this file.
 *
 *  - Serves exactly one sub-account. Any call naming another one is refused.
 *  - Every MCP request needs MCP_ACCESS_KEY. The server will not start without it.
 *  - A fresh MCP server per request, so two open chats can never swap answers.
 *  - Payments and invoices are read only, plus draft invoices. Nothing here
 *    sends an invoice, moves money, or changes payment provider settings.
 */
import express from 'express';
import { createHash, timingSafeEqual } from 'crypto';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import * as dotenv from 'dotenv';

import { GHLApiClient } from './clients/ghl-api-client';
import { ContactTools } from './tools/contact-tools';
import { ConversationTools } from './tools/conversation-tools';
import { BlogTools } from './tools/blog-tools';
import { OpportunityTools } from './tools/opportunity-tools';
import { CalendarTools } from './tools/calendar-tools';
import { EmailTools } from './tools/email-tools';
import { LocationTools } from './tools/location-tools';
import { EmailISVTools } from './tools/email-isv-tools';
import { SocialMediaTools } from './tools/social-media-tools';
import { MediaTools } from './tools/media-tools';
import { ObjectTools } from './tools/object-tools';
import { AssociationTools } from './tools/association-tools';
import { CustomFieldV2Tools } from './tools/custom-field-v2-tools';
import { WorkflowTools } from './tools/workflow-tools';
import { SurveyTools } from './tools/survey-tools';
import { StoreTools } from './tools/store-tools';
import { ProductsTools } from './tools/products-tools';
import { InvoicesTools } from './tools/invoices-tools';
import { PaymentsTools } from './tools/payments-tools';

/** Agency level tools. This server must never see or change another sub-account. */
const BLOCKED_TOOLS = new Set(['search_locations', 'create_location', 'delete_location']);

/** The only money tools exposed: look ups, plus creating a DRAFT invoice. */
const MONEY_TOOLS = new Set([
  'list_invoices', 'get_invoice', 'create_invoice', 'generate_invoice_number',
  'list_invoice_templates', 'get_invoice_template',
  'list_invoice_schedules', 'get_invoice_schedule',
  'list_transactions', 'get_transaction_by_id',
  'list_subscriptions', 'get_subscription_by_id',
  'list_orders', 'get_order_by_id'
]);

const LOCATION_KEYS = new Set(['locationid', 'location_id', 'altid']);

/** Throws if any argument, at any depth, points at a different sub-account. */
export function assertSameLocation(value: unknown, locationId: string): void {
  if (Array.isArray(value)) {
    value.forEach(v => assertSameLocation(v, locationId));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    const k = key.toLowerCase();
    if (LOCATION_KEYS.has(k) && v !== undefined && v !== null && v !== '' && v !== locationId) {
      throw new Error(`Blocked: this connector only works in sub-account ${locationId}, and the call named a different one.`);
    }
    if (k === 'alttype' && v && v !== 'location') {
      throw new Error('Blocked: only sub-account (location) level calls are allowed.');
    }
    assertSameLocation(v, locationId);
  }
}

type Handler = (name: string, args: any) => Promise<any>;
export interface Registry { tools: Tool[]; handlers: Map<string, Handler>; }

export function buildRegistry(client: GHLApiClient, locationId: string, label: string): Registry {
  const tools: Tool[] = [];
  const handlers = new Map<string, Handler>();

  const add = (defs: any[], run: Handler, allow?: Set<string>) => {
    for (const def of defs) {
      if (BLOCKED_TOOLS.has(def.name) || handlers.has(def.name)) continue;
      if (allow && !allow.has(def.name)) continue;
      const schema: any = def.inputSchema || { type: 'object', properties: {} };
      const props = schema.properties || {};
      const note = def.name === 'create_invoice' ? ' Creates a DRAFT only, sending is done in GHL.' : '';
      tools.push({
        ...def,
        description: `[${label} sub-account only] ${def.description || ''}${note}`,
        // The server fills these in, so the caller never has to supply them.
        inputSchema: {
          ...schema,
          required: (schema.required || []).filter((r: string) => !['locationId', 'altId', 'altType'].includes(r))
        }
      });
      handlers.set(def.name, (name, rawArgs) => {
        const args = { ...(rawArgs || {}) };
        assertSameLocation(args, locationId);
        if ('locationId' in props) args.locationId = locationId;
        if ('altId' in props) { args.altId = locationId; args.altType = 'location'; }
        return run(name, args);
      });
    }
  };

  const contact = new ContactTools(client);
  const conversation = new ConversationTools(client);
  const blog = new BlogTools(client);
  const opportunity = new OpportunityTools(client);
  const calendar = new CalendarTools(client);
  const email = new EmailTools(client);
  const location = new LocationTools(client);
  const emailISV = new EmailISVTools(client);
  const social = new SocialMediaTools(client);
  const media = new MediaTools(client);
  const object = new ObjectTools(client);
  const association = new AssociationTools(client);
  const customField = new CustomFieldV2Tools(client);
  const workflow = new WorkflowTools(client);
  const survey = new SurveyTools(client);
  const store = new StoreTools(client);
  const products = new ProductsTools(client);
  const invoices = new InvoicesTools(client);
  const payments = new PaymentsTools(client);

  add(contact.getToolDefinitions(), (n, a) => contact.executeTool(n, a));
  add(conversation.getToolDefinitions(), (n, a) => conversation.executeTool(n, a));
  add(blog.getToolDefinitions(), (n, a) => blog.executeTool(n, a));
  add(opportunity.getToolDefinitions(), (n, a) => opportunity.executeTool(n, a));
  add(calendar.getToolDefinitions(), (n, a) => calendar.executeTool(n, a));
  add(email.getToolDefinitions(), (n, a) => email.executeTool(n, a));
  add(location.getToolDefinitions(), (n, a) => location.executeTool(n, a));
  add(emailISV.getToolDefinitions(), (n, a) => emailISV.executeTool(n, a));
  add(social.getTools(), (n, a) => social.executeTool(n, a));
  add(media.getToolDefinitions(), (n, a) => media.executeTool(n, a));
  add(object.getToolDefinitions(), (n, a) => object.executeTool(n, a));
  add(association.getTools(), (n, a) => association.executeAssociationTool(n, a));
  add(customField.getTools(), (n, a) => customField.executeCustomFieldV2Tool(n, a));
  add(workflow.getTools(), (n, a) => workflow.executeWorkflowTool(n, a));
  add(survey.getTools(), (n, a) => survey.executeSurveyTool(n, a));
  add(store.getTools(), (n, a) => store.executeStoreTool(n, a));
  add(products.getTools(), (n, a) => products.executeProductsTool(n, a));
  add(invoices.getTools(), (n, a) => invoices.handleToolCall(n, a), MONEY_TOOLS);
  add(payments.getTools(), (n, a) => payments.handleToolCall(n, a), MONEY_TOOLS);

  tools.unshift({
    name: 'which_sub_account',
    description: `[${label} sub-account only] Says which GHL sub-account this connector is locked to. Call before the first write in a session.`,
    inputSchema: { type: 'object', properties: {} }
  });
  handlers.set('which_sub_account', async () => {
    const res: any = await client.getLocationById(locationId);
    const loc = res?.data?.location;
    return { label, lockedLocationId: locationId, liveName: loc?.name, liveId: loc?.id, match: loc?.id === locationId };
  });

  return { tools, handlers };
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const dropNulls = (v: any): any => {
  if (Array.isArray(v)) return v.map(dropNulls);
  if (!isObj(v)) return v;
  return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, dropNulls(x)]));
};

/**
 * The MCP library rejects a whole request over one spare top level field or a
 * null in the protocol fields. Claude sends such messages, so tidy them first.
 * Tool arguments are passed through untouched.
 */
export function tidyRequest(body: unknown): { body: unknown; changed: string[] } {
  if (!isObj(body) || typeof body.method !== 'string') return { body, changed: [] };
  const changed = Object.keys(body).filter(k => !['jsonrpc', 'id', 'method', 'params'].includes(k));
  if (body.jsonrpc !== '2.0') changed.push('jsonrpc');
  const out: Record<string, any> = { jsonrpc: '2.0', method: body.method };
  if (body.id !== undefined && body.id !== null) out.id = body.id;
  if (isObj(body.params)) {
    const { arguments: args, ...rest } = body.params;
    out.params = dropNulls(rest);
    if (isObj(args)) out.params.arguments = args;
    if (JSON.stringify(rest) !== JSON.stringify(dropNulls(rest))) {
      changed.push(...Object.keys(rest).filter(k => JSON.stringify(rest[k]) !== JSON.stringify(dropNulls(rest[k]))).map(k => `params.${k}`));
    }
  }
  return { body: out, changed };
}

const digest = (s: string) => createHash('sha256').update(s).digest();

export function createApp(registry: Registry, accessKey: string, label: string): express.Express {
  const app = express();
  app.disable('x-powered-by');
  const expected = digest(accessKey);
  const keyOk = (given: unknown) => typeof given === 'string' && timingSafeEqual(digest(given), expected);

  const buildServer = () => {
    const server = new Server({ name: `ghl-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`, version: '2.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => ({ tools: registry.tools as any[] }));
    server.setRequestHandler('tools/call', async request => {
      const { name, arguments: args } = request.params;
      const handler = registry.handlers.get(name);
      if (!handler) return { isError: true, content: [{ type: 'text' as const, text: `Unknown tool: ${name}` }] };
      try {
        const result = await handler(name, args);
        console.log(`[tool] ${name} ok`);
        return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) ?? 'null' }] };
      } catch (error) {
        // Message only: raw axios errors carry the GHL token in their headers.
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[tool] ${name} failed`);
        return { isError: true, content: [{ type: 'text' as const, text: `Tool failed: ${message}` }] };
      }
    });
    return server;
  };

  app.get('/health', (_req, res) => { res.json({ status: 'healthy' }); });

  const auth: express.RequestHandler = (req, res, next) => {
    const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (keyOk(req.params.key) || (!req.params.key && keyOk(bearer))) { next(); return; }
    if (req.params.key) { res.status(404).json({ error: 'not found' }); return; }
    res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'unauthorized' });
  };

  // Speaks both the 2026-07-28 protocol and the older 2025 one, building a fresh
  // server for every request either way.
  const handle = toNodeHandler(createMcpHandler(() => buildServer(), {
    onerror: error => console.error(`[mcp] rejected: ${error.message.slice(0, 200)}`)
  }));
  const mcp: express.RequestHandler = async (req, res) => {
    const { body, changed } = tidyRequest(req.body);
    if (changed.length) console.log(`[mcp] tidied ${changed.join(', ').slice(0, 200)}`);
    try {
      await handle(req, res, body);
    } catch {
      console.error('[mcp] request failed');
      if (!res.headersSent) res.status(500).json({ error: 'internal error' });
    }
    if (res.statusCode >= 400) {
      console.error(`[mcp] ${res.statusCode} method=${String(req.body?.method).slice(0, 60)} version=${String(req.headers['mcp-protocol-version']).slice(0, 20)} topKeys=${isObj(req.body) ? Object.keys(req.body).join(',').slice(0, 200) : typeof req.body} idType=${typeof req.body?.id} paramKeys=${isObj(req.body?.params) ? Object.keys(req.body.params).join(',').slice(0, 200) : typeof req.body?.params}`);
    }
  };
  const notAllowed: express.RequestHandler = (_req, res) => { res.status(405).set('Allow', 'POST').json({ error: 'method not allowed' }); };

  // Preferred: /mcp with an Authorization header. Fallback: /<key>/mcp.
  for (const path of ['/mcp', '/:key/mcp']) {
    app.post(path, auth, express.json({ limit: '10mb' }), mcp);
    app.get(path, auth, notAllowed);
    app.delete(path, auth, notAllowed);
  }
  app.use((_req, res) => { res.status(404).json({ error: 'not found' }); });
  return app;
}

function requireEnv(name: string): string {
  const v = (process.env[name] || '').trim();
  if (!v) throw new Error(`${name} is required`);
  return v;
}

if (require.main === module) {
  dotenv.config();
  try {
    const locationId = requireEnv('GHL_LOCATION_ID');
    const accessKey = requireEnv('MCP_ACCESS_KEY');
    if (accessKey.length < 24) throw new Error('MCP_ACCESS_KEY must be at least 24 characters');
    const label = (process.env.ACCOUNT_LABEL || 'Single account').trim();
    const client = new GHLApiClient({
      accessToken: requireEnv('GHL_API_KEY'),
      baseUrl: process.env.GHL_BASE_URL || 'https://services.leadconnectorhq.com',
      version: '2021-07-28',
      locationId
    });
    const registry = buildRegistry(client, locationId, label);
    const port = parseInt(process.env.PORT || '8000', 10);
    createApp(registry, accessKey, label).listen(port, '0.0.0.0', () => {
      console.log(`[startup] ${label} locked to ${locationId}, ${registry.tools.length} tools, port ${port}`);
    });
  } catch (error) {
    console.error(`[startup] ${error instanceof Error ? error.message : 'failed'}`);
    process.exit(1);
  }
}
