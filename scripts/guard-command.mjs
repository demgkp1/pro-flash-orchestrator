#!/usr/bin/env node
/**
 * PreToolUse guard for `run_command` (v0.9.x).
 *
 * Enforces:
 *   - S1 protected state files (`mode.json` and `bypass-turn.json`)
 *   - Shell read/write bypass detection (`analyzeShellIntent`)
 *   - Unbounded >400KB file dumps and unbounded `git log`
 *   - Subagent shell write claiming, thrash circuit breaker, and concurrent
 *     heavy-build tiered control (`BUILD_LOCK_FILE`)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALLOW,
  BUILD_LOCK_FILE,
  adapterFor,
  basenameOf,
  currentMode,
  detectHarness,
  fileInfo,
  getArgs,
  getHarness,
  isExemptPath,
  isNativeReadExempt,
  isNativeWriteExempt,
  isProtectedStateFile,
  isSubAgent,
  lastUserInput,
  logDecision,
  maskSecrets,
  mentions,
  output,
  readCapabilities,
  readPayload,
  readSession,
  recordMetric,
  resolvePath,
  sessionExists,
  setContext,
  targetWorkerModel,
  tierLimits,
  toolName,
  updateSession,
} from './lib.mjs';

const DUMP_BYTES = 400 * 1024;
const MAX_READ_SPAN = 150;
const BUILD_LOCK_TTL_MS = 60 * 1000;
const DEFAULT_BUILD_LOCK_WAIT_MS = 12000;
const PROTECTED_STATE_RE = /\b(?:mode\.json|bypass-turn\.json)\b/i;
const UNBOUNDED_READERS = /(?:^|[;&|]\s*|\$\w+\s*=\s*|\(\s*)(cat|type|Get-Content|gc|more|less)\b/i;
const DOTNET_READERS = /\[(?:System\.)?IO\.File\]::(ReadAllText|ReadAllLines|ReadAllBytes|ReadLines)\s*\(\s*(\([^\)]+\)|"[^"]+"|'[^']+'|[^,)\s]+)/i;
const BOUNDED_FLAG = /(^|\s)-(TotalCount|Tail|First|Last|Head)\b/i;
const SAFE_SINK_PIPE = /\|\s*(?:Set-Content|Add-Content|sc|ac|Out-File|Out-Null)\b/i;
const REDIRECT_TARGET = /(?<!2)(?:1?>>|1?>|&>)\s*(?!&[12]\b)(?:["'][^"']+["']|\$null\b|\/dev\/null\b|NUL\b|[^\s|;&<>]+)/i;
const GIT_LOG = /(?:^|[;&|`(]\s*|\bxargs\s+(?:-\S+\s+)*)git\b(?:\s+(?:-[^\s]+(?:\s+[^\s-;|<>&]+)?))*\s+log\b/i;
const GIT_LOG_BOUND = /(-n\s*\d+|--max-count|-n\d+|\s-\d+\b|--oneline\s+-n)/i;

const READER_COMMANDS = new Set(['cat', 'head', 'tail', 'sed', 'awk', 'nl', 'bat', 'get-content', 'gc']);
const NULL_SINKS = new Set(['/dev/null', 'nul', '$null', '&0', '&1', '&2']);

function normFilePath(file) {
  return process.platform === 'win32'
    ? path.normalize(file).toLowerCase()
    : path.normalize(file);
}

function unquote(value) {
  return String(value || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/^\\"/, '')
    .replace(/\\"$/, '');
}

function stripOuterQuotes(str) {
  let s = String(str || '').trim();
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    const q = s[0];
    const inner = s.slice(1, -1).trim();
    if (q === '"') {
      return inner.replace(/\\"/g, '"').replace(/""/g, '"').replace(/`"/g, '"');
    }
    return inner;
  }
  return s;
}

export function unwrapCommand(command) {
  let cmd = String(command || '').trim();
  let changed = true;
  let iterations = 0;
  while (changed && iterations < 5) {
    iterations += 1;
    changed = false;

    if ((cmd.startsWith('"') && cmd.endsWith('"')) || (cmd.startsWith("'") && cmd.endsWith("'"))) {
      const q = cmd[0];
      let closedEarly = false;
      let escaped = false;
      for (let i = 1; i < cmd.length - 1; i += 1) {
        const c = cmd[i];
        if (escaped) {
          escaped = false;
          continue;
        }
        if (c === '\\' || (q === '"' && c === '`')) {
          escaped = true;
          continue;
        }
        if (c === q) {
          if (q === '"' && cmd[i + 1] === '"') {
            i += 1;
            continue;
          }
          closedEarly = true;
          break;
        }
      }
      if (!closedEarly) {
        cmd = stripOuterQuotes(cmd);
        changed = true;
      }
    }

    // cmd /c or cmd /k
    const cmdMatch = cmd.match(/^(?:(?:[^\s"']*[\/\\\\])?cmd(?:\.exe)?)\s+(?:\/[cC]|\/[kK])\s+([\s\S]+)$/i);
    if (cmdMatch) {
      cmd = stripOuterQuotes(cmdMatch[1]);
      changed = true;
      continue;
    }

    // bash / sh / zsh
    const bashMatch = cmd.match(
      /^(?:wsl(?:\.exe)?\s+(?:--\s+)?)?(?:(?:[^\s"']*[\/\\\\])?(?:bash|sh|zsh)(?:\.exe)?)\s+(?:-[a-zA-Z]*c\s+)([\s\S]+)$/i
    );
    if (bashMatch) {
      cmd = stripOuterQuotes(bashMatch[1]);
      changed = true;
      continue;
    }

    // wsl direct command: wsl cat ... or wsl -- cat ...
    const wslMatch = cmd.match(/^wsl(?:\.exe)?\s+(?:--\s+)?([\s\S]+)$/i);
    if (wslMatch) {
      cmd = stripOuterQuotes(wslMatch[1]);
      changed = true;
      continue;
    }

    // powershell / pwsh with explicit -Command or -c
    const pwshWithFlag = /^(?:(?:[^\s"']*[\/\\\\])?(?:powershell(?:\.exe)?|pwsh(?:\.exe)?))\s+[\s\S]*?-(?:Command|c)\s+([\s\S]+)$/i;
    const pwshFlagMatch = cmd.match(pwshWithFlag);
    if (pwshFlagMatch) {
      cmd = stripOuterQuotes(pwshFlagMatch[1]);
      changed = true;
      continue;
    }

    // powershell / pwsh direct without -Command
    const pwshDirect = /^(?:(?:[^\s"']*[\/\\\\])?(?:powershell(?:\.exe)?|pwsh(?:\.exe)?))\s+(?:-(?:NoProfile|NonInteractive|NoLogo)\s+)*([\s\S]+)$/i;
    const pwshDirectMatch = cmd.match(pwshDirect);
    if (pwshDirectMatch) {
      cmd = stripOuterQuotes(pwshDirectMatch[1]);
      changed = true;
      continue;
    }

    // scriptblock: & { ... } or { ... }
    const blockMatch = cmd.match(/^(?:&\s*)?\{([\s\S]+)\}$/);
    if (blockMatch) {
      cmd = stripOuterQuotes(blockMatch[1]);
      changed = true;
      continue;
    }
  }
  return cmd;
}

function cleanSubExpression(raw) {
  let s = unquote(raw);
  const subExpr = s.match(/^\(\s*(?:Resolve-Path|Convert-Path|Get-Item|gi|gp)\s+(?:-(?:Path|LiteralPath)\s+)?("[^"]+"|'[^']+'|[^)\s]+)\s*\)$/i);
  if (subExpr) return unquote(subExpr[1]);
  if (s.startsWith('(') && s.endsWith(')')) {
    s = unquote(s.slice(1, -1).trim());
  }
  return s;
}

// Keep quoted paths and Resolve-Path expressions intact, while separating
// lists/pipes/redirections. This is lexical inspection, not shell evaluation.
function commandTokens(command) {
  const tokens = [];
  let token = '';
  let quote = '';
  let depth = 0;
  let escaped = false;
  const flush = () => { if (token) tokens.push(token); token = ''; };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (escaped) { token += ch; escaped = false; continue; }
    if (ch === '`' && quote !== "'") { token += ch; escaped = true; continue; }
    if (quote) {
      token += ch;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { token += ch; quote = ch; continue; }
    if (ch === '(') depth += 1;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && /\s/.test(ch)) { flush(); continue; }
    if (depth === 0 && /[,|<>;]/.test(ch)) {
      flush();
      if ((ch === '>' || ch === '<') && command[i + 1] === ch) {
        tokens.push(ch + ch); i += 1;
      } else tokens.push(ch);
      continue;
    }
    token += ch;
  }
  flush();
  return tokens;
}

function splitPipeSegments(command) {
  const segments = [];
  let current = '';
  let quote = '';
  let depth = 0;
  let escaped = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (escaped) { current += ch; escaped = false; continue; }
    if ((ch === '\\' || ch === '`') && quote !== "'") { current += ch; escaped = true; continue; }
    if (quote) {
      current += ch;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
    if (ch === '(') depth += 1;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && ch === '|') {
      if (command[i + 1] === '|') {
        current += '||';
        i += 1;
        continue;
      }
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function parseDownstreamPipeBound(tokens) {
  let bound = null;
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i] !== '|') continue;
    const name = String(tokens[i + 1] || '').toLowerCase();
    const end = tokens.indexOf('|', i + 1);
    const args = tokens.slice(i + 2, end < 0 ? tokens.length : end);
    if (name === 'select-object' || name === 'select') {
      const idx = args.findIndex((arg, j) => /^-(?:First|Last)$/i.test(arg) && /^\d+$/.test(args[j + 1] || ''));
      if (idx >= 0) {
        const n = Number(args[idx + 1]);
        bound = bound === null ? n : Math.min(bound, n);
      }
    } else if (name === 'head' || name === 'tail') {
      if (args.some((arg) => /^(?:-.*f.*|--follow(?:=.*)?)$/.test(arg))) continue;
      const countIdx = args.findIndex((arg) => /^(?:-[nc]|--lines|--bytes)$/.test(arg));
      if (countIdx >= 0) {
        if (/^\d+$/.test(args[countIdx + 1] || '')) {
          const n = Number(args[countIdx + 1]);
          bound = bound === null ? n : Math.min(bound, n);
        }
      } else if (args.length === 0) {
        bound = bound === null ? 10 : Math.min(bound, 10);
      } else if (args.every((arg) => /^(?:-\d+|-[nc]\d+|--(?:lines|bytes)=\d+)$/.test(arg))) {
        for (const arg of args) {
          const m = arg.match(/(\d+)$/);
          if (m) {
            const n = Number(m[1]);
            bound = bound === null ? n : Math.min(bound, n);
          }
        }
      }
    }
  }
  return bound;
}

function isBoundedPipeline(command) {
  return parseDownstreamPipeBound(commandTokens(command)) !== null;
}

function isReadOnlyModePipeline(command) {
  // Unknown programs and executable substitutions remain blocked. Only
  // recognisable read operations may mention the protected configuration.
  if (/\$\(|`/.test(command)) return false;
  const tokens = commandTokens(command);
  const readCommands = new Set([
    'cat', 'type', 'get-content', 'gc', 'head', 'tail', 'more', 'less', 'rg', 'grep',
    'select-string', 'get-item', 'test-path', 'get-childitem', 'ls', 'stat', 'file',
    'select-object', 'select', 'sort-object', 'measure-object', 'out-string', 'out-null',
    'write-output', 'echo', 'printf',
  ]);
  const sinks = new Set(['set-content', 'add-content', 'out-file', 'sc', 'ac', 'tee']);
  let expectCommand = true;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '>' || token === '>>') {
      const target = unquote(tokens[++i] || '');
      if (!target || PROTECTED_STATE_RE.test(target) || /[()]/.test(target) ||
          (target.includes('$') && target !== '$null')) return false;
      continue;
    }
    if (token === '<' || token === '<<' || token === ';') return false;
    if (token === '|') { expectCommand = true; continue; }
    if (expectCommand) {
      const name = token.toLowerCase();
      if (name === 'git' && /^(?:diff|show|log|status)$/.test(tokens[i + 1] || '')) {
        expectCommand = false;
        continue;
      }
      if (sinks.has(name)) {
        const end = tokens.indexOf('|', i + 1);
        const args = tokens.slice(i + 1, end < 0 ? tokens.length : end);
        if (args.some((arg) => PROTECTED_STATE_RE.test(arg) || arg.includes('$'))) return false;
      } else if (!readCommands.has(name)) return false;
      expectCommand = false;
    } else if (token.startsWith('{') || token.startsWith('&') ||
               (token.startsWith('(') && !/^\(\s*(?:Resolve-Path|Convert-Path|Get-Item|gi)\b/i.test(token))) {
      return false;
    }
  }
  return !expectCommand;
}

function extractDumpTargets(command) {
  const dotnetMatch = command.match(DOTNET_READERS);
  if (dotnetMatch) {
    const rest = command.slice(dotnetMatch.index + dotnetMatch[0].length);
    const stmtMatch = rest.match(/^(?:(?![;&]|&&|\|\|)[\s\S])*/);
    const readerStmt = stmtMatch ? stmtMatch[0] : rest;
    if (SAFE_SINK_PIPE.test(readerStmt) || REDIRECT_TARGET.test(readerStmt)) {
      return [];
    }
    return [{ reader: `[IO.File]::${dotnetMatch[1]}`, rawPath: cleanSubExpression(dotnetMatch[2]) }];
  }

  const match = command.match(UNBOUNDED_READERS);
  if (!match) return [];
  const reader = match[1];
  const rest = command.slice(match.index + match[0].length);

  // Check if this reader statement/pipeline has safe sink or output redirection
  const stmtMatch = rest.match(/^(?:(?![;&]|&&|\|\|)[\s\S])*/);
  const readerStmt = stmtMatch ? stmtMatch[0] : rest;
  if (SAFE_SINK_PIPE.test(readerStmt) || REDIRECT_TARGET.test(readerStmt)) {
    return [];
  }

  const targets = [];
  const tokens = commandTokens(rest);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (/^[|;&<>]/.test(token)) break;
    if (token === ',') continue;
    if (token.startsWith('-')) {
      if (/^-(?:Encoding|Delimiter|Filter|Include|Exclude|TotalCount|Tail)$/i.test(token)) i += 1;
      continue;
    }
    // Only cmd.exe TYPE's actual switches are options; /tmp/file is a path.
    if (reader.toLowerCase() === 'type' && /^\/[abp]$/i.test(token)) continue;
    targets.push({ reader, rawPath: cleanSubExpression(token) });
  }
  return targets;
}

