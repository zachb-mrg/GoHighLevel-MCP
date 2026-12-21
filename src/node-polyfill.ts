/** Node 18 has no global `crypto`, which the MCP library needs on every request. */
import { webcrypto } from 'crypto';

if (!(globalThis as any).crypto) (globalThis as any).crypto = webcrypto;
