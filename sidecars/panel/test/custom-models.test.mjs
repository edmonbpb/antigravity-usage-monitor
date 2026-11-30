import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractModelSteps,
  estimateStepOutputTokens,
  measureStepOutputBytes,
  summarizeSpeed,
  speedMetric,
  OUTPUT_ESTIMATE_BYTES_PER_TOKEN,
} from '../trajectory-metrics.mjs';
import { backendHarness } from './backend-harness.mjs';

// ---------------------------------------------------------------------------
// Fixtures: a synthetic install whose enum numbers deliberately collide with
// real official catalog placeholders (M419 / M403) exactly like the live box.
// ---------------------------------------------------------------------------
const IDENTITIES = {
  version: 1,
  assignments: {
    // active + collides with official M419 (gemini-4-argon-low)
    'models/deepai-deepseek-v4.1-flash': 419,
    // present only in identities (deleted from custom_models.json) + collides with official M403
    'models/custom/gpt-6-luna-320k': 403,
    // active + absent from the official catalog entirely
    'models/deepai-glm-5.3-flash': 494,
    // active, display name mimics an official Gemini model
    'models/custom/my-local-model': 900,
  },
  reserved: [318, 527],
};

const MODELS = {
  models: [
    {
      name: 'models/deepai-deepseek-v4.1-flash',
      displayName: 'DeepAI DeepSeek V4.1 Flash',
      provider: 'custom',
      apiFormat: 'openai',
      externalModelName: 'deepseek-v4.1-flash',
      contextWindow: 320000,
      maxOutputTokens: 131072,
    },
    {
      name: 'models/deepai-glm-5.3-flash',
      displayName: 'DeepAI GLM 5.3 Flash',
      provider: 'custom',
      apiFormat: 'openai',
      externalModelName: 'glm-5.3-flash',
      contextWindow: 320000,
      maxOutputTokens: 131072,
    },
    {
      name: 'models/custom/my-local-model',
      displayName: 'Gemini 3.8 Flash',
      provider: 'custom',
      apiFormat: 'openai',
      externalModelName: 'my-local-model',
      contextWindow: 320000,
      maxOutputTokens: 131072,
    },
  ],
};

const PRICING = {
  version: 1,
  pricing: {
    // explicit all-zero price: free local proxy, must stay 0 and never become null
    'deepseek-v4.1-flash': { input: 0, cache: 0, output: 0 },
    'glm-5.3-flash': { input: 0.5, cache: 0.05, output: 2 },
  },
};

function harness(extra = {}) {
  const { customModelFiles = {}, ...rest } = extra;
  return backendHarness({
    customModelFiles: {
      'custom_model_identities.json': IDENTITIES,
      'custom_models.json': MODELS,
      'custom-model-pricing.json': PRICING,
      ...customModelFiles,
    },
    ...rest,
  });
}

// ---------------------------------------------------------------------------
// Registry / overlay
// ---------------------------------------------------------------------------
test('active custom model overrides a colliding official placeholder, inactive one never does', () => {
  const h = harness();
  // M419 is officially "Gemini 4 Argon (Low)"; the local install owns that enum for DeepSeek.
  assert.equal(h.PLACEHOLDER_MAP.MODEL_PLACEHOLDER_M419.modelId, 'deepseek-v4.1-flash');
  assert.equal(h.PLACEHOLDER_MAP.MODEL_PLACEHOLDER_M419.label, 'DeepAI DeepSeek V4.1 Flash');
  // M403 is officially "Claude Sonnet 5.5 (Low)"; the local model was deleted, so it must survive.
  assert.equal(h.PLACEHOLDER_MAP.MODEL_PLACEHOLDER_M403.modelId, 'claude-sonnet-5-5-low');
  // M494 is not in the official catalog at all -> gap filled.
  assert.equal(h.PLACEHOLDER_MAP.MODEL_PLACEHOLDER_M494.modelId, 'glm-5.3-flash');
  assert.equal(h.PLACEHOLDER_MAP.MODEL_PLACEHOLDER_M900.modelId, 'my-local-model');
});

test('custom pricing overlay only applies to active models with explicit user prices', () => {
  const h = harness();
  // all-zero is a real declared price, not "unpriced"
  assert.deepEqual(
    { input: h.MODEL_PRICING['MODEL_PLACEHOLDER_M419'].input, cache: h.MODEL_PRICING['MODEL_PLACEHOLDER_M419'].cache, output: h.MODEL_PRICING['MODEL_PLACEHOLDER_M419'].output },
    { input: 0, cache: 0, output: 0 }
  );
  assert.equal(h.MODEL_PRICING['glm-5.3-flash'].output, 2);
  assert.equal(h.MODEL_PRICING['MODEL_PLACEHOLDER_M494'].output, 2);
  // inactive custom model gets no price at all
  assert.equal(h.MODEL_PRICING['MODEL_PLACEHOLDER_M403'], undefined);
  assert.equal(h.MODEL_PRICING['gpt-6-luna-320k'], undefined);
  // active model without a user price stays unpriced
  assert.equal(h.MODEL_PRICING['MODEL_PLACEHOLDER_M900'], undefined);
  assert.equal(h.MODEL_PRICING['my-local-model'], undefined);
});

