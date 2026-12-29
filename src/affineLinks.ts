/**
 * Human-facing AFFiNE link origin (fork compatibility, from fork commit c74a1fd).
 *
 * The MCP server often reaches AFFiNE over a private address (for example a
 * Kubernetes Service), while people open AFFiNE at a different origin.
 * `AFFINE_PUBLIC_URL` sets the origin used for `url` and `deepLink` fields only.
 * API, GraphQL, WebSocket, blob, backup and sign-in traffic keep `AFFINE_BASE_URL`.
 * Without `AFFINE_PUBLIC_URL`, links are identical to upstream.
 */

import { isRemotePlainHttpUrl } from "./networkSecurity.js";

/**
 * Validate AFFINE_PUBLIC_URL. People open these links in browsers, so remote
 * origins must use HTTPS; plain HTTP is allowed only for loopback hosts.
 * AFFINE_ALLOW_INSECURE_HTTP does not apply: it covers server-to-AFFiNE
 * transport, not links handed to people. A path prefix is kept with trailing
 * slashes removed; query strings, fragments and credentials are rejected.
 */
export function validateAffinePublicUrl(input: string): string {
  const label = "AFFINE_PUBLIC_URL";
  const trimmed = input.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} is not a valid URL.`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`${label} must use https (got ${parsed.protocol}).`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not contain embedded credentials.`);
  }
  if (trimmed.includes("?") || trimmed.includes("#")) {
    throw new Error(`${label} must not include a query string or fragment.`);
  }
  if (isRemotePlainHttpUrl(parsed)) {
    throw new Error(`${label} must use HTTPS for non-loopback hosts; plain HTTP is accepted only for localhost.`);
  }
  return (parsed.origin + parsed.pathname).replace(/\/+$/, "");
}
