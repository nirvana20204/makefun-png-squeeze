// The squeeze, as a program: every screenshot in the set is decoded, re-planned as the colour type it
// earns (grey, grey and alpha, palette, RGB or RGBA), filtered row by row with the filter that leaves the
// least behind, deflated at the smallest zlib setting the data allows, and written back losslessly.
//
// Node 22, standard library only: the only compressor available at run time is node:zlib, so the search
// is over colour type, filter and zlib setting rather than over external tools. Deterministic by
// construction: every choice is made on the bytes, never on a clock.
//
// A local run names the directories:
//   MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodePng } from './png.mjs';
import { pack } from './pack2.mjs';

/** Where the instances' folders are: the grader mounts /input, a local run names a directory. */
const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';

/** Where each answer goes, as <id>/image.png: the grader mounts /output. */
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/** Every instance in the set, in id order, so a run is the same list however the directory lists. */
const ids = readdirSync(inputDir).sort();

let written = 0;
let bytes = 0;

for (const id of ids) {
  const path = join(inputDir, id, 'image.png');
  const stored = decodePng(new Uint8Array(readFileSync(path)));
  if (!stored.ok) throw new Error(`${id}/image.png does not decode: ${stored.why}`);
  const answer = pack(stored.rgba, stored.width, stored.height);
  if (answer.length >= 4_194_304) throw new Error(`${id}: ${answer.length} bytes is past the 4 MiB cap`);
  mkdirSync(join(outputDir, id), { recursive: true });
  writeFileSync(join(outputDir, id, 'image.png'), answer);
  written += 1;
  bytes += answer.length;
}

process.stdout.write(`squeeze: ${written} instance${written === 1 ? '' : 's'} answered, ${bytes} bytes in all\n`);
