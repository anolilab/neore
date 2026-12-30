# UI PACKAGE KNOWLEDGE BASE

## OVERVIEW

Base UI component library with form elements, data grid, and AI-specific components.

## STRUCTURE

```text
packages/ui/src/
├── components/          # UI components (base elements at the top level)
│   ├── form/          # Form components
│   ├── data-grid/      # Data presentation
│   ├── ai-elements/    # AI-specific components
│   └── spreadsheet/   # Spreadsheet renderers, editor, XLSX utils
├── hooks/              # React hooks
├── lib/                # Utilities
├── icons/              # Icon system
├── types/              # TypeScript definitions
└── utils/              # Helper functions
```

## WHERE TO LOOK

| Task            | Location                | Notes                                         |
| --------------- | ----------------------- | --------------------------------------------- |
| Base components | components/             | Buttons, inputs, layouts                      |
| Forms           | components/form/        | Form validation, handling                     |
| Data grid       | components/data-grid/   | Table components                              |
| AI elements     | components/ai-elements/ | AI-specific UI                                |
| Spreadsheet     | components/spreadsheet/ | CSV/XLSX viewers, Univer editor, XLSX convert |
| Hooks           | hooks/                  | Reusable logic                                |
| Icons           | icons/                  | Icon system                                   |

## DIALOG ACTIONS

- The primary button of a dialog is `DialogAction` (`components/dialog-action.tsx`; `AlertDialogAction` and `ConfirmDialog` use it),
  one per dialog. It shows its key and runs it: Enter, or Cmd/Ctrl+Enter for a destructive one (automatic), a multi-line field, a
  step that is hard to take back, or a dialog that opens by itself (`shortcut="mod-enter"`). A second action takes `shortcut="none"`.
- A dialog's `<form>` goes inside `DialogContent` (`className="contents"`), never around it: the popup is portalled, so around it the
  submit button has no form in the DOM and saves nothing.

## POPUPS

- Every popup gives its `Portal` the `container` of `usePopupContainer()` (`hooks/use-popup-container.ts`). A modal drawer keeps the focus and
  the pointer to what is inside it, so a popup in the body closes at once there or cannot be used, and Escape closes the drawer with what was typed.
  A new popup component does the same and gets a story in `popup-container.stories.tsx`.

## DATA GRID LAYOUT

- `hooks/use-data-grid.ts` keeps every React hook call and dependency array of `useDataGrid`; the
  bodies of the big callbacks live in plain functions under `hooks/data-grid/` (keyboard, navigation,
  clipboard, scroll, pointer, search, effects, store). They take refs and `store`, never `.current`
  snapshots, and anything using Lingui's `t` (the toasts) stays inside the hook. Do not turn them
  into `use*` hooks: `useDataGrid` has destructuring defaults, so the React Compiler skips it, and a
  new default-free hook would start being compiled.
- `components/data-grid/data-grid-cell-variants.tsx` is only a barrel; each cell family is
  `data-grid-cell-<variant>.tsx`.

## SPREADSHEET COMPONENTS

```text
components/spreadsheet/
├── index.tsx                 # Barrel exports (renderers, thumbnail, univer utils)
├── csv-renderer.tsx          # Read-only CSV/TSV viewer (Table/Source, footer counts), cut to 50 columns, 20,000 rows, 1 MB
├── use-sheet-view.ts         # Search, sorting and column choice, shared by the CSV and Excel viewers; a column is its position
├── csv-table.tsx             # The table: 29px rows, only the ones in view are drawn
├── xlsx-renderer.tsx         # Multi-sheet Excel viewer (read-only)
├── spreadsheet-thumbnail.tsx # Mini 4×4 preview table for artifact cards
├── univer-sheet-editor.tsx   # Editable spreadsheet (Univer.js) — code-split
├── univer-utilities.ts       # csvToUniverWorkbook / univerWorkbookToCsv
├── formula-engine.ts         # Cell ref/range types + formula support
└── xlsx-convert.tsx          # xlsxFileToCSV / downloadAsXlsx — code-split
```

**Code-split imports** (NOT in the barrel to keep bundle small):

```ts
// Univer editor (lazy React component)
const UniverSheetEditor = lazy(() => import("@neore/ui/components/spreadsheet/univer-sheet-editor"));

// XLSX import/export utils (dynamic import)
const { downloadAsXlsx, xlsxFileToCSV } = await import("@neore/ui/components/spreadsheet/xlsx-convert");
```

**Key design decisions:**

- Storage format is always **CSV** (`documents.content`). XLSX is an interchange format only.
- `xlsxFileToCSV` imports first sheet; callers should warn when `sheetCount > 1`.
- `downloadAsXlsx` produces flat-data XLSX (no formulas/cell formatting).
- `SpreadsheetThumbnail` uses IntersectionObserver for lazy parsing.
- Package exports pattern is `"./components/*": "./src/components/*.tsx"` — new files must use `.tsx` extension even if they contain no JSX.

## MARKDOWN BLOCK CACHE

- `components/cached-markdown-block.tsx` re-runs Streamdown's block pipeline (`utils/markdown-block-cache.ts`) to keep
  finished replies' parsed trees across mounts. Bumping `streamdown`: diff its `Markdown` renderer against that pipeline.
