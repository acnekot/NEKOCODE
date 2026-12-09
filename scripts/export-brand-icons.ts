#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import sharp, { type Sharp } from "sharp";

import { BRAND_ASSET_PATHS, DEVELOPMENT_PUBLIC_ICON_OVERRIDES } from "./lib/brand-assets.ts";
import { encodePngIco, WINDOWS_ICON_SIZES } from "./lib/icon-export.ts";

const SOURCE_PATH = "assets/prod/app-icon.svg";
const SOURCE_BACKGROUND = "#E8E5DD";
const ANDROID_DIRECTORY = "apps/mobile/assets";
const SVG_DENSITY = 300;
const FAVICON_SIZES = [16, 32, 48] as const;
// The source keeps Inkscape layer labels; canvases that embed its children must declare the prefix.
const INKSCAPE_NAMESPACE = "http://www.inkscape.org/namespaces/inkscape";

interface IconVariant {
  readonly label: string;
  readonly background: string;
  readonly outputs: {
    readonly ios: string;
    readonly macos: string;
    readonly universal: string;
    readonly windowsIco: string;
    readonly faviconIco: string;
    readonly favicon16: string;
    readonly favicon32: string;
    readonly appleTouch: string;
    readonly webIcon192: string;
    readonly webIcon512: string;
    readonly androidSplash: string;
  };
}

// Variants share the artwork and differ only in background, so builds side by side stay distinguishable.
// Keep these colors in sync with androidAdaptiveBackgroundColor in apps/mobile/app.config.ts.
const ICON_VARIANTS: ReadonlyArray<IconVariant> = [
  {
    label: "development",
    background: "#C3D6F2",
    outputs: {
      ios: BRAND_ASSET_PATHS.developmentIosIconPng,
      macos: BRAND_ASSET_PATHS.developmentDesktopIconPng,
      universal: BRAND_ASSET_PATHS.developmentUniversalIconPng,
      windowsIco: BRAND_ASSET_PATHS.developmentWindowsIconIco,
      faviconIco: BRAND_ASSET_PATHS.developmentWebFaviconIco,
      favicon16: BRAND_ASSET_PATHS.developmentWebFavicon16Png,
      favicon32: BRAND_ASSET_PATHS.developmentWebFavicon32Png,
      appleTouch: BRAND_ASSET_PATHS.developmentWebAppleTouchIconPng,
      webIcon192: BRAND_ASSET_PATHS.developmentWebIcon192Png,
      webIcon512: BRAND_ASSET_PATHS.developmentWebIcon512Png,
      androidSplash: `${ANDROID_DIRECTORY}/android-splash-icon-dev.png`,
    },
  },
  {
    label: "nightly",
    background: "#CFC8EC",
    outputs: {
      ios: BRAND_ASSET_PATHS.nightlyIosIconPng,
      macos: BRAND_ASSET_PATHS.nightlyMacIconPng,
      universal: BRAND_ASSET_PATHS.nightlyLinuxIconPng,
      windowsIco: BRAND_ASSET_PATHS.nightlyWindowsIconIco,
      faviconIco: BRAND_ASSET_PATHS.nightlyWebFaviconIco,
      favicon16: BRAND_ASSET_PATHS.nightlyWebFavicon16Png,
      favicon32: BRAND_ASSET_PATHS.nightlyWebFavicon32Png,
      appleTouch: BRAND_ASSET_PATHS.nightlyWebAppleTouchIconPng,
      webIcon192: BRAND_ASSET_PATHS.nightlyWebIcon192Png,
      webIcon512: BRAND_ASSET_PATHS.nightlyWebIcon512Png,
      androidSplash: `${ANDROID_DIRECTORY}/android-splash-icon-nightly.png`,
    },
  },
  {
    label: "production",
    background: SOURCE_BACKGROUND,
    outputs: {
      ios: BRAND_ASSET_PATHS.productionIosIconPng,
      macos: BRAND_ASSET_PATHS.productionMacIconPng,
      universal: BRAND_ASSET_PATHS.productionLinuxIconPng,
      windowsIco: BRAND_ASSET_PATHS.productionWindowsIconIco,
      faviconIco: BRAND_ASSET_PATHS.productionWebFaviconIco,
      favicon16: BRAND_ASSET_PATHS.productionWebFavicon16Png,
      favicon32: BRAND_ASSET_PATHS.productionWebFavicon32Png,
      appleTouch: BRAND_ASSET_PATHS.productionWebAppleTouchIconPng,
      webIcon192: BRAND_ASSET_PATHS.productionWebIcon192Png,
      webIcon512: BRAND_ASSET_PATHS.productionWebIcon512Png,
      androidSplash: `${ANDROID_DIRECTORY}/android-splash-icon-prod.png`,
    },
  },
];

