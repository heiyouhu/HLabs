import assert from 'node:assert/strict';
import test from 'node:test';
import { ToolRegistry, type Tool } from '../src/services/tools/registry.js';
import { validateToolArgs, formatValidationIssues } from '../src/services/tools/validate-args.js';
import { detectProviderFamily, toolCapabilities } from '../src/providers/capabilities.js';
import type { ToolDefinition } from '../src/types.js';

/**
 * The tool layer's contracts, exercised directly rather than through the loop:
 * a registration bug or a validation gap only shows up mid-turn otherwise, in
 * the middle of a paid request, with the model as the only observer.
 */

function demoDefinition(name = 'demo'): ToolDefinition {
  return {
    type: 'function',
    function: {
      name,
      description: 'demo',
      parameters: {
        type: 'object',
        properties: {
          q: { type: 'string', maxLength: 10 },
          n: { type: 'number' },
          mode: { type: 'string', enum: ['fast', 'slow'] },
        },
        required: ['q'],
      },
    },
  };
}

function demoTool(execute?: Tool['execute'], name = 'demo'): Tool {
  return {
    definition: demoDefinition(name),
    execute: execute ?? (async () => ({ ok: true, output: 'ok' })),
  };
}

test('registry: registering a tool without function.name is a programming error', () => {
  const registry = new ToolRegistry();
  const broken: Tool = {
    definition: { type: 'function', function: { name: '', description: '', parameters: {} } },
    execute: async () => ({ ok: true, output: '' }),
  };
  assert.throws(() => registry.register(broken), /function\.name/);
});

test('registry: a duplicate name throws instead of silently overriding', () => {
  const registry = new ToolRegistry();
  registry.register(demoTool());
  assert.throws(() => registry.register(demoTool()), /already registered/);
});

test('registry: unregister removes the tool and reports what it did', () => {
  const registry = new ToolRegistry();
  registry.register(demoTool());
  assert.equal(registry.has('demo'), true);
  assert.equal(registry.unregister('demo'), true);
  assert.equal(registry.unregister('demo'), false);
  assert.equal(registry.has('demo'), false);
});

test('registry: names are sorted and definitions resolve by name', () => {
  const registry = new ToolRegistry();
  registry.register(demoTool(undefined, 'zeta'));
  registry.register(demoTool(undefined, 'alpha'));
  assert.deepEqual(registry.names(), ['alpha', 'zeta']);
  assert.equal(registry.definitionOf('alpha')?.function.name, 'alpha');
  assert.equal(registry.definitionOf('missing'), undefined);
});

test('registry: toToolDefinitions never invents a tool and ignores unknown names', () => {
  const registry = new ToolRegistry();
  registry.register(demoTool(undefined, 'a'));
  registry.register(demoTool(undefined, 'b'));
  assert.deepEqual(
    registry.toToolDefinitions().map((d) => d.function.name),
    ['a', 'b']
  );
  assert.deepEqual(
    registry.toToolDefinitions(['b', 'ghost']).map((d) => d.function.name),
    ['b']
  );
});

test('registry: execute never throws — every failure is reported to the model', async () => {
  const registry = new ToolRegistry();
  registry.register(demoTool());

  const unknown = await registry.execute({
    id: '1',
    type: 'function',
    function: { name: 'ghost', arguments: '{}' },
  });
  assert.equal(unknown.ok, false);
  assert.match(unknown.output, /未知工具/);

  const badJson = await registry.execute({
    id: '2',
    type: 'function',
    function: { name: 'demo', arguments: '{oops' },
  });
  assert.equal(badJson.ok, false);
  assert.match(badJson.output, /不是合法 JSON/);

  for (const args of ['null', '[]', '"text"']) {
    const notObject = await registry.execute({
      id: '3',
      type: 'function',
      function: { name: 'demo', arguments: args },
    });
    assert.equal(notObject.ok, false, `arguments=${args} must be rejected`);
    assert.match(notObject.output, /JSON 对象/);
  }

  const failing = new ToolRegistry();
  failing.register(
    demoTool(async () => {
      throw new Error('upstream exploded');
    })
  );
  const failed = await failing.execute({
    id: '4',
    type: 'function',
    function: { name: 'demo', arguments: '{"q":"x"}' },
  });
  assert.equal(failed.ok, false);
  assert.match(failed.output, /upstream exploded/);
});

test('registry: empty arguments are normalized and legacy string failures are reported', async () => {
  const registry = new ToolRegistry();
  registry.register(
    demoTool(async (args) => ({ ok: true, output: JSON.stringify(args) }), 'accept-empty')
  );
  registry.register(demoTool(() => Promise.reject('legacy failure'), 'legacy-failure'));
  const call = { id: '1', type: 'function' as const };
  assert.deepEqual(
    await registry.execute({ ...call, function: { name: 'accept-empty', arguments: '' } }),
    { ok: true, output: '{}' }
  );
  assert.deepEqual(
    await registry.execute({ ...call, function: { name: 'legacy-failure', arguments: '{}' } }),
    { ok: false, output: '工具执行失败：legacy failure' }
  );
});

