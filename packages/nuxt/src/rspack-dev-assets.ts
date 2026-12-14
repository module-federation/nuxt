import type { Nuxt } from "@nuxt/schema";
import type { IncomingMessage, ServerResponse } from "node:http";
import { posix } from "node:path";
import {
  resolveFederationAssetFileNames,
  resolveRemoteEntryFileName,
  resolveSsrRemoteEntryFileName,
} from "./federation-paths";
import { normalizeBase, type ModuleOptions } from "./options";
import { findModuleSpecifiers } from "./server-output-portability";

interface DevEvent {
  node?: { req: IncomingMessage; res: ServerResponse };
  runtime?: { node?: { req: IncomingMessage; res: ServerResponse } };
}

type DevHandler = (event: DevEvent) => unknown;

/** Serve emitted federation assets before Nuxt's same-origin dev guard. */
export function registerRspackDevAssets(nuxt: Nuxt, options: ModuleOptions) {
  if (!nuxt.options.dev) return;

  const assetsPrefix = normalizeBase(
    posix.join(nuxt.options.app.baseURL, nuxt.options.app.buildAssetsDir),
  );
  const publicBase = normalizeBase(options.base);
  const federationFiles = resolveFederationAssetFileNames(options);
  const ssrEntryFile = resolveSsrRemoteEntryFileName(
    resolveRemoteEntryFileName(options),
  );
  let clientAssets = new Map<string, string | Uint8Array>();
  let ssrAssets = new Map<string, string | Uint8Array>();

  nuxt.hook("rspack:compile", ({ name, compiler }) => {
    if (name !== "client" && name !== "server") return;
    compiler.hooks.thisCompilation.tap(
      "NuxtFederationDevAssets",
      (compilation) => {
        compilation.hooks.processAssets.tap(
          {
            name: "NuxtFederationDevAssets",
            stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_REPORT,
          },
          () => {
            const assets = new Map<string, string | Uint8Array>(
              compilation
                .getAssets()
                .map(({ name, source }) => [name, source.source()]),
            );
            // Nuxt 4.7 no longer serves the server compiler's output in dev,
            // so publish the SSR remote entry and the chunks it reaches.
            const served =
              name === "server"
                ? collectSsrEntryGraph(assets, ssrEntryFile)
                : assets;
            const prefixed = new Map(
              [...served].map(([file, source]) => [
                posix.join(assetsPrefix, file),
                source,
              ]),
            );
            if (name === "server") ssrAssets = prefixed;
            else clientAssets = prefixed;
          },
        );
      },
    );
  });

  // Nitro registers its setter after modules finish. A beforeEach hook wraps
  // the builder's handler before that setter receives it, regardless of order.
  const removeHook = nuxt.hooks.beforeEach((event) => {
    if ((event.name as string) !== "server:devHandler") return;
    const args = event.args as unknown[];
    const handler = args[0];
    if (typeof handler !== "function") return;
    args[0] = (request: DevEvent) => {
      const node = request.runtime?.node || request.node;
      if (!node) return (handler as DevHandler)(request);
      const method = node.req.method || "GET";
      if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
        return (handler as DevHandler)(request);
      }
      let pathname: string;
      let query: string;
      try {
        const requestUrl = new URL(node.req.url || "/", "http://nuxt.local");
        pathname = decodeURIComponent(requestUrl.pathname);
        query = requestUrl.search;
      } catch {
        return (handler as DevHandler)(request);
      }

      const federationFile = federationFiles.find(
        (file) => pathname === posix.join(publicBase, file),
      );
      if (federationFile && !pathname.startsWith(`${assetsPrefix}/`)) {
        node.res.statusCode = method === "OPTIONS" ? 204 : 307;
        node.res.setHeader("Access-Control-Allow-Origin", "*");
        node.res.setHeader(
          "Location",
          `${posix.join(assetsPrefix, federationFile)}${query}`,
        );
        node.res.end();
        return Symbol.for("h3.handled");
      }

      const source = clientAssets.get(pathname) ?? ssrAssets.get(pathname);
      if (source === undefined) return (handler as DevHandler)(request);

      node.res.statusCode = method === "OPTIONS" ? 204 : 200;
      node.res.setHeader("Access-Control-Allow-Origin", "*");
      node.res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
      node.res.setHeader("Cache-Control", "no-store");
      node.res.setHeader("Content-Type", contentType(pathname));
      node.res.end(method === "GET" ? source : undefined);
      return Symbol.for("h3.handled");
    };
  });
  nuxt.hook("close", removeHook);
}

function collectSsrEntryGraph(
  assets: Map<string, string | Uint8Array>,
  entryFile: string,
) {
  const graph = new Map<string, string | Uint8Array>();
  const pending = [entryFile];

  while (pending.length > 0) {
    const fileName = pending.pop()!;
    const source = assets.get(fileName);
    if (source === undefined || graph.has(fileName)) continue;

    graph.set(fileName, source);
    const code =
      typeof source === "string" ? source : Buffer.from(source).toString();
    for (const specifier of findModuleSpecifiers(code)) {
      if (!specifier.startsWith(".")) continue;
      pending.push(
        posix.normalize(
          posix.join(posix.dirname(fileName), specifier.replace(/[?#].*$/, "")),
        ),
      );
    }
  }

  return graph;
}

function contentType(path: string) {
  switch (posix.extname(path)) {
    case ".js":
    case ".mjs":
    case ".cjs":
      return "text/javascript; charset=utf-8";
    case ".json":
    case ".map":
      return "application/json; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".wasm":
      return "application/wasm";
    default:
      return "application/octet-stream";
  }
}
