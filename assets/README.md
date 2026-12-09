# Brand icons

`prod/app-icon.svg` is the source of truth for every app icon. Its layers are the background, the cat's shadow, the cat and its eyes.

Run `vp run icons:export` from the repository root to render the tracked macOS, Linux, Windows, web and Android assets for all three variants. Development and nightly builds reuse the artwork on a different background color so they are easy to tell apart; the colors live in `scripts/export-brand-icons.ts` and must match `androidAdaptiveBackgroundColor` in `apps/mobile/app.config.ts`. The development web exports are also copied to `apps/web/public`. Run `vp run icons:check` to verify that the generated files match the source without changing them.

Do not edit the generated PNG or ICO files directly.

## Platform shapes

- **Linux, Windows and web**: the artwork with its rounded corners.
- **macOS**: the classic pre-Tahoe grid, an 824×824 body inset 100 pixels with a soft shadow.
- **iOS and apple-touch**: the full square, because the system applies its own mask.
- **Android**: the adaptive foreground places the artwork in the central 72dp of the 108dp layer, which is the part launchers show, over a solid background color. The monochrome icon and the notification icon are white silhouettes with the eyes cut out. The splash icon composes both layers so the Android 12+ splash mask frames it like the launcher icon.

## In-app mark

`apps/web/src/components/NekoMark.tsx`, `apps/mobile/src/components/NekoMark.tsx`, `prod/logo.svg`, `apps/docs/public/logo.svg` and the mobile widget's `NekoMark.svg` draw the cat's head from the same polygons as a single-color mark. Update them together when the icon changes.

The `*/app-icon.icon` Icon Composer projects are left over from upstream and only feed iOS builds, which nekocode does not ship.