export function splitTopLevelPipelines(command) {
  const pipelines = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escape = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      escape = true;
      current += ch;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
        if (current.trim()) pipelines.push(current.trim());
        current = '';
        i += 1;
        continue;
      }
      if (ch === ';' || ch === '\n') {
        if (current.trim()) pipelines.push(current.trim());
        current = '';
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) pipelines.push(current.trim());
  return pipelines.length > 0 ? pipelines : [command.trim()];
}

export function getSubPipelines(command) {
  const topPipelines = splitTopLevelPipelines(command);
  const result = [];
  for (const p of topPipelines) {
    const unwrapped = unwrapCommand(p);
    const sub = splitTopLevelPipelines(unwrapped);
    for (const s of sub) {
      result.push(s);
    }
  }
  return result.length > 0 ? result : [command.trim()];
}

function isInWorkspace(targetPath, workspacePaths) {
  if (!targetPath || !Array.isArray(workspacePaths) || workspacePaths.length === 0) return false;
  const normTarget = normFilePath(path.resolve(targetPath));
  return workspacePaths.some((ws) => {
    if (!ws || typeof ws !== 'string') return false;
    const normWs = normFilePath(path.resolve(ws));
    const rel = path.relative(normWs, normTarget);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  });
}

function isNullOrSpecialSink(raw) {
  const s = unquote(raw).trim().toLowerCase();
  return !s || NULL_SINKS.has(s) || /^&[012]$/.test(s);
}

