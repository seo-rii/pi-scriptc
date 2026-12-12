# Pi model data (vendored)

`packages/ai/src/providers/data/*.json` in Pi is generated (`npm run hydrate-model-data` in `packages/ai`) from
model catalogs fetched over the network, and is not in Pi's git history. The staged tree needs it: the provider
`*.models.ts` files import it, and the Node extension host bundles the full catalog.

This directory is one hydration, made at the pinned upstream commit (`generatedAt` in `.manifest.json`).
`scripts/stage.mjs` copies it into the staged tree in place of whatever the upstream checkout has, so every build
sees the same catalog. Pi's MIT license (`upstream/pi/LICENSE`) applies.

To refresh it, run the hydration in `upstream/pi/packages/ai` and copy `src/providers/data/` here.
