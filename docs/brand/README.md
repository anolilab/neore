# Neore brand

Ink, paper and light: a black and white brand with one signature, the visible spectrum cut into slats at the slope of
the mark.

Open [`index.html`](index.html) in a browser to see it. It needs no server and no install.

| File          | What it is                                                                   |
| ------------- | ---------------------------------------------------------------------------- |
| `index.html`  | The brand page: mark, spectrum, colour, type, and the rules for using them   |
| `spectrum.js` | Draws the spectrum. The brand page and the README pictures share this file   |
| `brand.css`   | Ground, text and edge colours for light and dark, and the fonts              |
| `art.html`    | The README pictures as HTML                                                  |
| `render.sh`   | Turns `art.html` into the files in `docs/images/readme/`                     |
| `screens/`    | Photos of the real app, used by `render.sh`                                  |
| `fonts/`      | Geist and Geist Mono (Latin), under the SIL Open Font License in that folder |

To change a README picture, edit `art.html` and run `docs/brand/render.sh`, or `docs/brand/render.sh hero` for one
picture. It needs Chromium and ImageMagick.

## How the README holds together

- The beam is cut into pieces that float beside the text. Each piece is a little taller than its text. If you make a
  section longer, make its piece longer too (`run(...)` in `art.html`), or the beam breaks.
- The pieces are drawn for GitHub's 838 px column. In a window under 1280 px they give way to the text.
- No picture depends on light or dark mode, because GitHub drops the width rules next to a theme rule.

`screens/chats.webp` is the Storybook story `pages-chat-sidebar--mixed-rows` at 1100 by 752 px, 2x, in dark mode.

The app uses these colours through `packages/ui/src/global.css`. The rules for the whole product are in
[`DESIGN.md`](../../DESIGN.md). The app icon is the logo in paper on ink.
