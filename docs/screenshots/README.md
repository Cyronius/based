# Screenshots

The README references these by exact filename. Drop them in here and it completes itself — no
markdown edits needed.

## Capture settings

- **Browser capture with the e2e harness** (`specs/based/tests/e2e`), not a photo of the native window.
  Use a viewport of 1360x765 at 2x. The README shows the images at `width="800"` (900 for the hero).
- **Use a demo database with non-sensitive data.** Schema names, table names, and rows are legible
  in every one of these.
- **Pick one theme and stay in it** for all shots except `themes.png`, so the page reads as one
  product. The set uses `ledger`, the default theme.
- Close anything transient — no half-open menus, no error toasts, no empty grids.

## The list

| File | Shot | Must be visible |
|---|---|---|
| `hero.png` | Full window: query tab, results populated, agent mid-answer in the right rail | All three regions at once; a real result grid; a SQL block in chat showing its Insert/Run buttons |
| `agent-tabs.png` | The agent has just opened a new tab with results | The new tab in the strip **and** its populated grid — this is the "not a chat bubble" proof |
| `agent-approval.png` | A `run_mutation` approval card in the rail | The proposed SQL and the Approve/Reject buttons |
| `agent-activity.png` | The activity feed mid-run | Thinking → tool-name steps, spinner on the current one, and one settled row expanded to show JSON args + result |
| `atlas.gif` | **Animated**, 6–10s, under ~8 MB — UMAP converging | The condensing motion from noise into structure, cluster tints, legend chips. Highest-value asset on the page. |
| `plan.png` | Execution plan operator tree with one node selected | The detail card: estimated vs actual rows, costs |
| `details.png` | Table Details sub-view, scrolled to show breadth | Indexes, Foreign keys, and the DDL block together |
| `lance-search.png` | LanceDB Data tab in Search mode, results returned | The `_distance` column, and a vector column that shows as `vec[32] [...]` |
| `themes.png` | 3x2 composite of the same view in 6 themes | 2 dark, 2 midtone, 2 light — pick pairs whose **fonts** differ, not just palettes |

## Also worth having (not yet referenced by the README)

| File | Shot |
|---|---|
| `social-preview.png` | 1280x640, hero crop + wordmark. Set it under repo Settings → Social preview; it's what renders when the link is shared anywhere. |
| `atlas-lasso.png` | Lasso selection with the bottom grid panel populated |
| `diagram.png` | ER diagram tab, 6–10 tables, PK/FK glyphs and edges legible |
| `edit-data.png` | Edit Data with dirty-cell tints and the Review SQL peek open |
| `settings-agent.png` | Gear → Agent, a profile configured against LM Studio, params JSON visible |

## The GitHub Pages site

`site/assets/shots/` has crops from the same captures: the ER diagram, the table designer, a plan, a
vector search, and the Atlas video. Make these again when you make the images above again.