test('registry: an aborted tool rethrows so the turn can report the abort', async () => {
  const registry = new ToolRegistry();
  const controller = new AbortController();
  registry.register(
    demoTool(async () => {
      throw new Error('Request aborted');
    })
  );
  controller.abort();
  await assert.rejects(
    registry.execute(
      { id: '1', type: 'function', function: { name: 'demo', arguments: '{}' } },
      { signal: controller.signal }
    ),
    /aborted/
  );
});

test('validate-args: a missing schema means nothing to validate', () => {
  assert.deepEqual(validateToolArgs(undefined, { anything: 1 }), []);
  assert.deepEqual(validateToolArgs({ type: 'object' } as never, { anything: 1 }), []);
});

test('validate-args: missing required keys and wrong types are reported', () => {
  const schema = demoDefinition().function.parameters;
  assert.deepEqual(
    validateToolArgs(schema, {}).map((i) => i.path),
    ['q']
  );
  const wrong = validateToolArgs(schema, { q: 42 });
  assert.equal(wrong.length, 1);
  assert.match(wrong[0].message, /类型应为 string/);
});

test('validate-args: enums, caps and unknown extras', () => {
  const schema = demoDefinition().function.parameters;
  assert.equal(validateToolArgs(schema, { q: 'ok', mode: 'fast' }).length, 0);
  assert.match(validateToolArgs(schema, { q: 'ok', mode: 'turbo' })[0].message, /取值/);
  assert.match(validateToolArgs(schema, { q: '12345678901' })[0].message, /长度超过上限 10/);
  // Unknown keys are allowed: providers add harmless extras.
  assert.equal(validateToolArgs(schema, { q: 'ok', extra: true }).length, 0);
});

test('validate-args: the default string cap bounds a prompt-injection-sized argument', () => {
  const schema = {
    type: 'object',
    properties: { q: { type: 'string' } },
    required: ['q'],
  };
  const huge = 'x'.repeat(32_001);
  const issues = validateToolArgs(schema as never, { q: huge });
  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /32000/);
});

test('validate-args: formats every issue as a one-liner list for the model', () => {
  assert.equal(formatValidationIssues([]), '');
  const text = formatValidationIssues([
    { path: 'q', message: '缺少必填参数' },
    { path: 'n', message: '类型应为 number' },
  ]);
  assert.match(text, /工具参数不合法/);
  assert.match(text, /- q: 缺少必填参数/);
  assert.match(text, /- n: 类型应为 number/);
});

test('capabilities: deepseek is a tools family, the reasoner is not', () => {
  assert.equal(detectProviderFamily('https://api.deepseek.com/v1', 'deepseek-chat'), 'deepseek');
  assert.equal(detectProviderFamily(undefined, 'deepseek-v4'), 'deepseek');
  const reasoner = toolCapabilities({
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-reasoner',
    availableTools: ['web_search'],
  });
  assert.equal(reasoner.toolsSupported, false);
  assert.deepEqual(reasoner.tools, []);
  assert.match(reasoner.reason ?? '', /deepseek-reasoner/);
});

test('capabilities: ollama takes tools but never tool_choice', () => {
  for (const baseUrl of ['http://localhost:11434/v1', 'http://127.0.0.1:11434/v1']) {
    const caps = toolCapabilities({ baseUrl, model: 'llama3', availableTools: ['web_search'] });
    assert.equal(caps.family, 'ollama', baseUrl);
    assert.equal(caps.toolsSupported, true);
    assert.equal(caps.toolChoiceAllowed, false, 'a tool_choice field fails the whole request');
    assert.deepEqual(caps.tools, ['web_search']);
  }
});

test('capabilities: an unconfigured tool set is never advertised', () => {
  const caps = toolCapabilities({
    baseUrl: 'https://api.example.com/v1',
    model: 'm',
    availableTools: [],
  });
  assert.equal(caps.toolsSupported, false);
  assert.deepEqual(caps.tools, []);
  assert.match(caps.reason ?? '', /没有可用的工具/);
});

test('capabilities: an unknown provider leans permissive (one degraded request is cheaper)', () => {
  const caps = toolCapabilities({
    baseUrl: 'https://api.example.com/v1',
    model: 'm',
    availableTools: ['web_search'],
  });
  assert.equal(caps.family, 'unknown');
  assert.equal(caps.toolsSupported, true);
  assert.equal(caps.toolChoiceAllowed, true);
});

test('capabilities: a malformed baseUrl degrades to the model signal only', () => {
  assert.equal(detectProviderFamily('not a url', 'llama-3'), 'unknown');
  assert.equal(detectProviderFamily('not a url', undefined), 'unknown');
  // The :11434 port signal works even through a name that is not loopback.
  assert.equal(detectProviderFamily('http://gpu-box.lan:11434/v1', 'm'), 'ollama');
});
