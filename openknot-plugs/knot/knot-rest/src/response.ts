import type { RestCookie } from "./cookies.ts";
import { serializeCookie } from "./cookies.ts";
import type { RestHeaders } from "./routes.ts";
import { isToken } from "@openknot-ts/knot-cors";
import { createHash } from "node:crypto";

export interface ResponseHead {
  readonly headers?: Readonly<Record<string, string>>;
  readonly cookies?: readonly RestCookie[];
}

/** What `respond` answers with: a JSON `body` or the bytes of `content`, or neither. */
export interface RouteResponse extends ResponseHead {
  /** 2xx, or 3xx beside a `location` header; the route's status by default, 204 without a body. */
  readonly status?: number;
  readonly body?: unknown;
  /** A `Blob`, such as `openAsBlob(path)` or `Bun.file(path)`, which also answers `Range` requests, or a stream. */
  readonly content?: Blob | ReadableStream<Uint8Array>;
  /** Has the browser save the content under this file name instead of showing it. */
  readonly download?: string;
}

/** What an adapter writes natively; text is already serialized JSON, and each cookie is a `Set-Cookie` header. */
export interface RestResponse {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly cookies?: readonly string[];
  readonly body?: string | Blob | ReadableStream<Uint8Array>;
}

/** What an answer depends on in the request. */
export interface ResponseConditions {
  readonly method: string;
  readonly headers: RestHeaders;
}

export function json(status: number, body: unknown): RestResponse {
  return { status, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

/** Adds a route's own headers and cookies to an answer. */
export function withHead(response: RestResponse, { headers, cookies }: ResponseHead): RestResponse {
  return {
    ...response,
    ...(headers === undefined ? {} : { headers: { ...response.headers, ...checked(headers) } }),
    ...(cookies === undefined ? {} : { cookies: cookies.map(serializeCookie) }),
  };
}

const headerValue = /^[\t\x20-\x7e\x80-\xff]*$/;

/** The headers under lower-case names. One that no host can write fails here, before the answer is handed over. */
function checked(headers: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => {
      if (!isToken(name) || !headerValue.test(value)) {
        throw new TypeError(`Header '${name}' has a name or value that HTTP does not take.`);
      }
      return [name.toLowerCase(), value];
    }),
  );
}

