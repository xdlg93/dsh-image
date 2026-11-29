# Changelog

## 0.2.0

- Add a behaviour test suite for `describe_image` (36 cases) that loads the
  plugin's real `index.js` through a fake Host context and a real cordis mount,
  so path resolution, byte sniffing, size and type guards, credential order,
  provider routing, the catalogue route, and mid-flight aborts are all covered.
  `npm test` runs it; `test/` is not part of the published package.
- Find the newest image in one depth-aware walk instead of two passes. **This
  changes behaviour below the shallow tier:** depth now outranks mtime at every
  level, so a depth-2 image beats a newer depth-3 one. A test pins the rule; the
  comparator and that test must be reverted together.
- The test harness no longer hard-codes one machine's DSH installation. It looks
  for a sibling `deepseek-harness/apps/cli`, honours `DSH_INSTALL_ANCHOR`, and
  fails loudly when neither supplies the packages instead of resolving
  elsewhere.

## 0.1.1

- Rewrite images chosen with the composer's **Add file** picker: the control is
  a native `input[type=file]` whose change event carries no `DataTransfer`, so
  neither the drop nor the paste rewrite reached it and a picked image still hit
  the model-capability check. The picker's `files` list is shadowed for the
  duration of the change handler, so the composer reads rewritten files through
  its own upload path.
- Catch file pastes inside the editor: the editor consumes them before they
  bubble, so the rewrite now also listens in the capture phase and re-dispatches
  as a drop.
- Clarify the composer pill's tooltip: it now names all three entry points
  (drop, paste, Add file).

## 0.1.0

- Ship one bundle for image input: a composer `图片` toggle that uploads dropped
  or pasted images as verbatim files, and a `describe_image` tool that reads one
  local image with a configured vision model and returns text.
- Add **Settings → 图片阅读**: the model list comes from the running profile's
  configured providers, marks models that declare image input, and defaults to
  `sensenova-6.8-flash`. The choice is written to the plugin's own settings
  namespace.
- Resolve the vision provider's base URL and credential reference from its
  `llm-pi-ai` configuration, so an existing key is reused and no second key
  setup exists.
- Pick the newest image under the session working directory when `path` is
  omitted: the directory and its first level win over deeper trees, and
  dependency or build directories are skipped.
- Keep drops and pastes outside the composer card, text pastes, and unconsumed
  synthetic drops on their original path, so nothing is hijacked or lost.
