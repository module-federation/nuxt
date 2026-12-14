import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  cp,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../..",
);

export async function createNuxtFixture(app, config = {}) {
  const layer = resolve(repoRoot, "apps", app);
  const root = await mkdtemp(join(layer, ".nuxt-mf-test-"));
  const appDir = existsSync(resolve(layer, "app"))
    ? resolve(layer, "app")
    : resolve(repoRoot, "apps", app.replace(/-rspack$/, ""), "app");
  await cp(appDir, resolve(root, "app"), { recursive: true });
  const source = `export default ${JSON.stringify(
    { extends: [layer], srcDir: resolve(root, "app"), ...config },
    null,
    2,
  )};\n`;
  await writeFile(resolve(root, "nuxt.config.mjs"), source);
  return root;
}

export function nuxtCliPath(app) {
  return resolve(repoRoot, "apps", app, "node_modules/nuxt/bin/nuxt.mjs");
}

export async function assertPublishedSsrExposeGraph(
  publicRoot,
  buildLabel,
  entryFile = "remoteEntry.ssr.js",
  base = "",
  allowBundledBrowserRuntime = false,
) {
  const entryPath = resolve(publicRoot, base, entryFile);
  assert.ok(existsSync(entryPath), `${buildLabel} SSR entry is missing`);

  const graph = await readRelativeModuleGraph(publicRoot, entryPath);
  const source = [...graph.values()].join("\n");
  const exposedModules = [];
  for (const [path, moduleSource] of graph) {
    if (
      !/Object\.defineProperty\([^,]+,\s*["']__esModule["']|Object\.defineProperties\([^,]+,\s*\{[^}]*\b__esModule:/.test(
        moduleSource,
      )
    ) {
      continue;
    }

    const rspackExposeChunks = findRspackExposeChunkSpecifiers(moduleSource);
    for (const specifier of findModuleImports(moduleSource)) {
      if (!specifier.startsWith(".")) continue;
      if (
        rspackExposeChunks.size > 0 &&
        !rspackExposeChunks.has(specifier.replace(/[?#].*$/, ""))
      ) {
        continue;
      }

      const importedPath = await realpath(
        resolve(dirname(path), specifier.replace(/[?#].*$/, "")),
      );
      const exposedSource = graph.get(importedPath);
      if (exposedSource) exposedModules.push([importedPath, exposedSource]);
    }
  }
  assert.ok(
    exposedModules.length > 0,
    `${buildLabel} SSR entry does not reach any exposed modules`,
  );
  for (const [path] of exposedModules) {
    const exposedGraphSource = (
      await readRelativeSourcesFromGraph(graph, path)
    ).join("\n");
    assert.match(
      exposedGraphSource,
      /__ssrInlineRender|ssrRender(?:Attrs|Component)/,
      `${buildLabel} expose ${relative(publicRoot, path)} is not server-transformed`,
    );
    if (!allowBundledBrowserRuntime) {
      assert.doesNotMatch(
        exposedGraphSource,
        /document\.createElement/,
        `${buildLabel} expose ${relative(publicRoot, path)} is browser-transformed`,
      );
    }
  }
  if (!allowBundledBrowserRuntime) {
    assert.doesNotMatch(
      source,
      /document\.createElement/,
      `${buildLabel} SSR entry reaches a browser-transformed expose`,
    );
  }
  assert.doesNotMatch(
    source,
    /(?:\/\/|\/\*)[#@]\s*sourceMappingURL=/,
    `${buildLabel} SSR graph references unpublished source maps`,
  );
  assert.doesNotMatch(
    source,
    /__mf_ssr_expose/,
    `${buildLabel} SSR graph leaked its internal bundling query`,
  );
  for (const [path, moduleSource] of graph) {
    for (const specifier of findModuleImports(moduleSource)) {
      assert.equal(
        isNonPortableModuleSpecifier(specifier),
        false,
        `${buildLabel} SSR graph contains non-portable import ${JSON.stringify(specifier)} in ${relative(publicRoot, path)}`,
      );
    }
  }
}

function findRspackExposeChunkSpecifiers(source) {
  const marker = "__webpack_require__.initializeExposesData";
  const start = source.indexOf(marker);
  if (start < 0) return new Set();

  const end = source.indexOf("// webpack/runtime/module_chunk_loading", start);
  const exposeRuntime = source.slice(start, end < 0 ? undefined : end);
  return new Set(
    [
      ...exposeRuntime.matchAll(
        /__webpack_require__\.e\((['\"]?)([^)'\"]+)\1\)/g,
      ),
    ].map(([, , chunkId]) => `./${chunkId}.mjs`),
  );
}

async function readRelativeSourcesFromGraph(graph, entryPath) {
  const pending = [entryPath];
  const visited = new Set();
  const sources = [];

  while (pending.length > 0) {
    const path = pending.pop();
    if (visited.has(path)) continue;
    visited.add(path);

    const source = graph.get(path);
    if (!source) continue;
    sources.push(source);

    for (const specifier of findModuleImports(source)) {
      if (!specifier.startsWith(".")) continue;
      const importedPath = await realpath(
        resolve(dirname(path), specifier.replace(/[?#].*$/, "")),
      );
      if (graph.has(importedPath)) pending.push(importedPath);
    }
  }

  return sources;
}

export async function assertManifestAssetsExist(publicRoot, base = "") {
  const manifestPath = resolve(publicRoot, base, "mf-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const assets = [
    ...collectManifestAssets(manifest.exposes, "expose"),
    ...collectManifestAssets(manifest.shared, "shared"),
  ];

  for (const { asset, label } of assets) {
    assert.equal(
      typeof asset,
      "string",
      `manifest ${label} asset is not a string`,
    );
    const assetPath = resolve(dirname(manifestPath), asset);
    assert.ok(
      isWithinDirectory(assetPath, publicRoot),
      `manifest ${label} asset escaped the public root: ${asset}`,
    );
    assert.ok(
      existsSync(assetPath),
      `manifest ${label} asset is missing: ${asset}`,
    );
  }

  return {
    expose: assets.filter(({ kind }) => kind === "expose").length,
    shared: assets.filter(({ kind }) => kind === "shared").length,
  };
}

function collectManifestAssets(entries, kind) {
  if (!Array.isArray(entries)) return [];

  return entries.flatMap((entry, index) => {
    const name = entry?.name ?? entry?.path ?? `#${index}`;
    const label = `${kind} ${JSON.stringify(name)}`;

    return ["js", "css"].flatMap((type) =>
      ["sync", "async"].flatMap((loadType) =>
        (entry?.assets?.[type]?.[loadType] || []).map((asset) => ({
          asset,
          kind,
          label,
        })),
      ),
    );
  });
}

export async function readRelativeModuleGraph(publicRoot, entryPath) {
  const resolvedPublicRoot = await realpath(publicRoot);
  const pending = [await realpath(entryPath)];
  const sources = new Map();

  while (pending.length > 0) {
    const path = pending.pop();
    if (sources.has(path)) continue;

    assert.ok(
      isWithinDirectory(path, resolvedPublicRoot),
      `module graph escaped the public root: ${path}`,
    );
    const source = await readFile(path, "utf8");
    sources.set(path, source);

    for (const specifier of findModuleImports(source)) {
      if (!specifier.startsWith(".")) continue;

      const cleanSpecifier = specifier.replace(/[?#].*$/, "");
      const importedPath = resolve(dirname(path), cleanSpecifier);
      assert.ok(
        isWithinDirectory(importedPath, resolvedPublicRoot),
        `module import escaped the public root: ${specifier}`,
      );
      assert.ok(
        existsSync(importedPath),
        `module import is missing: ${relative(resolvedPublicRoot, importedPath)}`,
      );

      const resolvedImport = await realpath(importedPath);
      assert.ok(
        isWithinDirectory(resolvedImport, resolvedPublicRoot),
        `module import resolves outside the public root: ${specifier}`,
      );
      if (!sources.has(resolvedImport)) pending.push(resolvedImport);
    }
  }

  return sources;
}

function findModuleImports(source) {
  const imports = new Set();
  const patterns = [
    /\bimport\s*\(\s*(["'])([^"']+)\1\s*\)/g,
    /\bimport(?!\s*\()\s*(?:[^"'`;]*?\bfrom\s*)?(["'])([^"']+)\1/g,
    /\bexport\s+[^"'`;]*?\bfrom\s*(["'])([^"']+)\1/g,
  ];

  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) imports.add(match[2]);
  }

  return imports;
}

function isNonPortableModuleSpecifier(specifier) {
  return (
    specifier.startsWith("/") ||
    specifier.startsWith("\\\\") ||
    /^[a-zA-Z]:[\\/]/.test(specifier) ||
    /^file:/i.test(specifier)
  );
}

function isWithinDirectory(path, directory) {
  const relativePath = relative(directory, path);
  return (
    relativePath === "" ||
    (!isAbsolute(relativePath) &&
      relativePath !== ".." &&
      !relativePath.startsWith("../") &&
      !relativePath.startsWith("..\\"))
  );
}

export async function walkFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await walkFiles(path)));
    if (entry.isFile()) files.push(path);
  }
  return files;
}

export function serverEnv(env = {}) {
  return {
    ...process.env,
    HOST: "127.0.0.1",
    NODE_OPTIONS: [process.env.NODE_OPTIONS, "--dns-result-order=ipv4first"]
      .filter(Boolean)
      .join(" "),
    ...env,
  };
}

// `app` is an app name under apps/ or an absolute app root.
export function startNitro(app, port, cwd) {
  const appRoot = isAbsolute(app) ? app : resolve(repoRoot, `apps/${app}`);
  const entry = resolve(appRoot, ".output/server/index.mjs");
  assert.ok(existsSync(entry), `${app} server output is missing`);

  const child = spawn(process.execPath, [entry], {
    cwd: cwd || dirname(entry),
    env: serverEnv({ NODE_ENV: "production", PORT: String(port) }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.output = "";

  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => {
      child.output = `${child.output}${chunk}`.slice(-12_000);
    });
  }

  return child;
}

const useProcessGroup = process.platform !== "win32";
const processGroups = new WeakSet();

export function startNuxtDev(app, port, cwd) {
  const appRoot = cwd || resolve(repoRoot, `apps/${app}`);
  const cliArgs = [nuxtCliPath(app), "dev"];
  if (cwd) cliArgs.push(cwd);
  cliArgs.push("--host", "127.0.0.1", "--port", String(port));

  const child = spawn(process.execPath, cliArgs, {
    cwd: appRoot,
    env: serverEnv({ NODE_ENV: "development" }),
    // Nuxt dev forks workers (including the MF dts dev worker) that inherit
    // these pipes. Give them a process group so stopProcess can signal them
    // all; an orphaned worker keeps the pipes open and the test file alive.
    detached: useProcessGroup,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (useProcessGroup) processGroups.add(child);
  child.output = "";

  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => {
      child.output = `${child.output}${chunk}`.slice(-12_000);
    });
  }

  return child;
}

export async function waitForResponse(url, child, predicate = () => true) {
  const deadline = Date.now() + 20_000;
  let lastError;
  let lastResponse;

  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      assert.fail(
        `server exited with code ${child.exitCode} and signal ${child.signalCode} while waiting for ${url}\n${child.output}`,
      );
    }

    try {
      const response = await fetch(url, {
        cache: "no-store",
        signal: AbortSignal.timeout(2_000),
      });
      lastResponse = { body: await response.text(), status: response.status };
      if (predicate(lastResponse)) return lastResponse;
    } catch (error) {
      lastError = error;
    }

    await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
  }

  assert.fail(
    [
      `timed out waiting for ${url}`,
      lastResponse ? `last status: ${lastResponse.status}` : undefined,
      lastError ? `last error: ${lastError.message}` : undefined,
      child.output,
    ]
      .filter(Boolean)
      .join("\n"),
  );
}

export async function isReachable(url) {
  try {
    await fetch(url, { signal: AbortSignal.timeout(500) });
    return true;
  } catch {
    return false;
  }
}

export async function getFreePort() {
  const server = createServer();
  server.unref();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { port } = address;
  server.close();
  await once(server, "close");
  return port;
}

export async function stopProcess(child) {
  const ownsGroup = processGroups.has(child);
  if (hasExited(child) && !ownsGroup) return;

  signalProcess(child, "SIGTERM", ownsGroup);
  if (!hasExited(child)) {
    let forceKillTimer;
    await Promise.race([
      once(child, "exit"),
      new Promise(
        (resolveDelay) => (forceKillTimer = setTimeout(resolveDelay, 3_000)),
      ),
    ]);
    clearTimeout(forceKillTimer);
  }

  // Also reap group members that outlived the leader or ignored SIGTERM.
  signalProcess(child, "SIGKILL", ownsGroup);
  if (!hasExited(child)) await once(child, "exit");
}

function hasExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

function signalProcess(child, signal, group) {
  if (!group) {
    if (!hasExited(child)) child.kill(signal);
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

export async function runCommand(command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: repoRoot,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => {
      output = `${output}${chunk}`.slice(-20_000);
    });
  }

  const [exitCode] = await once(child, "exit");
  assert.equal(exitCode, 0, `${command} ${args.join(" ")} failed\n${output}`);
}
