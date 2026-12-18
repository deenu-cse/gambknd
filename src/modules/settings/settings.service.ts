import type { ClientSession } from 'mongoose';
import { env } from '../../config/env.js';
import { DEFAULT_SETTINGS, DEFAULT_WHATSAPP_SETTINGS, Settings, type ISettings, type WhatsappSettings } from './settings.model.js';

/** Each switch falls back to its default, so a document from before a switch existed reads as on. */
function whatsappOf(w: Partial<WhatsappSettings> | null | undefined): WhatsappSettings {
  const d = DEFAULT_WHATSAPP_SETTINGS;
  return {
    enabled: w?.enabled ?? d.enabled,
    loginOtp: w?.loginOtp ?? d.loginOtp,
    matchReminders: w?.matchReminders ?? d.matchReminders,
    matchResults: w?.matchResults ?? d.matchResults,
    securityAlerts: w?.securityAlerts ?? d.securityAlerts,
    bonusReminders: w?.bonusReminders ?? d.bonusReminders,
    reminderLeadMinutes: w?.reminderLeadMinutes ?? d.reminderLeadMinutes,
  };
}

export type PlatformSettings = Omit<ISettings, '_id' | 'defaultMarginsBps' | 'paymentQrImage'> & { defaultMarginsBps: Record<string, number> };

const CACHE_TTL_MS = 5_000;
let cache: { value: PlatformSettings; at: number } | undefined;

/** Market types that existed before settings started recording knownMarketTypes. */
const TYPES_BEFORE_KNOWN_LIST = DEFAULT_SETTINGS.knownMarketTypes.filter((t) => t !== 'BOOKMAKER');

function toPlain(doc: ISettings & { defaultMarginsBps: unknown }): PlatformSettings {
  const margins = doc.defaultMarginsBps instanceof Map ? Object.fromEntries(doc.defaultMarginsBps as Map<string, number>) : doc.defaultMarginsBps;
  return {
    welcomeBonus: doc.welcomeBonus,
    dailyBonus: doc.dailyBonus,
    defaultMarginsBps: { ...DEFAULT_SETTINGS.defaultMarginsBps, ...margins },
    defaultBetDelayMs: doc.defaultBetDelayMs,
    marketReopenDelayMs: doc.marketReopenDelayMs,
    globalMinStake: doc.globalMinStake,
    globalMaxStake: doc.globalMaxStake,
    defaultMaxLiability: doc.defaultMaxLiability,
    cashoutMarginBps: doc.cashoutMarginBps,
    adminMaxAdjustment: doc.adminMaxAdjustment,
    staleThresholdMs: doc.staleThresholdMs,
    marketTypesEnabled: doc.marketTypesEnabled ?? DEFAULT_SETTINGS.marketTypesEnabled,
    knownMarketTypes: doc.knownMarketTypes ?? TYPES_BEFORE_KNOWN_LIST,
    oneSidedThresholdBps: doc.oneSidedThresholdBps ?? DEFAULT_SETTINGS.oneSidedThresholdBps,
    shadingStartBps: doc.shadingStartBps ?? DEFAULT_SETTINGS.shadingStartBps,
    shadingMaxBoostBps: doc.shadingMaxBoostBps ?? DEFAULT_SETTINGS.shadingMaxBoostBps,
    maintenance: { enabled: doc.maintenance.enabled, message: doc.maintenance.message },
    supportWhatsapp: doc.supportWhatsapp ?? '',
    paymentUpiId: doc.paymentUpiId ?? '',
    paymentBankDetails: doc.paymentBankDetails ?? '',
    paymentQrConfigured: Boolean(doc.paymentQrConfigured ?? doc.paymentQrImage),
    providerMode: doc.providerMode,
    whatsapp: whatsappOf(doc.whatsapp),
    version: doc.version,
    updatedBy: doc.updatedBy,
    updatedAt: doc.updatedAt,
  };
}

/**
 * Returns the settings singleton, creating it with defaults on first use. Cached for 5s per process.
 * Reads only: the upsert runs outside any transaction, so hot paths never contend on this document.
 */
