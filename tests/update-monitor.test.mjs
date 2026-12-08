import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

test('按领域生成摘要，保留提交来源，并将读取失败标为不完整', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cad-monitor-test-'));
  try {
    await mkdir(path.join(dir, 'scripts'));
    await mkdir(path.join(dir, 'config'));
    await mkdir(path.join(dir, 'docs', 'data'), { recursive: true });
    await copyFile(new URL('../scripts/update-monitor.mjs', import.meta.url), path.join(dir, 'scripts', 'update-monitor.mjs'));
    const monitor = (id, track) => ({ id, track, name: id, shortName: id, category: 'test', description: 'test', sources: [], fallback: { maturity: '测试', summary: '备用' } });
    await writeFile(path.join(dir, 'config', 'monitors.json'), JSON.stringify({ monitors: [monitor('drake', 'robotics'), monitor('xarial', 'mechanical_ai'), monitor('lerobot', 'robotics')] }));
    const previous = { monitors: [
      { id: 'drake', facts: [{ type: 'github', repo: 'RobotLocomotion/drake', fingerprint: 'old' }] },
      { id: 'xarial', facts: [{ type: 'github', repo: 'xarial/xcad', fingerprint: 'old' }] },
      { id: 'lerobot', facts: [{ type: 'github', repo: 'huggingface/lerobot', fingerprint: 'old' }] },
    ] };
    await writeFile(path.join(dir, 'docs', 'data', 'dashboard.json'), JSON.stringify(previous));
    const mock = `
      globalThis.fetch = async (url) => {
        if (url.includes('huggingface/lerobot')) return new Response('', {status: 503});
        if (url.includes('/releases/latest')) return new Response('', {status: 404});
        if (url.includes('/commits?')) return Response.json([{sha:'abc',html_url:'https://github.com/example/commit/abc',commit:{message:'Example change\\nbody',committer:{date:'2026-12-08T00:00:00Z'}}}]);
        return Response.json({html_url:'https://github.com/example/project',pushed_at:'2026-12-08T00:00:00Z',updated_at:'2026-12-08T00:00:00Z',default_branch:'master',stargazers_count:1});
      };`;
    await writeFile(path.join(dir, 'mock.mjs'), mock);
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(path.join(dir, 'mock.mjs')).href, path.join(dir, 'scripts', 'update-monitor.mjs'), '--force'], { encoding: 'utf8', env: { ...process.env, OPENAI_API_KEY: '' } });
    assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(await readFile(path.join(dir, 'docs', 'data', 'dashboard.json'), 'utf8'));
    const [robot, cad, failed] = data.monitors;
    assert.equal(robot.state, 'updated');
    assert.match(robot.summary, /机器人项目/);
    assert.doesNotMatch(robot.summary, /CAD 项目|工程图输出/);
    assert.equal(robot.facts[0].recentCommits[0].title, 'Example change');
    assert.equal(robot.facts[0].recentCommits[0].url, 'https://github.com/example/commit/abc');
    assert.match(cad.summary, /CAD 项目/);
    assert.equal(failed.state, 'check_incomplete');
    assert.match(failed.summary, /读取失败/);
    assert.equal(data.ecosystemSignals[0].track, 'mechanical_ai');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
