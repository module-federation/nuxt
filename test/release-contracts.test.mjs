import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import {
  isMfRemoteEntryImporter,
  isMfSsrRemoteEntryImporter,
} from "../packages/nuxt/src/runtime-plugin-importer.ts";
import {
  assertUniqueRemoteComponents,
  createRemoteComponent,
  createRemoteRefProxy,
} from "../packages/nuxt/src/remote-component-utils.ts";
import {
  createPortableResolvedShared,
  createSsrEntryLoaderPlugin,
  mergeSsrRequiredPackageNames,
  mergeSsrRuntimePackageNames,
  selectSsrRuntimePackageNames,
} from "../packages/nuxt/src/ssr-entry-loader-config.ts";
import { assertPortableSsrOutputGraph } from "../packages/nuxt/src/server-output-portability.ts";
import { createSsrOutputFingerprint } from "../packages/nuxt/src/server-output-fingerprint.ts";
import { patchServerExposeResolver } from "../packages/nuxt/src/server-expose-resolver.ts";
import { patchRspackServerChunkLoading } from "../packages/nuxt/src/rspack-chunk-loading.ts";
import { resolveRspackPackageDependency } from "../packages/nuxt/src/rspack-package-dependencies.ts";
import { sanitizeJavaScriptComments } from "../packages/nuxt/src/javascript-comments.ts";
import {
  resolveServerVueExternal,
  usesNativeServerVue,
} from "../packages/nuxt/src/rspack-server-vue.ts";
import {
  normalizeRspackRemotes,
  resolveRspackRemoteOptions,
} from "../packages/nuxt/src/rspack-remotes.ts";
import rspackRemotes from "../packages/nuxt/src/runtime/rspack-remotes.ts";
import { DEFAULT_BASE, normalizeBase } from "../packages/nuxt/src/options.ts";
import { resolveBuildAssetUrl } from "../packages/nuxt/src/route-paths.ts";
import {
  renderRemoteComponentTypes,
  renderRemoteModuleFallbackTypes,
  resolveRemoteComponents,
} from "../packages/nuxt/src/remotes.ts";
import {
  renderExposesDeclaration,
  resolveGeneratedTypesFileNames,
  resolveNuxtDtsOptions,
} from "../packages/nuxt/src/dts.ts";
import {
  getImportFalseSharedPackageNames,
  validateImportFalseSharedPackages,
} from "../packages/nuxt/src/shared.ts";
import { repoRoot } from "./helpers/release.mjs";

const nuxtPackageRequire = createRequire(
  resolve(repoRoot, "packages/nuxt/package.json"),
);

test("SSR remote virtual modules are recognized as shared importers", () => {
  for (const importer of [
    "virtual:mf-REMOTE_ENTRY_SSR_ID:__mfe_internal__remote__remoteEntry_js",
    "/@id/virtual:mf-REMOTE_ENTRY_SSR_ID:remote",
    "/@id/__x00__virtual:mf-exposes-ssr:remote",
    "\0virtual:mf-exposes-ssr:remote",
    "/__mf_ssr__/remoteEntry.ssr.js",
  ]) {
    assert.equal(isMfSsrRemoteEntryImporter(importer), true, importer);
  }
  assert.equal(
    isMfSsrRemoteEntryImporter("virtual:mf-REMOTE_ENTRY_ID:remote"),
    false,
  );
  assert.equal(isMfSsrRemoteEntryImporter(undefined), false);
});

