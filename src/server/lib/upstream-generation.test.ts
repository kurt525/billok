import { describe, expect, it } from 'vitest';
import {
  GENERATION_SECONDS,
  parseGeneration,
  parseBootObservation,
  sameGeneration,
  keyMatchesGeneration,
  type ActiveGeneration,
} from './upstream-generation';

const boot = '11111111-1111-1111-1111-111111111111';
const state: ActiveGeneration = {
  schemaVersion: 1,
  bootId: boot,
  status: 'active',
  reason: 'ready',
  generation: '1'.repeat(40),
  signingFingerprint: '2'.repeat(40),
  encryptionFingerprint: '3'.repeat(40),
  activatedAt: 1800000000,
  expiresAt: 1800000000 + GENERATION_SECONDS,
  activatedBootMs: 1000,
  expiresBootMs: 1000 + GENERATION_SECONDS * 1000,
};
const encode = (value: object) =>
  Buffer.from(
    JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))) + '\n',
  );
describe('активное поколение BillOK', () => {
  it('принимает только точное состояние и независимые отпечатки', () => {
    expect(parseGeneration(encode(state), boot, state.activatedAt * 1000, 1000)).toEqual(state);
    for (const bad of [
      { ...state, generation: state.signingFingerprint },
      { ...state, expiresAt: state.expiresAt + 1 },
      { ...state, extra: true },
    ])
      expect(() => parseGeneration(encode(bad), boot, state.activatedAt * 1000, 1000)).toThrow();
    expect(() =>
      parseGeneration(
        Buffer.from(encode(state).toString().replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1')),
        boot,
        state.activatedAt * 1000,
        1000,
      ),
    ).toThrow();
  });
  it('отказывает на границе UTC, монотонного срока и при другом boot ID', () => {
    expect(() => parseGeneration(encode(state), boot, state.expiresAt * 1000, 1000)).toThrow();
    expect(() => parseGeneration(encode(state), boot, state.activatedAt * 1000 + 1, state.expiresBootMs)).toThrow();
    expect(() => parseGeneration(encode(state), boot, state.activatedAt * 1000 - 1, 1000)).toThrow();
    expect(() =>
      parseGeneration(encode(state), '22222222-2222-2222-2222-222222222222', state.activatedAt * 1000, 1000),
    ).toThrow();
  });
  it('различает первое наблюдение, восстановление после reboot и последующую ротацию', () => {
    const record = (restored: boolean, value = state) =>
      Buffer.from(JSON.stringify({ restored, state: JSON.parse(encode(value).toString()) }) + '\n');
    expect(parseBootObservation(record(false), state)).toBeNull();
    expect(parseBootObservation(record(true), state)).toEqual(state);
    const later = {
      ...state,
      generation: '4'.repeat(40),
      activatedAt: state.activatedAt + 1,
      expiresAt: state.expiresAt + 1,
      activatedBootMs: 2000,
      expiresBootMs: state.expiresBootMs + 1000,
    };
    expect(parseBootObservation(record(true), later)).toEqual(state);
    expect(parseBootObservation(record(true), { ...state, bootId: '22222222-2222-2222-2222-222222222222' })).toBeNull();
    expect(parseBootObservation(record(true, later), state)).toBeNull();
    expect(parseBootObservation(record(true, { ...state, expiresAt: state.expiresAt + 1 }), state)).toBeNull();
    expect(
      parseBootObservation(
        Buffer.from(record(true).toString().replace('"restored":true', '"restored":false,"restored":true')),
        state,
      ),
    ).toBeNull();
    expect(parseBootObservation(Buffer.alloc(4097), state)).toBeNull();
  });
  it('не смешивает состояние и ключи разных поколений', () => {
    const key = {
      fingerprint: state.generation,
      signingFingerprint: state.signingFingerprint,
      encryptionFingerprint: state.encryptionFingerprint,
      expiresAt: new Date(state.expiresAt * 1000).toISOString(),
      publicArmor: 'QA',
      revoked: false,
    };
    expect(keyMatchesGeneration(key, state)).toBe(true);
    expect(keyMatchesGeneration({ ...key, signingFingerprint: '4'.repeat(40) }, state)).toBe(false);
    expect(keyMatchesGeneration({ ...key, expiresAt: null }, state)).toBe(false);
    expect(sameGeneration(state, { ...state, expiresBootMs: state.expiresBootMs + 1 })).toBe(false);
    expect(sameGeneration(state, null)).toBe(false);
  });
});
