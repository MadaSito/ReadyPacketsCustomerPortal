/**
 * Increment 25 (N-25ac): the Docker image keeps no backups, so its runtime stage must say so itself. Then the factory
 * reset refuses its backups option even when the image is started outside compose.yaml.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const repo = resolve(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(resolve(repo, path), "utf8");

/** ENV keys and values set in the last FROM stage of a Dockerfile (continuation lines joined). */
function finalStageEnv(dockerfile: string): Map<string, string> {
  const lines = dockerfile.replace(/\\\r?\n/g, " ").split(/\r?\n/).map((l) => l.trim());
  const lastFrom = lines.map((l) => /^FROM\s/i.test(l)).lastIndexOf(true);
  expect(lastFrom).toBeGreaterThanOrEqual(0);
  const env = new Map<string, string>();
  for (const line of lines.slice(lastFrom + 1)) {
    const m = /^ENV\s+(.*)$/i.exec(line);
    if (!m) continue;
    for (const pair of m[1]!.trim().split(/\s+/)) {
      const eq = pair.indexOf("=");
      if (eq > 0) env.set(pair.slice(0, eq), pair.slice(eq + 1).replace(/^"(.*)"$/, "$1"));
    }
  }
  return env;
}

it("the runtime stage of the Docker image sets RP_INSTALL_KIND=docker", () => {
  expect(finalStageEnv(read("deploy/docker/Dockerfile")).get("RP_INSTALL_KIND")).toBe("docker");
});

it("compose.yaml still sets it for web and worker", () => {
  expect(read("deploy/docker/compose.yaml")).toMatch(/^\s+RP_INSTALL_KIND: docker$/m);
});

it("reads only the final stage", () => {
  const env = finalStageEnv("FROM a AS build\nENV RP_INSTALL_KIND=docker\nFROM b\nENV NODE_ENV=production \\\n    X=1\n");
  expect(env.get("RP_INSTALL_KIND")).toBeUndefined();
  expect(env.get("X")).toBe("1");
});