function attachment(name: string): string {
  // The plain form is for clients that do not read the encoded one.
  const plain = name.replace(/[^\x20-\x7e]|["\\%]/g, "_");
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${plain}"; filename*=UTF-8''${encoded}`;
}

function contentHeaders(content: Blob | ReadableStream<Uint8Array>, download: string | undefined) {
  return {
    "content-type": (content instanceof Blob && content.type) || "application/octet-stream",
    // The bytes may be a user's: a browser must not guess that they are a page.
    "x-content-type-options": "nosniff",
    ...(download === undefined ? {} : { "content-disposition": attachment(download) }),
    ...(content instanceof Blob ? { "content-length": String(content.size), "accept-ranges": "bytes" } : {}),
  };
}

/** The answer `respond` describes, before the request's own conditions. */
function described(route: { readonly name: string; readonly status: number }, response: RouteResponse): RestResponse {
  const { body, content, download } = response;
  const empty = body === undefined && content === undefined;
  const status = response.status ?? (empty ? 204 : route.status);
  if (!Number.isInteger(status) || status < 200 || status > 399) {
    throw new TypeError(`REST route '${route.name}' responded with a status that is neither 2xx nor 3xx.`);
  }
  if (body !== undefined && content !== undefined) {
    throw new TypeError(`REST route '${route.name}' responded with both a body and content.`);
  }
  if (!empty && (status === 204 || status === 205)) {
    throw new TypeError(`REST route '${route.name}' responded with ${status}, which has no body or content.`);
  }
  const answer =
    content !== undefined
      ? { status, headers: contentHeaders(content, download), body: content }
      : empty
        ? { status }
        : json(status, body);
  const complete = withHead(answer, response);
  if (status >= 300 && complete.headers?.location === undefined) {
    throw new TypeError(`REST route '${route.name}' redirected without a location header.`);
  }
  return complete;
}

/** JSON the route lets a client keep gets a validator, so that the client need not receive it again unchanged. */
function validated(response: RestResponse): RestResponse {
  const { headers = {}, body } = response;
  const policy = headers["cache-control"];
  if (typeof body !== "string" || policy === undefined || /\bno-store\b/i.test(policy) || "etag" in headers) {
    return response;
  }
  // Weak, since a proxy may compress the answer.
  const etag = `W/"${createHash("sha256").update(body).digest("base64url")}"`;
  return { ...response, headers: { ...headers, etag } };
}

/** They describe the content, which an unchanged answer leaves out. */
const contentFields = new Set(["content-type", "content-length"]);

const opaque = (etag: string): string => etag.replace(/^W\//, "");

function isUnchanged(conditions: RestHeaders, headers: Readonly<Record<string, string>>): boolean {
  const known = conditions.get("if-none-match") ?? undefined;
  const { etag } = headers;
  if (known !== undefined) {
    return (
      etag !== undefined &&
      (known.trim() === "*" || (known.match(/(?:W\/)?"[^"]*"/g) ?? []).map(opaque).includes(opaque(etag)))
    );
  }
  const modified = Date.parse(headers["last-modified"] ?? "");
  return modified <= Date.parse(conditions.get("if-modified-since") ?? "");
}

/** The one range a request asks for; several, or a malformed one, are ignored, which answers everything. */
function rangeOf(header: string, size: number): { readonly start: number; readonly end: number } | undefined {
  const [, first = "", last = ""] = /^bytes=(\d*)-(\d*)$/.exec(header.trim()) ?? [];
  if (first === "" && last === "") {
    return undefined;
  }
  if (first === "") {
    return { start: Number(last) === 0 ? size : Math.max(size - Number(last), 0), end: size };
  }
  if (last !== "" && Number(last) < Number(first)) {
    return undefined;
  }
  return { start: Number(first), end: last === "" ? size : Math.min(Number(last) + 1, size) };
}

/** A client resumes only what it began: its `If-Range` names the version it has. */
function resumes(conditions: RestHeaders, { etag, "last-modified": modified }: Readonly<Record<string, string>>) {
  const version = conditions.get("if-range") ?? undefined;
  return version === undefined || (version === etag && !etag.startsWith("W/")) || version === modified;
}

function partial(response: RestResponse, content: Blob, range: string): RestResponse {
  const found = rangeOf(range, content.size);
  if (found === undefined) {
    return response;
  }
  const { start, end } = found;
  if (start >= content.size) {
    return { status: 416, headers: { "content-range": `bytes */${content.size}` } };
  }
  return {
    ...response,
    status: 206,
    headers: {
      ...response.headers,
      "content-length": String(end - start),
      "content-range": `bytes ${start}-${end - 1}/${content.size}`,
    },
    body: content.slice(start, end),
  };
}

/** Lets go of the source of content that is not sent. How it ends changes nothing about the answer. */
async function release(content: RestResponse["body"]): Promise<void> {
  if (content instanceof ReadableStream) {
    await content.cancel().catch(() => undefined);
  }
}

async function withoutContent(response: RestResponse): Promise<RestResponse> {
  const { body, ...rest } = response;
  await release(body);
  return rest;
}

/** The answer of a route that describes its own, to the request's validators, range and method. */
export async function respondWith(
  route: { readonly name: string; readonly status: number },
  answer: RouteResponse,
  request: ResponseConditions,
): Promise<RestResponse> {
  const { method, headers: conditions } = request;
  const reads = method === "GET" || method === "HEAD";
  let complete: RestResponse;
  try {
    complete = described(route, answer);
  } catch (error) {
    await release(answer.content);
    throw error;
  }
  if (!reads || complete.status !== 200) {
    return complete;
  }

  const response = validated(complete);
  const { headers = {}, body } = response;
  if (isUnchanged(conditions, headers)) {
    const { headers: _content, ...rest } = await withoutContent(response);
    const kept = Object.entries(headers).filter(([name]) => !contentFields.has(name));
    return { ...rest, status: 304, headers: Object.fromEntries(kept) };
  }
  if (method === "HEAD") {
    // Every host leaves out the text of a HEAD answer itself, and measures it first.
    return typeof body === "string" ? response : withoutContent(response);
  }
  const range = conditions.get("range") ?? undefined;
  return range !== undefined && body instanceof Blob && resumes(conditions, headers)
    ? partial(response, body, range)
    : response;
}
