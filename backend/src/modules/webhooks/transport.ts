import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockedDestinationError, checkUrl, pinnedLookup, systemResolver } from "./destination.ts";
import type { DestinationPolicy, Resolver } from "./destination.ts";

// Lecture 30: ONE bounded outbound POST. Never follows redirects, never reads more than a small part of
// the response, and gives up after `timeoutMs` in total (connect + send + headers + body).

export type SendResult =
  | { kind: "response"; status: number; retryAfterSec: number | undefined }
  | { kind: "error"; error: "blocked" | "timeout" | "network" };

export interface TransportOptions {
  policy: DestinationPolicy;
  timeoutMs: number;
  resolver?: Resolver;
}

export type Transport = (url: string, body: Buffer, headers: Record<string, string>) => Promise<SendResult>;

const MAX_RESPONSE_BYTES = 4 * 1024;

export function createHttpTransport(opts: TransportOptions): Transport {
  const lookup = pinnedLookup(opts.policy, opts.resolver ?? systemResolver);
  return (rawUrl, body, headers) =>
    new Promise<SendResult>((resolve) => {
      const checked = checkUrl(rawUrl, opts.policy);
      if (!checked.ok) return resolve({ kind: "error", error: "blocked" });
      const url = checked.url;
      let settled = false;
      const done = (r: SendResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(r);
      };
      const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(
        url,
        {
          method: "POST",
          headers: { ...headers, "Content-Length": String(body.length) },
          lookup: lookup as never, // typed loosely by @types/node; behavior documented in destination.ts
          agent: false, // a fresh connection: no pooled socket that was resolved under another answer
        },
        (res) => {
          let seen = 0;
          res.on("data", (chunk: Buffer) => {
            seen += chunk.length;
            if (seen > MAX_RESPONSE_BYTES) res.destroy(); // the body is not used; don't let it grow
          });
          const ra = res.headers["retry-after"];
          const retryAfterSec = typeof ra === "string" && /^\d{1,6}$/.test(ra) ? Number(ra) : undefined;
          const finish = () => done({ kind: "response", status: res.statusCode ?? 0, retryAfterSec });
          res.on("end", finish);
          res.on("close", finish);
          res.on("error", finish);
        },
      );
      const timer = setTimeout(() => {
        req.destroy();
        done({ kind: "error", error: "timeout" });
      }, opts.timeoutMs);
      req.on("error", (err) => done({ kind: "error", error: err instanceof BlockedDestinationError ? "blocked" : "network" }));
      req.end(body);
    });
}