test('custom model lookup resolves by placeholder, external name, resource slug and resource name', () => {
  const h = harness();
  const byPlaceholder = h.getCustomModelEntry('MODEL_PLACEHOLDER_M419');
  assert.equal(byPlaceholder.modelId, 'deepseek-v4.1-flash');
  assert.equal(byPlaceholder.hasActiveConfig, true);
  assert.equal(h.getCustomModelEntry('deepseek-v4.1-flash').modelId, 'deepseek-v4.1-flash');
  assert.equal(h.getCustomModelEntry('models/deepai-deepseek-v4.1-flash').modelId, 'deepseek-v4.1-flash');
  assert.equal(h.getCustomModelEntry('gpt-6-luna-320k').hasActiveConfig, false);
  assert.equal(h.getCustomModelEntry('MODEL_PLACEHOLDER_M318'), null);
  assert.equal(h.isCustomModelKey('MODEL_PLACEHOLDER_M318'), false);
  assert.equal(h.isCustomModelKey('MODEL_PLACEHOLDER_M419'), true);
});

test('custom price sanitizer accepts all-zero, rejects malformed rates and clamps image output', () => {
  const h = harness();
  // NOTE: values cross the vm realm boundary, so compare plain JSON, not prototypes.
  const asJson = (v) => JSON.parse(JSON.stringify(v));
  assert.equal(
    JSON.stringify(h.sanitizeCustomPricingEntry({ input: 0, cache: 0, output: 0 })),
    JSON.stringify({ input: 0, cache: 0, output: 0 })
  );
  for (const bad of [
    null,
    [],
    'x',
    { input: '1', cache: 0, output: 0 },
    { input: 0, cache: -1, output: 0 },
    { input: 0, cache: 0, output: 20000 },
    { input: 0, cache: 0 },
    { input: NaN, cache: 0, output: 0 },
  ]) {
    assert.equal(h.sanitizeCustomPricingEntry(bad), null);
  }
  const withImage = asJson(
    h.sanitizeCustomPricingEntry({
      input: 1,
      cache: 0.1,
      output: 2,
      imageOutput: 99999,
      short: '  my model  ',
      family: 'GPT',
    })
  );
  assert.equal(withImage.imageOutput, 10000);
  assert.equal(withImage.short, 'my model');
  assert.equal(withImage.family, 'GPT');
});

test('custom status summary reports active, tracked and priced counts', () => {
  const h = harness();
  const status = h.getCustomModelStatus();
  assert.equal(status.activeCount, 3);
  assert.equal(status.trackedCount, 4);
  assert.equal(status.pricedCount, 2);
  assert.equal(status.pricingFileExists, true);
  assert.equal(status.reservedCount, 2);
  assert.deepEqual(
    Array.from(status.models, (m) => m.modelId).sort(),
    ['deepseek-v4.1-flash', 'glm-5.3-flash', 'my-local-model']
  );
});

test('declared custom context windows come from custom_models.json, not the host budget', () => {
  const h = harness();
  const windows = h.getCustomContextWindows();
  assert.equal(windows.get('MODEL_PLACEHOLDER_M419'), 320000);
  assert.equal(windows.get('MODEL_PLACEHOLDER_M494'), 320000);
  assert.equal(windows.get('MODEL_PLACEHOLDER_M900'), 320000);
  // 已从 custom_models.json 删除的历史模型没有声明窗口，不得进入展示窗口表
  assert.equal(windows.has('MODEL_PLACEHOLDER_M403'), false);
});

test('a missing pricing file degrades to an empty overlay instead of throwing', () => {
  const h = harness({ customModelFiles: { 'custom-model-pricing.json': null } });
  assert.equal(Object.keys(h.loadCustomModelPricing()).length, 0);
  assert.equal(h.getCustomModelStatus().pricingFileExists, false);
  // identity overlay still works, pricing simply stays absent
  assert.equal(h.PLACEHOLDER_MAP.MODEL_PLACEHOLDER_M419.modelId, 'deepseek-v4.1-flash');
  assert.equal(h.MODEL_PRICING['MODEL_PLACEHOLDER_M419'], undefined);
});