function stripLeadingAssignments(tokens) {
  let idx = 0;
  // PowerShell `$var = cmd ...`
  if (tokens.length >= 3 && tokens[0].startsWith('$') && tokens[1] === '=') {
    idx = 2;
  }
  // POSIX `FOO=bar BAZ=1 cmd ...`
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
    idx += 1;
  }
  return tokens.slice(idx);
}

function stripRedirectionsAndCollectWrites(tokens) {
  const argTokens = [];
  const redirects = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === '>' || tok === '>>') {
      const target = tokens[i + 1] || '';
      const prev = argTokens[argTokens.length - 1];
      if (prev === '1' || prev === '2' || prev === '&') argTokens.pop();
      if (target && !isNullOrSpecialSink(target)) {
        redirects.push({ command: tok, rawPath: cleanSubExpression(target) });
      }
      i += 1;
      continue;
    }
    if (tok === '<' || tok === '<<') {
      i += 1;
      continue;
    }
    argTokens.push(tok);
  }
  return { argTokens, redirects };
}

function parseSedCommand(args, inPlace) {
  const expressions = [];
  const rawPaths = [];
  let sawScriptFlag = false;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (tok === ',') continue;
    if (tok === '-e' || tok === '--expression' || tok === '-f' || tok === '--file') {
      sawScriptFlag = true;
      if (args[i + 1] !== undefined) {
        if (tok === '-e' || tok === '--expression') expressions.push(args[i + 1]);
        i += 1;
      }
      continue;
    }
    if (tok.startsWith('--expression=')) {
      sawScriptFlag = true;
      expressions.push(tok.slice('--expression='.length));
      continue;
    }
    if (tok.startsWith('--file=')) {
      sawScriptFlag = true;
      continue;
    }
    if (/^-e.+/.test(tok)) {
      sawScriptFlag = true;
      expressions.push(tok.slice(2));
      continue;
    }
    if (tok.startsWith('-')) continue;
    if (!sawScriptFlag && expressions.length === 0) {
      expressions.push(tok);
      continue;
    }
    rawPaths.push(cleanSubExpression(tok));
  }
  if (inPlace) return { rawPaths, bounded: false, span: null };
  let bounded = false;
  let span = null;
  if (expressions.length === 1) {
    const expr = unquote(expressions[0]).trim();
    const rangeMatch = expr.match(/^(\d+)\s*,\s*(\d+)\s*p$/);
    const quitMatch = expr.match(/^(\d+)\s*q$/);
    const singleMatch = expr.match(/^(\d+)\s*p$/);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      if (end >= start) {
        bounded = true;
        span = end - start + 1;
      }
    } else if (quitMatch) {
      bounded = true;
      span = Number(quitMatch[1]);
    } else if (singleMatch) {
      bounded = true;
      span = 1;
    }
  }
  return { rawPaths, bounded, span };
}

function parsePerlWriteTargets(args) {
  const rawPaths = [];
  let sawCodeFlag = false;
  let sawInPlace = false;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (tok === '--') {
      rawPaths.push(...args.slice(i + 1).map(cleanSubExpression));
      break;
    }
    if (tok.startsWith('-')) {
      if (/^-[a-zA-Z]*i/.test(tok)) sawInPlace = true;
      if (tok === '-e' || tok === '-E') {
        sawCodeFlag = true;
        i += 1;
        continue;
      }
      if (/^-[a-zA-Z]*[eE]$/.test(tok)) {
        sawCodeFlag = true;
        i += 1;
        continue;
      }
      if (/^-[eE].+/.test(tok)) {
        sawCodeFlag = true;
        continue;
      }
      if (tok === '-I' || tok === '-M' || tok === '-m' || tok === '-F') {
        i += 1;
      }
      continue;
    }
    if (!sawCodeFlag) {
      sawCodeFlag = true;
      continue;
    }
    rawPaths.push(cleanSubExpression(tok));
  }
  return sawInPlace ? rawPaths : [];
}

