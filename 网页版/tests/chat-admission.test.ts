import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { Request, Response } from 'express';
import { createChatAdmission } from '../src/middleware/chat-admission.js';

class TestResponse extends EventEmitter {
  destroyed = false;
  writableEnded = false;
  statusCode = 200;
  headers = new Map<string, string>();
  body: unknown;

  setHeader(name: string, value: string) {
    this.headers.set(name, value);
  }

  status(code: number) {
    this.statusCode = code;
    return this;
  }

  json(body: unknown) {
    this.body = body;
    this.writableEnded = true;
    this.emit('close');
  }

  disconnect() {
    this.destroyed = true;
    this.emit('close');
  }
}

function makeQueue(waitMs = 5_000) {
  const admission = createChatAdmission('1', 2, waitMs);
  const admitted: string[] = [];
  return {
    admitted,
    submit(id: string) {
      const response = new TestResponse();
      admission({} as Request, response as unknown as Response, () => admitted.push(id));
      return response;
    },
  };
}

test('chat admission is FIFO and a disconnected waiter frees queue capacity', () => {
  const queue = makeQueue();
  const active = queue.submit('active');
  const leaves = queue.submit('leaves');
  const first = queue.submit('first');
  const overflow = queue.submit('overflow');
  assert.deepEqual(queue.admitted, ['active']);
  assert.equal(overflow.statusCode, 429);
  assert.equal(overflow.headers.get('Retry-After'), '10');

  leaves.disconnect();
  const second = queue.submit('second');
  active.disconnect();
  assert.deepEqual(queue.admitted, ['active', 'first']);
  first.disconnect();
  assert.deepEqual(queue.admitted, ['active', 'first', 'second']);
  second.disconnect();
});

test('a chat queue timeout sends 429 and leaves the running stream in its slot', async () => {
  const queue = makeQueue(15);
  const active = queue.submit('active');
  const waiter = queue.submit('waiter');
  // Queue timers are deliberately unref'd in production.
  const deadline = AbortSignal.timeout(1_000);
  const keepAlive = setTimeout(() => {}, 1_000);
  try {
    await EventEmitter.once(waiter, 'close', { signal: deadline });
    assert.equal(waiter.statusCode, 429);
    assert.deepEqual(waiter.body, { error: 'Chat stream queue timeout, retry later' });
    assert.deepEqual(queue.admitted, ['active']);
    const next = queue.submit('next');
    active.disconnect();
    assert.deepEqual(queue.admitted, ['active', 'next']);
    next.disconnect();
  } finally {
    clearTimeout(keepAlive);
  }
});
