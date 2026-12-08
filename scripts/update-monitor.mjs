#!/usr/bin/env node
/**
 * Cloud tracker for the AI mechanical-CAD watchlist.
 * No third-party dependency is required: Node 20+ built-in fetch is used.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import process from 'node:process';

const root = path.resolve(import.meta.dirname, '..');
const configPath = path.join(root, 'config', 'monitors.json');
const dataPath = path.join(root, 'docs', 'data', 'dashboard.json');
const reportDir = path.join(root, 'docs', 'reports');
const today = new Date().toISOString().slice(0, 10);
const forceRun = process.argv.includes('--force') || process.env.FORCE_RUN === 'true';
const baselineRun = process.argv.includes('--baseline');
const oneDay = 24 * 60 * 60 * 1000;

const githubTargets = {
  markov: ['markov-lab/autocad-bench'],
  videocad: ['ghadinehme/VideoCAD', 'UDGOK/videocad'],
  xarial: ['xarial/xcad'],
  'haunchen-mcp': ['haunchen/solidworks-mcp'],
  'adam-mcp': ['Adam-Schildkraut/solidworks-mcp'],
  'cad-coder': ['gudo7208/CAD-Coder', 'anniedoris/CAD-Coder'],
  cadgenbench: ['huggingface/cadgenbench'],
  agentcad: ['n3r/AgentCAD'],
  'agent-cad-drawing': ['Jane-o-O-o-O/Agent-CAD'],
  'solidworks-mcp-new': ['hjbaard/SolidWorks-MCP'],
  'tau-cad': ['taucad/tau'],
  lerobot: ['huggingface/lerobot'],
  isaaclab: ['isaac-sim/IsaacLab'],
  openpi: ['Physical-Intelligence/openpi'],
  maniskill: ['haosulab/ManiSkill'],
  mujoco: ['google-deepmind/mujoco'],
  'mujoco-menagerie': ['google-deepmind/mujoco_menagerie'],
  robosuite: ['ARISE-Initiative/robosuite'],
  drake: ['RobotLocomotion/drake'],
};
const hfTargets = {
  markov: [
    ['dataset', 'markov-ai/cad-1000-hours'],
    ['dataset', 'markov-ai/cad-environments'],
  ],
  cadgenbench: [
    ['space', 'HuggingAI4Engineering/CADGenBench'],
    ['dataset', 'HuggingAI4Engineering/cadgenbench-submissions'],
  ],
};
const webpageTargets = {
  'autodesk-ai-lab': [
    'https://www.research.autodesk.com/research-areas/science/ai-lab/',
    'https://www.research.autodesk.com/blog/neural-cad-how-ai-can-reason-in-design-and-engineering/',
    'https://www.research.autodesk.com/publications/ai-lab-cad-llm/',
  ],
};

function sha(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}
function labelFor(state) {
  return { updated: '来源发生变化，待核实', no_material_update: '本期未检测到变化', check_incomplete: '来源读取不完整', watch_signal: '待验证线索' }[state] || '来源读取不完整';
}
function dateDiffDays(a, b) {
  return Math.floor((Date.parse(a) - Date.parse(b)) / oneDay);
}
function isoDate(value) {
  return value ? new Date(value).toISOString().slice(0, 10) : null;
}
async function readJson(file, fallback = null) {
  try { return JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '')); } catch { return fallback; }
}
async function fetchJson(url) {
  const response = await fetch(url, {
    headers: { Accept: 'application/vnd.github+json, application/json', 'User-Agent': 'ai-cad-monitor-github-actions', ...(process.env.GITHUB_TOKEN && new URL(url).origin === 'https://api.github.com' ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) },
  });
  if (!response.ok) throw new Error(`${response.status} ${url}`);
  return response.json();
}
async function fetchText(url) {
  const response = await fetch(url, { headers: { 'User-Agent': 'ai-cad-monitor-github-actions' } });
  if (!response.ok) throw new Error(`${response.status} ${url}`);
  const text = await response.text();
  return text.replace(/\s+/g, ' ').slice(0, 40000);
}
async function inspectGitHub(repo) {
  try {
    const data = await fetchJson(`https://api.github.com/repos/${repo}`);
    let release = null;
    try {
      const latest = await fetchJson(`https://api.github.com/repos/${repo}/releases/latest`);
      release = { tag: latest.tag_name, publishedAt: latest.published_at, url: latest.html_url, name: latest.name || latest.tag_name };
    } catch { /* Repositories without releases are normal. */ }
    let recentCommits = [];
    let commitsError = null;
    try {
      const commits = await fetchJson(`https://api.github.com/repos/${repo}/commits?sha=${encodeURIComponent(data.default_branch)}&per_page=3`);
      recentCommits = commits.map(commit => ({ sha: commit.sha, title: commit.commit.message.split('\n')[0], date: commit.commit.committer.date, url: commit.html_url }));
    } catch (error) { commitsError = error.message; }
    return {
      type: 'github', repo, url: data.html_url, pushedAt: data.pushed_at, updatedAt: data.updated_at,
      defaultBranch: data.default_branch, stars: data.stargazers_count, release, recentCommits, commitsError,
      fingerprint: sha({ pushedAt: data.pushed_at, release: release?.tag, releaseDate: release?.publishedAt }),
    };
  } catch (error) { return { type: 'github', repo, error: error.message, fingerprint: `error:${repo}` }; }
}
async function inspectHf(kind, id) {
  try {
    const data = await fetchJson(`https://huggingface.co/api/${kind}s/${id}`);
    const date = data.lastModified || data.last_modified || data.createdAt || null;
    return {
      type: 'huggingface', kind, id, url: `https://huggingface.co/${kind}s/${id}`,
      lastModified: date, sha: data.sha || null, likes: data.likes ?? null,
      fingerprint: sha({ date, sha: data.sha || null, siblings: (data.siblings || []).map(x => x.rfilename).slice(0, 80) }),
    };
  } catch (error) { return { type: 'huggingface', kind, id, error: error.message, fingerprint: `error:${kind}:${id}` }; }
}
async function inspectWebpage(url) {
  try {
    const text = await fetchText(url);
    const title = (text.match(/<title[^>]*>(.*?)<\/title>/i) || [])[1]?.replace(/<[^>]+>/g, '').trim() || url;
    return { type: 'webpage', url, title, fingerprint: sha(text) };
  } catch (error) { return { type: 'webpage', url, error: error.message, fingerprint: `error:${url}` }; }
}
function describeFacts(facts) {
  const lines = [];
  for (const fact of facts) {
    if (fact.error) { lines.push(`${fact.type} ${fact.repo || fact.id || fact.url}：读取失败（${fact.error}）`); continue; }
    if (fact.type === 'github') {
      lines.push(`GitHub ${fact.repo}：仓库最近推送 ${isoDate(fact.pushedAt) || '未知'}；默认分支 ${fact.defaultBranch || '未知'}${fact.release ? `；最新 Release ${fact.release.tag}（${isoDate(fact.release.publishedAt) || '日期未知'}）` : '；未取得正式 Release 信息'}${fact.commitsError ? '；最近提交读取失败' : ''}`);
    } else if (fact.type === 'huggingface') {
      lines.push(`Hugging Face ${fact.kind} ${fact.id}：最近修改 ${isoDate(fact.lastModified) || '未知'}`);
    } else if (fact.type === 'webpage') {
      lines.push(`官方网页 ${fact.title}：本次抓取内容指纹已记录`);
    }
  }
  return lines;
}
async function deepSummary(monitor, state, factLines, fallback) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return null;
  const expertise = monitor.track === 'robotics' ? '机器人学习、运动规划、控制与仿真' : '机械 CAD、工程图与 AI Agent';
  const instructions = `你是${expertise}技术情报分析师。只根据提供的事实写中文摘要，解释提交标题时需注明仅依据标题、细节待核验。不得捏造性能、兼容性或正式发布；来源变化不等于新版本。读取失败不能断言无更新。不得跨领域套用 CAD 或机器人验收文案。输出严格 JSON：{"summary":"不超过180字","maturity":"不超过45字"}。`;
  const input = [
    `监控对象：${monitor.name}`,
    `当前判定：${state}`,
    `对象边界：${monitor.description}`,
    `既有工程成熟度：${fallback.maturity}`,
    '本次核验事实：', ...factLines,
  ].join('\n');
  try {
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: process.env.OPENAI_MODEL || 'gpt-5-mini', instructions, input, max_output_tokens: 360 }),
    });
    if (!response.ok) throw new Error(`OpenAI ${response.status}`);
    const payload = await response.json();
    const output = payload.output_text || payload.output?.flatMap(x => x.content || []).map(x => x.text || '').join('') || '';
    const parsed = JSON.parse(output.match(/\{[\s\S]*\}/)?.[0] || '{}');
    return { summary: String(parsed.summary || '').trim(), maturity: String(parsed.maturity || '').trim() };
  } catch (error) {
    console.warn(`OpenAI 摘要失败（使用规则摘要）：${error.message}`);
    return null;
  }
}
function standardSummary(state, factLines, fallback, track) {
  const failed = factLines.filter(x => x.includes('读取失败'));
  const successful = factLines.filter(x => !x.includes('读取失败'));
  const caution = track === 'robotics' ? '机器人项目落地需核对版本兼容、仿真与真实硬件安全。' : 'CAD 项目落地需核对目标软件版本、原生模型和工程图输出。';
  if (state === 'updated') return `检测到来源元数据发生变化，是否属于新功能或新版本请查看原始记录。${successful.join('；')}。${failed.length ? `另有 ${failed.length} 个来源读取失败。` : ''}${caution}`;
  if (failed.length) return `本次有 ${failed.length} 个来源读取失败，不能断言没有更新。${successful.length ? `已读取：${successful.join('；')}。` : ''}请稍后重试并查看原始来源。`;
  return `本期未检测到来源元数据变化，不代表项目没有任何活动。${successful.join('；')}。${caution}`;
}
function reportMarkdown(data, date) {
  const updated = data.monitors.filter(x => x.state === 'updated');
  const groups = [
    ['mechanical_ai', data.trackTitles?.mechanical_ai || '机械 + AI / CAD'],
    ['robotics', data.trackTitles?.robotics || '机器人 + AI'],
  ];
  const lines = [
    `# AI 机械 CAD 与机器人 AI 追踪报告｜${date}`,
    '',
    '## Abstract',
    '',
    `本期检查 ${data.monitors.length} 个公开对象，其中 ${updated.length} 个来源元数据发生变化。读取失败的对象不能判定为无更新；元数据变化不一定是新功能或正式版本，须查看原始链接。`,
    '',
  ];
  for (const [track, title] of groups) {
    const items = data.monitors.filter(x => (x.track || 'mechanical_ai') === track);
    lines.push(`## ${title}`, '', `本轨共 ${items.length} 个监控对象，来源发生变化 ${items.filter(x => x.state === 'updated').length} 个。`, '');
    for (const item of items) {
      lines.push(`### ${item.name}`, `- 状态: ${item.label}`, `- 摘要: ${item.summary}`, `- 核验日期: ${date}`);
      for (const fact of item.facts) for (const commit of fact.recentCommits || []) lines.push(`- 最近提交（不一定属于本期更新）: [${commit.title}](${commit.url})`);
      lines.push('');
    }
  }
  lines.push('## 原始资料链接', '');
  for (const item of data.monitors) {
    lines.push(`### ${item.name}`);
    for (const source of item.sources) lines.push(`- [${source.label}](${source.url})`);
    lines.push('');
  }
  lines.push('## 判定说明', '', '- updated：与上次成功读取的来源指纹不同；网页、仓库推送或数据集变化不一定是功能更新。', '- check_incomplete：部分或全部来源读取失败，不能判断其是否更新。', '- 最近提交显示默认分支最新记录，不保证发生在本期，需查看原文。', '- watch_signal：Issue、论坛帖、个人实测或未合并 PR，不能等同于产品能力。', '');
  return lines.join('\n');
}

