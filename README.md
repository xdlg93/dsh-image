# dsh-image

Upload images in DeepSeek Harness even when the session model accepts text only,
and let a configured vision model read them.

## What it does

Two halves, one bundle:

- **Composer toggle** — a `图片` pill in the composer tool row. While it is on
  (the default), an image you drop or paste into the input area is uploaded as a
  verbatim file instead of an image attachment. The Host's image-capability
  check therefore never runs, and the Session model receives a read-only path
  as text.
- **`describe_image` tool** — reads one local image with the vision model you
  pick in Settings and returns that model's reading as text: subjects, layout,
  colors, and any transcribed text, tables, code, or UI elements.

The Session model stays whatever it was. No model switch, no "当前模型不支持图片"
popup.

## Usage

```
describe_image(path: "screenshots/login.png")
describe_image(path: "/home/me/work/chart.jpg", question: "这张图里第三季度的数字是多少？")
describe_image()                    # newest image in the session working directory
describe_image(path: ".../generated-images")   # a directory picks its newest image
```

With the composer toggle on, the agent sees a file attachment and calls
`describe_image` on its path by itself.

## Settings

**Settings → 图片阅读** lists every model the running profile configures, grouped
by provider, with `视觉` beside the ones that declare image input. The default is
`sensenova-6.8-flash`. The choice is stored in the plugin's own settings
namespace and takes effect on the next image read.

The provider route (base URL and credential reference) comes from that
provider's own `llm-pi-ai` configuration, so the key you already configured is
the key used here.

## How the toggle works

The composer classifies a file by its browser MIME type. `image/png`,
`image/jpeg`, `image/webp`, and `image/gif` become image attachments, which the
Host refuses unless the model declares `image` input; every other type is
uploaded verbatim and reaches the model as a read-only path.

While the toggle is on, drops and pastes **inside the composer card** have their
image members rewritten to `application/octet-stream` and are re-dispatched
through the composer's own file intake. Text pastes, drops onto other panels,
and drops with no image are left untouched. If the rewritten batch is not
consumed, the original event proceeds, so a file is never lost.

Turn the toggle off before sending images to a model that accepts image input;
those images then travel as ordinary attachments again.

## Limits

- Images arrive as file entries, not thumbnails: the model sees the path, and
  the agent reads it with `describe_image`.
- Small text is not reliable: the same label can read differently between runs.
  Ask for a specific field, or read twice, when the exact characters matter.
- Each read is one vision request against the configured provider and key.
- The settings page reads the model list from a read-only Host route
  (`/dsh-image/models`) that exposes provider and model names only.

## Install

```
dsh plugin --profile web add link:/path/to/dsh-image
```

or add the bundle in Plugins → Installed, or install from the market index.

## Market index

`https://xdlg93.github.io/dsh-image/index.json`

## License

MIT
