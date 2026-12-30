---
version: alpha
name: Neore
description: Ink, paper and light. A black and white product whose only colour is the visible spectrum, kept outside the work.
colors:
    primary: "#0e0f11"
    on-primary: "#ffffff"
    light:
        background: "#f4f4f2"
        surface: "#ffffff"
        on-surface: "#0e0f11"
        on-surface-quiet: "#5c5d61"
        muted: "#e9e9e6"
        border: "#dcdcd9"
        input: "#85868a"
        error: "oklch(0.5 0.22 25)"
    dark:
        primary: "#f4f4f2"
        on-primary: "#0e0f11"
        background: "#0e0f11"
        surface: "#16181b"
        on-surface: "#f4f4f2"
        on-surface-quiet: "#a6a8ad"
        muted: "#23262b"
        error: "oklch(0.78 0.17 25)"
    spectrum:
        violet: "#3a14b8"
        blue: "#2f6df2"
        cyan: "#4fdcf0"
        green: "#6df09a"
        yellow: "#f2e04e"
        orange: "#f79a2e"
        red: "#e8365c"
    chart:
        light-1: "#2f6df2"
        light-2: "#d9630a"
        light-3: "#0f9488"
        light-4: "#6d3fe0"
        light-5: "#d92652"
        dark-1: "#4d86f7"
        dark-2: "#e07f1f"
        dark-3: "#17a398"
        dark-4: "#9474f5"
        dark-5: "#ee5275"
typography:
    display:
        fontFamily: Geist
        fontSize: 7.25rem
        fontWeight: 600
        lineHeight: 0.95
        letterSpacing: -0.06em
    headline:
        fontFamily: Geist
        fontSize: 4.75rem
        fontWeight: 600
        lineHeight: 0.98
        letterSpacing: -0.05em
    title:
        fontFamily: Geist
        fontSize: 1.25rem
        fontWeight: 600
        lineHeight: 1.3
        letterSpacing: -0.02em
    body:
        fontFamily: Geist
        fontSize: 1.0625rem
        fontWeight: 400
        lineHeight: 1.55
    app-body:
        fontFamily: Geist
        fontSize: 0.875rem
        fontWeight: 400
        lineHeight: 1.5
    app-label:
        fontFamily: Geist
        fontSize: 0.75rem
        fontWeight: 500
        lineHeight: 1.625
    code:
        fontFamily: Geist Mono
        fontSize: 0.875rem
        fontWeight: 400
        lineHeight: 1.5
rounded:
    sm: 6px
    md: 8px
    lg: 10px
    xl: 14px
    none: 0px
spacing:
    xs: 4px
    sm: 8px
    md: 16px
    lg: 24px
    xl: 40px
    section: 160px
    content-width: 1200px
motion:
    state-change:
        duration: 120ms
        delay: 0ms
        timingFunction: ease
    band-open:
        duration: 420ms
        delay: 0ms
        timingFunction: cubic-bezier(0.77, 0, 0.175, 1)
    gate-open:
        duration: 900ms
        delay: 0ms
        timingFunction: cubic-bezier(0.77, 0, 0.175, 1)
components:
    button-primary:
        backgroundColor: "{colors.primary}"
        textColor: "{colors.on-primary}"
        rounded: "{rounded.md}"
        height: 44px
    button-primary-dark:
        backgroundColor: "{colors.dark.primary}"
        textColor: "{colors.dark.on-primary}"
        rounded: "{rounded.md}"
        height: 44px
    button-app:
        backgroundColor: "{colors.primary}"
        textColor: "{colors.on-primary}"
        typography: "{typography.app-label}"
        rounded: "{rounded.md}"
        height: 28px
    panel:
        backgroundColor: "{colors.light.surface}"
        textColor: "{colors.light.on-surface}"
        rounded: "{rounded.xl}"
    panel-dark:
        backgroundColor: "{colors.dark.surface}"
        textColor: "{colors.dark.on-surface}"
        rounded: "{rounded.xl}"
    row-active:
        backgroundColor: "{colors.light.muted}"
        textColor: "{colors.light.on-surface}"
        rounded: "{rounded.md}"
    row-active-dark:
        backgroundColor: "{colors.dark.muted}"
        textColor: "{colors.dark.on-surface}"
        rounded: "{rounded.md}"
    meta:
        backgroundColor: "{colors.light.background}"
        textColor: "{colors.light.on-surface-quiet}"
    meta-dark:
        backgroundColor: "{colors.dark.background}"
        textColor: "{colors.dark.on-surface-quiet}"
    poster:
        backgroundColor: "{colors.spectrum.orange}"
        textColor: "{colors.primary}"
        rounded: "{rounded.none}"
---

# Neore

## Overview

White light holds every colour. Neore holds many models in one chat. The design draws that one idea and leaves the rest
black and white.

There are two registers, and they do not mix:

