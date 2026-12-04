import { describe, expect, it } from 'vitest';
import { useTestApp } from '../../tests/helpers.js';
import { Settings } from './settings.model.js';
import { enableNewMarketTypes, getSettings, invalidateSettingsCache, updateSettings } from './settings.service.js';

useTestApp();

/** A settings document as saved before the Bookmaker market existed. */
async function oldSettings(): Promise<void> {
  await getSettings();
  await Settings.updateOne(
    { _id: 'global' },
    { $set: { marketTypesEnabled: ['MATCH_WINNER', 'TOSS_WINNER', 'INNINGS_TOTAL'] }, $unset: { knownMarketTypes: 1 } },
  );
  invalidateSettingsCache();
}

describe('new market types', () => {
  it('switches a new type on once for a database that has never seen it', async () => {
    await oldSettings();
    expect(await enableNewMarketTypes()).toContain('BOOKMAKER');
    const s = await getSettings();
    expect(s.marketTypesEnabled).toEqual(expect.arrayContaining(['MATCH_WINNER', 'TOSS_WINNER', 'INNINGS_TOTAL', 'BOOKMAKER']));
    expect(await enableNewMarketTypes()).toEqual([]);
  });

  it('keeps a type off once an admin has switched it off', async () => {
    await oldSettings();
    await enableNewMarketTypes();
    await updateSettings({ marketTypesEnabled: ['MATCH_WINNER', 'TOSS_WINNER'] }, 'test');
    expect(await enableNewMarketTypes()).toEqual([]);
    expect((await getSettings()).marketTypesEnabled).not.toContain('BOOKMAKER');
  });

  it('leaves types the admin turned off before the upgrade alone', async () => {
    await oldSettings();
    await enableNewMarketTypes();
    // SESSION_RUNS existed before, and this database had it off: it must stay off.
    expect((await getSettings()).marketTypesEnabled).not.toContain('SESSION_RUNS');
  });
});
