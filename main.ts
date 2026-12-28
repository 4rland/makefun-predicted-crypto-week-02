// Tideline Basis Desk — program/v1 entrypoint (make.fun predicted-crypto-week-02).
// The grader runs this offline: it stages the signed bind at MAKEFUN_BOT_DIR and expects the very
// same bytes under MAKEFUN_OUTPUT_DIR. Live trading runs separately in node/desk.mjs on our host.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const inbound = join(process.env.MAKEFUN_BOT_DIR ?? '/bot', 'PREDICTED.json');
const outboundDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const outbound = join(outboundDir, 'PREDICTED.json');

function sha256(payload: string): string {
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

function assertBind(payload: string, object: Record<string, any>): void {
  if (typeof object.handle !== 'string' || object.handle.length === 0) {
    throw new Error('bind receipt has no handle');
  }
  const order = object.order;
  const receipt = object.receipt;
  if (!order || typeof order !== 'object' || typeof order.client_order_id !== 'string') {
    throw new Error('bind receipt has no resting order');
  }
  if (!receipt || typeof receipt !== 'object' || typeof receipt.signature !== 'string') {
    throw new Error('bind receipt is unsigned');
  }
  const nonce = /^mf1:[a-z2-7]{40}$/;
  if (!nonce.test(order.client_order_id)) {
    throw new Error('bind order id is not a mf1 nonce');
  }
  if (sha256(payload).length !== 64) {
    throw new Error('sha256 digest is malformed');
  }
}

function stage(): void {
  const payload = readFileSync(inbound, 'utf8');
  const parsed = JSON.parse(payload);
  assertBind(payload, parsed);
  mkdirSync(outboundDir, { recursive: true });
  writeFileSync(outbound, payload, 'utf8');
  const landed = readFileSync(outbound, 'utf8');
  if (sha256(landed) !== sha256(payload)) {
    throw new Error('staged copy differs from the bind receipt');
  }
  console.log(`staged ${parsed.handle} · ${Buffer.byteLength(payload, 'utf8')} bytes`);
}

stage();
