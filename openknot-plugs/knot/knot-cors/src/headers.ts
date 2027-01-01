/** Header lookup over a Node-style header record. HTTP/2 names the host apart. */
export function headerOf(
  headers: Readonly<Record<string, string | readonly string[] | undefined>>,
): (name: string) => string | undefined {
  const fields: typeof headers = { host: headers[":authority"], ...headers };
  return (name) => {
    const value = fields[name.toLowerCase()];
    return typeof value === "string" || value === undefined ? value : value.join(", ");
  };
}

const token = /^[!#$%&'*+\-.^_`|~\dA-Za-z]+$/;

/** Whether HTTP takes a value as the name of a cookie or a header. */
export function isToken(value: unknown): value is string {
  return typeof value === "string" && token.test(value);
}

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    // Another application's cookie of the same site need not be encoded this way.
    return value;
  }
}

/** The cookies of a `Cookie` header by name. Browsers send the most specific of one name first, and it wins. */
export function parseCookies(header: string | null | undefined): Readonly<Record<string, string>> {
  const cookies = new Map<string, string>();
  for (const pair of (header ?? "").split(";")) {
    const equals = pair.indexOf("=");
    const name = pair.slice(0, Math.max(equals, 0)).trim();
    if (name !== "" && !cookies.has(name)) {
      cookies.set(name, decoded(pair.slice(equals + 1).trim()));
    }
  }
  return Object.fromEntries(cookies);
}
