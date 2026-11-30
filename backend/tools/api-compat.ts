// Lecture 29: a deliberately small breaking-change check for docs/api/openapi.yaml.
// usage: tsx tools/api-compat.ts <baseline.yaml> <current.yaml>   (exit 1 when a breaking change is found)
//
// It detects, per operation: a removed path/operation or documented response status; a parameter
// that was added as required or became required; a request body that became required; a NEW required
// request property; a request type change or a stricter bound (minimum up, maximum down, minLength up,
// maxLength down); in responses, a removed property, a type change, or a widened enum.
// It does NOT detect: changes behind allOf/oneOf/anyOf branches beyond a merge of allOf, header and
// security changes, media-type removal, format/pattern changes, or semantic changes. For a full
// ruleset use a dedicated tool (for example oasdiff). The baseline is the reviewed contract.
import { readFileSync } from "node:fs";
import { parse } from "yaml";

type J = Record<string, any>;
const METHODS = ["get", "put", "post", "delete", "patch"];

function load(file: string): J {
  return parse(readFileSync(file, "utf8"));
}

function makeDeref(root: J) {
  const resolve = (n: any): any => {
    let cur = n;
    while (cur && typeof cur.$ref === "string") {
      cur = cur.$ref.slice(2).split("/").reduce((a: any, p: string) => a?.[p.replace(/~1/g, "/").replace(/~0/g, "~")], root);
    }
    return cur;
  };
  // Resolve $ref and fold allOf into one schema (properties and required merged).
  const schema = (n: any, seen = 0): any => {
    const s = resolve(n);
    if (!s || seen > 20) return s ?? {};
    if (!Array.isArray(s.allOf)) return s;
    const merged: J = { ...s, properties: { ...(s.properties ?? {}) }, required: [...(s.required ?? [])] };
    delete merged.allOf;
    for (const part of s.allOf) {
      const p = schema(part, seen + 1);
      Object.assign(merged.properties, p.properties ?? {});
      merged.required.push(...(p.required ?? []));
      if (p.type && !merged.type) merged.type = p.type;
    }
    return merged;
  };
  return { resolve, schema };
}

export function breakingChanges(base: J, cur: J): string[] {
  const out: string[] = [];
  const b = makeDeref(base);
  const c = makeDeref(cur);
  const typeOf = (s: J) => JSON.stringify(s.type ?? null);

  // direction "request": consumers SEND this, so stricter is breaking.
  // direction "response": consumers READ this, so fewer/other things are breaking.
  function compare(where: string, bs: any, cs: any, dir: "request" | "response", depth = 0): void {
    const x = b.schema(bs);
    const y = c.schema(cs);
    if (!x || !y || depth > 8) return;
    if (typeOf(x) !== typeOf(y)) out.push(`${where}: type ${typeOf(x)} -> ${typeOf(y)}`);
    if (dir === "request") {
      if (y.minimum !== undefined && (x.minimum === undefined || y.minimum > x.minimum)) out.push(`${where}: minimum tightened to ${y.minimum}`);
      if (y.maximum !== undefined && (x.maximum === undefined || y.maximum < x.maximum)) out.push(`${where}: maximum tightened to ${y.maximum}`);
      if (y.minLength !== undefined && (x.minLength === undefined || y.minLength > x.minLength)) out.push(`${where}: minLength tightened to ${y.minLength}`);
      if (y.maxLength !== undefined && (x.maxLength === undefined || y.maxLength < x.maxLength)) out.push(`${where}: maxLength tightened to ${y.maxLength}`);
      if (Array.isArray(y.enum) && Array.isArray(x.enum)) for (const v of x.enum) if (!y.enum.includes(v)) out.push(`${where}: enum value "${v}" no longer accepted`);
      for (const r of y.required ?? []) if (!(x.required ?? []).includes(r)) out.push(`${where}: property "${r}" is now required`);
    } else if (Array.isArray(y.enum) && Array.isArray(x.enum)) {
      for (const v of y.enum) if (!x.enum.includes(v)) out.push(`${where}: enum value "${v}" added to a response (strict clients may fail)`);
    }
    for (const [name, sub] of Object.entries<any>(x.properties ?? {})) {
      if (!(name in (y.properties ?? {}))) {
        if (dir === "response") out.push(`${where}: property "${name}" removed`);
        continue; // a removed request property is tolerated by clients that still send it only if the server ignores it
      }
      compare(`${where}.${name}`, sub, y.properties[name], dir, depth + 1);
    }
    if (x.items && y.items) compare(`${where}[]`, x.items, y.items, dir, depth + 1);
  }

  const mediaSchema = (content: J | undefined) => content?.["application/json"]?.schema;

  for (const [path, item] of Object.entries<J>(base.paths ?? {})) {
    for (const method of METHODS) {
      const bop = item[method];
      if (!bop) continue;
      const label = `${method.toUpperCase()} ${path}`;
      const cop = cur.paths?.[path]?.[method];
      if (!cop) {
        out.push(`${label}: operation removed`);
        continue;
      }
      const params = (it: J, op: J, d: ReturnType<typeof makeDeref>) =>
        new Map<string, J>([...(it.parameters ?? []), ...(op.parameters ?? [])].map((p: any) => d.resolve(p)).map((p: J) => [`${p.in}:${p.name}`, p]));
      const bp = params(item, bop, b);
      const cp = params(cur.paths[path], cop, c);
      for (const [k, p] of cp) {
        const was = bp.get(k);
        if (p.required && !was?.required) out.push(`${label}: parameter ${k} is now required`);
        if (was) compare(`${label} param ${k}`, was.schema ?? {}, p.schema ?? {}, "request");
      }
      const brb = b.resolve(bop.requestBody);
      const crb = c.resolve(cop.requestBody);
      if (crb?.required && !brb?.required) out.push(`${label}: request body is now required`);
      if (brb && crb) compare(`${label} request`, mediaSchema(brb.content), mediaSchema(crb.content), "request");
      for (const [status, resp] of Object.entries<J>(bop.responses ?? {})) {
        const cr = cop.responses?.[status];
        if (!cr) {
          out.push(`${label}: response ${status} removed`);
          continue;
        }
        const bc = b.resolve(resp).content;
        const cc = c.resolve(cr).content;
        if (bc && cc) compare(`${label} ${status}`, mediaSchema(bc), mediaSchema(cc), "response");
      }
    }
  }
  return out;
}

if (process.argv[1]?.endsWith("api-compat.ts")) {
  const [baseFile, curFile] = process.argv.slice(2);
  if (!baseFile || !curFile) {
    console.error("usage: tsx tools/api-compat.ts <baseline.yaml> <current.yaml>");
    process.exit(2);
  }
  const found = breakingChanges(load(baseFile), load(curFile));
  if (found.length === 0) {
    console.log("api-compat: no breaking changes against the baseline");
  } else {
    console.error(`api-compat: ${found.length} breaking change(s) against ${baseFile}:\n- ${found.join("\n- ")}`);
    console.error("If intentional: review it, then refresh the baseline with `npm run api:baseline` in the same PR.");
    process.exit(1);
  }
}
