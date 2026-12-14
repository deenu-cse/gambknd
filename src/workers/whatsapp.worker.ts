import { UnrecoverableError, Worker, type Job } from 'bullmq';
import { logger } from '../config/logger.js';
import { createQueueConnection } from '../config/redis.js';
import { sendMatchReminders, sendMatchResults } from '../modules/whatsapp/whatsapp.alerts.js';
import { deliverQueued, whatsappMode, type WaJob } from '../modules/whatsapp/whatsapp.service.js';
import { TwilioError } from '../providers/whatsapp/twilio.client.js';
import { getQueue, QUEUE_NAMES } from './queues.js';

const JOBS = { send: 'send', results: 'match-results', reminders: 'match-reminders' } as const;

/** BullMQ job ids can't contain ':'; dedupe keys do. */
const jobIdOf = (prefix: string, key: string): string => `${prefix}-${key.replace(/[^\w.-]/g, '-')}`;

/** Used by the API and worker processes: alerts go through the queue, rate-limited and retried. */
export async function bullmqWhatsAppEnqueuer(job: WaJob): Promise<void> {
  await getQueue(QUEUE_NAMES.whatsapp).add(JOBS.send, job, {
    ...(job.dedupeKey ? { jobId: jobIdOf('send', job.dedupeKey) } : {}),
    attempts: 4,
    backoff: { type: 'exponential', delay: 5_000 },
    removeOnComplete: { age: 24 * 3600, count: 2_000 },
    removeOnFail: { age: 7 * 24 * 3600 },
  });
}

export async function bullmqResultsScheduler(matchId: string, delayMs: number, attempt: number): Promise<void> {
  await getQueue(QUEUE_NAMES.whatsapp).add(JOBS.results, { matchId, attempt }, { delay: delayMs, jobId: `results-${matchId}-${attempt}`, removeOnComplete: true, removeOnFail: 100 });
}

/** Match reminders every 5 minutes. Idempotent across restarts. */
export async function scheduleWhatsAppJobs(): Promise<void> {
  await getQueue(QUEUE_NAMES.whatsapp).upsertJobScheduler('match-reminders', { every: 5 * 60_000 }, { name: JOBS.reminders, data: {}, opts: { removeOnComplete: true, removeOnFail: 50 } });
}

async function processWhatsApp(job: Job): Promise<unknown> {
  switch (job.name) {
    case JOBS.send: {
      try {
        const r = await deliverQueued(job.data as WaJob);
        return { status: r.status, skipped: r.skipped, error: r.error?.code ?? null };
      } catch (err) {
        if (err instanceof TwilioError && err.permanent) throw new UnrecoverableError(err.message);
        throw err;
      }
    }
    case JOBS.results: {
      const { matchId, attempt } = job.data as { matchId: string; attempt: number };
      return sendMatchResults(matchId, attempt);
    }
    case JOBS.reminders:
      return { queued: await sendMatchReminders() };
    default:
      throw new Error(`unknown whatsapp job: ${job.name}`);
  }
}

export function startWhatsAppWorker(): Worker {
  // Twilio's sandbox number sends one message every 3 seconds; a real sender is far faster.
  const limiter = whatsappMode() === 'sandbox' ? { max: 1, duration: 3_000 } : { max: 20, duration: 1_000 };
  const worker = new Worker(QUEUE_NAMES.whatsapp, processWhatsApp, { connection: createQueueConnection('worker:whatsapp'), concurrency: 2, limiter });
  worker.on('failed', (job, err) => logger.warn({ job: job?.name, attempts: job?.attemptsMade, err: err.message }, 'whatsapp job failed'));
  return worker;
}
