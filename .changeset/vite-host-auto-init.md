---
"@module-federation/nuxt": patch
---

Depend on @module-federation/vite 1.25.3, treat Vite's SSR hostAutoInit module as a federation entry importer, and initialize shared Vue and Vue Router eagerly under Vite so dev hydration can call their named exports.
