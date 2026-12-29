#!/usr/bin/env node

import './require-destructive-test-safety.mjs';
import { acquireCredentials } from './acquire-credentials.mjs';
import { configureIsolatedTestInstance } from './configure-test-instance-config.mjs';

const baseUrl = process.env.AFFINE_BASE_URL;
const email = process.env.AFFINE_ADMIN_EMAIL;
const password = process.env.AFFINE_ADMIN_PASSWORD;

if (!baseUrl || !email || !password) {
  throw new Error(
    'AFFINE_BASE_URL, AFFINE_ADMIN_EMAIL, and AFFINE_ADMIN_PASSWORD are required'
  );
}

const { cookie } = await acquireCredentials(baseUrl, email, password, {
  signal: AbortSignal.timeout(30_000),
});
const { version, fields } = await configureIsolatedTestInstance({ baseUrl, cookie });
console.log(`[test-instance] AFFiNE ${version}; confirmed isolated test config: ${fields.join(', ')}`);