// ---------------------------------------------------------------------------
// Identity / pricing resolution
// ---------------------------------------------------------------------------
test('custom model with a user price resolves that price and a name-derived family', () => {
  const h = harness();
  const info = h.resolveModelInfo('MODEL_PLACEHOLDER_M494', new Map(), 'API_PROVIDER_GOOGLE_GEMINI', '', '');
  assert.equal(info.isCustom, true);
  assert.equal(info.isEstimatedPrice, false);
  assert.equal(info.family, 'Other');
  assert.equal(info.pricing.output, 2);
});

test('unpriced custom model never borrows an official slug-derived price', () => {
  const h = harness();
  // display name is "Gemini 3.8 Flash" and the official catalog has a gemini-3.8-flash price
  assert.ok(h.MODEL_PRICING['gemini-3.8-flash'], 'fixture requires an official gemini-3.8-flash price');
  const info = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M900',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Gemini 3.8 Flash',
    ''
  );
  assert.equal(info.isCustom, true);
  assert.equal(info.pricing, null);
  assert.equal(info.isEstimatedPrice, true);
  // family comes from the name, never from the misleading apiProvider
  assert.equal(info.family, 'Gemini');
});

test('gemini apiProvider does not label a DeepSeek/GLM custom model as Gemini', () => {
  const h = harness();
  assert.equal(
    h.resolveModelInfo('MODEL_PLACEHOLDER_M419', new Map(), 'API_PROVIDER_GOOGLE_GEMINI', '', '').family,
    'Other'
  );
  assert.equal(
    h.resolveModelInfo('MODEL_PLACEHOLDER_M494', new Map(), 'API_PROVIDER_GOOGLE_GEMINI', '', '').family,
    'Other'
  );
});

test('official models keep their catalog identity and pricing', () => {
  const h = harness();
  assert.ok(h.PLACEHOLDER_MAP.MODEL_PLACEHOLDER_M318, 'fixture requires official M318');
  const info = h.resolveModelInfo('MODEL_PLACEHOLDER_M318', new Map(), 'API_PROVIDER_GOOGLE_GEMINI', '', '');
  assert.ok(info.pricing, 'official model must stay priced');
  assert.equal(info.isCustom, undefined);
  assert.equal(info.isEstimatedPrice, false);
});

test('all-zero custom price yields a real 0 cost, while an unpriced model yields null', () => {
  const h = harness();
  const step = { inputTokens: 1000, cacheReadTokens: 5000, outputTokens: 2000 };
  assert.equal(h.computeStepCost(step, h.MODEL_PRICING['MODEL_PLACEHOLDER_M419']), 0);
  assert.equal(h.computeStepCost(step, null), null);
  const glm = h.computeStepCost(step, h.MODEL_PRICING['glm-5.3-flash']);
  assert.equal(glm, (1000 / 1e6) * 0.5 + (5000 / 1e6) * 0.05 + (2000 / 1e6) * 2);
});

// ---------------------------------------------------------------------------
// Output-token estimation
// ---------------------------------------------------------------------------
test('output bytes prefer protobuf length hints over text', () => {
  assert.equal(OUTPUT_ESTIMATE_BYTES_PER_TOKEN, 2);
  assert.equal(measureStepOutputBytes({ plannerResponse: { responseBytes: 100 } }), 100);
  assert.equal(
    measureStepOutputBytes({ plannerResponse: { responseBytes: 100, thinkingBytes: 40, toolArgsBytes: 10 } }),
    150
  );
  assert.equal(measureStepOutputBytes({}), 0);
  assert.equal(measureStepOutputBytes({ plannerResponse: null }), 0);
});

test('output bytes fall back to real text and ignore the "1" presence sentinel', () => {
  assert.equal(measureStepOutputBytes({ plannerResponse: { response: 'abcdefghij' } }), 10);
  assert.equal(measureStepOutputBytes({ plannerResponse: { rawThinking: 'abc' } }), 3);
  assert.equal(
    measureStepOutputBytes({ plannerResponse: { toolCalls: [{ argumentsJson: '{"a":1}' }] } }),
    7
  );
  assert.equal(measureStepOutputBytes({ plannerResponse: { toolCalls: [{ argumentsBytes: 12 }] } }), 12);
  // sentinel set by the selective decoder when text was dropped
  assert.equal(measureStepOutputBytes({ plannerResponse: { response: '1' } }), 0);
  // metadata tool call args are counted once, never double counted with the hint
  assert.equal(
    measureStepOutputBytes({
      plannerResponse: { toolArgsBytes: 7 },
      metadata: { toolCall: { argumentsJson: '{"a":1}' } },
    }),
    7
  );
});

test('estimated tokens are bytes divided by the calibrated factor, rounded up', () => {
  assert.equal(estimateStepOutputTokens({ plannerResponse: { responseBytes: 100 } }), 50);
  assert.equal(estimateStepOutputTokens({ plannerResponse: { responseBytes: 101 } }), 51);
  assert.equal(estimateStepOutputTokens({ plannerResponse: { responseBytes: 0 } }), 0);
  assert.equal(estimateStepOutputTokens({}), 0);
});

