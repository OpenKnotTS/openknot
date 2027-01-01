import type { FastifyPlugin } from "@openknot-ts/fastify-server";
import { fastifyPlugins } from "@openknot-ts/fastify-server";
import { restNodeAnswer } from "@openknot-ts/knot-rest";
import type { RestBodyOptions } from "@openknot-ts/knot-rest";
import { providePlugs, unit } from "@openknot-ts/wire";
import type { Requirements } from "@openknot-ts/wire";
import { Readable } from "node:stream";

/** A native plugin for the Fastify host serving the selected REST routes; other plugins' own routes take precedence. */
export function fastifyRestPlugin<const R extends Requirements = {}>(
  options: RestBodyOptions<R> = {} as RestBodyOptions<R>,
) {
  return unit({
    provides: fastifyPlugins,
    requirements: { answer: restNodeAnswer(options) },
    factory:
      ({ answer }): FastifyPlugin =>
      async (instance) => {
        // The router reads a body only for routes that take one, under its own limit, so Fastify leaves the stream unread.
        instance.removeAllContentTypeParsers();
        instance.addContentTypeParser("*", (_request, _payload, done) => done(null));
        instance.all("/*", async (request, reply) => {
          const { status, headers, cookies, body } = await answer(request.raw, reply.raw);
          if (reply.sent && body instanceof Readable) {
            body.destroy();
          }
          return reply
            .code(status)
            .headers({ ...headers, ...(cookies === undefined ? {} : { "set-cookie": [...cookies] }) })
            .send(body);
        });
      },
  });
}
export const restFastifyPlugin = fastifyRestPlugin();

/** Opt-in REST protocol for the Fastify host; the selected routes join through the router it requires. */
export const restFastify = providePlugs([restFastifyPlugin]);