const config = await readJson(configPath);
if (!config?.monitors?.length) throw new Error('无法读取 config/monitors.json');
const previous = await readJson(dataPath, null);
const lastRun = previous?.lastRunDate || previous?.latestReport?.date || null;
if (!forceRun && lastRun && dateDiffDays(today, lastRun) < 3) {
  console.log(`距离上次正式追踪 ${lastRun} 尚未满 3 天；本次不生成报告。`);
  process.exit(0);
}

const monitors = [];
for (const monitor of config.monitors) {
  const facts = [];
  for (const repo of githubTargets[monitor.id] || []) facts.push(await inspectGitHub(repo));
  for (const [kind, id] of hfTargets[monitor.id] || []) facts.push(await inspectHf(kind, id));
  for (const url of webpageTargets[monitor.id] || []) facts.push(await inspectWebpage(url));
  const fingerprint = sha(facts.map(x => x.fingerprint));
  const prior = previous?.monitors?.find(x => x.id === monitor.id);
  const key = fact => `${fact.type}:${fact.repo || fact.id || fact.url}`;
  const changed = !baselineRun && facts.some(fact => {
    const old = prior?.facts?.find(item => key(item) === key(fact));
    return !fact.error && old && !old.error && fact.fingerprint !== old.fingerprint;
  });
  const state = changed ? 'updated' : facts.some(fact => fact.error) || facts.length === 0 ? 'check_incomplete' : 'no_material_update';
  const factLines = describeFacts(facts);
  const aiFacts = [...factLines];
  for (const fact of facts) for (const commit of fact.recentCommits || []) aiFacts.push(`最近提交（不一定属于本期）：${commit.title}（${isoDate(commit.date)}，${commit.url}）`);
  const ai = await deepSummary(monitor, state, aiFacts, monitor.fallback);
  monitors.push({
    id: monitor.id, track: monitor.track || 'mechanical_ai', name: monitor.name, shortName: monitor.shortName, category: monitor.category,
    description: monitor.description, sources: monitor.sources, state, label: labelFor(state),
    summary: ai?.summary || standardSummary(state, factLines, monitor.fallback, monitor.track),
    maturity: ai?.maturity || monitor.fallback.maturity, lastVerified: today, fingerprint, facts,
  });
}
const payload = {
  title: config.title, timezone: config.timezone, trackTitles: config.trackTitles || {}, generatedAt: new Date().toISOString(), lastRunDate: today,
  monitors,
  ecosystemSignals: [{ track: 'mechanical_ai', date: '2026-09-10', title: 'just1step/solidworks-mcp Issue #44：SolidWorks 2024 草图/特征校验社区线索（未合并）', url: 'https://github.com/just1step/solidworks-mcp/issues/44' }],
  latestReport: { date: today, url: `./reports/AI-CAD-追踪报告-${today}.md` },
};
await fs.mkdir(path.dirname(dataPath), { recursive: true });
await fs.mkdir(reportDir, { recursive: true });
await fs.writeFile(dataPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
await fs.writeFile(path.join(reportDir, `AI-CAD-追踪报告-${today}.md`), reportMarkdown(payload, today), 'utf8');
console.log(`已生成 ${today} 的看板数据和报告。`);
