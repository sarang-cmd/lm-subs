/**
 * One product screenshot (`src/web/ProductShot.jsx`).
 *
 * Every image in `docs/assets/screenshots/` ships in three sizes: a 1280w
 * WebP and a 640w WebP in a srcset, plus a PNG fallback for engines without
 * WebP support. Both share the same base path, so callers pass `src` without
 * an extension.
 *
 * `?v=10` busts the CDN cache whenever the captures are re-taken. The
 * screenshots route in `vercel.json` and `scripts/vercel-build.mjs` caches
 * these versioned files for a year as immutable.
 */

const SHOT_VERSION = "10";
const DEFAULT_SIZES = "(max-width: 760px) calc(100vw - 32px), 560px";

export function ProductShot({
  src,
  alt,
  width = 1280,
  height = 800,
  eager = false,
  sizes = DEFAULT_SIZES,
}) {
  return (
    <picture>
      <source
        srcSet={`${src}.webp?v=${SHOT_VERSION} 1280w, ${src}-640w.webp?v=${SHOT_VERSION} 640w`}
        type="image/webp"
        sizes={sizes}
      />
      <img
        src={`${src}.png?v=${SHOT_VERSION}`}
        alt={alt}
        width={width}
        height={height}
        sizes={sizes}
        loading={eager ? "eager" : "lazy"}
        decoding="async"
      />
    </picture>
  );
}
