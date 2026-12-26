import { publish } from "@sharkord/plugin-builder";

// Publishes a GitHub release and opens a PR against Sharkord/plugins.
// GITHUB_TOKEN is read from the local .env file by Bun.
await publish({ repo: "behbody/SharkTube" });
