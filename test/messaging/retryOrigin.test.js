// La cola .retry hace dead-letter por el exchange por defecto: el mensaje vuelve a la inbox con fields.exchange vacío.
// Sin el origen firmado, la comprobación del exchange mandaba todo reintento a la DLQ.
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/db/pool.js', () => ({ withTransaction: vi.fn(), pool: {} }));
vi.mock('../../src/db/mongo.js', () => ({ getDb: () => ({}) }));

const { _internal } = await import('../../src/messaging/inboxConsumer.js');

function channel() {
  return { ack: vi.fn(), nack: vi.fn(), sendToQueue: vi.fn((q, content, options, cb) => cb(null)) };
}

async function retried(original) {
  const ch = channel();
  await _internal.handleFailure(ch, original, { eventType: 'x' }, new Error('falla transitoria'));
  const [, content, options] = ch.sendToQueue.mock.calls[0];
  return { content, properties: options, fields: { exchange: '' } };
}

const original = () => ({ content: Buffer.from('{"a":1}'), properties: { headers: {} }, fields: { exchange: 'festa.user' } });

describe('origen firmado de los reintentos', () => {
  it('un reintento que vuelve por el exchange por defecto conserva su exchange de origen', async () => {
    expect(_internal.originExchange(await retried(original()))).toBe('festa.user');
  });

  it('un segundo reintento conserva el origen del primero', async () => {
    expect(_internal.originExchange(await retried(await retried(original())))).toBe('festa.user');
  });

  it('un mensaje metido por el exchange por defecto con un origen sin firma válida cuenta como vacío', () => {
    const forged = {
      content: Buffer.from('{"a":1}'),
      properties: { headers: { 'x-origin-exchange': 'festa.user', 'x-origin-signature': 'ab'.repeat(32) } },
      fields: { exchange: '' },
    };
    expect(_internal.originExchange(forged)).toBe('');
  });

  it('la firma no sirve para otro contenido', async () => {
    const back = await retried(original());
    expect(_internal.originExchange({ ...back, content: Buffer.from('{"a":2}') })).toBe('');
  });
});

describe('resolveInboxRetryKey', () => {
  it.each([undefined, '', 'corta', 'change-me-por-favor-123456'])('rechaza %s', async (value) => {
    const { resolveInboxRetryKey } = await import('../../src/config.js');
    expect(() => resolveInboxRetryKey(value)).toThrow(/INBOX_RETRY_KEY/);
  });
});