test("Rspack SSR normalizes Vue runtime aliases without changing unrelated package entries", () => {
  for (const request of [
    "vue",
    "vue/index.mjs",
    "/project/node_modules/.pnpm/vue@3.5.40/node_modules/vue/dist/vue.runtime.esm-bundler.js",
    "C:\\project\\node_modules\\vue\\index.js",
  ]) {
    assert.equal(resolveServerVueExternal(request), "vue");
  }
  for (const request of [
    "vue/server-renderer",
    "@vue/server-renderer",
    "/project/node_modules/vue/server-renderer/index.js",
    "/project/node_modules/@vue/server-renderer/dist/server-renderer.cjs.prod.js",
  ]) {
    assert.equal(resolveServerVueExternal(request), "vue/server-renderer");
  }
  for (const request of [
    "vue/jsx-runtime",
    "vue/compiler-sfc",
    "@vue/devtools-api",
    "@vue/shared",
    "/project/vue/dist/custom.js",
    "/project/node_modules/vue/custom.js",
    "/project/node_modules/vue/dist/custom.js",
    "@vue/server-renderer/dist/custom.js",
  ]) {
    assert.equal(resolveServerVueExternal(request), undefined);
  }
  assert.equal(usesNativeServerVue(["vue"]), true);
  assert.equal(usesNativeServerVue({ vue: "^3.5.0" }), true);
  assert.equal(usesNativeServerVue({ vue: "v3.5.0" }), true);
  assert.equal(usesNativeServerVue({ vue: "vue-custom" }), false);
  assert.equal(usesNativeServerVue({ vue: "vendor-vue" }), false);
  assert.equal(
    usesNativeServerVue({ vue: { import: false, singleton: true } }),
    true,
  );
  assert.equal(
    usesNativeServerVue({ vue: { import: "custom-vue", singleton: true } }),
    false,
  );
  assert.equal(usesNativeServerVue({ vue: { singleton: false } }), false);
  assert.equal(usesNativeServerVue({}), false);
});

test("Rspack accepts the same named and object remotes as Vite", () => {
  const remotes = {
    catalog: {
      name: "catalogContainer",
      type: "module",
      entry: "https://remote.example/remoteEntry.js",
      entryGlobalName: "catalogGlobal",
      shareScope: "custom",
    },
    legacy: "legacy@https://remote.example/mf-manifest.json",
    bare: "https://remote.example/mf-manifest.json",
  };
  assert.deepEqual(normalizeRspackRemotes(remotes), {
    catalog: {
      external: "catalogContainer@https://remote.example/remoteEntry.js",
      shareScope: "custom",
    },
    legacy: remotes.legacy,
    bare: `bare@${remotes.bare}`,
  });
  const args = {
    userOptions: {
      remotes: [
        { alias: "catalog", name: "catalogContainer", type: "script" },
        { name: "legacy", type: "script" },
      ],
    },
  };
  rspackRemotes(resolveRspackRemoteOptions(remotes)).beforeInit(args);
  assert.deepEqual(args.userOptions.remotes, [
    {
      alias: "catalog",
      name: "catalogContainer",
      type: "module",
      entryGlobalName: "catalogGlobal",
    },
    { name: "legacy", type: "script" },
  ]);
});

test("federation assets use root URLs by default", () => {
  assert.equal(DEFAULT_BASE, "/");
  assert.equal(normalizeBase(), "/");
  assert.equal(normalizeBase("federation/"), "/federation");
});

test("root dev routes retain the matched federation asset path", () => {
  assert.equal(
    resolveBuildAssetUrl(
      "/",
      "/_nuxt",
      "/?channel=stable",
      "/mf-manifest.json",
    ),
    "/_nuxt/mf-manifest.json?channel=stable",
  );
});

test("remote component exports remain valid and reject name collisions", () => {
  assert.equal(
    createRemoteComponent("123", "Widget", 1).exportName,
    "mfRemote123_Widget",
  );

  assert.throws(
    () =>
      assertUniqueRemoteComponents([
        createRemoteComponent("remote", "Foo-Bar", 1),
        createRemoteComponent("remote", "Foo_Bar", 1),
      ]),
    /both normalize to the same Nuxt component/,
  );
});

