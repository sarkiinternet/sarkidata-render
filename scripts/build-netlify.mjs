import { writeFile } from "node:fs/promises";

const configuredApiUrl = process.env.SARKI_API_BASE_URL;
if (!configuredApiUrl) {
    throw new Error("SARKI_API_BASE_URL must be configured for the Netlify build.");
}

const apiUrl = new URL(configuredApiUrl);
if (
    apiUrl.protocol !== "https:"
    || apiUrl.pathname !== "/"
    || apiUrl.search
    || apiUrl.hash
) {
    throw new Error("SARKI_API_BASE_URL must be an HTTPS origin without a path.");
}

await writeFile(
    "dist/public/sarki-config.js",
    `window.SARKI_API_BASE_URL = ${JSON.stringify(apiUrl.origin)};\n`,
    "utf8",
);
