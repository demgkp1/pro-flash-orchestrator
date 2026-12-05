#!/usr/bin/env node
/**
 * Generic Skill pack consistency tests (v0.9.0 design §7): the pack's
 * dispatch templates must be byte-identical to the canonical templates in
 * the repo root SKILL.md, its tier table must match the core TIER_TABLE,
 * and its L0 labeling must be honest (no guard claims).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const lib = await import('./lib.mjs');
const canonical = fs.readFileSync(path.join(ROOT, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
const pack = fs.readFileSync(path.join(ROOT, 'skill-pack', 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
const packReadme = fs.readFileSync(path.join(ROOT, 'skill-pack', 'README.md'), 'utf8').replace(/\r\n/g, '\n');

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed += 1; console.log('PASS ' + name); }
  catch (error) { failures.push(name); console.error('FAIL ' + name + ': ' + error.stack); }
}

/** Extract the fenced block that starts with the given marker line. */
function fencedBlock(text, marker) {
  const start = text.indexOf(marker);
  assert.notEqual(start, -1, 'marker not found: ' + marker);
  const open = text.lastIndexOf('```', start);
  const close = text.indexOf('```', start);
  assert.ok(open !== -1 && close !== -1, 'fence not found around: ' + marker);
  return text.slice(open, close + 3);
}

test('frontmatter declares the generic skill identity', () => {
  assert.match(pack, /^---\nname: pro-flash-orchestrator\n/);
  assert.match(pack, /description:/);
});

test('dispatch templates are byte-identical to the canonical SKILL.md', () => {
  for (const marker of ['[FLASH-WORKER] 调研：', '[FLASH-WORKER] 严格基于标杆实现']) {
    assert.equal(fencedBlock(pack, marker), fencedBlock(canonical, marker), marker);
  }
});

test('tier table in the pack matches the core TIER_TABLE', () => {
  for (const [tier, limits] of Object.entries(lib.TIER_TABLE)) {
    const row = new RegExp(
      `\\| ${tier} \\| ${limits.directRead} \\| ${limits.directWrite} \\| ${limits.benchmark}(?:/batch)? \\| <=${limits.fanout} \\| ${limits.batches} \\| ${limits.auditCap} \\|`);
    assert.match(pack, row, 'tier row ' + tier);
  }
});

test('L0 honesty: pack labels itself rules-only and makes no guard claims', () => {
  assert.match(pack, /L0/);
  assert.match(pack, /soft constraint/i);
  assert.match(packReadme, /L0/);
  const claims = pack.match(/(?<![\w-])(guard|intercept|enforc)\w*/gi) || [];
  // Every guard-family word must appear inside a paragraph that carries a
  // negation/limitation marker (paragraphs wrap across lines).
  for (const paragraph of pack.split(/\n\s*\n/)) {
    if (/(?<![\w-])(guard|intercept|enforc)/i.test(paragraph)) {
      assert.match(paragraph, /\b(no|not|never|nothing|without|cannot|can't|n't|only)\b/i,
        'unguarded claim in paragraph: ' + paragraph.slice(0, 120));
    }
  }
  assert.ok(claims.length > 0, 'expected the pack to discuss its limits');
});

test('pack carries the report contracts and red lines', () => {
  assert.match(pack, /4-column table/);
  assert.match(pack, /\[FORCE-PRO\]/);
  assert.match(pack, /git status --porcelain/);
});

console.log(`\nSkill pack: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) process.exit(1);
