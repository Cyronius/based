---
name: Based — the app as the page
description: The marketing page wears the design tokens of the desktop app, and changes theme as the app does.
colors:
  bg0: "#101216"
  bg1: "#15181d"
  bg2: "#1a1e24"
  bg3: "#20252c"
  line: "#272d36"
  line-soft: "#1f242c"
  text: "#e9e6de"
  dim: "#c9c6bd"
  muted: "#8e939d"
  faint: "#828791"
  accent: "#d2a24c"
  ok: "#6fb47c"
  err: "#e0705f"
  info: "#7fa8c9"
typography:
  display:
    fontFamily: "Fraunces, Georgia, serif"
    fontSize: "96px"
    fontWeight: 500
    lineHeight: 1
    letterSpacing: "-0.035em"
  headline:
    fontFamily: "Fraunces, Georgia, serif"
    fontSize: "56px"
    fontWeight: 500
    lineHeight: 1.08
    letterSpacing: "-0.022em"
  body:
    fontFamily: "IBM Plex Sans, system-ui, sans-serif"
    fontSize: "17px"
    fontWeight: 400
    lineHeight: 1.6
    letterSpacing: "normal"
  button:
    fontFamily: "IBM Plex Sans, system-ui, sans-serif"
    fontSize: "16px"
    fontWeight: 600
    lineHeight: 1.6
    letterSpacing: "normal"
  ui:
    fontFamily: "IBM Plex Sans, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.45
    letterSpacing: "normal"
  code:
    fontFamily: "IBM Plex Mono, ui-monospace, monospace"
    fontSize: "12.5px"
    fontWeight: 400
    lineHeight: "21px"
    letterSpacing: "normal"
rounded:
  control: "4px"
  action: "6px"
  window: "8px"
spacing:
  compact: "8px"
  control: "12px"
  group: "18px"
  column: "36px"
  gutter: "48px"
  section: "176px"
components:
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.bg0}"
    typography: "{typography.button}"
    rounded: "{rounded.action}"
    padding: "0 22px"
    height: "48px"
  button-secondary:
    backgroundColor: "{colors.bg1}"
    textColor: "{colors.text}"
    typography: "{typography.button}"
    rounded: "{rounded.action}"
    padding: "0 22px"
    height: "48px"
  button-secondary-hover:
    backgroundColor: "{colors.bg3}"
  engine-tab-selected:
    backgroundColor: "{colors.bg1}"
    textColor: "{colors.text}"
    padding: "0 20px"
    height: "48px"
  icon-button:
    backgroundColor: "{colors.bg2}"
    textColor: "{colors.text}"
    rounded: "{rounded.action}"
    size: "44px"
---

# Design System: Based

## Overview

**Creative North Star: "The app as the page"**

The page has no look of its own. It uses the color, type, and shape tokens of the desktop app, so a visitor sees the product before they download it. The default is Ledger, the default theme of the app. Six real themes are on the page, and a click on one changes the full page, as it does in the app.

This record describes the static page in `site/`. The source of the tokens is `ui/src/theme.ts`. If a theme changes there, change it in `site/styles.css` too. The frontmatter lists the Ledger values.

**Key characteristics:**

- Near-black ink surfaces, warm off-white text, and one brass accent.
- A large Fraunces headline next to dense 13px app controls.
- A working copy of the app window as the hero, with Capi on its top edge.
- Real screenshots of the app on demo data.

## Colors

- **bg0 to bg3:** page, raised surface, header or hover, and active control.
- **line, line-soft:** borders of controls, and the lines between rows and panes.
- **text, dim, muted:** headings and data, prose, and labels.
- **faint:** line numbers, empty values, and decoration only.
- **accent:** the primary action, the selected tab line, SQL keywords, and links (as the underline).
- **ok, err, info:** run and approve, errors, and SQL functions.

**The ink rule.** In some light and midtone themes the accent is too weak for small text. Small accent text uses `--accent-ink`, `--ok-ink`, and `--info-ink`, which mix the color with the text color. All text has a contrast of 4.5:1 or more in all six themes.

## Typography

Each theme has its own display, sans, and mono face. Ledger uses Fraunces, IBM Plex Sans, and IBM Plex Mono. All fonts are self-hosted Latin subsets in `site/assets/fonts/`, and `OFL.txt` has their licenses.

`--headline` scales headings for each theme, because some display faces are much wider (Audiowide uses 0.68). The wordmark is the display face in semibold italic.

Labels are never uppercase. Use a heavier weight for emphasis.

## Layout

The content is at most 1360px wide, with a gutter of 16 to 48px. The headline is on the left. The Atlas figure goes past the right margin, and the search figure overlaps it.

| Viewport | Change |
| --- | --- |
| At most 1240px | The object explorer hides. |
| At most 980px | Sections become one column. The engine tabs fill the top edge of the window. |
| At most 760px | The agent goes below the query. Screenshots show a readable crop. |
| At most 520px | The actions stack. Theme samples use two columns. |

The engine table, editor, results, and tab strips scroll in their own boxes. The page never scrolls sideways.

## Elevation & Depth

Borders separate surfaces. Only the app window and the search figure have a shadow. It is soft, large, and below the object.

## Shapes

Controls use 4px corners, actions 6px, and windows or figures 8px. A selected tab has a 2px accent line on its top edge. A selected sub-tab has the line on its bottom edge.

## Components

### App window

The window is live HTML with sample rows in the browser. It connects to no database and no model. Engine tabs change the connection, the SQL dialect, and the objects. Columns sort, tables open in tabs, tabs close, and the export makes a CSV file.

Capi answers one question when the window comes into view. The next prompt asks for a change, and the change waits for Approve or Reject. LanceDB and FAISS show a vector search and no change.

### Capi

The artwork and its CSS are the same as in `ui/src/components/CapiAvatar.tsx`. Capi blinks, looks at the pointer, and shows the same moods as in the app. Do not redraw or recolor Capi.

### Theme samples

Each sample is a button in its own theme, with a wordmark, a line of SQL, and a name. `aria-pressed` and a thick accent line show the current theme.

### Motion

A new theme opens as a circle from the button (700ms). New tabs wipe in, and new messages rise 6px. All use `cubic-bezier(.16, 1, .3, 1)`. With reduced motion, there is no animation, no wait, and the Atlas video does not start.

## Do's and Don'ts

### Do:

- **Do** take each color, font, and radius from the app.
- **Do** capture new screenshots when the app changes, with demo data only.
- **Do** check all six themes after a color change.
- **Do** keep the demo honest: its connection has the name "Demo Retail", and it uses sample data only.

### Don't:

- **Don't** add a color that the app theme does not have.
- **Don't** use the plain accent for small text.
- **Don't** put a label in uppercase, or a small label above a heading.
- **Don't** claim engines, numbers, or features that README.md does not have.
