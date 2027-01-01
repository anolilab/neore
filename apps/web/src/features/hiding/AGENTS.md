# HIDING PRIVATE DETAILS WHILE SHARING

One switch per device covers private details on screen (`lib/hiding.ts`). A person trusts a cover, so a wrong one is worse than none.

- **A private value is drawn in a cover**: `Private` (a line of text), `PrivateBlock` (a QR code, a list of codes), `PrivateField` (a filled
  input). Where no cover can go (a label, a sentence, an avatar's name) use `standIn(value, …)` from `useStandIn()`; the person's own
  name and picture use `useHidesPersonalInfo()`, which the older account setting shares. Inside a button, link or option: `isInert`.
- The rule `private-value-in-markup` (`scripts/repo-rules/private-rules.mjs`) reports a place that forgot. A new kind of value gets its
  name in `scripts/repo-rules/private-names.mjs`, which the leak test reads too. The rule cannot see a value under a harmless name
  (`secret`, `text`): cover it by hand.
- **The leak test** (`src/storybook/hiding-leaks/`, Vitest project `storybook:hiding`) opens every page story with hiding on and fails when a
  value the mock backend answered under a private name, or an email address under any name, is in the document at any moment. A new page story is in it by
  itself. What comes with a press has its test in `covered-places.render.test.tsx`.
- **The person's own name is covered, other people's are not**: give `UserView` of somebody else `isOther`. The accounts one person switches between are
  all theirs.
- **A covered field keeps the height it was left at** (`FieldCover`): a smaller cover would move the button below from under the press that left the field.
  An empty one the server drew stays in place until it is left, so nobody loses the focus or a key as the page comes to life (`useServerField`).
- **A login may be an address** (Azure DevOps): draw it through `useShownLogin()`. The rule asks for that of `authorLogin`, `reviewers` and `assignees`; a picker
  gets it as `describe`.
- **Never put the value in the page and hide it by style**: it is read by a screen reader, found by a search and shown by a tooltip.
- **Off costs nothing**: `Private` gives its children back with nothing around them. Only `lib/hiding.ts`, `private.tsx` and `hiding-gate.tsx`
  are in the first load; covers, sign, shortcut and copy rule load while hiding is on.
- `useStandIn` returns another function in each state on purpose: the React Compiler keeps what an unchanged function made.
- **Message ids**: in a translated sentence keep the placeholder as it was (`${standIn(data.email, hidden)}` stays `{0}`), or every
  translation of it is lost.
- **The sign** (`hiding-sign.css`) has its own room at the bottom edge: full-height layouts and scrolling pages end above it. It says that
  hiding is on and nothing about the person. The shortcut only turns hiding on.
