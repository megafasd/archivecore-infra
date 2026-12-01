#!/usr/bin/env node
// Switches the chat model the stack uses, or shows the current state.
//
//   node scripts/switch-model.mjs          status: configured model, what Ollama has loaded
//   node scripts/switch-model.mjs 4b       qwen3.5:4b (fits an 8 GB GPU, fastest)
//   node scripts/switch-model.mjs 9b       qwen3.5:9b (better answers, ~3x slower on 8 GB)
//   node scripts/switch-model.mjs <name>   any chat model already pulled, e.g. qwen3.5:9b
//
// Steps: check the model is pulled; set CHAT_MODEL in infra/.env (and
// business-layer/.env, used when running the layer outside Docker); unload the
// old model (Ollama keeps a model loaded for OLLAMA_KEEP_ALIVE after use, and two
// chat models at once do not fit 8 GB); restart the business layer; wait until it
// is healthy; load the new model and the embedding model exactly as the app does
// (same num_ctx and keep_alive: a different context size makes Ollama load the
// model again on the first question), so the first question is not slowed.
//
// Env: OLLAMA_HOST (default http://localhost:11434), API_BASE (default
// http://localhost:3000/rag/v1). Run from anywhere; paths are relative to this file.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const infra = join(dirname(fileURLToPath(import.meta.url)), '..');
const envFiles = [join(infra, '.env'), join(infra, '..', 'archivecore-bl-api', '.env')];
const ollama = (process.env.OLLAMA_HOST ?? 'http://localhost:11434').replace(/\/$/, '');
const api = (process.env.API_BASE ?? 'http://localhost:3000/rag/v1').replace(/\/$/, '');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (msg) => {
  console.error(`\n✗ ${msg}`);
  process.exit(1);
};

async function get(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.json();
}

async function post(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${url}: ${res.status} ${await res.text()}`);
  return res.json();
}

/** "9b" -> "qwen3.5:9b"; a full name is kept. */
function modelName(arg) {
  return /^\d+(\.\d+)?b$/i.test(arg) ? `qwen3.5:${arg.toLowerCase()}` : arg;
}

/** A value from infra/.env, or the compose default. */
function envValue(key, fallback) {
  const text = existsSync(envFiles[0]) ? readFileSync(envFiles[0], 'utf8') : '';
  return text.match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1]?.trim() || fallback;
}

function configuredModel() {
  return envValue('CHAT_MODEL', '(compose default)');
}

/** Sets CHAT_MODEL in an .env file, keeping everything else (and its line endings). */
function setEnv(file, model) {
  if (!existsSync(file)) return false;
  const text = readFileSync(file, 'utf8');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const next = /^CHAT_MODEL=.*$/m.test(text)
    ? text.replace(/^CHAT_MODEL=.*$/m, `CHAT_MODEL=${model}`)
    : `${text.replace(/\s*$/, '')}${eol}CHAT_MODEL=${model}${eol}`;
  writeFileSync(file, next);
  return true;
}

async function loaded() {
  const { models } = await get(`${ollama}/api/ps`);
  return models.map((m) => ({
    name: m.name,
    gb: (m.size / 1e9).toFixed(1),
    gpu: Math.round((100 * m.size_vram) / m.size),
  }));
}

async function status() {
  console.log(`Configured chat model (infra/.env): ${configuredModel()}`);
  try {
    const health = await get(`${api}/health`);
    console.log(`Business layer is using:            ${health.models?.chat ?? '?'}`);
  } catch {
    console.log('Business layer:                     not reachable');
  }
  const now = await loaded();
  console.log('Loaded in Ollama:');
  for (const m of now) console.log(`  ${m.name.padEnd(24)} ${m.gb} GB, ${m.gpu}% on GPU`);
  if (now.length === 0) console.log('  (nothing)');
  const { models } = await get(`${ollama}/api/tags`);
  const chat = models.map((m) => m.name).filter((n) => !/embed/i.test(n));
  console.log(`Pulled chat models: ${chat.join(', ')}`);
}

async function switchTo(model) {
  const { models } = await get(`${ollama}/api/tags`);
  if (!models.some((m) => m.name === model)) {
    fail(`${model} is not pulled. Run: ollama pull ${model}`);
  }
  const old = configuredModel();
  console.log(`Chat model: ${old} -> ${model}`);

  for (const file of envFiles) {
    if (setEnv(file, model)) console.log(`  set CHAT_MODEL in ${file}`);
  }

  // Free the VRAM the old model holds (it would stay for 5 minutes otherwise).
  if (old !== model && !old.startsWith('(')) {
    await post(`${ollama}/api/generate`, { model: old, keep_alive: 0 }).catch(() => {});
    console.log(`  unloaded ${old}`);
  }

  console.log('  restarting the business layer…');
  const restart = spawnSync(
    'docker',
    ['compose', '-f', join(infra, 'docker-compose.yml'), 'up', '-d', '--no-build', '--no-deps', '--force-recreate', 'business-layer'],
    { stdio: 'inherit' },
  );
  if (restart.status !== 0) fail('docker compose failed (is Docker running?)');

  const until = Date.now() + 90_000;
  let using = '';
  while (Date.now() < until) {
    try {
      const health = await get(`${api}/health`);
      using = health.models?.chat ?? '';
      if (health.ok && using === model) break;
    } catch {
      // still starting
    }
    await sleep(1000);
  }
  if (using !== model) fail(`the business layer did not come back on ${model} within 90 s; check: docker logs ai-test-business-layer-1`);
  console.log(`  business layer is up on ${model}`);

  // Load the chat model, then the embedding model, with the app's settings, so
  // the first question finds both ready (in the same state the app needs).
  const numCtx = Number(envValue('OLLAMA_NUM_CTX', '8192'));
  const keepAlive = envValue('OLLAMA_KEEP_ALIVE', '2m');
  const embedModel = envValue('EMBED_MODEL', 'qwen3-embedding:0.6b');
  const started = Date.now();
  await post(`${ollama}/api/generate`, {
    model,
    prompt: '',
    keep_alive: keepAlive,
    options: { num_ctx: numCtx },
  });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  await post(`${ollama}/api/embed`, { model: embedModel, input: ['warm up'], keep_alive: keepAlive });
  // Ollama can take a moment to list a model it has just loaded.
  let now;
  for (let i = 0; i < 10 && !now; i++) {
    now = (await loaded()).find((m) => m.name === model);
    if (!now) await sleep(500);
  }
  console.log(`  loaded ${model} in ${seconds} s: ${now?.gb ?? '?'} GB, ${now?.gpu ?? '?'}% on GPU`);
  const embed = (await loaded()).find((m) => m.name === embedModel);
  if (!embed) console.log(`  ! ${embedModel} is not loaded next to it: the two may keep evicting each other`);
  if (now && now.gpu < 100) {
    console.log(`\n! ${100 - now.gpu}% of the model runs on the CPU (not enough free VRAM), so answers are slower.`);
    console.log('  Close GPU-heavy apps, or switch to a smaller model (node scripts/switch-model.mjs 4b).');
  }
  console.log('\n✓ Done.');
}

const arg = process.argv[2];
try {
  if (!arg || arg === 'status') await status();
  else if (arg === '-h' || arg === '--help') {
    console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 17).join('\n'));
  } else await switchTo(modelName(arg));
} catch (err) {
  fail(`${err.message}\n  Is Ollama running on the host (${ollama})?`);
}
