import { type IUser, type OddsFormat, type ResponsiblePlay, type Theme, type UserRole, type UserStatus, type WhatsappPrefs, DEFAULT_STAKE_PRESETS, DEFAULT_WHATSAPP_PREFS, STAKE_PRESET_COUNT } from './user.model.js';

export interface PublicWhatsapp {
  /** The player's own verified number, E.164. */
  phone: string | null;
  optIn: boolean;
  optedOut: boolean;
  prefs: WhatsappPrefs;
}

export function toPublicWhatsapp(u: Pick<IUser, 'phone'> & { whatsapp?: Partial<IUser['whatsapp']> | null }): PublicWhatsapp {
  const w = u.whatsapp ?? {};
  // Field by field: on a hydrated document `prefs` is a Mongoose nested path, not a plain object.
  const p: Partial<WhatsappPrefs> = w.prefs ?? {};
  return {
    phone: u.phone ?? null,
    optIn: Boolean(u.phone) && (w.optIn ?? false),
    optedOut: Boolean(w.optedOutAt),
    prefs: {
      matchReminders: p.matchReminders ?? DEFAULT_WHATSAPP_PREFS.matchReminders,
      matchResults: p.matchResults ?? DEFAULT_WHATSAPP_PREFS.matchResults,
      securityAlerts: p.securityAlerts ?? DEFAULT_WHATSAPP_PREFS.securityAlerts,
      bonusReminders: p.bonusReminders ?? DEFAULT_WHATSAPP_PREFS.bonusReminders,
    },
  };
}

/** The only user shape that leaves the API. No hashes, secrets or provider ids. */
export interface PublicUser {
  id: string;
  name: string;
  email: string;
  avatar: string | null;
  role: UserRole;
  status: UserStatus;
  emailVerified: boolean;
  hasPassword: boolean;
  googleLinked: boolean;
  totpEnabled: boolean;
  whatsapp: PublicWhatsapp;
  preferences: { oddsFormat: OddsFormat; acceptBetterOdds: boolean; theme: Theme; stakePresets: number[] };
  responsiblePlay: ResponsiblePlay;
  lastLoginAt: Date | null;
  createdAt: Date;
}

type SerializableUser = Pick<
  IUser,
  '_id' | 'name' | 'email' | 'avatar' | 'role' | 'status' | 'emailVerified' | 'googleId' | 'preferences' | 'responsiblePlay' | 'totp' | 'lastLoginAt' | 'createdAt'
> & { passwordHash?: string | null; hasPassword?: boolean; phone?: string | null; whatsapp?: Partial<IUser['whatsapp']> | null };

export function toPublicUser(u: SerializableUser, opts: { hasPassword?: boolean } = {}): PublicUser {
  const rp = u.responsiblePlay;
  return {
    id: u._id.toString(),
    name: u.name,
    email: u.email,
    avatar: u.avatar,
    role: u.role,
    status: u.status,
    emailVerified: u.emailVerified,
    hasPassword: opts.hasPassword ?? Boolean(u.passwordHash),
    googleLinked: Boolean(u.googleId),
    totpEnabled: u.totp?.enabled ?? false,
    whatsapp: toPublicWhatsapp({ phone: u.phone ?? null, whatsapp: u.whatsapp ?? null }),
    preferences: {
      oddsFormat: u.preferences.oddsFormat,
      acceptBetterOdds: u.preferences.acceptBetterOdds,
      theme: u.preferences.theme,
      stakePresets: u.preferences.stakePresets?.length === STAKE_PRESET_COUNT ? [...u.preferences.stakePresets] : [...DEFAULT_STAKE_PRESETS],
    },
    responsiblePlay: {
      dailyStakeLimit: rp.dailyStakeLimit,
      dailyLossLimit: rp.dailyLossLimit,
      sessionReminderMinutes: rp.sessionReminderMinutes,
      cooldownUntil: rp.cooldownUntil,
      selfExcludedUntil: rp.selfExcludedUntil,
      pendingIncrease: rp.pendingIncrease
        ? {
            ...(rp.pendingIncrease.dailyStakeLimit !== undefined ? { dailyStakeLimit: rp.pendingIncrease.dailyStakeLimit } : {}),
            ...(rp.pendingIncrease.dailyLossLimit !== undefined ? { dailyLossLimit: rp.pendingIncrease.dailyLossLimit } : {}),
            effectiveAt: rp.pendingIncrease.effectiveAt,
          }
        : null,
    },
    lastLoginAt: u.lastLoginAt,
    createdAt: u.createdAt,
  };
}