export class IconExportError extends Schema.TaggedError<IconExportError>()("IconExportError", {
  operation: Schema.String,
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Icon export failed to ${this.operation} ${this.path}.`;
  }
}

export class IconExportAssetsStaleError extends Schema.TaggedError<IconExportAssetsStaleError>()(
  "IconExportAssetsStaleError",
  { paths: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `Generated icon assets are stale. Run \`vp run icons:export\`.\n${this.paths.join("\n")}`;
  }
}

const render = (path: string, operation: string, build: () => Sharp) =>
  Effect.tryPromise({
    try: () => build().png().toBuffer(),
    catch: (cause) => new IconExportError({ operation, path, cause }),
  });

const svgInput = (svg: string) => sharp(Buffer.from(svg), { density: SVG_DENSITY });

const withBackground = (svg: string, background: string) =>
  svg.replace(`fill="${SOURCE_BACKGROUND}"`, `fill="${background}"`);

/** iOS and apple-touch icons are masked by the OS, so they need the full square. */
const unclipped = (svg: string) => svg.replace(' clip-path="url(#r)"', "");

/** The root element's children, to place the artwork inside another canvas. */
const innerArtwork = (svg: string) => svg.slice(svg.indexOf(">") + 1, svg.lastIndexOf("</svg>"));

