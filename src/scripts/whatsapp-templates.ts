/**
 * Creates Gamb's WhatsApp message templates in Twilio (Content API) and shows where each stands.
 *   npm run whatsapp:templates              list and create the missing ones
 *   npm run whatsapp:templates -- --submit  also send them to WhatsApp for approval (own sender only)
 * Reads TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN from .env. Safe to run again: nothing is created twice.
 */
import { parseArgs } from 'node:util';
import { env } from '../config/env.js';
import { syncTemplates } from '../modules/whatsapp/templates.js';
import { twilioClient } from '../modules/whatsapp/whatsapp.service.js';

function print(line = ''): void {
  process.stdout.write(`${line}\n`);
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { submit: { type: 'boolean', default: false } } });
  const client = twilioClient();
  if (!client) throw new Error('Set TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN in .env first.');
  if (values.submit && env.WHATSAPP_MODE !== 'live') {
    throw new Error('--submit needs your own WhatsApp sender (WHATSAPP_MODE=live). The sandbox cannot use custom templates.');
  }
  const states = await syncTemplates(client, { submit: values.submit });
  print('WhatsApp templates:\n');
  for (const t of states) {
    print(`  ${t.name.padEnd(28)} ${t.category.padEnd(15)} ${t.status.padEnd(12)} ${t.sid ?? ''}${t.rejectionReason ? `  (${t.rejectionReason})` : ''}`);
  }
  if (!values.submit) print('\nTo send them for approval once you have your own sender: npm run whatsapp:templates -- --submit');
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