function customStep({ responseBytes = 400, thinkingBytes = 100, outputTokens = '0', durationMs = 10_000 } = {}) {
  return {
    status: 'CORTEX_STEP_STATUS_DONE',
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    metadata: {
      createdAt: '2026-01-01T00:00:00Z',
      finishedGeneratingAt: new Date(Date.parse('2026-01-01T00:00:00Z') + durationMs).toISOString(),
      modelUsage: {
        model: 'MODEL_PLACEHOLDER_M419',
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        inputTokens: '0',
        cacheReadTokens: '0',
        outputTokens,
      },
    },
    plannerResponse: { responseBytes, thinkingBytes },
  };
}

test('all-zero usage (custom model) produces an estimated speed without touching billing tokens', () => {
  const [step] = extractModelSteps([customStep()], []);
  assert.equal(step.outputTokens, 0, 'billing tokens must stay native zero');
  assert.equal(step.estimatedOutputTokens, 250);
  assert.equal(step.outputTokensSource, 'estimated');
  assert.equal(step.totalTokPerSec, 25);
  assert.equal(step.speedBasis, 'estimated_output');
  assert.equal(step.speedSampleEligible, true);
  const metric = speedMetric(step);
  assert.equal(metric.tokens, 250);
  assert.equal(metric.isEstimated, true);
});

test('all-zero usage without any payload evidence reports tokens_unavailable', () => {
  const [step] = extractModelSteps([customStep({ responseBytes: 0, thinkingBytes: 0 })], []);
  assert.equal(step.outputTokens, 0);
  assert.equal(step.estimatedOutputTokens, 0);
  assert.equal(step.outputTokensSource, 'none');
  assert.equal(step.totalTokPerSec, null);
  assert.equal(step.speedReason, 'tokens_unavailable');
});

test('native steps are never estimated and carry no estimation fields', () => {
  const raw = {
    status: 'CORTEX_STEP_STATUS_DONE',
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    metadata: {
      createdAt: '2026-01-01T00:00:00Z',
      finishedGeneratingAt: '2026-01-01T00:00:10Z',
      modelUsage: {
        model: 'MODEL_PLACEHOLDER_M318',
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        inputTokens: '500',
        cacheReadTokens: '2000',
        outputTokens: '1000',
      },
    },
    plannerResponse: { response: 'a long enough answer body' },
  };
  const [step] = extractModelSteps([raw], []);
  assert.equal(step.outputTokens, 1000);
  assert.equal('estimatedOutputTokens' in step, false);
  assert.equal('outputTokensSource' in step, false);
  assert.equal(step.totalTokPerSec, 100);
  assert.equal(step.speedBasis, 'request_total');
  assert.equal(speedMetric(step).isEstimated, false);
});

test('a genuine native zero output stays a real 0 tok/s, not tokens_unavailable', () => {
  const raw = {
    status: 'CORTEX_STEP_STATUS_DONE',
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    metadata: {
      createdAt: '2026-01-01T00:00:00Z',
      finishedGeneratingAt: '2026-01-01T00:00:12Z',
      modelUsage: {
        model: 'MODEL_PLACEHOLDER_M318',
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        inputTokens: '500',
        cacheReadTokens: '2000',
        outputTokens: '0',
      },
    },
    plannerResponse: { response: 'answer' },
  };
  const [step] = extractModelSteps([raw], []);
  assert.equal(step.estimatedOutputTokens, undefined);
  assert.equal(step.totalTokPerSec, 0);
  assert.notEqual(step.speedReason, 'tokens_unavailable');
});

test('speed accumulator counts estimated samples separately from native ones', () => {
  const [est] = extractModelSteps([customStep()], []);
  const [native] = extractModelSteps(
    [
      {
        status: 'CORTEX_STEP_STATUS_DONE',
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        metadata: {
          createdAt: '2026-01-01T00:00:00Z',
          finishedGeneratingAt: '2026-01-01T00:00:10Z',
          modelUsage: {
            model: 'MODEL_PLACEHOLDER_M318',
            apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
            inputTokens: '500',
            cacheReadTokens: '2000',
            outputTokens: '1000',
          },
        },
        plannerResponse: { response: 'answer' },
      },
    ],
    []
  );
  const summary = summarizeSpeed([est, native]);
  assert.equal(summary.sampleCount, 2);
  assert.equal(summary.estimatedSampleCount, 1);
  assert.equal(summary.tokens, 250 + 1000);
  assert.equal(summary.seconds, 20);
  assert.equal(summary.avgTokPerSec, 1250 / 20);
});
