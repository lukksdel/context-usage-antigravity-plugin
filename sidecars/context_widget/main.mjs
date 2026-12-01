/**
 * Session Context Usage Sidecar Backend.
 *
 * Reads Antigravity session transcripts from:
 *   <appData>/brain/<conversationId>/.system_generated/logs/transcript.jsonl
 * plus child subagent sessions (from conversation_summaries.db, invoke_subagent
 * tool calls, and native swarm members.json), and serves a live circular
 * context usage ring + token breakdown UI.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ID_RE = /^[0-9a-f-]{8,}$/i;
const UUID_FIND_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const LS_ADDRESS = process.env.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387';
const CSRF_TOKEN = process.env.ANTIGRAVITY_CSRF_TOKEN || '';

const dynamicModelLimits = new Map();

async function refreshAvailableModelLimits() {
  if (!CSRF_TOKEN) return;
  try {
    const res = await fetch(
      `http://${LS_ADDRESS}/exa.language_server_pb.LanguageServerService/GetAvailableModels`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': CSRF_TOKEN,
        },
        body: '{}',
      }
    );
    if (!res.ok) return;
    const json = await res.json();
    const models = json?.response?.models || {};
    for (const [id, info] of Object.entries(models)) {
      if (!info || typeof info !== 'object') continue;
      let checkpointLimit = null;
      let checkpoint1mLimit = null;
      const exps = info?.modelExperiments?.experiments || {};
      try {
        if (exps.CASCADE_USE_EXPERIMENT_CHECKPOINTER?.stringValue) {
          const parsed = JSON.parse(exps.CASCADE_USE_EXPERIMENT_CHECKPOINTER.stringValue);
          checkpointLimit = Number(parsed?.max_token_limit) || null;
        }
      } catch {}
      try {
        if (exps['CASCADE_USE_EXPERIMENT_CHECKPOINTER/claude-1m_840k']?.stringValue) {
          const parsed = JSON.parse(exps['CASCADE_USE_EXPERIMENT_CHECKPOINTER/claude-1m_840k'].stringValue);
          checkpoint1mLimit = Number(parsed?.max_token_limit) || null;
        }
      } catch {}
      dynamicModelLimits.set(id.toLowerCase(), {
        maxTokens: Number(info.maxTokens) || 1048576,
        maxOutputTokens: Number(info.maxOutputTokens) || 65536,
        checkpointLimit,
        checkpoint1mLimit,
        displayName: info.displayName || null,
      });
    }
  } catch {}
}

function getModelLimits(modelId) {
  const m = String(modelId || 'gemini-4-argon-medium').toLowerCase();
  const hit = dynamicModelLimits.get(m);
  if (hit) {
    return {
      maxTokens: hit.maxTokens,
      maxOutputTokens: hit.maxOutputTokens,
      checkpointLimit: hit.checkpointLimit || 512000,
      checkpoint1mLimit: hit.checkpoint1mLimit || null,
    };
  }
  if (m.includes('claude') || m.includes('sonnet') || m.includes('opus') || m.includes('haiku')) {
    return {
      maxTokens: 1000000,
      maxOutputTokens: 128000,
      checkpointLimit: 256000,
      checkpoint1mLimit: 840000,
    };
  }
  if (m.includes('gpt-oss') || m.includes('120b')) {
    return {
      maxTokens: 131072,
      maxOutputTokens: 32768,
      checkpointLimit: 80000,
      checkpoint1mLimit: null,
    };
  }
  if (m.includes('3.8-flash')) {
    return {
      maxTokens: 1048576,
      maxOutputTokens: 65536,
      checkpointLimit: 256000,
      checkpoint1mLimit: null,
    };
  }
  if (m.includes('flash-lite') || m.includes('2.5-') || m.includes('3-flash')) {
    return {
      maxTokens: 1048576,
      maxOutputTokens: 65535,
      checkpointLimit: 128000,
      checkpoint1mLimit: null,
    };
  }
  if (m.includes('carbon') || m.includes('neon') || m.includes('hydrogen')) {
    return {
      maxTokens: 1048576,
      maxOutputTokens: 262144,
      checkpointLimit: 512000,
      checkpoint1mLimit: null,
    };
  }
  // Default: Gemini 4 Argon
  return {
    maxTokens: 1048576,
    maxOutputTokens: 65536,
    checkpointLimit: 512000,
    checkpoint1mLimit: null,
  };
}

function getModelContextLimit(modelId) {
  return getModelLimits(modelId).maxTokens;
}

function findAppDataDirs() {
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const appData = dirname(d);
      if (existsSync(join(appData, 'brain'))) return [appData];
    }
  }
  const root = join(homedir(), '.gemini');
  const preferred = join(root, 'antigravity');
  const out = [];
  if (existsSync(join(preferred, 'brain'))) out.push(preferred);
  try {
    for (const name of readdirSync(root).sort()) {
      const candidate = join(root, name);
      if (candidate !== preferred && existsSync(join(candidate, 'brain'))) {
        out.push(candidate);
      }
    }
  } catch {}
  return out;
}

const transcriptPathOf = (appData, convId) =>
  join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');

function locateTranscript(convId) {
  for (const appData of findAppDataDirs()) {
    const tPath = transcriptPathOf(appData, convId);
    if (existsSync(tPath)) return { appData, tPath };
  }
  return null;
}

function lookupConversationMeta(appData, convId) {
  if (!convId) return { title: '', agentName: '', parentId: '', status: '', notFullyIdle: false };
  const dirs = appData ? [appData, ...findAppDataDirs().filter((d) => d !== appData)] : findAppDataDirs();
  for (const dir of dirs) {
    const dbPath = join(dir, 'conversation_summaries.db');
    if (!existsSync(dbPath)) continue;
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const row = db
        .prepare(
          'SELECT title, agent_name, parent_conversation_id, status, not_fully_idle FROM conversation_summaries WHERE conversation_id = ?'
        )
        .get(convId);
      if (row) {
        return {
          title: typeof row.title === 'string' ? row.title.trim() : '',
          agentName: typeof row.agent_name === 'string' ? row.agent_name.trim() : '',
          parentId: typeof row.parent_conversation_id === 'string' ? row.parent_conversation_id.trim() : '',
          status: typeof row.status === 'string' ? row.status.trim() : '',
          notFullyIdle: Boolean(row.not_fully_idle),
        };
      }
    } catch {
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }
  return { title: '', agentName: '', parentId: '', status: '', notFullyIdle: false };
}

function queryDbChildSubagents(parentConvId) {
  const results = new Map();
  if (!parentConvId) return results;
  for (const appData of findAppDataDirs()) {
    const dbPath = join(appData, 'conversation_summaries.db');
    if (!existsSync(dbPath)) continue;
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const rows = db
        .prepare(
          'SELECT conversation_id, title, agent_name, parent_conversation_id, nesting_depth, status, not_fully_idle FROM conversation_summaries WHERE parent_conversation_id = ?'
        )
        .all(parentConvId);
      for (const r of rows) {
        const id = typeof r.conversation_id === 'string' ? r.conversation_id.trim() : '';
        if (!id || results.has(id)) continue;
        results.set(id, {
          id,
          title: typeof r.title === 'string' ? r.title.trim() : '',
          agentName: typeof r.agent_name === 'string' ? r.agent_name.trim() : '',
          status: typeof r.status === 'string' ? r.status.trim() : '',
          notFullyIdle: Boolean(r.not_fully_idle),
        });
      }
    } catch {
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }
  return results;
}

function querySwarmSubagents(convId) {
  const out = new Map();
  if (!convId) return out;
  for (const appData of findAppDataDirs()) {
    const membersPath = join(appData, 'brain', convId, '.system_generated', 'swarm', 'members.json');
    if (!existsSync(membersPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(membersPath, 'utf-8'));
      const members = parsed?.members && typeof parsed.members === 'object' ? parsed.members : {};
      for (const [name, m] of Object.entries(members)) {
        const subId = typeof m?.conversation_id === 'string' ? m.conversation_id.trim() : '';
        if (!subId || subId === convId) continue;
        out.set(subId, {
          id: subId,
          role: name,
          agentName: typeof m?.role === 'string' ? m.role : 'swarm-worker',
          status: m?.killed ? 'killed' : 'swarm',
        });
      }
    } catch {}
  }
  return out;
}

function statOf(path) {
  try {
    const s = statSync(path);
    return { mtime: s.mtimeMs, size: s.size, ino: s.ino };
  } catch {
    return { mtime: 0, size: -1, ino: 0 };
  }
}

function listRecentConversations(limit = 15) {
  const sessions = [];
  const seen = new Set();
  for (const appData of findAppDataDirs()) {
    const brainDir = join(appData, 'brain');
    let entries = [];
    try {
      entries = readdirSync(brainDir);
    } catch {
      continue;
    }
    for (const id of entries) {
      if (!ID_RE.test(id) || seen.has(id)) continue;
      const tPath = transcriptPathOf(appData, id);
      const st = statOf(tPath);
      if (st.size > 0) {
        seen.add(id);
        sessions.push({ id, appData, tPath, mtime: st.mtime, size: st.size });
      }
    }
  }
  sessions.sort((a, b) => b.mtime - a.mtime);
  return sessions.slice(0, limit);
}

const summaryCache = new Map();

function humanizeModel(raw) {
  if (!raw) return 'Gemini';
  const lower = String(raw).toLowerCase();
  const hit = dynamicModelLimits.get(lower);
  if (hit?.displayName) return hit.displayName;
  const map = {
    'gemini-4-argon-medium': 'Gemini 4 Argon (Medium)',
    'gemini-4-argon-high': 'Gemini 4 Argon (High)',
    'gemini-4-argon-low': 'Gemini 4 Argon (Low)',
    'claude-opus-5-5-high': 'Claude Opus 5.5 (High)',
    'claude-opus-5-5-medium': 'Claude Opus 5.5 (Medium)',
    'claude-opus-5-5-low': 'Claude Opus 5.5 (Low)',
    'claude-sonnet-5-5-high': 'Claude Sonnet 5.5 (High)',
    'claude-sonnet-5-5-medium': 'Claude Sonnet 5.5 (Medium)',
    'claude-sonnet-5-5-low': 'Claude Sonnet 5.5 (Low)',
    'gpt-oss-120b-medium': 'GPT-OSS 120B (Medium)',
  };
  if (map[lower]) return map[lower];
  return String(raw)
    .replace(/^models\//, '')
    .replace(/(\d)-(\d)/g, '$1.$2')
    .replace(/-/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function parseTranscriptSummary(tPath, convId, appData = '') {
  const st = statOf(tPath);
  if (st.size < 0) return null;
  const meta = lookupConversationMeta(appData, convId);
  const cacheKey = `${st.mtime}:${st.size}:${st.ino}:${meta.title}:${meta.status}:${meta.notFullyIdle}`;
  const hit = summaryCache.get(tPath);
  if (hit && hit.cacheKey === cacheKey) return hit.data;

  let raw = '';
  try {
    raw = readFileSync(tPath, 'utf-8');
  } catch {
    return null;
  }

  const lines = raw.split('\n');
  const turns = [];
  const invokedSubagentMeta = []; // [{role, typeName}]
  const discoveredSubagentIds = new Set();
  let totalSteps = 0;
  let cumulativeInput = 0;
  let cumulativeCacheRead = 0;
  let cumulativeOutput = 0;
  let cumulativeTools = 0;
  let firstUserPrompt = '';
  let lastUpdatedAt = null;
  let latestModel = '';

  for (const line of lines) {
    if (!line.trim()) continue;
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    if (!step || typeof step !== 'object') continue;
    totalSteps++;
    if (step.created_at) lastUpdatedAt = step.created_at;

    if (!firstUserPrompt && step.type === 'USER_INPUT' && typeof step.content === 'string') {
      const m = step.content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
      const text = (m ? m[1] : step.content).trim().replace(/\s+/g, ' ');
      if (text) firstUserPrompt = text.slice(0, 80);
    }

    if (Array.isArray(step.tool_calls)) {
      for (const tc of step.tool_calls) {
        const fnName = tc?.name || tc?.function?.name || '';
        if (fnName === 'invoke_subagent') {
          let args = tc?.arguments || tc?.args || tc?.function?.arguments || {};
          if (typeof args === 'string') {
            try {
              args = JSON.parse(args);
            } catch {
              args = {};
            }
          }
          invokedSubagentMeta.push({
            role: typeof args?.Role === 'string' ? args.Role : '',
            typeName: typeof args?.TypeName === 'string' ? args.TypeName : '',
          });
        }
      }
    }

    // Check if tool result or step content references a spawned subagent conversation ID
    if (invokedSubagentMeta.length > 0 && typeof step.content === 'string' && step.type !== 'USER_INPUT') {
      const matches = step.content.match(UUID_FIND_RE) || [];
      for (const candidateId of matches) {
        const lower = candidateId.toLowerCase();
        if (lower !== convId.toLowerCase() && locateTranscript(lower)) {
          discoveredSubagentIds.add(lower);
        }
      }
    }

    const toolCount = Array.isArray(step.tool_calls) ? step.tool_calls.length : 0;
    cumulativeTools += toolCount;
    if (step.model) latestModel = step.model;

    const hasTokens =
      Number.isFinite(step.input_tokens) ||
      Number.isFinite(step.cache_read_tokens) ||
      Number.isFinite(step.output_tokens);

    if (hasTokens || step.type === 'PLANNER_RESPONSE') {
      const inputTokens = Number(step.input_tokens) || 0;
      const cacheReadTokens = Number(step.cache_read_tokens) || 0;
      const outputTokens = Number(step.output_tokens) || 0;
      const usedTokens = inputTokens + cacheReadTokens + outputTokens;

      cumulativeInput += inputTokens;
      cumulativeCacheRead += cacheReadTokens;
      cumulativeOutput += outputTokens;

      turns.push({
        turnNumber: turns.length + 1,
        stepIndex: Number.isFinite(step.step_index) ? step.step_index : totalSteps,
        model: step.model || latestModel || 'gemini',
        inputTokens,
        cacheReadTokens,
        outputTokens,
        usedTokens,
        toolCount,
        createdAt: step.created_at || null,
      });
    }
  }

  const latest = turns.length > 0 ? turns[turns.length - 1] : null;
  const currentInput = latest ? latest.inputTokens : 0;
  const currentCacheRead = latest ? latest.cacheReadTokens : 0;
  const currentOutput = latest ? latest.outputTokens : 0;
  const currentUsedTokens = latest ? latest.usedTokens : 0;
  const promptTokens = currentInput + currentCacheRead;
  const cacheHitRatio = promptTokens > 0 ? (currentCacheRead / promptTokens) * 100 : 0;

  const resolvedModelId = latestModel || 'gemini-4-argon-medium';
  const modelLimits = getModelLimits(resolvedModelId);
  const contextLimit = modelLimits.maxTokens;

  const data = {
    conversationId: convId,
    parentConversationId: meta.parentId || null,
    agentName: meta.agentName || null,
    status: meta.status || null,
    isRunning: meta.notFullyIdle || meta.status === 'CASCADE_RUN_STATUS_RUNNING',
    title: meta.title || firstUserPrompt || `Session ${convId.slice(0, 8)}`,
    modelId: resolvedModelId,
    modelDisplayName: humanizeModel(resolvedModelId),
    contextLimit,
    modelLimits: {
      ...modelLimits,
      tokensUntilCheckpoint: Math.max(0, (modelLimits.checkpointLimit || contextLimit) - currentUsedTokens),
      checkpointUsedPercentage: modelLimits.checkpointLimit
        ? Number(((currentUsedTokens / modelLimits.checkpointLimit) * 100).toFixed(1))
        : 0,
    },
    totalSteps,
    totalTurns: turns.length,
    totalToolCalls: cumulativeTools,
    lastUpdatedAt,
    fileSizeBytes: st.size,
    current: {
      usedTokens: currentUsedTokens,
      inputTokens: currentInput,
      cacheReadTokens: currentCacheRead,
      outputTokens: currentOutput,
      cacheHitRatio: Number(cacheHitRatio.toFixed(1)),
    },
    cumulative: {
      inputTokens: cumulativeInput,
      cacheReadTokens: cumulativeCacheRead,
      outputTokens: cumulativeOutput,
      totalTokens: cumulativeInput + cumulativeCacheRead + cumulativeOutput,
    },
    invokedSubagentMeta,
    discoveredSubagentIds: [...discoveredSubagentIds],
    history: turns.slice(-24),
    etag: `${convId}:${cacheKey}`,
  };

  summaryCache.set(tPath, { cacheKey, data });
  if (summaryCache.size > 64) summaryCache.delete(summaryCache.keys().next().value);
  return data;
}

function collectSubagentsForSession(convId, parentSummary) {
  if (!convId) return [];
  const dbChildren = queryDbChildSubagents(convId);
  const swarmChildren = querySwarmSubagents(convId);
  const allSubIds = new Set([
    ...dbChildren.keys(),
    ...swarmChildren.keys(),
    ...(parentSummary?.discoveredSubagentIds || []),
  ]);

  const invokedMeta = parentSummary?.invokedSubagentMeta || [];
  const subagents = [];
  let idx = 0;

  for (const subId of allSubIds) {
    const loc = locateTranscript(subId);
    const subSummary = loc ? parseTranscriptSummary(loc.tPath, subId, loc.appData) : null;
    const dbInfo = dbChildren.get(subId);
    const swarmInfo = swarmChildren.get(subId);
    const fallbackMeta = invokedMeta[idx] || {};
    idx++;

    const agentType =
      dbInfo?.agentName ||
      subSummary?.agentName ||
      swarmInfo?.agentName ||
      fallbackMeta.typeName ||
      'subagent';

    const role =
      swarmInfo?.role ||
      fallbackMeta.role ||
      dbInfo?.title ||
      subSummary?.title ||
      `${agentType} (${subId.slice(0, 8)})`;

    const limit = subSummary?.contextLimit ?? getModelContextLimit(subSummary?.modelId);
    const used = subSummary?.current?.usedTokens ?? 0;
    const pct = limit > 0 ? (used / limit) * 100 : 0;
    const isRunning =
      Boolean(dbInfo?.notFullyIdle) ||
      dbInfo?.status === 'CASCADE_RUN_STATUS_RUNNING' ||
      Boolean(subSummary?.isRunning);

    subagents.push({
      id: subId,
      role,
      agentType,
      title: subSummary?.title || role,
      isRunning,
      status: isRunning ? 'Running' : 'Idle',
      modelId: subSummary?.modelId || 'gemini-4-argon-medium',
      modelDisplayName: subSummary?.modelDisplayName || 'Gemini',
      contextLimit: limit,
      usedTokens: used,
      usedPercentage: Number(pct.toFixed(1)),
      cacheHitRatio: subSummary?.current?.cacheHitRatio ?? 0,
      totalTurns: subSummary?.totalTurns ?? 0,
      totalSteps: subSummary?.totalSteps ?? 0,
      totalToolCalls: subSummary?.totalToolCalls ?? 0,
      cumulativeTokens: subSummary?.cumulative?.totalTokens ?? 0,
    });
  }

  return subagents;
}

export function buildContextResponse(query = {}, fallbackConvId = '') {
  const recent = listRecentConversations(20);
  let targetId =
    (typeof query.conversationId === 'string' && ID_RE.test(query.conversationId) && query.conversationId) ||
    (typeof fallbackConvId === 'string' && ID_RE.test(fallbackConvId) && fallbackConvId) ||
    (recent[0]?.id ?? '');

  let sessionEntry = recent.find((r) => r.id === targetId);
  if (!sessionEntry && targetId) {
    const loc = locateTranscript(targetId);
    if (loc) {
      sessionEntry = { id: targetId, appData: loc.appData, tPath: loc.tPath, mtime: statOf(loc.tPath).mtime };
    }
  }
  if (!sessionEntry && !query.conversationId && recent.length > 0) {
    sessionEntry = recent[0];
    targetId = sessionEntry.id;
  }

  const summary = sessionEntry
    ? parseTranscriptSummary(sessionEntry.tPath, sessionEntry.id, sessionEntry.appData)
    : null;
  const contextLimit = summary?.contextLimit ?? getModelContextLimit('');
  const usedTokens = summary?.current?.usedTokens ?? 0;
  const usedPct = contextLimit > 0 ? (usedTokens / contextLimit) * 100 : 0;

  const subagents = collectSubagentsForSession(targetId, summary);
  const subagentsUsedContext = subagents.reduce((acc, s) => acc + (s.usedTokens || 0), 0);
  const subagentsCumulative = subagents.reduce((acc, s) => acc + (s.cumulativeTokens || 0), 0);

  return {
    ok: Boolean(summary),
    updatedAt: new Date().toISOString(),
    conversationId: targetId || null,
    contextLimit,
    usedTokens,
    usedPercentage: Number(usedPct.toFixed(1)),
    remainingTokens: Math.max(0, contextLimit - usedTokens),
    remainingPercentage: Number(Math.max(0, 100 - usedPct).toFixed(1)),
    session: summary,
    subagents,
    subagentsSummary: {
      count: subagents.length,
      runningCount: subagents.filter((s) => s.isRunning).length,
      usedContextTokens: subagentsUsedContext,
      cumulativeTokens: subagentsCumulative,
      combinedCumulativeTokens: (summary?.cumulative?.totalTokens ?? 0) + subagentsCumulative,
    },
    recentSessions: recent.map((r) => {
      const s = parseTranscriptSummary(r.tPath, r.id, r.appData);
      return {
        id: r.id,
        title: s?.title || r.id.slice(0, 8),
        agentName: s?.agentName || null,
        parentConversationId: s?.parentConversationId || null,
        usedTokens: s?.current?.usedTokens ?? 0,
        modelDisplayName: s?.modelDisplayName || 'Gemini',
        mtime: r.mtime,
      };
    }),
  };
}

if (process.argv.includes('--self-test')) {
  await refreshAvailableModelLimits();
  const argConv = process.argv.find((a) => a.startsWith('--conv='))?.slice(7) || '';
  const snap = buildContextResponse(
    argConv ? { conversationId: argConv } : {},
    process.env.ANTIGRAVITY_CONVERSATION_ID || ''
  );
  console.log(JSON.stringify({
    ok: snap.ok,
    conversationId: snap.conversationId,
    title: snap.session?.title,
    usedTokens: snap.usedTokens,
    contextLimit: snap.contextLimit,
    usedPercentage: snap.usedPercentage,
    model: snap.session?.modelDisplayName,
    modelLimits: snap.session?.modelLimits,
    cacheHitRatio: snap.session?.current?.cacheHitRatio,
    turns: snap.session?.totalTurns,
    subagentsCount: snap.subagentsSummary?.count,
    subagents: snap.subagents,
  }, null, 2));
  process.exit(snap.ok ? 0 : 1);
}

await refreshAvailableModelLimits();
setInterval(() => {
  refreshAvailableModelLimits();
}, 60000);

const { SidecarApp } = await import('sidecar_sdk');
const app = new SidecarApp();

app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));
app.api('/api/context', (data) => buildContextResponse(data, app.config.conversationId), 'GET');

app.run();