- **The app** is a dense tool people sit in all day. It is ink and paper only, calm and quick, with small controls.
- **Brand moments** are the main page, the README, covers, and the 404 page. Type is very large, and the spectrum appears.

If you are unsure which one you are in, you are in the app.

Sources: the tokens live in `packages/ui/src/global.css`. The brand page is `docs/brand/index.html`. The main
page is `apps/web/src/features/marketing/landing-chat/`, in Storybook as `Pages/Landing`. When this file and `global.css`
disagree, `global.css` is what ships: fix one of them.

## Colors

- **Ink (#0e0f11)** and **paper (#ffffff)** are the whole interface. The main action is ink on paper, or paper on ink in
  the dark. There is no accent colour.
- **Canvas (#f4f4f2)** is the page behind white panels. In the dark the page is ink and panels are one step lighter.
- **Quiet text** is #5c5d61 on light and #a6a8ad on dark. It is for labels, times and help, and passes 4.5:1 everywhere it is
  used.
- **The spectrum** runs violet to red, always in that order. It is art: never a button, a link, a focus ring or a state.
- **One colour for each kind of public page.** The header and the title stand on it, the content on plain ground: models blue, use
  cases yellow, tutorials orange, download green, the gateway cyan, switching from another assistant red. The coding page and
  comparing models are ink. Prices are plain, as they are read like a table. Documentation and legal
  pages stay plain. `public-page.tsx` in `apps/web/src/features/marketing/components` draws the coloured ones, `legal-page.tsx`
  the legal ones.
- **A page opened by a link someone sent** has our name and what they shared, and nothing else to look at: `plain-page.tsx` in
  `apps/web/src/components`. An invitation stands in the gate, like signing in: `gate-page.tsx` in `apps/web/src/features/auth`.
- **State colours** (error, warning, success, info) mean a state and nothing else. A favourite, a rating and a price tag are ink.
- **Chart colours** are five steps taken from the spectrum and checked for colour-vision deficiency. Use them in order and
  label the series. Keep teal and rose apart. For "how much" (a heatmap), use steps of ink instead.

People can still pick a colour accent in Settings. Design with the ink default, and use the tokens so their choice works.

| Role                       | CSS variable                           |
| -------------------------- | -------------------------------------- |
| Main action, its label     | `--primary`, `--primary-label`         |
| Link or icon in the accent | `--primary-text`                       |
| Page, panel                | `--background`, `--surface-panel`      |
| Text, quiet text           | `--foreground`, `--muted-foreground`   |
| Hairline, control edge     | `--border`, `--input`                  |
| Focus                      | `--ring`                               |
| Brand art                  | `--spectrum-violet` … `--spectrum-red` |
| Charts                     | `--chart-1` … `--chart-5`              |
| Text of a state            | `--destructive`, `--warning-foreground`, `--success-foreground`, `--info-foreground` |
| A notice about a state     | `--warning` and so on: 10% as its ground, 30% as its edge, the state's text on it |
| Solid, for a mark or a bar | `--destructive` (label `--destructive-foreground`), `--warning`, `--success`, `--info` |

## Typography

One typeface, **Geist**, and **Geist Mono** for code, times and values.

- Brand moments: display and headline sizes, semibold, set tight. Sizes shrink with the window: display from 2.75rem,
  headline from 2.5rem.
- The app: 14px text and 12px labels. Hierarchy comes from weight and from quiet text, not from more sizes.
- Sentence case everywhere. No all-caps labels above headings.

## Layout

- Brand pages use a 1200px column with a 20 to 40px gutter. The heading sits left and its short explanation sits right, on
  the same baseline. Sections are far apart: 80 to 160px.
- Rules (hairlines) divide lists and prices. Do not put every item in its own card.
- The spectrum may run off the edge of the window. Text never does.
- The app keeps its own density: 28px controls, 8px gaps, one scroll container per panel.

## Elevation & Depth

Brand pages are flat. Depth comes from a change of ground: paper, ink, or one solid colour.

The app has three steps: the canvas, a raised panel, and a pressed-in well for code and nested controls. Use the
`surface-raised`, `surface-well` and `surface-edge` utilities. Do not add new shadows. Nothing glows.

## Shapes

- Controls have 8px corners, panels 14px. An inner corner is the outer one minus the gap between them.
- The spectrum has hard edges and no round corners, except in the sunrise. Its slats lean at the slope of the N in the logo, about 57 degrees.
- Posters and full-width sections have square corners.

## Motion & Micro-interaction

Motion answers something the person did. Nothing loops and nothing slides in while scrolling. The one exception is the pictures of
the README, where nobody can press anything: [`docs/brand`](docs/brand/README.md) has their rules.

- Controls change state in 120ms. Anything done from the keyboard hundreds of times a day does not animate.
- A band of light opens when it is chosen. The gate opens when the person comes in, and shuts when they sign out.
- With `prefers-reduced-motion`, bands change at once. The grain never moves.

## Voice & Content Strategy

- **Tone:** plain, short and concrete. Say what happens: "It asks before it acts". No hype and no exclamation marks.
- **Numbers:** only ones the product can prove.
- **Words:** "chat" on public pages. "Model maker" for the companies, "model" for the thing people pick.
- **Buttons:** the outcome, such as "Sign up for Pro" or "Allow once". Never "Submit" or "OK".
- **Errors:** what failed and what to do next, next to the control that caused it.

## Components

- **Icons:** Phosphor, outlined, from `@phosphor-icons/react`. The filled one means "on": the page you are on, a favourite, a pin. An icon is
  hidden from screen readers unless it has a name (`IconDefaults`). 16px beside text, 18px on the rail.
- **Places:** the rail has five: Home, Chat, Tasks, Library, Develop (`nav-places.ts`). A new page joins the place it belongs to and gets a tab in the
  row on top of it. It does not get a place of its own. A phone has the same five as tiles in the menu. Pick a name that fits in 60px on the rail.
- **Bar:** a limit, a share or progress: 8px high, one flat colour (`Progress`, `Meter`). Ink, and a state colour only when something runs out.
  The usage box on the rail stays green while there is plenty. A bar that belongs to a model maker has that maker's chart colour, and says the
  rest in words.
- **Primary button:** ink on paper, or paper on ink. One per view. On hover the fill lightens and the label keeps its contrast.
- **Secondary button:** no fill, with a hairline edge. On brand pages (size `xl`) the edge is at least 3:1.
- **Link:** the text colour with an underline. Without the underline nobody can see it is a link.
- **Focus:** a 2px ring in ink or paper, never a colour. A filled control has a gap between its fill and the ring.
- **Selected row:** a step of grey and ink text, not a colour.
- **Chat row:** the title is ink, everything else quiet. Where the section does not name the project, the project stands above the title. Under
  it stands where the chat runs, by name, with a laptop or a server. The agent's mark is last, in its maker's chart colour or ink
  (`agent-mark.tsx`).
- **Under a message:** the two things done most (copy, then regenerate or edit) and one menu with the rest. A new action goes into the menu
  (`message-entry.tsx`), from where a person can put up to four beside the two. The way to stop something that runs now stands beside them too.
- **Composer:** a white card on a grey tray. The card holds what the person says: the text, what is attached, dictate and send. The
  tray holds how it is done. Its top edge shows the one thing that matters now: what to make on a new chat, then what is running
  with its Stop, then the request that waits for an answer. Its bottom edge has the model and the settings used most, each said
  once; the rest is under "More". In image and video mode a frame beside the text has the shape of the picture and takes one to
  start from; in audio mode it is the voice. The box for an agent on the person's own computer is the same box. While someone reads
  further up, it folds to one line and gives its room to the text: the message field, or what is running with its Stop. A click, a
  key or the end of the chat opens it, and a draft or a waiting request keeps it open. The text never moves when it folds.

The spectrum comes in six patterns. Each one has to mean something:

- **Beam:** seven slats side by side. It leads the eye down a page and can split, one slat per line. On the main page it
  comes out of the composer's side, under the sunrise, so the light in the sky and the beam beside the page are one.
- **Sunrise:** the whole spectrum as light over a horizon, red at the ground and violet at the night. Only behind the first
  composer of the main page: work asked for in the evening is done in the morning. It is the one place where the colours run
  into each other. Words on it are paper and end where the blue begins, as cyan and warmer are too light for them.
- **Rows:** one band per item, for things of equal rank such as model makers. In the main page's picker the chosen row is open
  and the others are hairlines. Under "What can it make?" on the main page the bands stand upright and are filled, with
  the text on them: ink on every colour, white on violet and blue.
- **Hour:** hairlines with one open, for the one that matters now.
- **Gate:** the whole spectrum across the window, open around the form on the sign-in pages. It shuts when someone signs out
  and opens when they come back.
- **Wing:** slats that open as they climb. For a cover or a last call to action.

`docs/brand/spectrum.js` draws them, except the gate, which is `gate.tsx` in `apps/web/src/features/auth`,
and the sunrise, which is `sunrise.tsx` in `apps/web/src/features/marketing/landing-chat`.

## Do's and Don'ts

- Do keep the app black and white. Colour there means a state, a chart or the person's own content.
- Do set text on plain ground or on a solid panel, beside the light. The sunrise is the exception.
- Do use one spectrum per section.
- Do put the `dark` class with `bg-background text-foreground` on a section that is always ink. White text on a ground that
  follows the visitor's theme disappears in the light one.
- Do check both themes, and 4.5:1 for text and 3:1 for control edges.
- Don't put the spectrum on a control, or use it as a text gradient.
- Don't animate its grain or change its lean. Don't blur or round it outside the sunrise.
- Don't write `text-black` or `text-white` on a `--primary` fill. Use `--primary-label` or `--primary-foreground`.
- Don't add a new grey, shadow or radius. Use a token, or change the token.