const canvas = (size: number, inner: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" xmlns:inkscape="${INKSCAPE_NAMESPACE}" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${inner}</svg>`;

/** The artwork at `artSize`, centred in a `size` canvas; shapes may extend past the artwork. */
const placed = (size: number, artSize: number, inner: string) => {
  const offset = (size - artSize) / 2;
  return `<g transform="translate(${offset} ${offset}) scale(${artSize / 1024})">${inner}</g>`;
};

/** Cat and shadow on transparent: the adaptive icon's foreground layer. */
const foregroundArtwork = (svg: string) =>
  innerArtwork(unclipped(svg)).replace(/<g id="bg"[^>]*>.*?<\/g>/s, "");

/** A white silhouette with the eyes cut out, for Android's monochrome and notification icons. */
const silhouetteArtwork = (svg: string) => {
  const cat = /<g id="cat"[^>]*>(.*?)<\/g>/s.exec(svg)?.[1] ?? "";
  const eyes = /<g id="eyes"[^>]*>(.*?)<\/g>/s.exec(svg)?.[1] ?? "";
  return `<defs><mask id="eyes-cutout"><rect x="-4096" y="-4096" width="8192" height="8192" fill="#fff"/>${eyes.replaceAll('fill="#FFFFFF"', 'fill="#000"')}</mask></defs><g mask="url(#eyes-cutout)">${cat.replace(/fill="#[0-9A-Fa-f]{6}"/g, 'fill="#fff"')}</g>`;
};

// The classic macOS grid: an 824pt body inset 100pt, with a soft shadow below it.
const macosSvg = (svg: string) =>
  canvas(
    1024,
    `<defs><filter id="mac-shadow" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="14"/></filter></defs>` +
      `<rect x="100" y="110" width="824" height="824" rx="185.4" fill="#000" opacity="0.3" filter="url(#mac-shadow)"/>` +
      placed(1024, 824, innerArtwork(svg)),
  );

const resized = (path: string, source: Buffer, size: number) =>
  render(path, `resize to ${size}px`, () => sharp(source).resize(size, size));

const ico = Effect.fn("brandIcons.ico")(function* (
  path: string,
  source: Buffer,
  sizes: ReadonlyArray<number>,
) {
  const images = yield* Effect.forEach(sizes, (size) =>
    resized(path, source, size).pipe(Effect.map((contents) => ({ size, contents }))),
  );
  return encodePngIco(images);
});

const renderVariant = Effect.fn("brandIcons.renderVariant")(function* (
  source: string,
  variant: IconVariant,
) {
  const svg = withBackground(source, variant.background);
  const { outputs } = variant;
  const universal = yield* render(outputs.universal, "render", () =>
    svgInput(svg).resize(1024, 1024),
  );
  const square = yield* render(outputs.ios, "render", () =>
    svgInput(unclipped(svg)).resize(1024, 1024).flatten({ background: variant.background }),
  );
  const splash = yield* render(outputs.androidSplash, "render", () =>
    svgInput(
      canvas(
        1152,
        `<rect width="1152" height="1152" fill="${variant.background}"/>${placed(1152, 768, foregroundArtwork(svg))}`,
      ),
    ).resize(1152, 1152),
  );
  return new Map<string, Buffer>([
    [outputs.universal, universal],
    [outputs.ios, square],
    [
      outputs.macos,
      yield* render(outputs.macos, "render", () => svgInput(macosSvg(svg)).resize(1024, 1024)),
    ],
    [outputs.windowsIco, yield* ico(outputs.windowsIco, universal, WINDOWS_ICON_SIZES)],
    [outputs.faviconIco, yield* ico(outputs.faviconIco, universal, FAVICON_SIZES)],
    [outputs.favicon16, yield* resized(outputs.favicon16, universal, 16)],
    [outputs.favicon32, yield* resized(outputs.favicon32, universal, 32)],
    [outputs.appleTouch, yield* resized(outputs.appleTouch, square, 180)],
    [outputs.webIcon192, yield* resized(outputs.webIcon192, universal, 192)],
    [outputs.webIcon512, yield* resized(outputs.webIcon512, universal, 512)],
    [outputs.androidSplash, splash],
  ]);
});

// Android shows the central 72dp of a 108dp adaptive layer, so the artwork fills that window.
const renderAndroidLayers = Effect.fn("brandIcons.renderAndroidLayers")(function* (source: string) {
  const foreground = `${ANDROID_DIRECTORY}/android-icon-foreground.png`;
  const mark = `${ANDROID_DIRECTORY}/android-icon-mark.png`;
  const notification = `${ANDROID_DIRECTORY}/android-notification-icon.png`;
  const silhouette = silhouetteArtwork(source);
  return new Map<string, Buffer>([
    [
      foreground,
      yield* render(foreground, "render", () =>
        svgInput(canvas(432, placed(432, 288, foregroundArtwork(source)))).resize(432, 432),
      ),
    ],
    [
      mark,
      yield* render(mark, "render", () =>
        svgInput(canvas(432, placed(432, 288, silhouette))).resize(432, 432),
      ),
    ],
    // The notification icon crops to the cat's head so it reads at 24dp.
    [
      notification,
      yield* render(notification, "render", () =>
        svgInput(
          `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="276 315 760 760">${silhouette}</svg>`,
        ).resize(96, 96),
      ),
    ],
  ]);
});

const isCurrent = Effect.fn("brandIcons.isCurrent")(function* (path: string, contents: Buffer) {
  const fs = yield* FileSystem.FileSystem;
  const existing = yield* fs.readFile(path).pipe(Effect.option);
  return existing._tag === "Some" && Buffer.from(existing.value).equals(contents);
});

export const exportBrandIcons = Effect.fn("exportBrandIcons")(function* (checkOnly: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repositoryRoot = path.resolve(import.meta.dirname, "..");
  const at = (relativePath: string) => path.join(repositoryRoot, relativePath);
  const source = yield* fs
    .readFileString(at(SOURCE_PATH))
    .pipe(
      Effect.mapError(
        (cause) => new IconExportError({ operation: "read", path: SOURCE_PATH, cause }),
      ),
    );

  const generated = new Map<string, Buffer>();
  for (const variant of ICON_VARIANTS) {
    yield* Console.log(`Rendering ${variant.label} icons...`);
    for (const [relativePath, contents] of yield* renderVariant(source, variant)) {
      generated.set(relativePath, contents);
    }
  }
  for (const [relativePath, contents] of yield* renderAndroidLayers(source)) {
    generated.set(relativePath, contents);
  }
  for (const override of DEVELOPMENT_PUBLIC_ICON_OVERRIDES) {
    const contents = generated.get(override.sourceRelativePath);
    if (contents !== undefined) generated.set(override.targetRelativePath, contents);
  }

  if (checkOnly) {
    const stale = yield* Effect.filter([...generated.entries()], ([relativePath, contents]) =>
      isCurrent(at(relativePath), contents).pipe(Effect.map((current) => !current)),
    );
    if (stale.length > 0) {
      return yield* new IconExportAssetsStaleError({
        paths: stale.map(([relativePath]) => relativePath),
      });
    }
    yield* Console.log(`All ${generated.size} generated icon assets are current.`);
    return;
  }

  yield* Effect.forEach(
    generated,
    ([relativePath, contents]) =>
      fs
        .writeFile(at(relativePath), contents)
        .pipe(
          Effect.mapError(
            (cause) => new IconExportError({ operation: "write", path: relativePath, cause }),
          ),
        ),
    { discard: true },
  );
  yield* Console.log(`Updated ${generated.size} generated icon assets.`);
});

export const exportBrandIconsCommand = Command.make(
  "export-brand-icons",
  {
    check: Flag.Boolean("check").pipe(
      Flag.withDescription("Verify generated icon assets without modifying files."),
      Flag.withDefault(false),
    ),
  },
  ({ check }) => exportBrandIcons(check),
).pipe(Command.withDescription(`Render every app icon from ${SOURCE_PATH}.`));

if (import.meta.main) {
  Command.run(exportBrandIconsCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
