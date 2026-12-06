import { defineConfig, loadEnv, type PluginOption } from "vite";
import react from "@vitejs/plugin-react";
import { sentryVitePlugin } from "@sentry/vite-plugin";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

// Read package.json once at config time so VITE_APP_VERSION can tag
// Sentry releases (and any future telemetry) without each component
// having to import package.json directly. Falls back to "0.0.0" if
// the file ever moves; the fallback isn't shipped in production
// because the path is stable in this repo.
const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgVersion: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(resolve(__dirname, "package.json"), "utf-8"));
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

/** The dev server's build tag: a SemVer pre-release + build-metadata suffix
 *  from `git describe` against the last release tag, e.g. "dev.3+282e962.dirty"
 *  (3 commits past the tag, uncommitted changes on top). Shown after the
 *  version in Settings > About and by the DevConsole `version` command, so two
 *  dev rounds can be told apart. Display only: the updater and Sentry keep the
 *  bare package.json version (a "-dev" tag would sort BELOW its own release
 *  and make the updater offer it). Empty for every build (`vite build`). */
function devBuildTag(): string {
  try {
    const d = execFileSync("git", ["describe", "--tags", "--long", "--dirty", "--match", "v*"], {
      cwd: __dirname, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000,
    }).trim();
    const m = /^v[^-]+-(\d+)-g([0-9a-f]+)(-dirty)?$/.exec(d);
    if (m) return `dev.${m[1]}+${m[2]}${m[3] ? ".dirty" : ""}`;
  } catch {
    // No git, or no release tag reachable: the bare tag still marks it.
  }
  return "dev";
}

