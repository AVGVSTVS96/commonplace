import raindrop from "./sources/raindrop.ts";
import takeout from "./sources/takeout.ts";
import xArchive from "./sources/x-archive.ts";
import { defineConfig, sampleRedaction } from "./src/config.ts";

export default defineConfig({
  sources: [xArchive, raindrop, takeout],
  redact: sampleRedaction,
});