function parseHeadTailCommand(args) {
  const rawPaths = [];
  let count = null;
  let unboundedFlag = false;
  let byteMode = false;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (tok === ',') continue;
    if (tok === '--') {
      rawPaths.push(...args.slice(i + 1).map(cleanSubExpression));
      break;
    }
    if (/^(?:-.*f.*|--follow(?:=.*)?)$/.test(tok)) {
      unboundedFlag = true;
      continue;
    }
    if (tok === '-n' || tok === '--lines') {
      const val = args[i + 1] || '';
      if (/^\d+$/.test(val)) count = Number(val);
      else unboundedFlag = true;
      i += 1;
      continue;
    }
    if (tok === '-c' || tok === '--bytes') {
      byteMode = true;
      i += 1;
      continue;
    }
    if (/^-n(\d+)$/.test(tok)) {
      count = Number(tok.match(/^-n(\d+)$/)[1]);
      continue;
    }
    if (/^--lines=(\d+)$/.test(tok)) {
      count = Number(tok.match(/^--lines=(\d+)$/)[1]);
      continue;
    }
    if (/^-[nc][+-]\d+$/.test(tok) || /^--lines=[+-]\d+$/.test(tok)) {
      unboundedFlag = true;
      continue;
    }
    if (/^-(\d+)$/.test(tok)) {
      count = Number(tok.slice(1));
      continue;
    }
    if (/^-[nc]\d+$/.test(tok) || /^--bytes=/.test(tok)) {
      if (tok.startsWith('-c') || tok.startsWith('--bytes=')) byteMode = true;
      continue;
    }
    if (tok.startsWith('-')) continue;
    rawPaths.push(cleanSubExpression(tok));
  }
  const bounded = !unboundedFlag && (count !== null || !byteMode);
  const span = bounded ? (count !== null ? count : 10) : null;
  return { rawPaths, bounded, span };
}

function parseAwkCommand(args) {
  const expressions = [];
  const rawPaths = [];
  let sawProgram = false;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (tok === ',') continue;
    if (tok === '-F' || tok === '-v' || tok === '-f' || tok === '-W' || tok === '-E') {
      if (tok === '-f' || tok === '-E') sawProgram = true;
      i += 1;
      continue;
    }
    if (tok.startsWith('-')) continue;
    if (!sawProgram) {
      sawProgram = true;
      expressions.push(unquote(tok).trim());
      continue;
    }
    rawPaths.push(cleanSubExpression(tok));
  }
  let bounded = false;
  let span = null;
  if (expressions.length === 1) {
    const expr = expressions[0];
    const upperOnly = expr.match(/NR\s*<=?\s*(\d+)/);
    const range = expr.match(/NR\s*>=?\s*(\d+)\s*&&\s*NR\s*<=?\s*(\d+)/);
    if (range) {
      const s = Number(range[1]);
      const e = Number(range[2]);
      if (e >= s) { bounded = true; span = e - s + 1; }
    } else if (upperOnly && !/NR\s*>/.test(expr)) {
      bounded = true;
      span = Number(upperOnly[1]);
    }
  }
  return { rawPaths, bounded, span };
}

function parseBatCommand(args) {
  const rawPaths = [];
  let bounded = false;
  let span = null;
  const valueFlags = new Set([
    '-l', '--language', '--theme', '--style', '--pager', '--wrap', '--tabs',
    '--terminal-width', '--map-syntax', '--line-range', '-r',
  ]);
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (tok === ',') continue;
    if (tok === '--line-range' || tok === '-r') {
      const val = unquote(args[i + 1] || '');
      const m = val.match(/^(\d+):(\d+)$/);
      if (m && Number(m[2]) >= Number(m[1])) {
        bounded = true;
        span = Number(m[2]) - Number(m[1]) + 1;
      }
      i += 1;
      continue;
    }
    const eqRange = tok.match(/^--line-range=(\d+):(\d+)$/);
    if (eqRange && Number(eqRange[2]) >= Number(eqRange[1])) {
      bounded = true;
      span = Number(eqRange[2]) - Number(eqRange[1]) + 1;
      continue;
    }
    if (valueFlags.has(tok)) {
      i += 1;
      continue;
    }
    if (tok.startsWith('-')) continue;
    rawPaths.push(cleanSubExpression(tok));
  }
  return { rawPaths, bounded, span };
}

function parseGetContentCommand(args) {
  const rawPaths = [];
  let bounded = false;
  let span = null;
  let expectPathValues = false;
  const valueFlags = new Set(['-encoding', '-delimiter', '-filter', '-include', '-exclude', '-readcount']);
  const countFlags = new Set(['-totalcount', '-head', '-first', '-tail', '-last']);
  const pathFlags = new Set(['-path', '-literalpath']);
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    const lower = tok.toLowerCase();
    if (tok === ',') continue;
    if (pathFlags.has(lower)) {
      expectPathValues = true;
      continue;
    }
    if (countFlags.has(lower)) {
      expectPathValues = false;
      const val = unquote(args[i + 1] || '');
      if (/^\d+$/.test(val)) {
        bounded = true;
        span = Number(val);
      }
      i += 1;
      continue;
    }
    if (valueFlags.has(lower)) {
      expectPathValues = false;
      i += 1;
      continue;
    }
    if (tok.startsWith('-')) {
      expectPathValues = false;
      continue;
    }
    expectPathValues = expectPathValues && args[i + 1] === ',';
    rawPaths.push(cleanSubExpression(tok));
  }
  return { rawPaths, bounded, span };
}

function parseSimpleReader(cmdBase, args) {
  const rawPaths = [];
  const nlValueFlags = cmdBase === 'nl'
    ? new Set(['-b', '-d', '-f', '-h', '-i', '-l', '-n', '-s', '-v', '-w'])
    : null;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (tok === ',') continue;
    if (nlValueFlags && nlValueFlags.has(tok)) {
      i += 1;
      continue;
    }
    if (tok.startsWith('-')) continue;
    rawPaths.push(cleanSubExpression(tok));
  }
  return { rawPaths, bounded: false, span: null };
}

function parsePowerShellWriteCommand(args) {
  const rawPaths = [];
  const valueFlags = new Set(['-value', '-encoding', '-width', '-filter', '-include', '-exclude', '-inputobject']);
  const pathFlags = new Set(['-path', '-literalpath', '-filepath']);
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    const lower = tok.toLowerCase();
    if (tok === ',') continue;
    if (pathFlags.has(lower)) {
      if (args[i + 1] !== undefined) {
        rawPaths.push(cleanSubExpression(args[i + 1]));
        i += 1;
      }
      continue;
    }
    if (valueFlags.has(lower)) {
      i += 1;
      continue;
    }
    if (tok.startsWith('-')) continue;
    rawPaths.push(cleanSubExpression(tok));
  }
  return rawPaths;
}

/**
 * Lightweight lexical intent analysis of a shell command.
 * Identifies workspace file reads (and line bounds) and workspace file writes.
 */
