import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import staticAssetsIncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/static-assets-incremental-cache";

// Read-only and free: static pages are served as `next build` prerendered them,
// as on Vercel. scripts/cf-split-build.mjs decides which ones are stored.
export default defineCloudflareConfig({
  incrementalCache: staticAssetsIncrementalCache,
});
