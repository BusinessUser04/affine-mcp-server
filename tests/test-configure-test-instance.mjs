import './require-destructive-test-safety.mjs';
import assert from 'node:assert/strict';
import { configureIsolatedTestInstance } from './configure-test-instance-config.mjs';

const old = 'newAccountShareActionDelay';
const modern = 'newAccountActionDelay';
const quota = 'inviteQuotaShadowMode';
const endpoint = 'http://127.0.0.1:1';
const keyOf = ({ module, key }) => `${module}.${key}`;
const supportedOld = new Set([`auth.${old}`, `auth.${quota}`, 'throttle.enabled']);
const supportedModern = new Set([`auth.${modern}`, 'throttle.enabled']);
function fixture({ supported = supportedOld, version = '0.27.4', damageRows, damageValidation, damageUpdate } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    assert.equal(url, `${endpoint}/graphql`);
    assert.equal(init.redirect, 'error');
    const { query, variables: { updates } } = JSON.parse(init.body);
    calls.push({ query, updates });
    if (query.includes('validateAppConfig')) {
      assert.equal(calls.length, 1);
      assert.equal(updates.length, 4);
      const rows = updates.map(c => ({ module: c.module, key: c.key, valid: supported.has(keyOf(c)), error: supported.has(keyOf(c)) ? null : `Unknown config [${c.key}]` }));
      const data = { serverConfig: { version }, validateAppConfig: damageRows ? damageRows(rows) : rows };
      return { ok: true, json: async () => damageValidation ? damageValidation(data) : { data } };
    }
    assert.equal(calls.length, 2);
    assert.match(query, /mutation ConfigureTestInstance/);
    assert.ok(updates.every(c => supported.has(keyOf(c))));
    const updated = {};
    for (const {module, key, value} of updates) (updated[module] ??= {})[key] = value;
    return { ok: true, json: async () => damageUpdate ? damageUpdate(updated) : { data: { updateAppConfig: updated } } };
  };
  return { calls, run: () => configureIsolatedTestInstance({ baseUrl: endpoint, cookie: 'fixture-only', fetchImpl }) };
}
const cases = [
  { supported: supportedOld, version: '0.27.4', fields: [...supportedOld] },
  { supported: supportedModern, version: '0.27.5', fields: [...supportedModern] },
  { supported: new Set([`auth.${modern}`, `auth.${quota}`, 'throttle.enabled']), version: '0.27.5', fields: [`auth.${modern}`, `auth.${quota}`, 'throttle.enabled'] },
];
for (const { supported, version, fields } of cases) {
  const f = fixture({ supported, version });
  assert.deepEqual(await f.run(), { version, fields });
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[1].updates.map(keyOf), fields);
}
for (const opts of [
  { supported: new Set([...supportedOld, `auth.${modern}`]) },
  { supported: new Set(['throttle.enabled']) },
  { supported: new Set([`auth.${modern}`]) },
  { supported: new Set([`auth.${old}`, 'throttle.enabled']) },
  { damageRows: rows => rows.slice(1) },
  { damageRows: rows => [rows[0], rows[0], ...rows.slice(2)] },
  { damageRows: rows => rows.map(r => r.key === modern ? { ...r, error: 'different reason' } : r) },
  { damageRows: rows => rows.map(r => r.key === old ? { ...r, valid: 'true' } : r) },
  { damageRows: rows => rows.map(r => r.key === old ? { ...r, error: 'contradictory result' } : r) },
  { damageValidation: () => ({ errors: [{ message: 'not authorized' }] }) },
  { version: 'arbitrary response' },
]) {
  const f = fixture(opts);
  await assert.rejects(f.run());
  assert.equal(f.calls.length, 1, 'invalid preflight must precede any mutation');
}
for (const damageUpdate of [
  () => ({ errors: [{ message: 'unknown result' }] }),
  updated => ({ data: { updateAppConfig: { ...updated, throttle: { enabled: true } } } }),
]) {
  const f = fixture({ damageUpdate });
  await assert.rejects(f.run());
  assert.equal(f.calls.length, 2, 'unconfirmed mutation must never be retried');
}
console.log('Isolated test instance config compatibility: 16 cases passed');
