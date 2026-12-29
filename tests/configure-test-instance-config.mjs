import './require-destructive-test-safety.mjs';
import { assertDestructiveTestTarget } from './live-test-safety.mjs';

// AFFiNE 0.27.4 and 0.27.5 use distinct auth config schemas. This setup
// applies only to the disposable test instance, never the MCP runtime.
const legacyDelay = { module: 'auth', key: 'newAccountShareActionDelay', value: 0 };
const modernDelay = { module: 'auth', key: 'newAccountActionDelay', value: 0 };
const quota = { module: 'auth', key: 'inviteQuotaShadowMode', value: true };
const throttle = { module: 'throttle', key: 'enabled', value: false };
const candidates = [legacyDelay, modernDelay, quota, throttle];
const keyOf = ({ module, key }) => `${module}.${key}`;

const validationQuery = `query ValidateTestConfiguration($updates: [UpdateAppConfigInput!]!) {
  serverConfig { version }
  validateAppConfig(updates: $updates) { module key valid error }
}`;
const mutationQuery = `mutation ConfigureTestInstance($updates: [UpdateAppConfigInput!]!) {
  updateAppConfig(updates: $updates)
}`;

function chooseUpdates(rows) {
  if (!Array.isArray(rows) || rows.length !== candidates.length) {
    throw new Error('Isolated test config validation returned an unexpected result count');
  }
  const results = new Map();
  for (const row of rows) {
    const candidate = candidates.find(c => c.module === row?.module && c.key === row?.key);
    if (!candidate || results.has(keyOf(candidate)) || typeof row.valid !== 'boolean') {
      throw new Error('Isolated test config validation returned an unexpected field');
    }
    if (row.valid && row.error == null) {
      results.set(keyOf(candidate), 'supported');
    } else if (!row.valid && row.error === `Unknown config [${candidate.key}]`) {
      results.set(keyOf(candidate), 'absent');
    } else {
      throw new Error(`Isolated test config validation refused ${keyOf(candidate)}`);
    }
  }
  const supported = c => results.get(keyOf(c)) === 'supported';
  if (supported(legacyDelay) === supported(modernDelay) || !supported(throttle)) {
    throw new Error('Isolated test config requires exactly one account-delay setting and supported throttling');
  }
  // The legacy schema requires shadow mode. The modern schema may have removed
  // it: only the exact authenticated Unknown config result permits omission.
  if (supported(legacyDelay) && !supported(quota)) {
    throw new Error('Legacy isolated test config requires invitation quota shadow mode');
  }
  const delay = supported(legacyDelay) ? legacyDelay : modernDelay;
  return [delay, ...(supported(quota) ? [quota] : []), throttle];
}

export async function configureIsolatedTestInstance({ baseUrl, cookie, fetchImpl = fetch }) {
  assertDestructiveTestTarget({ target: baseUrl });
  const endpoint = `${baseUrl.replace(/\/$/, '')}/graphql`;
  async function graphql(query, updates, stage) {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ query, variables: { updates } }),
      signal: AbortSignal.timeout(30_000),
      redirect: 'error',
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || !body?.data || (body.errors !== undefined && (!Array.isArray(body.errors) || body.errors.length))) {
      // Do not expose any response body; the authenticated configuration could
      // contain sensitive values. No mutation retry on an uncertain result.
      throw new Error(`Failed to ${stage} isolated test instance configuration`);
    }
    return body.data;
  }
  const validation = await graphql(validationQuery, candidates, 'validate');
  const version = validation.serverConfig?.version;
  if (typeof version !== 'string' || !/^v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version)) {
    throw new Error('Isolated test instance did not report a valid server version');
  }
  const updates = chooseUpdates(validation.validateAppConfig);
  const { updateAppConfig: updated } = await graphql(mutationQuery, updates, 'apply');
  for (const { module, key, value } of updates) {
    if (updated?.[module]?.[key] !== value) {
      throw new Error(`Isolated test configuration did not confirm ${module}.${key}`);
    }
  }
  return { version, fields: updates.map(keyOf) };
}
