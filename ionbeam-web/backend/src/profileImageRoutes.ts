import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Express, RequestHandler } from "express";

// Both backend/src and backend/dist are three levels below Development.
const profileDirectory = resolve(__dirname, "..", "..", "..", "unitest", "Profile");
const pngName = (name: string) => basename(name) === name && /\.png$/i.test(name);
const imageNameOrder = new Intl.Collator("en", {numeric: true});

export function parseProfileDepths(text: string, images: readonly string[]) {
  const data: unknown = JSON.parse(text);
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new Error("depths.json must contain PNG depths in nanometers or a technologyNodeNM default.");
  const listed = new Set(images);
  const depthsNM: Record<string, number> = {};
  let technologyNodeNM: number | undefined;
  for (const [name, depth] of Object.entries(data)) {
    if (name === "technologyNodeNM") {
      if (typeof depth !== "number" || !Number.isFinite(depth) || depth <= 0)
        throw new Error("technologyNodeNM in depths.json must be a positive number.");
      technologyNodeNM = depth;
      continue;
    }
    if (!listed.has(name) || typeof depth !== "number" || !Number.isFinite(depth) || depth < 0)
      throw new Error("depths.json must use existing PNG filenames and nonnegative depths in nanometers.");
    depthsNM[name] = depth;
  }
  return {depthsNM, technologyNodeNM};
}

async function readProfileDepths(images: readonly string[]) {
  try {
    const file = await open(join(profileDirectory, "depths.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw new Error("depths.json must be a regular file.");
      return parseProfileDepths(await file.readFile("utf8"), images);
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return {depthsNM: {}};
    throw error;
  }
}

export function registerProfileImageRoutes(app: Express, authorize: RequestHandler, isSimulation: () => Promise<boolean>) {
  const simulationOnly: RequestHandler = async (_req, res, next) => {
    try {
      if (await isSimulation()) next();
      else res.status(404).json({error: "Profile images are available in simulation mode only."});
    } catch {
      res.status(503).json({error: "Could not determine whether simulation is enabled."});
    }
  };
  app.get("/api/processing/profile-images", authorize, simulationOnly, async (_req, res) => {
    let images: string[];
    try {
      const entries = await readdir(profileDirectory, {withFileTypes: true});
      images = entries.filter(entry => entry.isFile() && pngName(entry.name))
        .map(entry => entry.name).sort(imageNameOrder.compare);
    } catch {
      res.status(404).json({error: "Could not read unitest/Profile."});
      return;
    }
    try {
      const calibration = await readProfileDepths(images);
      res.set("Cache-Control", "no-store").json({images, ...calibration});
    } catch (error) {
      res.status(422).json({error: error instanceof SyntaxError ? "Invalid JSON in Profile/depths.json."
        : (error as NodeJS.ErrnoException)?.code ? "Could not read Profile/depths.json."
        : error instanceof Error ? error.message : "Invalid Profile depth data."});
    }
  });
  app.get("/api/processing/profile-images/:name", authorize, simulationOnly, async (req, res) => {
    const name = req.params.name;
    if (!pngName(name)) {
      res.sendStatus(404);
      return;
    }
    try {
      const file = await open(join(profileDirectory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        if (!stat.isFile()) {
          res.sendStatus(404);
          return;
        }
        res.set({"Cache-Control": "no-store", "Content-Type": "image/png", "Content-Length": String(stat.size)});
        await pipeline(file.createReadStream({autoClose: false}), res);
      } finally {
        await file.close();
      }
    } catch {
      if (!res.headersSent && !res.destroyed) res.sendStatus(404);
    }
  });
}