// https://vite.dev/config/
export default defineConfig(async ({ mode, command }) => {
  // ── Sentry source map upload ────────────────────────────────────────────
  // The plugin runs only when (a) SENTRY_AUTH_TOKEN, SENTRY_ORG, and
  // SENTRY_PROJECT are all present, and (b) we're building (not serving
  // dev). All three live in `.env.local` (gitignored) — see `.env.example`
  // for the full key list. In dev, or when any var is missing, the plugin
  // is omitted entirely so `pnpm dev` and `pnpm build` keep working
  // offline / on a fresh clone with no Sentry creds.
  //
  // Source maps land in `dist/assets/*.map` during production build, get
  // uploaded to Sentry, then deleted from `dist/` so the final installer
  // never ships them to end users. The bundle keeps `sourcemap: 'hidden'`
  // so JS files have NO `//# sourceMappingURL=` comment — even if a user
  // tried to inspect the bundle they'd find no map references.
  //
  // `loadEnv(mode, cwd, "")` reads every var from .env / .env.local / .env.[mode]
  // (the empty prefix tells Vite "give me ALL env vars, not just VITE_*").
  const env = loadEnv(mode, process.cwd(), "");
  const sentryAuthToken = env.SENTRY_AUTH_TOKEN ?? "";
  const sentryOrg       = env.SENTRY_ORG ?? "";
  const sentryProject   = env.SENTRY_PROJECT ?? "";
  // EU customers (DSN ending `*.ingest.de.sentry.io`) point this at
  // https://de.sentry.io/. Default sentry.io is the US region.
  const sentryUrl       = env.SENTRY_URL ?? "https://sentry.io/";

  // ── React Compiler trial (OFF by default) ───────────────────────────────
  // `AURA_REACT_COMPILER=1` runs babel-plugin-react-compiler (1.x, React 19
  // target) through plugin-react's Babel pass. `panicThreshold: "none"` means
  // a function the compiler cannot handle is left exactly as written (a
  // bail-out), never a broken build. A build prints one summary line
  // (compiled / bailed / skipped, bail-outs grouped by category);
  // `AURA_REACT_COMPILER_LOG=1` also lists every bail-out with file:line.
  // Opt one component out with a `"use no memo";` directive at its top.
  // A store hook that reads module-level state during render and re-renders
  // only through a useSyncExternalStore VERSION number MUST opt out (or return
  // the data itself from getSnapshot): the compiler compiles it without a
  // bail-out, drops the unread version and caches the store read on the
  // hook's arguments, so it silently goes stale (useAnilistMedia,
  // useAnilistTitle, useMovieEarly and the Simkl hooks opt out for this).
  const compilerOn = process.env.AURA_REACT_COMPILER === "1";
  const compilerVerbose = process.env.AURA_REACT_COMPILER_LOG === "1";
  const compilerStats = { compiled: 0, bailed: 0, skipped: 0, pipeline: 0 };
  const compilerReasons = new Map<string, number>();
  // One function can report several errors: count bailed FUNCTIONS by their
  // location (bounded by the number of functions in src/).
  const compilerBailedFns = new Set<string>();
  const rel = (f: string | null) =>
    (f ?? "?").replace(/\\/g, "/").replace(__dirname.replace(/\\/g, "/") + "/", "");
  const compilerLogger = {
    logEvent(filename: string | null, event: any) {
      const line = event?.fnLoc?.start?.line ?? "?";
      switch (event?.kind) {
        case "CompileSuccess":
          compilerStats.compiled++;
          break;
        case "CompileError": {
          compilerStats.bailed++;
          compilerBailedFns.add(`${rel(filename)}:${line}:${event?.fnLoc?.start?.column ?? "?"}`);
          const d = event.detail;
          const key = `${d?.category ?? "?"}: ${d?.reason ?? "?"}`;
          compilerReasons.set(key, (compilerReasons.get(key) ?? 0) + 1);
          if (compilerVerbose) {
            const loc = d?.primaryLocation?.()?.start?.line ?? line;
            console.log(`[react-compiler] bail ${rel(filename)}:${line} (at ${loc}) ${key}`);
          }
          break;
        }
        case "CompileSkip":
          compilerStats.skipped++;
          if (compilerVerbose) {
            console.log(`[react-compiler] skip ${rel(filename)}:${line} ${event.reason}`);
          }
          break;
        case "PipelineError":
          compilerStats.pipeline++;
          console.warn(`[react-compiler] pipeline error ${rel(filename)}:${line} ${event.data}`);
          break;
        default:
          break;
      }
    },
  };
  const plugins: PluginOption[] = [
    compilerOn
      ? react({
          babel: {
            plugins: [
              [
                "babel-plugin-react-compiler",
                { target: "19", panicThreshold: "none", logger: compilerLogger },
              ],
            ],
          },
        })
      : react(),
  ];
  if (compilerOn) {
    plugins.push({
      name: "aura-react-compiler-report",
      apply: "build",
      closeBundle() {
        const s = compilerStats;
        console.log(
          `[react-compiler] compiled ${s.compiled}, bailed ${compilerBailedFns.size} (${s.bailed} errors), skipped ${s.skipped}, pipeline errors ${s.pipeline}`,
        );
        [...compilerReasons.entries()]
          .sort((a, b) => b[1] - a[1])
          .forEach(([k, n]) => console.log(`[react-compiler]   ${n} x ${k}`));
      },
    });
  }
  const sentryEnabled =
    mode === "production" &&
    sentryAuthToken !== "" &&
    sentryOrg !== "" &&
    sentryProject !== "";
  if (sentryEnabled) {
    plugins.push(
      sentryVitePlugin({
        authToken: sentryAuthToken,
        org: sentryOrg,
        project: sentryProject,
        url: sentryUrl,
        // Tag uploaded artifacts with the Aura version so Sentry can group
        // events by release. Matches `release:` in main.tsx::Sentry.init.
        release: { name: pkgVersion },
        sourcemaps: {
          // Strip maps from the output bundle after upload. Sentry has
          // them; end users don't need them — keeps the installer small
          // and the JS un-deobfuscatable in the field.
          filesToDeleteAfterUpload: ["./dist/assets/*.map"],
        },
        // `silent: false` so build output shows the upload step happening.
        // Flip to true once the integration is verified if the noise
        // bothers you.
        silent: false,
      }),
    );
  }
  return ({
  plugins,
  define: {
    "import.meta.env.VITE_APP_VERSION": JSON.stringify(pkgVersion),
    "import.meta.env.VITE_APP_BUILD_TAG": JSON.stringify(command === "serve" ? devBuildTag() : ""),
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    // Tauri ships with WebView2 (Chromium) on Windows, WKWebView on macOS, and
    // WebKitGTK on Linux — all evergreen. We can target modern syntax without
    // any transpile cost.
    target: "esnext",
    minify: "esbuild",
    // `'hidden'` produces source maps but omits the
    // `//# sourceMappingURL=…` comment from the JS bundle, so end users
    // can't load them in dev tools or download them by guessing the
    // filename. The Sentry vite plugin (when enabled) finds them by
    // their on-disk path, uploads to Sentry, and deletes them from
    // dist/ afterwards — see the `sentryVitePlugin(...)` block above.
    // When the plugin is disabled (no Sentry creds), the maps are
    // generated but never shipped because the Tauri bundler only
    // packages files referenced by index.html.
    sourcemap: "hidden",
    // Hand-tuned chunk split: React + react-dom split out so the framework
    // bundle stays cacheable across app updates. Tauri's IPC SDK is small
    // and tightly coupled to app code, so we leave it inline.
    rollupOptions: {
      output: {
        manualChunks: {
          react: ["react", "react-dom"],
        },
      },
    },
    // Bumped warning threshold — the main app bundle clears 500 KB
    // minified before vendor split, which is reasonable for a
    // feature-rich SPA but would otherwise trip Vite's default warning
    // every build.
    chunkSizeWarningLimit: 600,
  },
  esbuild: {
    // CRITICAL: don't drop console.* in production. The F12 DevConsole
    // intercepts console.log/info/warn/error/debug at runtime (see
    // src/DevConsole.tsx) so users can capture diagnostics into bug
    // reports without dev-tooling experience. Stripping here would
    // silently kill that surface. `debugger` statements are still
    // dropped — those should never ship.
    drop: ["debugger"],
  },
  });
});