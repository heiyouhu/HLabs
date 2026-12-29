import type { RequestHandler, Response } from 'express';

interface QueueEntry {
  timer: NodeJS.Timeout;
  admit: () => void;
}

function rejectBusy(res: Response, message: string): void {
  res.setHeader('Retry-After', '10');
  res.status(429).json({ error: message });
}

export function createChatAdmission(
  configuredLimit = process.env.HLABS_MAX_CONCURRENT_CHAT,
  queueLimit = 32,
  waitMs = 60_000
): RequestHandler {
  const limit = Number(configuredLimit);
  const maxActive = Number.isFinite(limit) && limit > 0 ? Math.max(1, Math.floor(limit)) : 4;
  const queue: QueueEntry[] = [];
  let active = 0;

  function drainQueue(): void {
    while (active < maxActive && queue.length) {
      const entry = queue.shift()!;
      clearTimeout(entry.timer);
      entry.admit();
    }
  }

  return (_req, res, next) => {
    const admit = () => {
      if (res.destroyed || res.writableEnded) return;
      active += 1;
      res.once('close', releaseSlot);
      next();
    };
    const releaseSlot = () => {
      active -= 1;
      drainQueue();
    };

    if (active < maxActive && queue.length === 0) {
      admit();
      return;
    }
    if (queue.length >= queueLimit) {
      rejectBusy(res, 'Too many concurrent chat streams, retry later');
      return;
    }

    const leaveQueue = () => {
      const index = queue.indexOf(entry);
      if (index >= 0) queue.splice(index, 1);
      clearTimeout(entry.timer);
      res.off('close', leaveQueue);
    };
    const entry: QueueEntry = {
      timer: setTimeout(() => {
        leaveQueue();
        if (!res.destroyed && !res.writableEnded) {
          rejectBusy(res, 'Chat stream queue timeout, retry later');
        }
      }, waitMs),
      admit: () => {
        res.off('close', leaveQueue);
        admit();
      },
    };
    entry.timer.unref();
    res.once('close', leaveQueue);
    queue.push(entry);
  };
}
