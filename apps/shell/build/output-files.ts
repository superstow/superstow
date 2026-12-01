import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

/** A file in the build's static output. */
export type OutputFile = {
  /** Relative to the output folder, with forward slashes. */
  readonly path: string;
  readonly bytes: Buffer;
};

/** Every file under `publicDir`, with its contents. The build checks read
 *  the whole output, so it is walked here once for each of them. */
export async function outputFiles(publicDir: string): Promise<OutputFile[]> {
  const entries = await readdir(publicDir, { recursive: true, withFileTypes: true });
  return Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const path = join(entry.parentPath, entry.name);
        return {
          path: relative(publicDir, path).split(sep).join("/"),
          bytes: await readFile(path),
        };
      }),
  );
}
