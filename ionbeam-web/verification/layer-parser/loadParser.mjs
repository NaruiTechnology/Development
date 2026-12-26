// Loads the parser straight from the frontend sources (requires `npm install` in ionbeam-web/frontend).
import {createRequire} from "node:module";
import {fileURLToPath, pathToFileURL} from "node:url";

export async function loadParser() {
  const root = fileURLToPath(new URL("../../frontend/", import.meta.url));
  const require = createRequire(root + "package.json");
  const {createServer} = await import(pathToFileURL(require.resolve("vite")));
  const vite = await createServer({root, configFile: false, server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  return {vite, profile: await vite.ssrLoadModule("/src/lib/profileGray.ts"),
    layer: await vite.ssrLoadModule("/src/lib/layerType.ts")};
}
