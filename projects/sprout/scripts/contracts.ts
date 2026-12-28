import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { CurriculumManifest } from "../src/contracts/curriculum.ts";
import { LearningGraph } from "../src/contracts/graph.ts";
import { AsrScore, SpeechTarget, ToneCoachResult } from "../src/contracts/speech.ts";
import { BitesManifest, ExamplesIndex, FeedManifest, WatchClipV3 } from "../src/contracts/watch.ts";

export const contracts = {
  clip: WatchClipV3,
  feed: FeedManifest,
  examples: ExamplesIndex,
  bites: BitesManifest,
  graph: LearningGraph,
  curriculum: CurriculumManifest,
  "speech-target": SpeechTarget,
  "asr-score": AsrScore,
  "tone-coach-result": ToneCoachResult,
};

export type ContractName = keyof typeof contracts;

export function jsonSchema(name: ContractName): Record<string, unknown> {
  return { $id: `sprout/${name}`, ...z.toJSONSchema(contracts[name], { io: "input", target: "draft-2020-12" }) };
}

export function problems(name: ContractName, data: unknown): string[] {
  const parsed = contracts[name].safeParse(data);
  return parsed.success ? [] : parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
}

function isContract(name: string | undefined): name is ContractName {
  return name !== undefined && Object.hasOwn(contracts, name);
}

function main([command, target, ...files]: string[]): number {
  if (command === "schema" && target) {
    mkdirSync(target, { recursive: true });
    for (const name of Object.keys(contracts) as ContractName[]) {
      writeFileSync(join(target, `${name}.schema.json`), JSON.stringify(jsonSchema(name), null, 2) + "\n");
    }
    console.log(`Wrote ${Object.keys(contracts).length} schemas to ${target}`);
    return 0;
  }
  if (command === "validate" && isContract(target) && files.length > 0) {
    let failed = 0;
    for (const file of files) {
      const found = problems(target, JSON.parse(readFileSync(file, "utf8")));
      if (found.length > 0) failed += 1;
      console.log(found.length === 0 ? `ok ${file}` : `FAIL ${file}\n  ${found.join("\n  ")}`);
    }
    return failed === 0 ? 0 : 1;
  }
  console.error(`Usage:\n  contracts schema <dir>\n  contracts validate <${Object.keys(contracts).join("|")}> <file...>`);
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
