import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse } from "yaml";

// Lecture 29: the contract checker. It reads docs/api/openapi.yaml (the contract, written
// independently of the code) and judges a REAL HTTP response against it: the status must be
// documented for that operation, the media type must match, declared headers must be present,
// and the JSON body must satisfy the documented JSON Schema (2020-12 dialect, as OpenAPI 3.1 uses).
// It validates observed behavior only; it never changes what the server sends.

export const SPEC_PATH = fileURLToPath(new URL("../../docs/api/openapi.yaml", import.meta.url));

type Json = Record<string, any>;
export const spec: Json = parse(readFileSync(SPEC_PATH, "utf8"));

const ajv = new Ajv2020({ strict: false, allErrors: true });
(addFormats as unknown as (a: typeof ajv) => void)(ajv);
ajv.addSchema(spec, "spec");

// Follow a local $ref ("#/components/responses/X") inside the spec.
function deref(node: Json): Json {
  let cur = node;
  while (typeof cur?.["$ref"] === "string") {
    cur = (cur["$ref"] as string)
      .slice(2)
      .split("/")
      .reduce<Json>((acc, part) => acc[part.replace(/~1/g, "/").replace(/~0/g, "~")], spec);
  }
  return cur;
}

// Rewrite "#/..." refs so they resolve against the whole spec document, not the fragment.
function anchored(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(anchored);
  if (node && typeof node === "object") {
    return Object.fromEntries(
      Object.entries(node as Json).map(([k, v]) => [k, k === "$ref" && typeof v === "string" && v.startsWith("#/") ? `spec${v}` : anchored(v)]),
    );
  }
  return node;
}

const compiled = new Map<string, ValidateFunction>();
function validator(key: string, schema: Json): ValidateFunction {
  let v = compiled.get(key);
  if (!v) {
    v = ajv.compile(anchored(schema) as object);
    compiled.set(key, v);
  }
  return v;
}

export interface Expect {
  method: "get" | "post" | "put" | "patch" | "delete";
  path: string; // the TEMPLATE exactly as written in the spec, e.g. "/api/v1/events/{id}"
  status: number;
}

// Returns the parsed body (undefined for an empty body). Throws, with the reason, on any mismatch.
export async function conforms(res: Response, e: Expect): Promise<unknown> {
  const op = spec["paths"]?.[e.path]?.[e.method];
  if (!op) throw new Error(`contract: ${e.method.toUpperCase()} ${e.path} is not documented`);
  const documented = op.responses?.[String(e.status)];
  if (!documented) {
    throw new Error(`contract: ${e.method.toUpperCase()} ${e.path} does not document status ${e.status} (documented: ${Object.keys(op.responses).join(", ")})`);
  }
  if (res.status !== e.status) throw new Error(`contract: expected status ${e.status}, server sent ${res.status}`);

  const response = deref(documented);
  for (const [name, header] of Object.entries<Json>(response.headers ?? {})) {
    void header;
    if (!res.headers.has(name)) throw new Error(`contract: documented header "${name}" is missing`);
  }

  const text = await res.text();
  const content: Json | undefined = response.content;
  if (!content) {
    if (text !== "") throw new Error(`contract: ${e.status} is documented as empty but a body was sent`);
    return undefined;
  }
  const mediaType = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  const media = content[mediaType];
  if (!media) throw new Error(`contract: media type "${mediaType}" is not documented (documented: ${Object.keys(content).join(", ")})`);
  const body: unknown = JSON.parse(text);
  const key = `${e.method} ${e.path} ${e.status}`;
  const validate = validator(key, media.schema);
  if (!validate(body)) throw new Error(`contract: body violates the schema for ${key}: ${ajv.errorsText(validate.errors)}`);
  return body;
}
