import type { CorsRequest } from "./index.ts";
import { config } from "@openknot-ts/wire";
import { z } from "zod";

/** The entries of a setting that names several, separated by commas. */
export const list = z.string().transform((value) =>
  value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== ""),
);

/** A browser sends scheme, host and port only, so any other form would never match. */
export const originForm = /^[a-z][a-z\d+.-]*:\/\/[^/\sA-Z]+$/;

/** The other origins whose pages may write, such as a front end on its own subdomain. */
export const httpOriginConfig = config({
  HTTP_TRUSTED_ORIGINS: list
    .pipe(z.array(z.string().regex(originForm, "must look like https://app.example.com")))
    .default([]),
});

const safeMethods = new Set<string | undefined>(["GET", "HEAD"]);

/**
 * Whether a page of another origin made a browser send this write, whose cookies then say nothing about its author. A
 * browser names the page's relation in `Sec-Fetch-Site`, or its origin; a client that sends neither is no browser. A
 * WebSocket may carry writes whatever its handshake's method is, so it has none here.
 */
export function isForged({ method, header }: CorsRequest, trusted: readonly string[]): boolean {
  if (safeMethods.has(method)) {
    return false;
  }
  const origin = header("origin") ?? undefined;
  if (origin !== undefined && trusted.includes(origin)) {
    return false;
  }
  const site = header("sec-fetch-site") ?? undefined;
  if (site !== undefined) {
    return site !== "same-origin" && site !== "none";
  }
  return origin !== undefined && origin.split("://")[1] !== header("host");
}
