import type { ModuleFederationOptions } from "@module-federation/vite";
import { satisfy } from "@module-federation/runtime/core";
import { useLogger, type useNuxt } from "@nuxt/kit";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import {
  isJsonObject,
  parseJsonObject,
  readString,
  readStringRecord,
  type JsonObject,
} from "./json.ts";
import type { RemoteSharedInfo } from "./remotes";

type Nuxt = ReturnType<typeof useNuxt>;
type SharedConfig = NonNullable<ModuleFederationOptions["shared"]>;

const DEFAULT_SHARED_PACKAGES = ["vue", "vue-router"] as const;

export function resolveSharedConfig(
  nuxt: Nuxt,
  configuredShared: ModuleFederationOptions["shared"],
): SharedConfig {
  if (configuredShared) return configuredShared;

  return Object.fromEntries(
    DEFAULT_SHARED_PACKAGES.map((packageName) => {
      const version = resolvePackageVersion(nuxt.options.rootDir, packageName);

      return [
        packageName,
        {
          singleton: true,
          ...(version ? { requiredVersion: version } : {}),
        },
      ];
    }),
  );
}

/**
 * Vite 1.25 defers named exports of a non-eager singleton until federation
 * init resolves. Nuxt evaluates `vue` and `vue-router` while the client entry
 * graph loads, then calls `createWebHistory` as hydration starts, so those
 * exports are still unset. Eager initialization publishes the local exports
 * during module evaluation. An explicit `eager` value is left untouched, and
 * `import: false` stays host-provided.
 */
export function withEagerVueSingletons(
  shared: ModuleFederationOptions["shared"],
): ModuleFederationOptions["shared"] {
  if (!isJsonObject(shared)) return shared;

  const next: JsonObject = { ...shared };
  let changed = false;

  for (const packageName of DEFAULT_SHARED_PACKAGES) {
    const config = next[packageName];
    if (
      !isJsonObject(config) ||
      config.import === false ||
      config.eager !== undefined
    ) {
      continue;
    }

    next[packageName] = { ...config, eager: true };
    changed = true;
  }

  return changed ? (next as SharedConfig) : shared;
}

export function getSharedPackageNames(
  shared: ModuleFederationOptions["shared"] | undefined,
) {
  if (Array.isArray(shared)) return new Set(shared);
  if (isJsonObject(shared)) return new Set(Object.keys(shared));

  return new Set<string>();
}

export function getLocallyProvidedSharedPackageNames(
  shared: ModuleFederationOptions["shared"] | undefined,
) {
  if (Array.isArray(shared)) return new Set(shared);
  if (!isJsonObject(shared)) return new Set<string>();

  return new Set(
    Object.entries(shared)
      .filter(
        ([, config]) => !(isJsonObject(config) && config.import === false),
      )
      .map(([packageName]) => packageName),
  );
}

export function getImportFalseSharedPackageNames(
  shared: ModuleFederationOptions["shared"] | undefined,
) {
  if (!isJsonObject(shared)) return new Set<string>();

  return new Set(
    Object.entries(shared)
      .filter(([, config]) => isJsonObject(config) && config.import === false)
      .map(([packageName]) => packageName),
  );
}

/**
 * `import: false` keeps a package out of the local federation bundle, but an
 * SSR remote still evaluates its bare import in the host process. Validate
 * that the host can provide that dependency before the server starts.
 */
export function validateImportFalseSharedPackages(
  rootDir: string,
  shared: ModuleFederationOptions["shared"] | undefined,
) {
  if (!isJsonObject(shared)) return;

  for (const [packageName, config] of Object.entries(shared)) {
    if (!isJsonObject(config) || config.import !== false) continue;

    const installedVersion = readInstalledPackageVersion(rootDir, packageName);
    if (!installedVersion) {
      throw new Error(
        `[module-federation] Shared dependency "${packageName}" is configured with import:false and must be installed in the host application for SSR. Install it in ${rootDir}.`,
      );
    }

    const requiredVersion = readString(config, "requiredVersion");
    if (!requiredVersion) continue;

    if (!satisfy(installedVersion, requiredVersion)) {
      throw new Error(
        `[module-federation] Shared dependency "${packageName}" is configured with import:false and requires version "${requiredVersion}", but the host provides "${installedVersion}".`,
      );
    }
  }
}

/**
 * Native SSR externals use the host's installed copies rather than runtime
 * version negotiation. Surface mismatches with those remote shares at setup.
 */
export function warnOnSharedVersionMismatches(
  nuxt: Nuxt,
  shared: ModuleFederationOptions["shared"] | undefined,
  remoteShared: Record<string, RemoteSharedInfo[]>,
) {
  const logger = useLogger("module-federation");
  const hostVersions = new Map<string, string>();

  for (const packageName of getSharedPackageNames(shared)) {
    const version = resolvePackageVersion(nuxt.options.rootDir, packageName);
    if (version) hostVersions.set(packageName, version);
  }

  for (const [remoteName, entries] of Object.entries(remoteShared)) {
    for (const entry of entries) {
      const hostVersion = hostVersions.get(entry.name);
      if (!hostVersion || !entry.version || hostVersion === entry.version) {
        continue;
      }

      const message =
        `Shared dependency "${entry.name}" differs between host (${hostVersion}) ` +
        `and remote "${remoteName}" (${entry.version}). During SSR the host's ` +
        `copy is used without version negotiation.`;

      if (majorVersion(hostVersion) !== majorVersion(entry.version)) {
        logger.warn(message);
      } else {
        logger.info(message);
      }
    }
  }
}

function majorVersion(version: string) {
  return version.match(/\d+/)?.[0];
}

function resolvePackageVersion(rootDir: string, packageName: string) {
  const installedVersion = readInstalledPackageVersion(rootDir, packageName);
  if (installedVersion) return installedVersion;

  return readDeclaredPackageVersion(rootDir, packageName);
}

export function readInstalledPackageVersion(
  rootDir: string,
  packageName: string,
) {
  const require = createRequire(resolve(rootDir, "package.json"));
  const packageJsonPaths: string[] = [];

  try {
    packageJsonPaths.push(require.resolve(`${packageName}/package.json`));
  } catch {
    // Some packages intentionally hide package.json through `exports`.
  }

  for (const searchPath of require.resolve.paths(packageName) || []) {
    packageJsonPaths.push(resolve(searchPath, packageName, "package.json"));
  }

  for (const packageJsonPath of new Set(packageJsonPaths)) {
    try {
      const packageJson = parseJsonObject(
        readFileSync(packageJsonPath, "utf8"),
      );

      const version = packageJson && readString(packageJson, "version");
      if (version) return version;
    } catch {
      // Keep searching the normal Node module-resolution paths.
    }
  }

  return undefined;
}

function readDeclaredPackageVersion(rootDir: string, packageName: string) {
  const packageJsonPath = resolve(rootDir, "package.json");
  if (!existsSync(packageJsonPath)) return undefined;

  const packageJson = parseJsonObject(readFileSync(packageJsonPath, "utf8"));
  if (!packageJson) return undefined;

  const dependencies = readStringRecord(packageJson, "dependencies");
  const devDependencies = readStringRecord(packageJson, "devDependencies");
  const peerDependencies = readStringRecord(packageJson, "peerDependencies");

  return (
    dependencies?.[packageName] ||
    devDependencies?.[packageName] ||
    peerDependencies?.[packageName]
  );
}
