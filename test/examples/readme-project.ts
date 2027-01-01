import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The README's "Minimal example" as a project on disk: the files are cut from
 * the README's own code blocks and written to an empty directory.
 *
 * The project lives outside this repository on purpose. The example ships no
 * tsconfig.json, and a fixture inside the repo would pick up the repo's own
 * (classic JSX) one. The example's pages use JSX without importing React, so
 * whether it builds depends on the JSX mode the installed Vite ends up with.
 */

export const repoRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../.."
);

const EXAMPLE_FILES = [
  "vite.config.ts",
  "src/routes/page.tsx",
  "src/components/Nav.tsx",
  "src/routes/props.ts",
  "src/routes/about/page.tsx",
  "src/client.tsx",
  "index.html",
];

/** A port nothing listens on, picked by the OS. */
export function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    });
  });
}

/** The code blocks of the "Minimal example" section, keyed by the path in each block's first-line comment. */
async function readExampleFiles(): Promise<Map<string, string>> {
  const readme = await readFile(join(repoRoot, "README.md"), "utf8");
  const section = /^## Minimal example\n([\s\S]*?)^## /m.exec(readme)?.[1];
  if (!section) throw new Error("README.md has no 'Minimal example' section");
  const files = new Map<string, string>();
  const block = /^```\w+\n(?:\/\/ (\S+)|<!-- (\S+) -->)\n([\s\S]*?)^```$/gm;
  for (const [, slashPath, htmlPath, body] of section.matchAll(block)) {
    files.set((slashPath ?? htmlPath)!, body!);
  }
  const found = [...files.keys()].join(", ");
  if (found !== EXAMPLE_FILES.join(", ")) {
    throw new Error(`README.md's minimal example has other files: ${found}`);
  }
  return files;
}

/**
 * Write the example, with `edit` applied to each file, and install this build
 * of the plugin into it. Returns the project directory.
 */
export async function createReadmeProject(
  edit: (path: string, body: string) => string = (_path, body) => body
): Promise<string> {
  const files = await readExampleFiles();
  // Real path: macOS's temp directory is a symlink, and the plugin reads
  // the project root off the path Vite was started from.
  const projectDir = await realpath(
    await mkdtemp(join(tmpdir(), "vprs-readme-minimal-"))
  );
  for (const [path, body] of files) {
    await mkdir(dirname(join(projectDir, path)), { recursive: true });
    await writeFile(join(projectDir, path), edit(path, body));
  }
  const pluginPackage = JSON.parse(
    await readFile(join(repoRoot, "package.json"), "utf8")
  ) as {
    dependencies: Record<string, string>;
    peerDependencies: Record<string, string>;
  };
  // What the README's install line leaves in package.json (the plugin
  // finds its own client components through this list), plus
  // "type": "module".
  await writeFile(
    join(projectDir, "package.json"),
    JSON.stringify({
      name: "readme-minimal-example",
      type: "module",
      devDependencies: {
        "vite-plugin-react-server": "*",
        ...pluginPackage.peerDependencies,
      },
    })
  );
  // The install itself: this build of the plugin, and links to the
  // packages this repo is tested with. The plugin is copied, not linked,
  // so it resolves under node_modules the way an installed package does.
  const pluginDir = join(projectDir, "node_modules/vite-plugin-react-server");
  await mkdir(pluginDir, { recursive: true });
  await cp(join(repoRoot, "package.json"), join(pluginDir, "package.json"));
  await cp(join(repoRoot, "dist"), join(pluginDir, "dist"), {
    recursive: true,
  });
  for (const dep of Object.keys({
    ...pluginPackage.dependencies,
    ...pluginPackage.peerDependencies,
  })) {
    await symlink(
      join(repoRoot, "node_modules", dep),
      join(projectDir, "node_modules", dep),
      "dir"
    );
  }
  return projectDir;
}

/** A reader's plain shell: this process's env without the variables vitest adds. */
export function readerEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      /^(NODE_OPTIONS|NODE_ENV|TEST|MODE|DEV|PROD|SSR|BASE_URL)$/.test(key) ||
      key.startsWith("VITEST")
    ) {
      delete env[key];
    }
  }
  return env;
}

/** `npx vite build --app` in the project. */
export function buildReadmeProject(
  projectDir: string
): Promise<{ status: number | null; output: string }> {
  // Through the project's own node_modules, as `npx vite` resolves it: the
  // plugin reads the project root off the path Vite was started from.
  const viteBin = join(projectDir, "node_modules/vite/bin/vite.js");
  return new Promise((done, fail) => {
    const proc = spawn(process.execPath, [viteBin, "build", "--app"], {
      cwd: projectDir,
      timeout: 150_000,
      env: readerEnv(),
    });
    let output = "";
    proc.stdout.on("data", (chunk) => (output += chunk));
    proc.stderr.on("data", (chunk) => (output += chunk));
    proc.once("error", fail);
    proc.once("close", (status) => done({ status, output }));
  });
}