export function analyzeShellIntent(cmd, workspacePaths = [], payload = {}) {
  const command = String(cmd || '').trim();
  const wsList = Array.isArray(workspacePaths) && workspacePaths.length > 0
    ? workspacePaths
    : Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : [];
  const resolveCtx = { ...payload, workspacePaths: wsList };
  const reads = [];
  const writes = [];
  if (!command) return { reads, writes };

  const pushWrite = (sourceCmd, rawPath) => {
    if (!rawPath || isNullOrSpecialSink(rawPath) || rawPath.includes('$')) return;
    const resolved = resolvePath(rawPath, resolveCtx);
    if (!resolved) return;
    writes.push({
      command: sourceCmd,
      rawPath,
      path: resolved,
      inWorkspace: isInWorkspace(resolved, wsList),
      exempt: isExemptPath(resolved, payload),
      protectedState: isProtectedStateFile(resolved),
    });
  };

  const pushRead = (sourceCmd, rawPath, bounded, span) => {
    if (!rawPath || isNullOrSpecialSink(rawPath) || rawPath.includes('$')) return;
    const resolved = resolvePath(rawPath, resolveCtx);
    if (!resolved) return;
    const info = fileInfo(resolved);
    reads.push({
      command: sourceCmd,
      rawPath,
      path: resolved,
      inWorkspace: isInWorkspace(resolved, wsList),
      exempt: isExemptPath(resolved, payload),
      protectedState: isProtectedStateFile(resolved),
      bounded,
      span,
      lines: info.exists ? info.lines : null,
      bytes: info.exists ? info.bytes : null,
    });
  };

  for (const pipe of getSubPipelines(command)) {
    const effPipe = unwrapCommand(pipe);
    const pipeTokens = commandTokens(effPipe);
    const downstreamBound = parseDownstreamPipeBound(pipeTokens);
    const segments = splitPipeSegments(effPipe);
    const hasSafeSink = SAFE_SINK_PIPE.test(effPipe);
    const hasStdoutRedir = REDIRECT_TARGET.test(effPipe);

    for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
      const seg = segments[segIdx];
      const segTokens = commandTokens(seg);
      const { argTokens, redirects } = stripRedirectionsAndCollectWrites(segTokens);
      for (const r of redirects) pushWrite(r.command, r.rawPath);

      const cleanTokens = stripLeadingAssignments(argTokens);
      if (cleanTokens.length === 0) continue;
      const cmdRaw = unquote(cleanTokens[0]);
      const cmdBase = path.posix.basename(cmdRaw.replace(/\\/g, '/')).replace(/\.exe$/i, '').toLowerCase();
      const args = cleanTokens.slice(1);

      if (cmdBase === 'sed') {
        const isInPlace = args.some((a) => /^-[a-zA-Z]*i/.test(a) || /^--in-place/i.test(a));
        const parsed = parseSedCommand(args, isInPlace);
        if (isInPlace) {
          for (const p of parsed.rawPaths) pushWrite('sed -i', p);
          continue;
        }
        if (!hasSafeSink && !hasStdoutRedir) {
          const effBounded = parsed.bounded || downstreamBound !== null;
          const effSpan = parsed.span !== null ? parsed.span : downstreamBound;
          for (const p of parsed.rawPaths) pushRead(cmdBase, p, effBounded, effSpan);
        }
        continue;
      }

      if (cmdBase === 'perl') {
        for (const p of parsePerlWriteTargets(args)) pushWrite('perl -i', p);
        continue;
      }

      if (cmdBase === 'tee') {
        for (const tok of args) {
          if (tok === ',' || tok.startsWith('-')) continue;
          pushWrite('tee', cleanSubExpression(tok));
        }
        continue;
      }

      if (
        cmdBase === 'set-content' || cmdBase === 'out-file' || cmdBase === 'add-content' ||
        (segIdx > 0 && (cmdBase === 'sc' || cmdBase === 'ac'))
      ) {
        for (const p of parsePowerShellWriteCommand(args)) pushWrite(cmdRaw, p);
        continue;
      }

      if (READER_COMMANDS.has(cmdBase) && !hasSafeSink && !hasStdoutRedir) {
        let parsed;
        if (cmdBase === 'head' || cmdBase === 'tail') parsed = parseHeadTailCommand(args);
        else if (cmdBase === 'awk') parsed = parseAwkCommand(args);
        else if (cmdBase === 'bat') parsed = parseBatCommand(args);
        else if (cmdBase === 'get-content' || cmdBase === 'gc') parsed = parseGetContentCommand(args);
        else parsed = parseSimpleReader(cmdBase, args);

        const effBounded = parsed.bounded || downstreamBound !== null;
        const effSpan = parsed.span !== null ? parsed.span : downstreamBound;
        for (const p of parsed.rawPaths) pushRead(cmdBase, p, effBounded, effSpan);
      }
    }
  }

  return { reads, writes };
}

function unwrapRunnerTokens(tokens) {
  let list = stripLeadingAssignments(tokens);
  while (list.length > 0) {
    const head = path.posix.basename(unquote(list[0]).replace(/\\/g, '/')).replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
    if (head === 'npx' || head === 'pnpx' || head === 'bunx') {
      let i = 1;
      while (i < list.length && list[i].startsWith('-')) i += 1;
      list = list.slice(i);
      continue;
    }
    if ((head === 'uv' || head === 'poetry') && String(list[1] || '').toLowerCase() === 'run') {
      list = list.slice(2);
      continue;
    }
    if (head === 'pnpm' && String(list[1] || '').toLowerCase() === 'exec') {
      list = list.slice(2);
      continue;
    }
    break;
  }
  return list;
}

function hasSpecificTestFileArg(cmdName, args) {
  const valueFlagsByTool = {
    pytest: new Set(['-k', '-m', '-c', '-o', '--rootdir', '--confcutdir', '--basetemp', '--junitxml', '--cov', '--cov-report', '--log-level', '--maxfail', '-W']),
    jest: new Set(['-c', '--config', '-t', '--testnamepattern', '--testpathpattern', '--projects', '--rootdir', '--roots', '--maxworkers', '--reporters', '--env']),
    vitest: new Set(['-c', '--config', '-t', '--testnamepattern', '--root', '--dir', '--environment', '--reporter', '--pool', '--maxworkers']),
  };
  const valueFlags = valueFlagsByTool[cmdName] || new Set();
  const subcmds = new Set(['run', 'watch', 'bench', 'typecheck', 'related']);
  for (let i = 0; i < args.length; i += 1) {
    const tok = unquote(args[i]);
    if (!tok) continue;
    if (valueFlags.has(tok.toLowerCase())) {
      i += 1;
      continue;
    }
    if (tok.startsWith('-')) continue;
    if (cmdName === 'vitest' && subcmds.has(tok.toLowerCase())) continue;
    if (/[\\/]|::|\.(?:py|js|mjs|cjs|ts|tsx|jsx)$/i.test(tok)) return true;
  }
  return false;
}