/**
 * Switches on market types this database hasn't seen before, once each. Runs at startup. A type
 * already in knownMarketTypes is left alone, so an admin who switched it off keeps it off.
 */
export async function enableNewMarketTypes(): Promise<string[]> {
  const doc = await Settings.findById('global').select('knownMarketTypes marketTypesEnabled').lean();
  if (!doc) return [];
  // A document from before knownMarketTypes existed had been offered every type except the newer ones.
  const known = new Set(doc.knownMarketTypes ?? TYPES_BEFORE_KNOWN_LIST);
  const fresh = DEFAULT_SETTINGS.knownMarketTypes.filter((t) => !known.has(t));
  if (fresh.length === 0) return [];
  await Settings.updateOne(
    { _id: 'global' },
    { $addToSet: { marketTypesEnabled: { $each: fresh }, knownMarketTypes: { $each: [...known, ...fresh] } } },
  );
  invalidateSettingsCache();
  return fresh;
}

export async function getSettings(session?: ClientSession): Promise<PlatformSettings> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.value;
  let doc = await Settings.findById('global', null, session ? { session } : {}).select('-paymentQrImage').lean();
  if (!doc) {
    try {
      doc = await Settings.findOneAndUpdate(
        { _id: 'global' },
        { $setOnInsert: { ...DEFAULT_SETTINGS, providerMode: env.CRICKET_PROVIDER, version: 0, updatedBy: null } },
        { upsert: true, new: true, lean: true },
      ).select('-paymentQrImage');
    } catch (err) {
      // Two processes creating the singleton at once: the loser hits a duplicate _id and re-reads.
      if ((err as { code?: number }).code !== 11000) throw err;
      doc = await Settings.findById('global').select('-paymentQrImage').lean();
    }
  }
  if (!doc) throw new Error('settings singleton missing');
  // A database created before provider mode was selected has updatedBy=null. Honor a live
  // deployment setting for that untouched default, while preserving an explicit admin choice.
  if (doc.providerMode === 'replay' && env.CRICKET_PROVIDER === 'live' && !doc.updatedBy) {
    doc = await Settings.findOneAndUpdate(
      { _id: 'global', providerMode: 'replay', updatedBy: null },
      { $set: { providerMode: 'live' } },
      { new: true, lean: true },
    ).select('-paymentQrImage') ?? doc;
  }
  const value = toPlain(doc);
  cache = { value, at: Date.now() };
  return value;
}

/** Reads the larger QR image only for the settings screen or token request flow. */
export async function getPaymentQrImage(): Promise<{ imageDataUrl: string | null; upiId: string; bankDetails: string }> {
  await getSettings();
  const doc = await Settings.findById('global').select('paymentQrImage paymentUpiId paymentBankDetails').lean();
  return { imageDataUrl: doc?.paymentQrImage ?? null, upiId: doc?.paymentUpiId ?? '', bankDetails: doc?.paymentBankDetails ?? '' };
}

export type SettingsPatch = Partial<Omit<PlatformSettings, 'version' | 'updatedBy' | 'updatedAt' | 'paymentQrConfigured'>>;

export async function updateSettings(patch: SettingsPatch, actorId: string, session?: ClientSession): Promise<{ before: PlatformSettings; after: PlatformSettings }> {
  const before = await getSettings(session);
  const set: Record<string, unknown> = { updatedBy: actorId };
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'defaultMarginsBps' && value) {
      for (const [type, bps] of Object.entries(value as Record<string, number>)) set[`defaultMarginsBps.${type}`] = bps;
    } else if (value !== undefined) {
      set[key] = value;
    }
  }
  const doc = await Settings.findOneAndUpdate({ _id: 'global' }, { $set: set, $inc: { version: 1 } }, { new: true, lean: true, ...(session ? { session } : {}) }).select('-paymentQrImage');
  cache = undefined;
  return { before, after: toPlain(doc as ISettings) };
}

export function invalidateSettingsCache(): void {
  cache = undefined;
}
