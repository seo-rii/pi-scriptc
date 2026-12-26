# Pi model data

These files come from `dist/providers/data/` in the published
[`@earendil-works/pi-ai` 1.12.0](https://www.npmjs.com/package/@earendil-works/pi-ai/v/1.12.0)
package. They include the hidden `.manifest.json`. The repository pins the same Pi revision in
`upstream/pi`. Pi's MIT license applies.

Pi generates the provider data outside Git. A fresh online catalog may change even when the
source revision stays fixed. `scripts/stage.mjs` copies this directory into the staged sources
so the native worker and the Node extension host see the same catalog.

## Refresh after updating Pi

From the repository root, install the dependencies as described in the
[build instructions](../../README.md#build). Then extract the exact release of `pi-ai` that
matches the submodule.

```bash
version=$(node -p "require('./upstream/pi/packages/ai/package.json').version")
mkdir -p out
catalog=$(mktemp -d out/catalog.XXXXXXXX)
archive=$(npm pack "@earendil-works/pi-ai@$version" --silent --pack-destination "$catalog")
tar -xzf "$catalog/$archive" -C "$catalog" package/dist/providers/data
cp -R "$catalog/package/dist/providers/data/." vendor/pi-model-data/
node scripts/stage.mjs
node --test --test-name-pattern='staged provider files' test/native-catalog.test.mjs
```

The test runs Pi's own validator against the staged files. It checks the provider set, model metadata
and manifest hashes. If the new version removed a provider, remove its obsolete JSON file and rerun
staging and the test. Review the catalog changes together with the submodule update.
