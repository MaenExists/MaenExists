import { defineConfig } from "astro/config";

export default defineConfig({
  site: "https://maenexists.pages.dev",
  vite: {
    server: {
      // `npm run dev` serves the UI; `npm run dev:api` runs the real Pages
      // Functions + local D1 on :8788. Proxy API calls there.
      proxy: { "/api": "http://127.0.0.1:8788" },
    },
  },
});