test("manifest discovery can be disabled for explicitly configured components", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error("manifest fetch should be skipped");
  };

  try {
    const result = await resolveRemoteComponents({
      configured: { remote: ["Fallback"] },
      discoverManifest: false,
      remotes: {
        remote: { entry: "http://remote.test/remoteEntry.js" },
      },
    });

    assert.equal(fetchCalls, 0);
    assert.deepEqual(
      result.components.map(({ exposedName }) => exposedName),
      ["Fallback"],
    );
    assert.deepEqual(result.remoteShared, { remote: [] });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("manifest discovery registers manifest exposes and shared metadata by default", async () => {
  const originalFetch = globalThis.fetch;
  const fetchedUrls = [];
  globalThis.fetch = async (input) => {
    fetchedUrls.push(String(input));
    return new Response(
      JSON.stringify({
        exposes: [{ name: "./Widget" }],
        shared: [{ name: "vue", version: "3.5.0", requiredVersion: "^3.5.0" }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  try {
    const result = await resolveRemoteComponents({
      configured: { remote: ["Fallback"] },
      remotes: {
        remote: { entry: "http://remote.test/remoteEntry.js" },
      },
    });

    assert.deepEqual(fetchedUrls, ["http://remote.test/mf-manifest.json"]);
    assert.deepEqual(
      result.components.map(({ exposedName }) => exposedName),
      ["Fallback", "Widget"],
    );
    assert.deepEqual(result.remoteShared, {
      remote: [{ name: "vue", version: "3.5.0", requiredVersion: "^3.5.0" }],
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("manifest discovery keeps configured components when the fetch fails", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error("remote unavailable");
  };

  try {
    const result = await resolveRemoteComponents({
      configured: { remote: ["Fallback"] },
      remotes: {
        remote: { entry: "http://remote.test/remoteEntry.js" },
      },
    });

    assert.equal(fetchCalls, 1);
    assert.deepEqual(
      result.components.map(({ exposedName }) => exposedName),
      ["Fallback"],
    );
    assert.deepEqual(result.remoteShared, { remote: [] });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("remote component refs forward exposed object semantics", () => {
  let remote;
  const facade = createRemoteRefProxy({}, () => remote);
  assert.equal(Reflect.set(facade, "pending", true), true);
  assert.equal("pending" in facade, false);

  remote = {
    count: 1,
    reset() {
      return this;
    },
  };
  assert.deepEqual(Object.keys(facade).sort(), ["count", "reset"]);
  assert.equal(facade.reset(), remote);
  assert.equal(
    Reflect.getOwnPropertyDescriptor(facade, "count")?.configurable,
    true,
  );
  facade.count = 2;
  assert.equal(remote.count, 2);
});

test("dts stays disabled unless configured", () => {
  const paths = {
    buildDir: "/app/.nuxt",
    rootDir: "/app",
    srcDir: "/app/app",
  };

  assert.equal(resolveNuxtDtsOptions(undefined, paths, true), false);
  assert.equal(resolveNuxtDtsOptions(false, paths, true), false);
  assert.deepEqual(resolveGeneratedTypesFileNames(undefined), []);
  assert.deepEqual(
    resolveGeneratedTypesFileNames({ generateTypes: false }),
    [],
  );
});

test("dts defaults resolve against the Nuxt root instead of srcDir", () => {
  const paths = {
    buildDir: "/app/.nuxt",
    rootDir: "/app",
    srcDir: "/app/app",
  };

  assert.deepEqual(resolveNuxtDtsOptions(true, paths, true), {
    cwd: "/app",
    generateTypes: {
      compilerInstance: "vue-tsc",
      tsConfigPath: "/app/.nuxt/tsconfig.mf-types.json",
    },
    consumeTypes: { typesFolder: "../@mf-types" },
  });
  assert.deepEqual(
    resolveNuxtDtsOptions(
      {
        tsConfigPath: "./tsconfig.types.json",
        generateTypes: { compilerInstance: "tsc", typesFolder: "types" },
        consumeTypes: { typesFolder: "generated/mf", typesOnBuild: true },
      },
      paths,
      true,
    ),
    {
      tsConfigPath: "./tsconfig.types.json",
      cwd: "/app",
      generateTypes: {
        compilerInstance: "tsc",
        typesFolder: "types",
        tsConfigPath: "/app/tsconfig.types.json",
      },
      consumeTypes: { typesFolder: "../generated/mf", typesOnBuild: true },
    },
  );
  assert.deepEqual(
    resolveNuxtDtsOptions({ consumeTypes: false }, paths, false).generateTypes,
    { tsConfigPath: "/app/.nuxt/tsconfig.mf-types.json" },
  );
  assert.deepEqual(
    resolveGeneratedTypesFileNames({ generateTypes: { typesFolder: "types" } }),
    ["types.zip", "types.d.ts"],
  );
});

test("exposed SFCs reach the type build through absolute imports", () => {
  // Relative imports from a buildDir under node_modules/.cache would mark
  // the SFCs as external libraries and skip their declarations.
  assert.equal(
    renderExposesDeclaration([
      "/app/app/components/exposed/Widget.vue",
      "/app/app/components/exposed/Counter.vue",
    ]),
    [
      "export {};",
      'import "/app/app/components/exposed/Widget.vue";',
      'import "/app/app/components/exposed/Counter.vue";',
      "",
    ].join("\n"),
  );
});

test("downloaded remote types take precedence over component-only fallbacks", async () => {
  const ts = nuxtPackageRequire("typescript");
  const dir = await mkdtemp(resolve(repoRoot, ".nuxt-mf-dts-"));
  const components = [
    createRemoteComponent("remote", "Widget", 1),
    createRemoteComponent("remote", "Counter", 1),
  ];

  try {
    await mkdir(resolve(dir, "@mf-types/remote"), { recursive: true });
    await writeFile(
      resolve(dir, "vue.d.ts"),
      "export type Component = { fallback: true };\n",
    );
    await writeFile(
      resolve(dir, "@mf-types/remote/Widget.d.ts"),
      "declare const widget: { typed: true };\nexport default widget;\n",
    );
    await writeFile(
      resolve(dir, "remote-components.d.ts"),
      renderRemoteComponentTypes(components),
    );
    await writeFile(
      resolve(dir, "fallbacks.d.ts"),
      renderRemoteModuleFallbackTypes(components),
    );
    await writeFile(
      resolve(dir, "usage.ts"),
      [
        'import { mfRemoteRemote_Counter, mfRemoteRemote_Widget } from "./remote-components";',
        "const widget: { typed: true } = mfRemoteRemote_Widget;",
        "const counter: { fallback: true } = mfRemoteRemote_Counter;",
        "// @ts-expect-error non-component exposes keep strict resolution",
        'type Bridge = typeof import("remote/bridge/export-app");',
        "export type { Bridge };",
        "export { counter, widget };",
      ].join("\n"),
    );

    const program = ts.createProgram(
      ["usage.ts", "fallbacks.d.ts"].map((file) => resolve(dir, file)),
      {
        module: ts.ModuleKind.Preserve,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        noEmit: true,
        paths: {
          "remote/*": [resolve(dir, "@mf-types/remote/*")],
          vue: [resolve(dir, "vue.d.ts")],
        },
        strict: true,
        typeRoots: [],
      },
    );

    assert.deepEqual(
      ts
        .getPreEmitDiagnostics(program)
        .map((diagnostic) =>
          ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
        ),
      [],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SSR loader aliases only generated federation runtime imports", () => {
  for (const importer of [
    "virtual:mf-REMOTE_ENTRY_ID:__mfe_internal__host__remoteEntry_js",
    "\0virtual:mf-REMOTE_ENTRY_ID:host",
    "/@id/virtual:mf-REMOTE_ENTRY_ID:host",
    "/@id/__x00__virtual:mf-REMOTE_ENTRY_ID:host",
    "virtual:mf:__mfe_internal__host__mf_owner__1__H_A_I__hostAutoInit__H_A_I__.js",
    "\0virtual:mf:__mfe_internal__host__H_A_I__hostAutoInit__H_A_I__.js",
    "/@id/__x00__virtual:mf:host__H_A_I__hostAutoInit__H_A_I__.js",
  ]) {
    assert.equal(isMfRemoteEntryImporter(importer), true, importer);
  }

  for (const importer of [
    undefined,
    "/app/plugins/federation.server.ts",
    "/packages/nuxt/dist/ssr-entry-loader.mjs",
    "virtual:mf:__mfe_internal__host__runtimeInit__",
  ]) {
    assert.equal(isMfRemoteEntryImporter(importer), false, importer);
  }
});

test("disabled remote SSR suppresses MF Vite's writable default loader", () => {
  assert.deepEqual(createSsrEntryLoaderPlugin(false, { hostName: "host" }), [
    "@module-federation/vite/ssrEntryLoader",
    { disabled: true },
  ]);
});

test("portable SSR loader keeps runtime support package names portable", () => {
  const runtimePackages = mergeSsrRuntimePackageNames(
    ["configured-package"],
    ["@module-federation/runtime", "@module-federation/sdk"],
  );

  assert.deepEqual(runtimePackages, [
    "configured-package",
    "@module-federation/runtime",
    "@module-federation/sdk",
  ]);
});

test("SSR dependencies stay separate from rewritten runtime packages", () => {
  assert.deepEqual(
    mergeSsrRequiredPackageNames(
      ["configured-required"],
      ["@module-federation/runtime", "vue-router", "external-only"],
    ),
    [
      "configured-required",
      "@module-federation/runtime",
      "vue-router",
      "external-only",
    ],
  );
  assert.deepEqual(
    mergeSsrRuntimePackageNames(
      ["explicit-runtime"],
      ["@module-federation/runtime"],
    ),
    ["explicit-runtime", "@module-federation/runtime"],
  );
  assert.deepEqual(
    selectSsrRuntimePackageNames(
      ["@module-federation/runtime", "@module-federation/sdk"],
      ["@module-federation/runtime"],
    ),
    ["@module-federation/sdk"],
    "shared runtime support must retain bare ESM import semantics",
  );
});

test("import:false shared packages remain explicit SSR host requirements", () => {
  assert.deepEqual(
    [
      ...getImportFalseSharedPackageNames({
        "host-provided": { import: false },
        local: { singleton: true },
      }),
    ],
    ["host-provided"],
  );
});

test("import:false shared packages fail setup when the host cannot provide them", () => {
  assert.throws(
    () =>
      validateImportFalseSharedPackages(repoRoot, {
        "missing-host-package": { import: false },
      }),
    /Shared dependency "missing-host-package" .*must be installed in the host application for SSR/,
  );
});

test("import:false shared packages enforce requiredVersion", async () => {
  const fixtureRoot = await mkdtemp(resolve(repoRoot, ".nuxt-mf-shared-"));
  const packageRoot = resolve(fixtureRoot, "node_modules/host-provided");

  try {
    await mkdir(packageRoot, { recursive: true });
    await writeFile(resolve(fixtureRoot, "package.json"), "{}\n");
    await writeFile(
      resolve(packageRoot, "package.json"),
      JSON.stringify({
        name: "host-provided",
        version: "2.0.0",
        exports: "./index.js",
      }),
    );
    await writeFile(resolve(packageRoot, "index.js"), "export default {}\n");

    assert.doesNotThrow(() =>
      validateImportFalseSharedPackages(fixtureRoot, {
        "host-provided": {
          import: false,
          requiredVersion: "^2.0.0",
        },
      }),
    );

    assert.throws(
      () =>
        validateImportFalseSharedPackages(fixtureRoot, {
          "host-provided": {
            import: false,
            requiredVersion: "^1.0.0",
          },
        }),
      /requires version "\^1\.0\.0", but the host provides "2\.0\.0"/,
    );
  } finally {
    await rm(fixtureRoot, { force: true, recursive: true });
  }
});

test("portable SSR loader rejects app-local absolute shared mappings", () => {
  const appRoot = resolve(repoRoot, "apps/host");

  assert.throws(
    () =>
      createPortableResolvedShared(
        { "local-shim": resolve(appRoot, "package.json") },
        appRoot,
      ),
    /Cannot make resolvedShared mapping "local-shim" .* portable/,
  );
});

test("package exports resolve under require conditions", () => {
  assert.equal(
    nuxtPackageRequire.resolve("@module-federation/nuxt"),
    resolve(repoRoot, "packages/nuxt/dist/federation.mjs"),
  );
  assert.equal(
    nuxtPackageRequire.resolve("@module-federation/nuxt/shared-strategy"),
    resolve(repoRoot, "packages/nuxt/dist/shared-strategy.mjs"),
  );
  assert.equal(
    nuxtPackageRequire.resolve("@module-federation/nuxt/ssr-entry-loader"),
    resolve(repoRoot, "packages/nuxt/dist/ssr-entry-loader.mjs"),
  );
});

test("dev watcher preserves the built package during parallel Nuxt startup", () => {
  const packageJson = nuxtPackageRequire("./package.json");

  assert.match(packageJson.scripts.dev, /(?:^|\s)--no-clean(?:\s|$)/);
});

test("SSR output fingerprints include server-only module changes", () => {
  const entryFile = "remoteEntry.ssr.js";
  const createBundle = (value) => ({
    [entryFile]: {
      code: `export const serverOnly = ${JSON.stringify(value)};`,
      dynamicImports: [],
      fileName: entryFile,
      imports: [],
      type: "chunk",
    },
  });
  const outputFiles = new Set([entryFile]);
  const outputChunks = new Set([entryFile]);

  assert.notEqual(
    createSsrOutputFingerprint(
      createBundle("first"),
      outputFiles,
      outputChunks,
    ),
    createSsrOutputFingerprint(
      createBundle("second"),
      outputFiles,
      outputChunks,
    ),
  );
});

test("SSR publisher rejects absolute build-machine imports", () => {
  const fileName = "chunks/expose.js";
  const createBundle = (specifier) => ({
    [fileName]: {
      code: `import ${JSON.stringify(specifier)};`,
      dynamicImports: [],
      fileName,
      imports: [],
      type: "chunk",
    },
  });

  for (const specifier of [
    "/Users/builder/app/dependency.mjs",
    String.raw`C:\agent\app\dependency.mjs`,
    "file:///home/builder/app/dependency.mjs",
    "/@fs/home/builder/app/dependency.mjs",
  ]) {
    assert.throws(
      () =>
        assertPortableSsrOutputGraph(
          createBundle(specifier),
          new Set([fileName]),
        ),
      /contains non-portable import/,
    );
  }

  assert.doesNotThrow(() =>
    assertPortableSsrOutputGraph(
      createBundle("../portable-dependency.mjs"),
      new Set([fileName]),
    ),
  );
});

test("SSR expose resolver bundles Rolldown absolute externals", async () => {
  const entryId = "virtual:mf-REMOTE_ENTRY_SSR_ID:test";
  const dependencyPath = createRequire(
    resolve(repoRoot, "package.json"),
  ).resolve("defu");
  const plugin = patchServerExposeResolver(
    {
      name: "mf:ssr-remote-entry:pre",
      resolveId() {
        return { id: dependencyPath, external: "absolute" };
      },
    },
    entryId,
    [],
  );

  const resolved = await plugin.resolveId.handler.call({}, "defu", entryId);

  assert.deepEqual(resolved, {
    id: `${dependencyPath}?__mf_ssr_expose`,
    external: false,
  });
});

test("SSR expose resolver trusts Rolldown's server-graph absolute external", async () => {
  const dependencyPath = resolve(repoRoot, "node_modules/defu/dist/defu.mjs");
  const plugin = patchServerExposeResolver(
    {
      name: "mf:ssr-remote-entry:pre",
      resolveId() {
        return { id: dependencyPath, external: "absolute" };
      },
    },
    "virtual:mf-REMOTE_ENTRY_SSR_ID:test",
    [],
  );

  const resolved = await plugin.resolveId.handler.call(
    {},
    "defu",
    "/rolldown/server/expose.js",
  );

  assert.deepEqual(resolved, {
    id: `${dependencyPath}?__mf_ssr_expose`,
    external: false,
  });
});

test("SSR expose resolver seeds exposed modules before Rolldown resolves them", async () => {
  const exposedModule = resolve(
    repoRoot,
    "apps/remote/app/components/exposed/Widget.vue",
  );
  const dependencyPath = createRequire(
    resolve(repoRoot, "package.json"),
  ).resolve("defu");
  const plugin = patchServerExposeResolver(
    { name: "mf:ssr-remote-entry:pre" },
    "virtual:mf-REMOTE_ENTRY_SSR_ID:test",
    [],
    [exposedModule],
  );

  const resolved = await plugin.resolveId.handler.call(
    {
      async resolve() {
        return { id: dependencyPath, external: "absolute" };
      },
    },
    "defu",
    `${exposedModule}?vue&type=script&setup=true&lang.ts`,
  );

  assert.deepEqual(resolved, {
    id: `${dependencyPath}?__mf_ssr_expose`,
    external: false,
  });
});

test("Rspack server chunk loading does not depend on CSS runtime output", () => {
  const source = `
__webpack_require__.f.consumes = () => {};
const load = import("./" + __webpack_require__.u(chunkId));
// webpack/runtime/get javascript chunk filename
`;
  const patched = patchRspackServerChunkLoading(source, [[123, "123.mjs"]]);

  assert.match(patched, /123: \(\) => import\("\.\/123\.mjs"\)/);
  assert.match(patched, /__webpack_require__\.f\.j =/);
  assert.doesNotMatch(
    patched,
    /import\("\.\/" \+ __webpack_require__\.u\(chunkId\)\)/,
  );
  assert.doesNotMatch(patched, /webpack\/runtime\/get mini-css chunk filename/);

  const devPatched = patchRspackServerChunkLoading(
    `
__webpack_require__.f.consumes = () => {};
// webpack/runtime/make_namespace_object
`,
    [],
  );
  assert.match(
    devPatched,
    /__webpack_require__\.f = \{\};[\s\S]*__webpack_require__\.f\.consumes/,
  );
});

test("Rspack package-owned dependencies resolve from the Nuxt module", () => {
  for (const specifier of [
    "@module-federation/vite/ssrEntryLoader",
    "@module-federation/runtime",
    "@module-federation/runtime-core",
    "@module-federation/sdk",
  ]) {
    assert.ok(existsSync(resolveRspackPackageDependency(specifier)), specifier);
  }
});

test("Rspack comment sanitation preserves JavaScript literal contents", () => {
  const source = `
const block = "/* import('./literal.js') */";
const line = "//# sourceMappingURL=literal.js.map";
/* import('./comment-only.js') */
//# sourceMappingURL=output.js.map
`;
  const sanitized = sanitizeJavaScriptComments(source);

  assert.match(sanitized, /"\/\* import\('\.\/literal\.js'\) \*\/"/);
  assert.match(sanitized, /"\/\/# sourceMappingURL=literal\.js\.map"/);
  assert.match(sanitized, /typeImport\('\.\/comment-only\.js'\)/);
  assert.doesNotMatch(sanitized, /sourceMappingURL=output\.js\.map/);
});
