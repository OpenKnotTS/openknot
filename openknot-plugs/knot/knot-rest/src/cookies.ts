import { isToken } from "@openknot-ts/knot-cors";

/** A cookie a route sets. It is kept from scripts, from plain HTTP and from other sites unless it says otherwise. */
export interface RestCookie {
  readonly name: string;
  /** Any text; it is encoded for the header and decoded when it comes back. */
  readonly value: string;
  /** How long the browser keeps it, `0` to remove it; without it, until the browser closes. */
  readonly maxAgeSeconds?: number;
  /** The paths it is sent to, `/` by default. */
  readonly path?: string;
  /** Sends it to the subdomains of this domain too; without it, to the answering host only. */
  readonly domain?: string;
  readonly httpOnly?: boolean;
  readonly secure?: boolean;
  readonly sameSite?: "strict" | "lax" | "none";
}

const attributeValue = /^[\x20-\x3a\x3c-\x7e]*$/;
const sameSites = { strict: "Strict", lax: "Lax", none: "None" };

/** The `Set-Cookie` header of one cookie. */
export function serializeCookie(cookie: RestCookie): string {
  const { name, value, maxAgeSeconds, path = "/", domain, httpOnly = true, secure = true, sameSite = "lax" } = cookie;
  if (!isToken(name)) {
    throw new TypeError(`'${name}' is not a cookie name.`);
  }
  if (maxAgeSeconds !== undefined && !Number.isSafeInteger(maxAgeSeconds)) {
    throw new TypeError(`Cookie '${name}' maxAgeSeconds must be an integer.`);
  }
  if (!attributeValue.test(path) || !attributeValue.test(domain ?? "")) {
    throw new TypeError(`Cookie '${name}' has an invalid path or domain.`);
  }
  if (sameSite === "none" && !secure) {
    throw new TypeError(`Cookie '${name}' must be secure to be sent to other sites: browsers refuse it otherwise.`);
  }
  return [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${path}`,
    ...(domain === undefined ? [] : [`Domain=${domain}`]),
    ...(maxAgeSeconds === undefined ? [] : [`Max-Age=${maxAgeSeconds}`]),
    ...(httpOnly ? ["HttpOnly"] : []),
    ...(secure ? ["Secure"] : []),
    `SameSite=${sameSites[sameSite]}`,
  ].join("; ");
}
