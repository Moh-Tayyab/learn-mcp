import { isPublicRoutableHost } from "@better-auth/core/utils/host";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

/**
 * Workers-native CIMD metadata fetcher.
 *
 * Enforces HTTPS, GET/HEAD only, refuses non-public/special-use hosts per
 * RFC 6890 (`isPublicRoutableHost`), and disables redirect following while
 * relying on Cloudflare Workers' outbound fetch boundary for DNS/private-IP isolation.
 */
export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (
  input,
  init,
) => {
  const request = new Request(input, init);
  const url = new URL(request.url);

  if (url.protocol !== "https:") {
    throw new TypeError("CIMD transport requires an HTTPS URL.");
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    throw new TypeError("CIMD transport supports only GET and HEAD.");
  }
  if (!isPublicRoutableHost(url.hostname)) {
    throw new TypeError(
      "CIMD metadata host must be a public routable hostname or IP.",
    );
  }

  return fetch(url.toString(), {
    method: request.method,
    headers: request.headers,
    redirect: "manual",
    signal: init?.signal ?? request.signal,
  });
};
