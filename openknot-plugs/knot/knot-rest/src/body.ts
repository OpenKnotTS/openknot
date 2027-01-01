import { RestBodyError } from "./errors.ts";
import type { RestHeaders } from "./routes.ts";

/** How a route takes its body: parsed JSON, the fields and files of a form, or its bytes as they arrive. */
export type RestBody = "json" | "form" | "stream";

/** The body of a `stream` route, which reads it itself. */
export interface RestUpload {
  /** The bytes as they arrive; it fails once they exceed the route's limit, which then answers 413. */
  readonly content: ReadableStream<Uint8Array>;
  /** The declared media type, `application/octet-stream` without one. */
  readonly type: string;
  /** The declared length in bytes, unknown for a client that sends chunks. */
  readonly size?: number | undefined;
}

const jsonContentType = /^application\/json\s*(;|$)/i;
const formContentType = /^(multipart\/form-data|application\/x-www-form-urlencoded)\s*(;|$)/i;

type Chunks = AsyncIterable<Uint8Array> | null;

const tooLarge = () => RestBodyError(413, "The body is too large.");

function declaredSize(headers: RestHeaders, limit: number): number | undefined {
  const declared = headers.get("content-length") ?? undefined;
  const size = declared === undefined ? undefined : Number(declared);
  if (size !== undefined && size > limit) {
    throw tooLarge();
  }
  return size;
}

async function* limited(chunks: Chunks, limit: number): AsyncGenerator<Uint8Array, void> {
  let size = 0;
  for await (const chunk of chunks ?? []) {
    size += chunk.byteLength;
    if (size > limit) {
      throw tooLarge();
    }
    yield chunk;
  }
}

/**
 * Reads a JSON body of at most `limit` bytes from the host's native byte stream, rejecting with `RestBodyError`
 * before a declared length above the limit is read and as soon as the bytes read exceed it.
 */
export async function readJsonBody(headers: RestHeaders, chunks: Chunks, limit: number): Promise<unknown> {
  if (!jsonContentType.test(headers.get("content-type") ?? "")) {
    throw RestBodyError(415, "The body must be application/json.");
  }
  declaredSize(headers, limit);
  // Decoded as it arrives; a streaming decoder keeps characters split across chunks whole.
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of limited(chunks, limit)) {
    text += decoder.decode(chunk, { stream: true });
  }
  text += decoder.decode();
  try {
    return JSON.parse(text);
  } catch {
    throw RestBodyError(400, "The body is not valid JSON.");
  }
}

/** The values of a query or a form by name; a repeated name has them all. */
export function valuesOf<T>(source: {
  keys(): Iterable<string>;
  getAll(name: string): T[];
}): Readonly<Record<string, T | readonly T[]>> {
  return Object.fromEntries(
    [...new Set(source.keys())].map((name) => {
      const all = source.getAll(name);
      return [name, all.length === 1 ? all[0]! : all];
    }),
  );
}

/** Reads a form of at most `limit` bytes, files included, which it keeps in memory. */
async function readFormBody(headers: RestHeaders, chunks: Chunks, limit: number): Promise<unknown> {
  const type = headers.get("content-type") ?? "";
  if (!formContentType.test(type)) {
    throw RestBodyError(415, "The body must be a form.");
  }
  declaredSize(headers, limit);
  const parts: Uint8Array<ArrayBuffer>[] = [];
  for await (const chunk of limited(chunks, limit)) {
    parts.push(chunk as Uint8Array<ArrayBuffer>);
  }
  let form: FormData;
  try {
    form = await new Response(new Blob(parts), { headers: { "content-type": type } }).formData();
  } catch {
    throw RestBodyError(400, "The body is not a valid form.");
  }
  return valuesOf<string | File>(form);
}

/** Hands the body over unread; `refused` tells that the route read past the limit, whatever its failure becomes. */
function uploadOf(headers: RestHeaders, chunks: Chunks, limit: number, refused: (error: unknown) => void): RestUpload {
  const size = declaredSize(headers, limit);
  const source = limited(chunks, limit);
  return {
    type: headers.get("content-type") ?? "application/octet-stream",
    size,
    content: new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            const { done, value } = await source.next();
            if (done === true) {
              controller.close();
            } else {
              controller.enqueue(value);
            }
          } catch (error) {
            if (RestBodyError.is(error)) {
              refused(error);
            }
            controller.error(error);
          }
        },
        async cancel() {
          await source.return();
        },
      },
      { highWaterMark: 0 },
    ),
  };
}

/** What a route asks of its adapter's body. */
export interface RestBodyRequest {
  readonly type: RestBody;
  /** The route's own limit in bytes, instead of the adapter's. */
  readonly maxBodySize: number | undefined;
  readonly refused: (error: unknown) => void;
}

export async function readBody(
  { type, maxBodySize, refused }: RestBodyRequest,
  headers: RestHeaders,
  chunks: Chunks,
  adapterLimit: number,
): Promise<unknown> {
  const limit = maxBodySize ?? adapterLimit;
  switch (type) {
    case "json":
      return readJsonBody(headers, chunks, limit);
    case "form":
      return readFormBody(headers, chunks, limit);
    case "stream":
      return uploadOf(headers, chunks, limit, refused);
  }
}