function classifyBuildCommand(command) {
  let hasScoped = false;
  for (const pipe of getSubPipelines(command)) {
    const effPipe = unwrapCommand(pipe);
    for (const seg of splitPipeSegments(effPipe)) {
      const { argTokens } = stripRedirectionsAndCollectWrites(commandTokens(seg));
      const tokens = unwrapRunnerTokens(argTokens);
      if (tokens.length === 0) continue;
      const cmdRaw = unquote(tokens[0]).replace(/\\/g, '/');
      const cmdBase = path.posix.basename(cmdRaw).replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase();
      const args = tokens.slice(1);
      const arg0 = unquote(args[0] || '').toLowerCase();
      const arg1 = unquote(args[1] || '').toLowerCase();

      if (cmdBase === 'hvigorw' || cmdBase === 'gradle' || cmdBase === 'gradlew' || cmdBase === 'mvn' || cmdBase === 'mvnw') {
        return 'full';
      }
      if ((cmdBase === 'next' || cmdBase === 'nuxt' || cmdBase === 'vite') && arg0 === 'build') {
        return 'full';
      }
      if (cmdBase === 'npm' && arg0 === 'run' && arg1 === 'build') return 'full';
      if ((cmdBase === 'pnpm' || cmdBase === 'yarn') && (arg0 === 'build' || (arg0 === 'run' && arg1 === 'build'))) {
        return 'full';
      }
      if (cmdBase === 'make' && arg0 === 'all') return 'full';

      if (cmdBase === 'cargo' && (arg0 === 'build' || arg0 === 'test' || arg0 === 'check' || arg0 === 'clippy')) {
        const scoped = args.some((a) => /^(?:-p|--package|--test|--bin)(?:=.*)?$/.test(unquote(a)) || /^-p.+/.test(unquote(a)));
        if ((arg0 === 'build' || arg0 === 'test') && !scoped) return 'full';
        hasScoped = true;
        continue;
      }

      if (cmdBase === 'pytest' || cmdBase === 'jest' || cmdBase === 'vitest') {
        if (!hasSpecificTestFileArg(cmdBase, args)) return 'full';
        continue;
      }

      if (cmdBase === 'go' && (arg0 === 'test' || arg0 === 'build')) {
        hasScoped = true;
        continue;
      }
      if (cmdBase === 'tsc' && !args.some((a) => /^(?:-v|--version|-h|--help)$/.test(a))) {
        hasScoped = true;
      }
    }
  }
  return hasScoped ? 'scoped' : 'none';
}

function getBuildLockWaitMs() {
  const raw = process.env.PRO_BUILD_LOCK_WAIT_MS;
  if (raw !== undefined && raw !== '' && Number.isFinite(Number(raw))) {
    return Math.max(0, Number(raw));
  }
  return DEFAULT_BUILD_LOCK_WAIT_MS;
}

function acquireBuildLock(convId, toolCallId) {
  const waitMs = getBuildLockWaitMs();
  const start = Date.now();
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  const payload = JSON.stringify({
    pid: process.pid,
    convId: String(convId || 'unknown'),
    toolCallId: String(toolCallId || ''),
    ts: Date.now(),
  });
  try {
    fs.mkdirSync(path.dirname(BUILD_LOCK_FILE), { recursive: true, mode: 0o700 });
  } catch {
    /* ignore */
  }
  while (true) {
    try {
      const fd = fs.openSync(BUILD_LOCK_FILE, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, payload, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        let reaped = false;
        try {
          const st = fs.statSync(BUILD_LOCK_FILE);
          let owner = null;
          try {
            owner = JSON.parse(fs.readFileSync(BUILD_LOCK_FILE, 'utf8'));
          } catch {
            owner = null;
          }
          const age = Date.now() - (Number(owner?.ts) || st.mtimeMs || 0);
          let deadOwner = false;
          if (Number.isInteger(owner?.pid) && owner.pid > 0) {
            try {
              process.kill(owner.pid, 0);
            } catch (killErr) {
              if (killErr && killErr.code === 'ESRCH') deadOwner = true;
            }
          } else if (Date.now() - st.mtimeMs > 3000) {
            deadOwner = true;
          }
          if (deadOwner || age > BUILD_LOCK_TTL_MS) {
            try {
              fs.unlinkSync(BUILD_LOCK_FILE);
              reaped = true;
            } catch {
              /* lost race to unlink */
            }
          }
        } catch {
          reaped = true;
        }
        if (reaped) continue;
        const elapsed = Date.now() - start;
        if (elapsed >= waitMs) return false;
        Atomics.wait(sleepBuf, 0, 0, Math.min(50, Math.max(1, waitMs - elapsed)));
      } else {
        const elapsed = Date.now() - start;
        if (elapsed >= waitMs) return false;
        Atomics.wait(sleepBuf, 0, 0, Math.min(50, Math.max(1, waitMs - elapsed)));
      }
    }
  }
}

