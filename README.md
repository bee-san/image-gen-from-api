# Plotter

An SVG-first image studio for [OpenRouter](https://openrouter.ai). Paste your API key, pick an image model, describe what you want, and refine the result in a chat. The image appears on the right; download the SVG code or a PNG.

**Live site:** https://bee-san.github.io/image-gen-from-api/

## What it does

- **Every OpenRouter image model** in one searchable dropdown, loaded live from the Images API. Three top picks lead the list: Recraft V4.1 Vector for SVG, Google's Nano Banana for pictures and edits, and OpenAI's GPT Image for text and detail.
- **Prefers SVG.** Models marked `SVG` return real vector code, and the app asks for it automatically. Other models return PNG.
- **Refine by chatting.** Each follow-up can edit the current image (it is sent back to the model as a reference), combine all prompts so far into one, or start fresh. You can also attach reference files of any type; the model decides what it accepts.
- **Download** the SVG source, copy it, or export a PNG at 512 to 4096 px. Raster results download as PNG at their original size.
- **Exact size** in px, in, cm or mm (with DPI), or pick a preset like A4, a business card, or a trading card (US 63 × 88 mm or Japan 59 × 86 mm). Models that take exact pixel sizes get them; others get the nearest aspect ratio, and the SVG and PNG downloads come out at exactly that size (the PNG records its DPI for print).
- **Tabs.** "New" opens a fresh image in its own tab; every tab is kept under "Previous", where you can reopen or delete it.
- **Compare models.** Tick "Pick several" in the dropdown, choose up to six, and the same prompt runs on all of them and shows in a grid.
- **"Ask me first".** A fast chat model (DeepSeek Flash) asks up to three questions about details the prompt leaves open, such as colours, and adds your answers to the prompt.
- **Import your own SVG** (button, drag and drop, or paste) and edit it with prompts, the same as a generated one. PNG, JPEG and WebP import too.
- **Edit the code.** The Code tab shows the SVG source; change it and apply the edit as a new version.
- Versions and prompts are kept in your browser, so a reload does not lose work.

## Your API key

The key is stored in your browser (`localStorage`, or only for the tab if you untick "Remember") and is sent only to `openrouter.ai`. There is no server. A Content Security Policy blocks the page from contacting any other host. Give the key a credit limit when you [create it](https://openrouter.ai/settings/keys).

## Develop

No build step and no dependencies.

```bash
npm run serve
```

Then open http://localhost:8080.

```bash
npm test
```

- `index.html`, `assets/styles.css`: the page
- `assets/app.js`: UI and API calls
- `assets/lib.js`: pure logic (request building, response parsing, SVG handling), covered by `tests/`

## Deploy

Pushing to `main` runs the tests, then publishes `index.html` and `assets/` to the `gh-pages` branch, which GitHub Pages serves.
