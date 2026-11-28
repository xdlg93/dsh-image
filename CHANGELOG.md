# Changelog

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