function decide() {
  const payload = readPayload();
  setContext(payload);
  const mode = currentMode();
  if (mode === 'off') return ALLOW;

  const tool = toolName(payload);
  if (tool !== 'run_command') return ALLOW;

  const args = getArgs(payload);
  const command = String(args.CommandLine || args.Command || args.command || '');
  if (!command.trim()) return ALLOW;

  const convId = String(payload.conversationId || 'unknown');
  const deny = (rule, reason) => {
    logDecision({
      hook: 'guard-command',
      tool,
      mode,
      rule,
      action: mode === 'enforce' ? 'deny' : 'would-deny',
      command: command.slice(0, 200),
    });
    return mode === 'shadow' ? ALLOW : { decision: 'deny', reason };
  };

  /* S1: mode.json & bypass-turn.json are protected by security policy */
  const pipelines = getSubPipelines(command);
  if (pipelines.some((pipe) => PROTECTED_STATE_RE.test(pipe) && !isReadOnlyModePipeline(unwrapCommand(pipe)))) {
    const isBypassOnly = /\bbypass-turn\.json\b/i.test(command) && !/\bmode\.json\b/i.test(command);
    return deny(
      isBypassOnly ? 'bypass-turn-json' : 'mode-json',
      isBypassOnly
        ? '【安全拦截】禁止通过命令修改 bypass-turn.json。单轮直行旁路只能由用户在面板手动武装。'
        : '【安全拦截】禁止通过命令修改 mode.json。运行模式为用户安全配置，只能由用户在 .state/mode.json 手动配置。',
    );
  }

  const intent = analyzeShellIntent(command, payload.workspacePaths, payload);
  if (intent.writes.some((w) => w.protectedState)) {
    return deny(
      'protected-config',
      '【安全拦截】禁止通过命令修改受保护的运行状态配置文件（mode.json / bypass-turn.json）。',
    );
  }

  if (isSubAgent(payload)) {
    // Role detection may just have recovered a parent from the transcript or
    // spawn pool. Read the child session afterwards to use that saved link.
    const child = readSession(convId);
    const explicitParent = payload.parentConversationId || payload.callerContext?.parentConversationId;
    const parentId = String(explicitParent || child.parentConversationId || '');
    const parent = parentId && parentId !== convId ? readSession(parentId) : null;
    const entry = {
      command: maskSecrets(command).slice(0, 300),
      ts: Date.now(),
      conversationId: convId,
      // PreToolUse proves admission, not execution success or an exit status.
      status: 'allowed',
      ...(child.auditBatchId || parent?.auditBatchId ? { auditBatchId: child.auditBatchId || parent.auditBatchId } : {}),
    };
    const thrashLimit = Math.max(2, Number(process.env.PRO_THRASH_LIMIT) || 3);
    const normCmd = entry.command.trim().replace(/\s+/g, ' ');
    const prevCommands = Array.isArray(child.subagentCommands) ? child.subagentCommands : [];
    let consecutiveSame = 0;
    for (let i = prevCommands.length - 1; i >= 0; i -= 1) {
      const prev = prevCommands[i];
      if (entry.auditBatchId && prev?.auditBatchId && prev.auditBatchId !== entry.auditBatchId) break;
      if (String(prev?.command || '').trim().replace(/\s+/g, ' ') === normCmd) consecutiveSame += 1;
      else break;
    }
    if (normCmd && consecutiveSame + 1 >= thrashLimit) {
      const reason = `【死循环熔断拦截】检测到子代理在同一任务中连续重复执行相同命令已达上限（${consecutiveSame + 1}次，即连续 ${consecutiveSame} 次失败重试）。已物理熔断当前重试循环，请立即按 [ESCALATE] 契约（阻塞点 / 失败命令 / 最后20行关键报错 / 已修改文件清单 / 建议调整方案）交回 Pro 接管！`;
      recordMetric({ thrashBlocked: 1 }, { convId });
      logDecision({ hook: 'guard-command', tool, mode, sub: true,
        action: mode === 'shadow' ? 'shadow-deny' : 'deny',
        rule: 'thrash-circuit-breaker', command: entry.command, count: consecutiveSame + 1, reason });
      if (mode !== 'shadow') return { decision: 'deny', reason };
    }

    const subWrites = intent.writes.filter((w) => w.inWorkspace && !w.exempt);
    if (subWrites.length > 0) {
      if ((!parentId || parentId === convId) && adapterFor(payload._harness || getHarness()).supportsSpawnPool) {
        return deny(
          'parent-unresolved',
          '【父会话关联缺失】无法安全认领源码文件。请由主控重新派单并携带父会话标识，将所需变更写入四列表格交主控合并。',
        );
      }
      if (parentId && parentId !== convId) {
        const normTargets = [...new Set(subWrites.map((w) => normFilePath(w.path)))];
        let conflict = null;
        const claimed = updateSession(parentId, (state) => {
          const claims = state.batchFileClaims && typeof state.batchFileClaims === 'object' &&
            !Array.isArray(state.batchFileClaims) ? state.batchFileClaims : {};
          for (const target of normTargets) {
            const owner = claims[target];
            if (owner && owner !== convId) {
              conflict = { file: target, owner: String(owner) };
              return;
            }
          }
          for (const target of normTargets) claims[target] = convId;
          state.batchFileClaims = claims;
        });
        if (!claimed) {
          return deny('state-update', '【状态锁忙或写入失败】并发文件认领暂时无法安全更新，请稍后重试本次工具调用。');
        }
        if (conflict) {
          recordMetric({ shellBypassBlocked: 1, writesDenied: 1 }, { convId });
          return deny(
            'shell-write-conflict',
            `【并发互斥守门】Shell 写入目标 ${basenameOf(conflict.file)} 已被同批次并行子代理 (${conflict.owner.slice(0, 8)}) 锁定修改。严禁多代理交叉修改同一文件！请勿通过命令修改该文件，将所需变更写入最终四列表格交由主控模型统一合并。`,
          );
        }
      }
    }

    if (Number(parent?.currentBatchSpawns || 0) > 1) {
      const buildKind = classifyBuildCommand(command);
      if (buildKind === 'full') {
        recordMetric({ buildBlocked: 1 }, { convId });
        return deny(
          'concurrent-full-build',
          '【并发构建拦截】当前处于多子代理并发批次，禁止子代理执行全量构建或全量测试（避免编译锁竞争与磁盘踩踏）。请改用单文件/单测试局部自检，全量构建由 Pro 终审统一执行。',
        );
      }
      if (buildKind === 'scoped' && mode === 'enforce') {
        const toolCallId = String(payload?.toolCall?.id || payload?.tool_use_id || '');
        if (!acquireBuildLock(convId, toolCallId)) {
          recordMetric({ buildBlocked: 1 }, { convId });
          return deny(
            'build-mutex-busy',
            `【构建互斥锁忙】同批次另一子代理正在执行共享缓存局部构建（等待 ${getBuildLockWaitMs()}ms 超时），为避免触发 Hook 超时与缓存锁竞争，本次构建已快速退避。请先检查其他文件或稍后重试。`,
          );
        }
      }
    }

    const recordCommand = (state) => {
      state.subagentCommands = [...(Array.isArray(state.subagentCommands) ? state.subagentCommands : []), entry].slice(-10);
    };
    const recorded = updateSession(convId, (state) => {
      if (entry.auditBatchId && !state.auditBatchId) state.auditBatchId = entry.auditBatchId;
      recordCommand(state);
    });
    const parentRecorded = parent && sessionExists(parentId) ? updateSession(parentId, recordCommand) : true;
    logDecision({ hook: 'guard-command', tool, mode, sub: true,
      action: recorded && parentRecorded ? 'pass' : 'command-record-failed', command: entry.command,
      recorded: Boolean(recorded && parentRecorded) });
    return ALLOW;
  }

  /* Main-agent policy checks ---------------------------------------------- */
  const initialState = sessionExists(convId) ? readSession(convId) : null;
  const nativeReadExempt = isNativeReadExempt(payload, initialState);
  const nativeWriteExempt = isNativeWriteExempt(payload, initialState);
  const directBypass = Boolean(
    mentions(payload, '[DIRECT]') ||
    (initialState && initialState.userTurnSequence > 0 && initialState.directBypassTurn === initialState.userTurnSequence)
  );
  const readBypass = directBypass || mentions(payload, '[ALLOW-READ]');
  const writeBypass = directBypass || mentions(payload, '[ALLOW-WRITE]') ||
    mentions(payload, '[FORCE-PRO]') || mentions(payload, '[FORCE-ARGON]');

  const wsWrites = intent.writes.filter((w) => w.inWorkspace && !w.exempt);
  if (!nativeWriteExempt && !writeBypass && wsWrites.length > 0) {
    const { strategy } = readCapabilities(payload);
    const baseWriteLimit = strategy === 'flash-main-relaxed' ? 4 : 2;
    const worker = targetWorkerModel(undefined, 'self', payload);
    const uInput = lastUserInput(payload).trim();
    const normWrites = [...new Set(wsWrites.map((w) => normFilePath(w.path)))];
    let writeDenied = false;
    let effWrites = baseWriteLimit;
    let prevWrites = [];
    let turnBypass = false;

    const updated = updateSession(convId, (state) => {
      if (isNativeWriteExempt(payload, state) ||
        (state.userTurnSequence > 0 && state.directBypassTurn === state.userTurnSequence)) {
        turnBypass = true;
        return;
      }
      if (uInput && uInput !== state.lastWriteUserInput) {
        state.lastWriteUserInput = uInput;
        state.writesSinceDispatch = [];
        state.benchmarkWrites = [];
      }
      const writeList = Array.isArray(state.writesSinceDispatch) ? state.writesSinceDispatch : [];
      const limits = state.taskTier ? tierLimits(state.taskTier, strategy) : null;
      effWrites = limits ? limits.directWrite : baseWriteLimit;
      const nextList = [...new Set([...writeList, ...normWrites])];
      if (nextList.length > effWrites) {
        writeDenied = true;
        prevWrites = writeList;
        return;
      }
      state.writesSinceDispatch = nextList;
    });
    if (!updated) {
      return deny('state-update', '【状态锁忙或写入失败】写入配额暂时无法安全更新，请稍后重试本次工具调用。');
    }
    if (!turnBypass && writeDenied) {
      recordMetric({ shellBypassBlocked: 1, writesDenied: 1 }, { convId });
      return deny(
        'shell-write-bypass',
        `【命令写旁路拦截】检测到通过 Shell 直接修改工作区文件将超出当前直改上限（${effWrites} 个，已修改：${prevWrites.map((p) => path.basename(p)).join(', ') || '无'}）。请改用 edit_file / write_file，或外派 invoke_subagent(TypeName="self", Model="${worker}") 处理剩余文件。`,
      );
    }
  }

  for (const pipe of pipelines) {
    const effPipe = unwrapCommand(pipe);

    /* bounded or safely sunk pipelines are fine ---------------------------- */
    if (
      isBoundedPipeline(effPipe) ||
      SAFE_SINK_PIPE.test(pipe) ||
      SAFE_SINK_PIPE.test(effPipe)
    ) {
      continue;
    }

    /* unbounded file dump -------------------------------------------------- */
    const dumps = extractDumpTargets(effPipe);
    let dumpedBytes = 0;
    for (const dump of dumps) {
      if (!dump.rawPath || BOUNDED_FLAG.test(effPipe) || BOUNDED_FLAG.test(pipe)) continue;
      const target = resolvePath(dump.rawPath, payload);
      try {
        const size = fs.statSync(target).size;
        dumpedBytes += size;
        if (dumpedBytes > DUMP_BYTES) {
          recordMetric({ dumpsBlocked: 1, estimatedBytesSaved: dumpedBytes }, { convId });
          return deny(
            'dump',
            `【命令守门】\`${dump.reader}\` 会把至少 ${(dumpedBytes / 1024).toFixed(0)} KB 内容灌进上下文。请改用 \`Get-Content -TotalCount 80\` / \`head -n 80\`，或派轻量调研代理提取要点。`,
          );
        }
      } catch {
        /* unknown path: let the command fail on its own */
      }
    }

    /* unbounded git log ---------------------------------------------------- */
    if (GIT_LOG.test(effPipe) && !GIT_LOG_BOUND.test(effPipe)) {
      const gitMatch = effPipe.match(GIT_LOG);
      const rest = effPipe.slice(gitMatch.index + gitMatch[0].length);
      const stmtMatch = rest.match(/^(?:(?![;&]|&&|\|\|)[\s\S])*/);
      const gitStmt = stmtMatch ? stmtMatch[0] : rest;
      if (!SAFE_SINK_PIPE.test(gitStmt) && !REDIRECT_TARGET.test(gitStmt)) {
        return deny('git-log', '【命令守门】无界 `git log` 会输出全部提交。请加 `-n 20 --oneline`，或只看 `git log -n 5 --stat`。');
      }
    }
  }

  const wsReads = intent.reads.filter((r) => r.inWorkspace && !r.exempt && !r.protectedState);
  if (!nativeReadExempt && !readBypass && wsReads.length > 0) {
    const researcher = targetWorkerModel(undefined, 'research', payload);
    for (const r of wsReads) {
      const lines = r.lines ?? (fileInfo(r.path).lines || 0);
      if ((r.span !== null && r.span > MAX_READ_SPAN) || (!r.bounded && lines > MAX_READ_SPAN)) {
        recordMetric({ shellBypassBlocked: 1, readsDenied: 1 }, { convId });
        return deny(
          'shell-read-bypass',
          `【命令读旁路拦截】禁止通过 Shell 无界/超长读取工作区文件 \`${path.basename(r.path)}\`（${r.span !== null ? `跨度 ${r.span} 行` : `共 ${lines} 行`} > ${MAX_READ_SPAN} 行）。请改用 read_file 切片（≤${MAX_READ_SPAN} 行）或派 invoke_subagent(TypeName="research", Model="${researcher}") 提取摘要。`,
        );
      }
    }

    const { strategy } = readCapabilities(payload);
    const baseReads = strategy === 'flash-main-relaxed' ? 6 : 3;
    const uInput = lastUserInput(payload).trim();
    const normReads = [...new Set(wsReads.map((r) => normFilePath(r.path)))];
    let readDenied = false;
    let effReads = baseReads;
    let prevReads = [];
    let turnBypass = false;

    const updated = updateSession(convId, (state) => {
      if (isNativeReadExempt(payload, state) ||
        (state.userTurnSequence > 0 && state.directBypassTurn === state.userTurnSequence)) {
        turnBypass = true;
        return;
      }
      if (uInput && uInput !== state.lastReadUserInput) {
        const isAuditRead = state.phase === 'audit' && Number(state.auditSliceQuota) > 0;
        if (!isAuditRead && state.lastSpawnUserInput !== uInput && state.lastUserInput !== uInput) {
          state.phase = 'explore';
          state.auditSliceQuota = 0;
          state.auditPendingWakeup = false;
        }
        state.lastReadUserInput = uInput;
        state.readsSinceDispatch = [];
      }
      const limits = state.taskTier ? tierLimits(state.taskTier, strategy) : null;
      const effBase = limits ? limits.directRead : baseReads;
      effReads = Math.max(effBase, state.maxReadsAllowed || effBase);
      const readList = Array.isArray(state.readsSinceDispatch) ? state.readsSinceDispatch : [];
      const nextList = [...new Set([...readList, ...normReads])];
      if (nextList.length > effReads) {
        readDenied = true;
        prevReads = readList;
        return;
      }
      state.readsSinceDispatch = nextList;
    });
    if (!updated) {
      return deny('state-update', '【状态锁忙】读取配额暂时无法安全更新，请稍后重试本次工具调用。');
    }
    if (!turnBypass && readDenied) {
      recordMetric({ shellBypassBlocked: 1, readsDenied: 1 }, { convId });
      return deny(
        'shell-read-bypass',
        `【命令读旁路拦截】通过 Shell 累计读取工作区文件将超出当前读取配额（${effReads} 个，已读：${prevReads.map((p) => path.basename(p)).join(', ') || '无'}）。请改用 read_file 或派 invoke_subagent(TypeName="research", Model="${researcher}") 批量提取摘要。`,
      );
    }
  }

  logDecision({ hook: 'guard-command', tool, mode, action: 'pass', command: command.slice(0, 200) });
  return ALLOW;
}

const isDirectMain = (() => {
  try {
    if (!process.argv[1]) return false;
    const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
    return real(process.argv[1]) === real(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isDirectMain) {
  try {
    output(decide());
  } catch (error) {
    const errAdapter = adapterFor(getHarness() !== 'antigravity' ? getHarness() : detectHarness());
    output(errAdapter.failClosedOnError && currentMode() === 'enforce'
      ? { decision: 'deny', reason: `${errAdapter.id} guard failed safely: ` + String(error.message || error).slice(0, 160) }
      : ALLOW);
  }
}
