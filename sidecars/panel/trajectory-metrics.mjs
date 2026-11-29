/**
 * 客户端观测请求级吞吐率（TPS）、首字延迟（TTFT）、上下文构成拆解与模型身份归因计算模块。
 *
 * 核心设计原则：
 * 1. 采用客户端观测到的端到端请求耗时（包含排队等待、思考与工具调用生成），对纯文本生成与工具调用采用统一公式计算。
 * 2. 严禁基于速率上限裁剪异常值或动态篡改分母（如扣除思考时间或仅取流式片段耗时），保证统计口径客观一致。
 */

import { extractCleanUserRequestBody } from './shared/prompt-clean.mjs';

/** 速度测量口径版本号；当耗时或样本过滤算法变更时递增，用于触发旧版缓存测量字段失效重算 */
export const MEASUREMENT_VERSION = 4;

/** 模型身份归因版本号；当模型识别优先级或占位符清洗策略变更时递增 */
export const MODEL_IDENTITY_VERSION = 1;

/** 纳入有效测速的最小请求总耗时阈值（0.5 秒），过滤极短请求因时钟抖动导致的速率失真 */
export const MIN_SPEED_DURATION_SECONDS = 0.5;

/**
 * 实时生成中步骤的最大观察窗口（600 秒）。
 *
 * 超过该窗口仍处于「未完成」状态的步骤不再按「实时吞吐」展示，
 * 避免会话异常终止后残留的半成品步骤长期显示一个持续衰减的假速率。
 */
export const LIVE_SPEED_MAX_ELAPSED_SECONDS = 600;

/** 纳入平均吞吐率（Mean TPS）统计的最小输出 Token 数阈值（50 Tokens），避免短回复被首字延迟主导 */
export const MIN_MEAN_OUTPUT_TOKENS = 50;

/**
 * 输出 Token 估算系数（UTF-8 字节 / Token）。
 *
 * 自定义模型（经本地代理或第三方通道转发）在 protobuf `usage` 中**不上报** `outputTokens`，
 * 导致其 Output Speed 恒为 0。此系数用于按响应载荷字节估算输出量，仅参与测速，绝不参与计费。
 * 取值依据：对本机 83 个「同时具备原生 outputTokens 与完整响应载荷」的官方模型步骤实测标定，
 * `bytes/3` 的中位比值为 0.65（系统性低估），`bytes/2` 的中位比值为 0.97、
 * 分位区间 p10=0.48 / p90=1.56，故取 2 使逐步骤速率的中位数无偏。
 */
export const OUTPUT_ESTIMATE_BYTES_PER_TOKEN = 2;

/**
 * 统计单个步骤「模型实际生成内容」的 UTF-8 字节数（响应正文 + 思考内容 + 工具调用参数）。
 *
 * 两种数据来源：
 * 1. `keepFullText` 路径（运行中轨迹尾部 / 活体尾窗 / transcript 回退）：直接取文本字节数；
 * 2. 精简解码路径：protobuf 长度前缀已给出精确字节数，由解码器记录在
 *    `responseBytes` / `thinkingBytes` / `toolArgsBytes` 上，无需保留正文即可估算。
 *
 * @param {object} step 原始轨迹步骤
 * @returns {number} 生成内容字节数，无可用证据时返回 0
 */
export function measureStepOutputBytes(step) {
  const p = step?.plannerResponse;
  if (!p || typeof p !== 'object') return 0;
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);

  const byteHintTotal = num(p.responseBytes) + num(p.thinkingBytes) + num(p.toolArgsBytes);
  if (byteHintTotal > 0) {
    const metaArgs = step?.metadata?.toolCall?.argumentsJson;
    const metaArgsBytes = typeof metaArgs === 'string' ? Buffer.byteLength(metaArgs, 'utf8') : 0;
    return byteHintTotal + Math.max(0, metaArgsBytes - num(p.toolArgsBytes));
  }

  // `response === '1'` 是精简解码为「存在正文」设置的占位哨兵，不含真实长度信息
  const isResponseSentinel = p.response === '1' && !p.modifiedResponse;
  const pickText = (preferred, fallback) => {
    if (typeof preferred === 'string' && preferred) return preferred;
    if (!fallback || typeof fallback !== 'string') return '';
    return fallback;
  };
  const responseBytes = isResponseSentinel ? 0 : Buffer.byteLength(pickText(p.modifiedResponse, p.response), 'utf8');
  const thinkingBytes = Buffer.byteLength(pickText(p.rawThinking, p.thinking), 'utf8');
  let argsBytes = 0;
  if (Array.isArray(p.toolCalls)) {
    for (const tc of p.toolCalls) {
      if (typeof tc?.argumentsJson === 'string') {
        argsBytes += Buffer.byteLength(tc.argumentsJson, 'utf8');
      } else {
        argsBytes += num(tc?.argumentsBytes);
      }
    }
  }
  const metaArgs = step?.metadata?.toolCall?.argumentsJson;
  if (typeof metaArgs === 'string') {
    argsBytes = Math.max(argsBytes, Buffer.byteLength(metaArgs, 'utf8'));
  }
  return responseBytes + thinkingBytes + argsBytes;
}

/**
 * 估算单个步骤的输出 Token 数（仅在 protobuf `usage` 整块缺失时使用）。
 *
 * @param {object} step 原始轨迹步骤
 * @returns {number} 估算输出 Token 数，无可用文本证据时返回 0
 */
export function estimateStepOutputTokens(step) {
  const bytes = measureStepOutputBytes(step);
  return bytes > 0 ? Math.ceil(bytes / OUTPUT_ESTIMATE_BYTES_PER_TOKEN) : 0;
}

/**
 * 解析 ISO-8601 时间戳字符串为亚毫秒精度的浮点毫秒时间戳。
 * 标准 `Date.parse` 仅保留到整数毫秒，本函数额外提取小数部分以保留亚毫秒精度。
 *
 * @param {unknown} value ISO-8601 时间戳字符串
 * @returns {number} 毫秒时间戳（含小数部分），解析失败时返回 0
 */
export function parseIsoMs(value) {
  if (typeof value !== 'string' || !value) {
    return 0;
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    return 0;
  }
  const fraction = value.match(/\.(\d+)(?:Z|[+-]\d{2}:?\d{2})$/i);
  if (!fraction) {
    return ms;
  }
  return Math.floor(ms / 1000) * 1000 + Number(`0.${fraction[1]}`) * 1000;
}

/**
 * 解析 Protobuf Duration 格式字符串（如 `"0.85s"`）为非负秒数。
 *
 * @param {unknown} value 原始耗时字符串
 * @returns {number | null} 非负秒数（浮点数），无效时返回 null
 */
function duration(value) {
  if (typeof value !== 'string' || !/^\d+(?:\.\d+)?s$/.test(value)) {
    return null;
  }
  const n = Number(value.slice(0, -1));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * 校验输入值是否为合法的非负安全整数计数值（支持数字或纯数字字符串）。
 *
 * @param {unknown} value 待校验的 Token 计数值
 * @returns {boolean} 是否为合法非负安全整数
 */
function validCount(value) {
  const isNumericType =
    typeof value === 'number' ||
    (typeof value === 'string' && /^\d+$/.test(value));
  if (!isNumericType) {
    return false;
  }
  const num = Number(value);
  return Number.isSafeInteger(num) && num >= 0;
}

/**
 * 将原始 Token 计数值安全归一化为非负整数；对负数、NaN、Infinity、空数组/对象或非法字符串统一回退为 0。
 *
 * @param {unknown} value
 * @returns {number}
 */
function safeTokenCount(value) {
  if (validCount(value)) {
    return Number(value);
  }
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    const num = Number(value.trim());
    if (Number.isFinite(num) && num >= 0) {
      return Math.floor(num);
    }
  }
  return 0;
}

/**
 * 将 ISO-8601 时间戳解析为纳秒级 `BigInt` 时间戳。
 *
 * 为什么必须使用 `BigInt` 纳秒而非 `Number` 浮点数：
 * Unix 纪元纳秒时间戳数量级约为 `1.7e18`，已超出 IEEE-754 双精度浮点数 `Number.MAX_SAFE_INTEGER`（`9e15`）的精确表示范围。
 * 若直接转为 `Number` 或在毫秒级做四舍五入，原本 `499,999,999 ns`（499.999999ms）的请求会被舍入为 `0.500s`，
 * 从而错误跨过 `MIN_SPEED_DURATION_SECONDS`（0.5s）的有效性阈值。先以 `BigInt` 精确存储纳秒并做差，再将小差值转为 `Number`，可彻底消除精度丢失。
 *
 * @param {unknown} value ISO-8601 时间戳字符串
 * @returns {bigint | null} 纳秒级 BigInt 时间戳，格式不合法时返回 null
 */
function timestampNs(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const match = value.match(
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/
  );
  if (!match) {
    return null;
  }
  const ms = Date.parse(match[1] + match[3]);
  if (!Number.isFinite(ms)) {
    return null;
  }
  const nanosPart = BigInt((match[2] || '').padEnd(9, '0'));
  return BigInt(ms) * 1_000_000n + nanosPart;
}

/**
 * 计算请求开始与结束时间戳之间的精确秒数耗时。
 * 先在 `BigInt` 纳秒域内执行减法（`end - start`），再除以 `1e9` 转为浮点秒数，防止毫秒级舍入把 499.999ms 请求误判跨过 0.5s 阈值。
 *
 * @param {unknown} startValue 请求开始时间（`createdAt`）
 * @param {unknown} endValue 请求结束时间（`finishedGeneratingAt` 或 `completedAt`）
 * @returns {number | null} 精确到纳秒的请求耗时秒数，时间戳缺失或倒挂时返回 null
 */
function requestDuration(startValue, endValue) {
  const start = timestampNs(startValue);
  const end = timestampNs(endValue);
  if (start === null || end === null || start <= 0n || end < start) {
    return null;
  }
  return Number(end - start) / 1e9;
}

/**
 * 计算两个毫秒时间戳之间的経過秒数。
 *
 * @param {number} start 起始毫秒时间戳
 * @param {number} end 结束毫秒时间戳
 * @returns {number | null} 経過秒数，无效时返回 null
 */
function elapsed(start, end) {
  return start > 0 && end >= start ? (end - start) / 1000 : null;
}

/**
 * 基于 UTF-8 字节长度估算文本的 Token 数量（经验比例：约每 3 个 UTF-8 字节折合 1 个 Token，向上取整）。
 *
 * @param {unknown} text 待估算的原始文本
 * @returns {number} 估算的 Token 数量
 */
function estimateUtf8Tokens(text) {
  if (typeof text !== 'string' || !text) {
    return 0;
  }
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 3);
}

/**
 * 根据系统提示词分块（Prompt Section）的名称或标题将其归类到具体的上下文子桶。
 *
 * @param {unknown} name 分块名称或标题
 * @returns {'skills' | 'userRules' | 'mcpTools' | 'systemPrompt'} 归属的上下文分类键名
 */
function classifyPromptSection(name, type = '') {
  const key = String(name || type || '')
    .trim()
    .toLowerCase()
    .replace(/^token_type_/, '')
    .replace(/[\s-]+/g, '_');
  if (key === 'skills' || key === 'skill') {
    return 'skills';
  }
  if (
    key === 'user_rules' ||
    key === 'user_rule' ||
    key === 'rules' ||
    key === 'rule'
  ) {
    return 'userRules';
  }
  if (
    key === 'mcp_servers' ||
    key === 'mcp_tools' ||
    key === 'mcp' ||
    key.startsWith('mcp_')
  ) {
    return 'mcpTools';
  }
  return 'systemPrompt';
}

/**
 * 判断某个工具项是否属于 MCP（Model Context Protocol）扩展工具或资源调用工具。
 *
 * @param {unknown} name 工具名称
 * @param {unknown} [source=''] 工具来源标识
 * @param {unknown} [type=''] 工具类型标识
 * @returns {boolean} 是否归属于 MCP 工具分类
 */
function isMcpToolItem(name, source = '', type = '') {
  const n = String(name || '').trim().toLowerCase();
  const src = String(source || '').toUpperCase();
  const t = String(type || '').toUpperCase();
  return (
    src.includes('MCP') ||
    t.includes('MCP') ||
    n.startsWith('mcp_') ||
    n.startsWith('mcp-') ||
    n === 'call_mcp_tool' ||
    n === 'list_mcp_resources' ||
    n === 'read_mcp_resource'
  );
}

/**
 * 识别 `TOKEN_TYPE_CHAT_MESSAGES` 子项（如 `"391: CHECKPOINT"`、`"404: GENERIC"`）所属的对话细分类型。
 *
 * @param {object} child
 * @returns {'checkpoint'|'assistant'|'subagent'|'userInput'|'toolResults'}
 */
function classifyChatMessageChild(child) {
  const rawName = String(child?.name || child?.type || '').trim().toUpperCase();
  const stepType = rawName.replace(/^\d+:\s*/, '');
  if (stepType.includes('CHECKPOINT') || stepType.includes('SUMMARY')) {
    return 'checkpoint';
  }
  if (
    stepType.includes('PLANNER_RESPONSE') ||
    stepType.includes('ASSISTANT') ||
    stepType.includes('MODEL')
  ) {
    return 'assistant';
  }
  if (stepType.includes('SYSTEM_MESSAGE') || stepType.includes('SUBAGENT')) {
    return 'subagent';
  }
  if (stepType.includes('USER_INPUT') || stepType === 'USER') {
    return 'userInput';
  }
  // GENERIC, VIEW_FILE, RUN_COMMAND, CODE_ACTION 等均为工具调用返回结果
  return 'toolResults';
}

/**
 * 根据 `messagePrompts` 条目的来源与内容特征将其归类到对话上下文的 5 个细分通道。
 *
 * @param {object} m
 * @returns {'toolResults'|'checkpoint'|'subagent'|'assistant'|'userInput'}
 */
function classifyMessagePrompt(m) {
  const text = String(m?.prompt ?? m?.content ?? '');
  const src = String(m?.source || '').toUpperCase();
  if (src.includes('TOOL')) {
    return 'toolResults';
  }
  if (text.startsWith('<CONTEXT_SUMMARY>')) {
    return 'checkpoint';
  }
  if (text.includes('<SYSTEM_MESSAGE>')) {
    return 'subagent';
  }
  if (src.includes('SYSTEM') || src.includes('ASSISTANT') || src.includes('MODEL')) {
    return 'assistant';
  }
  return 'userInput';
}

/**
 * 从 `chatModel` 元数据中提取并拆解 10 大上下文 Token 构成分类：
 * - `systemPromptTokens`：核心系统提示词
 * - `userRulesTokens`：用户自定义全局/工作区规则
 * - `skillsTokens`：已注入的 Skills 指令说明
 * - `systemToolsTokens`：内置系统工具定义
 * - `mcpToolsTokens`：MCP 外部服务器工具与资源定义
 * - `checkpointTokens`：上下文压缩摘要（Checkpoint）
 * - `userInputTokens`：用户输入消息
 * - `assistantTokens`：主代理回复与思考
 * - `subagentTokens`：子代理汇报消息
 * - `toolResultsTokens`：工具执行返回结果
 *
 * @param {object} chat `generatorMetadata.chatModel` 对象
 * @returns {object | null} 上下文 Token 构成明细，无任何可用元数据时返回 null
 */
export function extractContextBreakdown(chat) {
  if (!chat || typeof chat !== 'object') {
    return null;
  }
  const tb = chat?.chatStartMetadata?.contextWindowMetadata?.tokenBreakdown;
  const groups = Array.isArray(tb?.groups) ? tb.groups : [];
  const promptSections = Array.isArray(chat?.promptSections)
    ? chat.promptSections
    : [];
  const tools = Array.isArray(chat?.tools) ? chat.tools : [];
  const messagePrompts = Array.isArray(chat?.messagePrompts)
    ? chat.messagePrompts
    : [];

  if (
    !groups.length &&
    !promptSections.length &&
    !tools.length &&
    !messagePrompts.length
  ) {
    return null;
  }

  let userInputTokens = 0;
  let assistantTokens = 0;
  let toolResultsTokens = 0;
  let subagentTokens = 0;
  let checkpointTokens = 0;
  let systemToolsTokens = 0;
  let mcpToolsTokens = 0;
  let skillsTokens = 0;
  let systemPromptTokens = 0;
  let userRulesTokens = 0;

  let hasPromptGroup = false;
  let hasToolsGroup = false;
  let hasMessagesGroup = false;

  // 第一阶段：从原生 tokenBreakdown.groups 树状结构中提取并拆分 10 大上下文分类
  for (const g of groups) {
    const gType = String(g?.type || '').toUpperCase();
    const gName = String(g?.name || '').trim().toLowerCase();
    const gSource = String(g?.source || '').toUpperCase();
    const gTokens = Math.max(0, Number(g?.numTokens || 0));
    const children = Array.isArray(g?.children) ? g.children : [];

    if (gType === 'TOKEN_TYPE_SYSTEM_PROMPT' || gName === 'system prompt') {
      hasPromptGroup = true;
      if (children.length > 0) {
        let childSum = 0;
        for (const c of children) {
          const tok = Math.max(0, Number(c?.numTokens || 0));
          childSum += tok;
          const bucket = classifyPromptSection(c?.name ?? c?.title, c?.type);
          if (bucket === 'skills') {
            skillsTokens += tok;
          } else if (bucket === 'userRules') {
            userRulesTokens += tok;
          } else if (bucket === 'mcpTools') {
            mcpToolsTokens += tok;
          } else {
            systemPromptTokens += tok;
          }
        }
        if (gTokens > childSum) {
          systemPromptTokens += gTokens - childSum;
        }
      } else {
        systemPromptTokens += gTokens;
      }
    } else if (
      gType === 'TOKEN_TYPE_SKILLS' ||
      gName === 'skills' ||
      gName === 'skill'
    ) {
      hasPromptGroup = true;
      skillsTokens += gTokens;
    } else if (
      gType === 'TOKEN_TYPE_RULES' ||
      gType === 'TOKEN_TYPE_USER_RULES' ||
      gName === 'rules' ||
      gName === 'user rules' ||
      gName === 'user_rules'
    ) {
      hasPromptGroup = true;
      userRulesTokens += gTokens;
    } else if (
      gType === 'TOKEN_TYPE_SUBAGENTS' ||
      gType === 'TOKEN_TYPE_PLUGINS' ||
      gName === 'subagents' ||
      gName === 'plugins' ||
      gName === 'featured plugins' ||
      gName === 'featured_plugins'
    ) {
      hasPromptGroup = true;
      systemPromptTokens += gTokens;
    } else if (
      gType === 'TOKEN_TYPE_TOOLS' ||
      gName === 'tools' ||
      gType.includes('MCP') ||
      gSource.includes('MCP')
    ) {
      hasToolsGroup = true;
      if (children.length > 0) {
        let childSum = 0;
        for (const c of children) {
          const tok = Math.max(0, Number(c?.numTokens || 0));
          childSum += tok;
          if (
            isMcpToolItem(c?.name, c?.source || g?.source, c?.type || g?.type)
          ) {
            mcpToolsTokens += tok;
          } else {
            systemToolsTokens += tok;
          }
        }
        if (gTokens > childSum) {
          if (isMcpToolItem(g?.name, g?.source, g?.type)) {
            mcpToolsTokens += gTokens - childSum;
          } else {
            systemToolsTokens += gTokens - childSum;
          }
        }
      } else if (isMcpToolItem(g?.name, g?.source, g?.type)) {
        mcpToolsTokens += gTokens;
      } else {
        systemToolsTokens += gTokens;
      }
    } else if (
      gType === 'TOKEN_TYPE_CHAT_MESSAGES' ||
      gName === 'chat messages' ||
      gName === 'messages'
    ) {
      hasMessagesGroup = true;
      if (children.length > 0) {
        let childSum = 0;
        for (const c of children) {
          const tok = Math.max(0, Number(c?.numTokens || 0));
          childSum += tok;
          const msgBucket = classifyChatMessageChild(c);
          if (msgBucket === 'checkpoint') {
            checkpointTokens += tok;
          } else if (msgBucket === 'assistant') {
            assistantTokens += tok;
          } else if (msgBucket === 'subagent') {
            subagentTokens += tok;
          } else if (msgBucket === 'userInput') {
            userInputTokens += tok;
          } else {
            toolResultsTokens += tok;
          }
        }
        if (gTokens > childSum) {
          userInputTokens += gTokens - childSum;
        }
      } else if (messagePrompts.length > 0) {
        const mpBuckets = {
          userInput: 0,
          assistant: 0,
          toolResults: 0,
          subagent: 0,
          checkpoint: 0,
        };
        let mpSum = 0;
        for (const m of messagePrompts) {
          const text = String(m?.prompt ?? m?.content ?? '');
          const tok =
            Number.isFinite(Number(m?.numTokens)) && Number(m?.numTokens) >= 0
              ? Number(m.numTokens)
              : estimateUtf8Tokens(text);
          const bucketKey = classifyMessagePrompt(m);
          mpBuckets[bucketKey] += tok;
          mpSum += tok;
        }
        if (gTokens > 0 && mpSum > 0) {
          const keys = ['userInput', 'assistant', 'toolResults', 'subagent', 'checkpoint'];
          const scaled = {};
          let assigned = 0;
          let largestKey = 'userInput';
          for (const k of keys) {
            if (mpBuckets[k] > mpBuckets[largestKey]) largestKey = k;
            scaled[k] = mpBuckets[k] > 0 ? Math.floor((mpBuckets[k] * gTokens) / mpSum) : 0;
            assigned += scaled[k];
          }
          scaled[largestKey] += Math.max(0, gTokens - assigned);
          userInputTokens += scaled.userInput;
          assistantTokens += scaled.assistant;
          toolResultsTokens += scaled.toolResults;
          subagentTokens += scaled.subagent;
          checkpointTokens += scaled.checkpoint;
        } else if (mpSum > 0) {
          userInputTokens += mpBuckets.userInput;
          assistantTokens += mpBuckets.assistant;
          toolResultsTokens += mpBuckets.toolResults;
          subagentTokens += mpBuckets.subagent;
          checkpointTokens += mpBuckets.checkpoint;
        } else if (gTokens > 0) {
          userInputTokens += gTokens;
        }
      } else if (gTokens > 0) {
        userInputTokens += gTokens;
      }
    } else if (gTokens > 0) {
      // 兜底接收未来新增的顶层提示词分组，确保 tokenBreakdown.groups 不丢任何分组
      hasPromptGroup = true;
      const fallbackBucket = classifyPromptSection(g?.name, g?.type);
      if (fallbackBucket === 'skills') {
        skillsTokens += gTokens;
      } else if (fallbackBucket === 'userRules') {
        userRulesTokens += gTokens;
      } else if (fallbackBucket === 'mcpTools') {
        mcpToolsTokens += gTokens;
      } else {
        systemPromptTokens += gTokens;
      }
    }
  }

  // 第二阶段（A）：当 groups 缺失系统提示词分组时，回退到 promptSections 按显式 token 或 UTF-8 字节数（byteLength / 3）估算
  if (!hasPromptGroup && promptSections.length > 0) {
    for (const s of promptSections) {
      const tok =
        Number.isFinite(Number(s?.numTokens)) && Number(s?.numTokens) >= 0
          ? Number(s.numTokens)
          : estimateUtf8Tokens(s?.content ?? s?.text ?? '');
      const bucket = classifyPromptSection(s?.title ?? s?.name);
      if (bucket === 'skills') {
        skillsTokens += tok;
      } else if (bucket === 'userRules') {
        userRulesTokens += tok;
      } else if (bucket === 'mcpTools') {
        mcpToolsTokens += tok;
      } else {
        systemPromptTokens += tok;
      }
    }
  }

  // 第二阶段（B）：当 groups 缺失工具分组时，回退到 tools 列表拼接名称、描述与 JSON Schema 估算
  if (!hasToolsGroup && tools.length > 0) {
    for (const t of tools) {
      const rawText = `${t?.name || ''}${t?.description || ''}${t?.jsonSchemaString || ''}`;
      const tok =
        Number.isFinite(Number(t?.numTokens)) && Number(t?.numTokens) >= 0
          ? Number(t.numTokens)
          : estimateUtf8Tokens(rawText);
      if (isMcpToolItem(t?.name, t?.source, t?.type)) {
        mcpToolsTokens += tok;
      } else {
        systemToolsTokens += tok;
      }
    }
  }

  // 第二阶段（C）：当 groups 缺失对话消息分组时，回退到 messagePrompts 列表按来源与内容特征分类估算
  if (!hasMessagesGroup && messagePrompts.length > 0) {
    for (const m of messagePrompts) {
      const text = String(m?.prompt ?? m?.content ?? '');
      const tok =
        Number.isFinite(Number(m?.numTokens)) && Number(m?.numTokens) >= 0
          ? Number(m.numTokens)
          : estimateUtf8Tokens(text);
      const bucketKey = classifyMessagePrompt(m);
      if (bucketKey === 'toolResults') {
        toolResultsTokens += tok;
      } else if (bucketKey === 'checkpoint') {
        checkpointTokens += tok;
      } else if (bucketKey === 'subagent') {
        subagentTokens += tok;
      } else if (bucketKey === 'assistant') {
        assistantTokens += tok;
      } else {
        userInputTokens += tok;
      }
    }
  }

  const messagesTokens =
    userInputTokens +
    assistantTokens +
    toolResultsTokens +
    subagentTokens +
    checkpointTokens;

  const totalTokens =
    messagesTokens +
    systemToolsTokens +
    mcpToolsTokens +
    skillsTokens +
    systemPromptTokens +
    userRulesTokens;

  return {
    messagesTokens,
    userInputTokens,
    assistantTokens,
    toolResultsTokens,
    subagentTokens,
    checkpointTokens,
    systemToolsTokens,
    mcpToolsTokens,
    skillsTokens,
    systemPromptTokens,
    userRulesTokens,
    totalTokens,
  };
}

const ANOMALY_SEVERITY_PRIORITY = Object.freeze({
  rate_limit: 9,
  auth_or_model: 8,
  timeout: 7,
  capacity: 6,
  disconnect: 5,
  upstream: 4,
  model_output: 3,
  safety: 2,
  error: 1,
  canceled: 0,
});

/**
 * 将模型调用重试、超时或错误文本归类为标准化异常类型。
 *
 * @param {string} [rawError='']
 * @param {{ reasonCode?: number, errorCode?: number, isCanceled?: boolean }} [opts]
 * @returns {'timeout'|'rate_limit'|'capacity'|'disconnect'|'upstream'|'model_output'|'safety'|'auth_or_model'|'canceled'|'error'}
 */
export function classifyStepAnomalyError(
  rawError = '',
  { reasonCode = 0, errorCode = 0, isCanceled = false } = {}
) {
  const s = String(rawError || '').trim();
  if (isCanceled || /context canceled by user|stream reading error:\s*context canceled/i.test(s)) {
    return 'canceled';
  }
  if (reasonCode === 2 || /model output error|model produced invalid output|invalid tool call/i.test(s)) {
    return 'model_output';
  }
  if (
    errorCode === 429 ||
    /\b429\b|RESOURCE_EXHAUSTED|quota reached|rate.?limit/i.test(s)
  ) {
    return 'rate_limit';
  }
  if (
    /stream idle timeout|TLS handshake timeout|i\/o timeout|context deadline exceeded|\btimeout\b/i.test(
      s
    )
  ) {
    return 'timeout';
  }
  if (
    errorCode === 503 ||
    /\b503\b|UNAVAILABLE|No capacity available|overloaded|high demand/i.test(s)
  ) {
    return 'capacity';
  }
  if (
    /wsarecv|wsasend|forcibly closed|connection reset|broken pipe|ECONNRESET|unexpected EOF|:\s*EOF\b|The stream was interrupted|no such host|dial tcp|tls:|bad record MAC/i.test(
      s
    )
  ) {
    return 'disconnect';
  }
  if (/safety filter|content safety|sensitive words/i.test(s)) {
    return 'safety';
  }
  if (
    errorCode === 500 ||
    errorCode === 502 ||
    errorCode === 504 ||
    /\b(?:500|502|504)\b|\bINTERNAL\b|BAD_GATEWAY/i.test(s)
  ) {
    return 'upstream';
  }
  if (
    errorCode === 400 ||
    errorCode === 401 ||
    errorCode === 403 ||
    errorCode === 404 ||
    /\b(?:400|401|403|404)\b|PERMISSION_DENIED|UNAUTHENTICATED|FAILED_PRECONDITION|NOT_FOUND|unknown model|unsupported mime/i.test(
      s
    )
  ) {
    return 'auth_or_model';
  }
  return 'error';
}

function cleanAnomalyErrorExcerpt(rawText) {
  let s = String(rawText || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  s = s.replace(/^API error \(attempt \d+\):\s*/i, '');
  s = s.replace(/^agent executor error:\s*generating and executing:\s*/i, '');
  s = s.replace(/^request failed:\s*/i, '');
  return s.length > 180 ? `${s.slice(0, 179)}…` : s;
}

function extractErrorStepPayload(step) {
  if (!step || typeof step !== 'object') return null;
  const em = step.errorMessage;
  const errObj = em?.error && typeof em.error === 'object' ? em.error : em;
  const shortErr = String(
    errObj?.shortError ||
      errObj?.message ||
      step.error ||
      ''
  ).trim();
  const userMsg = String(errObj?.userErrorMessage || '').trim();
  const fallbackContent =
    !shortErr && !userMsg && typeof step.content === 'string'
      ? step.content.replace(/^Error:\s*/i, '').trim()
      : '';
  const message = shortErr || userMsg || fallbackContent;
  if (!message) return null;
  const errorCode = Number(errObj?.errorCode || 0) || 0;
  const terminal = Boolean(em?.shouldShowUser);
  return { message, userMsg, errorCode, terminal };
}

function buildStepAnomalyRecord(step, meta, chat, pendingErrorSteps = []) {
  const retryInfosRaw = [
    ...(Array.isArray(chat?.retryInfos) ? chat.retryInfos : []),
    ...(Array.isArray(meta?.retryInfos) ? meta.retryInfos : []),
  ];
  const retryErrorEntries = [];
  for (let i = 0; i < retryInfosRaw.length; i += 1) {
    const ri = retryInfosRaw[i];
    if (!ri || typeof ri !== 'object') continue;
    const errText = String(ri.error || ri.errorMessage || '').trim();
    const reasonCode = Number(ri.reasonCode || 0) || 0;
    const delaySec = duration(ri.retryDelay);
    if (!errText && !(reasonCode > 0 && reasonCode !== 3)) continue;
    const kind = classifyStepAnomalyError(errText, { reasonCode });
    // 纯用户取消且无其他重试时不重复打告警微标（速度列已有「已取消」）
    if (kind === 'canceled') continue;
    retryErrorEntries.push({
      attempt: retryErrorEntries.length + 1,
      kind,
      delaySec: delaySec != null && delaySec > 0 ? +delaySec.toFixed(1) : 0,
      message: cleanAnomalyErrorExcerpt(errText),
      terminal: reasonCode === 3,
      source: 'retry',
    });
  }

  const events = [...retryErrorEntries];
  const declaredRetryCount = Math.max(0, Math.floor(Number(chat?.retryCount || 0)));

  // 合并同一轮前置 ERROR_MESSAGE 步骤（对已被 retryInfos 记录的同源重试做去重，保留断流续跑/安全过滤/离线日志补充）
  const usedRetryKinds = new Map();
  for (const ev of retryErrorEntries) {
    usedRetryKinds.set(ev.kind, (usedRetryKinds.get(ev.kind) || 0) + 1);
  }
  const matchedKindBudget = new Map(usedRetryKinds);

  for (const errStep of pendingErrorSteps || []) {
    const info = extractErrorStepPayload(errStep);
    if (!info) continue;
    const kind = classifyStepAnomalyError(info.message, { errorCode: info.errorCode });
    if (kind === 'canceled') continue;
    const isInterruptOrSafety =
      kind === 'safety' ||
      /The stream was interrupted/i.test(info.message) ||
      info.terminal;
    if (!isInterruptOrSafety) {
      const rem = matchedKindBudget.get(kind) || 0;
      if (rem > 0) {
        matchedKindBudget.set(kind, rem - 1);
        continue;
      }
    }
    events.push({
      attempt: events.length + 1,
      kind,
      delaySec: 0,
      message: cleanAnomalyErrorExcerpt(info.message),
      terminal: Boolean(info.terminal),
      source: 'error_step',
    });
  }

  const isStatusError = step?.status === 'CORTEX_STEP_STATUS_ERROR';
  const isStatusInterrupted = step?.status === 'CORTEX_STEP_STATUS_INTERRUPTED';
  if (events.length === 0 && (isStatusError || isStatusInterrupted)) {
    events.push({
      attempt: 1,
      kind: isStatusInterrupted ? 'disconnect' : 'error',
      delaySec: 0,
      message: '',
      terminal: isStatusError,
      source: 'status',
    });
  }

  const count = Math.max(events.length, declaredRetryCount);
  if (count <= 0) return null;

  if (events.length === 0 && declaredRetryCount > 0) {
    events.push({
      attempt: 1,
      kind: 'error',
      delaySec: 0,
      message: '',
      terminal: false,
      source: 'retry_count',
    });
  }

  const kinds = {};
  let totalDelaySec = 0;
  let hasDanger = isStatusError;
  for (const ev of events) {
    kinds[ev.kind] = (kinds[ev.kind] || 0) + 1;
    if (ev.delaySec > 0) totalDelaySec += ev.delaySec;
    if (ev.terminal || ev.kind === 'rate_limit' || ev.kind === 'auth_or_model') {
      hasDanger = true;
    }
  }
  // 归并主分类：按出现次数降序，同次数按严重度优先级决胜
  let primaryKind = events[0].kind;
  let bestCount = -1;
  let bestPrio = -1;
  for (const [k, c] of Object.entries(kinds)) {
    const prio = ANOMALY_SEVERITY_PRIORITY[k] ?? 1;
    if (c > bestCount || (c === bestCount && prio > bestPrio)) {
      primaryKind = k;
      bestCount = c;
      bestPrio = prio;
    }
  }

  const roundedDelay = totalDelaySec > 0 ? +totalDelaySec.toFixed(1) : 0;
  const severity = hasDanger ? 'danger' : 'warn';
  const compactEvents = events.slice(0, 6).map((ev, idx) => ({
    attempt: idx + 1,
    kind: ev.kind,
    ...(ev.delaySec > 0 ? { delaySec: ev.delaySec } : {}),
    ...(ev.message ? { message: ev.message } : {}),
    ...(ev.terminal ? { terminal: true } : {}),
  }));
  const kindSig = Object.entries(kinds)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, v]) => `${k}=${v}`)
    .join(',');
  const sig = `${primaryKind}:${count}:${severity}:${roundedDelay}:${kindSig}`;
  return {
    anomaly: {
      count,
      primaryKind,
      severity,
      totalDelaySec: roundedDelay,
      kinds,
      events: compactEvents,
    },
    anomalySig: sig,
  };
}

/**
 * 从原始轨迹步骤数组与生成器元数据中提取标准化模型步骤指标。
 *
 * 核心处理流程说明：
 * 1. **模型身份 5 级证据链优先级（由高到低）**：
 *    依次检查本请求自身的 5 个字段来源，取首个非空且非占位符（排除 `0`、`unknown`、`MODEL_UNSPECIFIED`、`MODEL_UNKNOWN`）的值：
 *    - 优先级 1：`usage.model`（步骤内 `modelUsage` 或 `retryInfos[0].usage` 记录的模型标识）
 *    - 优先级 2：`chat.usage.model`（关联 `generatorMetadata.chatModel.usage` 记录的模型标识）
 *    - 优先级 3：`chat.model`（`chatModel` 请求级模型标识）
 *    - 优先级 4：`metadata.generatorModel`（步骤 `metadata` 顶层记录的生成模型）
 *    - 优先级 5：`chat.responseModel`（上游返回的具体响应模型名）
 * 2. **测速过滤与排除原因（`timingReason` / `speedReason`）**：
 *    - `'canceled'`：生成已取消，保留用量但不参与测速；
 *    - `'incomplete_or_invalid_timing'`：没有完成生成的证据，或总耗时 `totalDurationSec` 缺失/非正数；
 *    - `'invalid_output_tokens'`：`outputTokens` 不是合法的非负安全整数；
 *    - `'short_timing'`：请求总耗时低于 `MIN_SPEED_DURATION_SECONDS`（0.5s），易受计时器粒度噪声干扰；
 *    - `'inconsistent_timing'`：原生首字延迟 `nativeTtftSec` 大于请求总耗时 `totalDurationSec + 0.01s`（时钟或元数据自相矛盾）；
 *    - `'compaction'` / `'short_sample'`：单步吞吐率可计算，但属于上下文压缩检查点步骤（`CORTEX_STEP_TYPE_CHECKPOINT`）
 *      或输出不足 `MIN_MEAN_OUTPUT_TOKENS`（50 Tokens），因此从平均速度样本（`speedSampleEligible`）中剔除。
 * 3. **末尾步骤上下文回填逻辑**：
 *    若轨迹最后一个模型步骤本身未携带 `contextBreakdown`（例如末尾步骤为轻量更新或缺少内联 `chatModel`），
 *    但整条轨迹的 `generatorMetadata` 中存在最近的 `latestBreakdownChat`，则将该上下文构成与最大预算回填至末尾步骤，
 *    确保面板展示的当前会话上下文水位不丢失。
 *
 * @param {Array<object>} [rawSteps=[]] 原始 Cortex 步骤数组
 * @param {Array<object>} [generatorMetadata=[]] 轨迹级生成器元数据列表
 * @returns {Array<object>} 标准化并完成压缩步骤模型推断的步骤指标列表
 */
const IMAGE_REF_INPUT_TOKENS = 560;

function isGenerateImageStep(step) {
  if (!step || typeof step !== 'object') return false;
  if (step.generateImage && typeof step.generateImage === 'object') return true;
  const t = String(step.type || '').trim().toUpperCase();
  if (t === 'CORTEX_STEP_TYPE_GENERATE_IMAGE' || t === 'GENERATE_IMAGE') return true;
  const toolName = String(step?.metadata?.toolCall?.name || '')
    .trim()
    .replace(/^default_api:/i, '')
    .toLowerCase();
  return toolName === 'generate_image';
}

function estimatePromptTextTokens(text) {
  const s = String(text || '').trim();
  if (!s) return 0;
  let asciiChars = 0;
  let nonAsciiChars = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) <= 0x7f) asciiChars += 1;
    else nonAsciiChars += 1;
  }
  return Math.max(1, Math.round(asciiChars * 0.25 + nonAsciiChars * 0.6));
}

function resolveImageGenResolutionTier(gi = {}, args = {}) {
  const w = Number(gi?.width || gi?.imageDimensions?.width) || 0;
  const h = Number(gi?.height || gi?.imageDimensions?.height) || 0;
  const maxDim = Math.max(w, h);
  const pixels = w > 0 && h > 0 ? w * h : 0;
  if (maxDim > 0) {
    if (maxDim <= 640 && (pixels === 0 || pixels <= 360_000)) return '0.5K';
    if (maxDim <= 1536 && (pixels === 0 || pixels <= 1_650_000)) return '1K';
    if (maxDim <= 2816 && (pixels === 0 || pixels <= 6_000_000)) return '2K';
    return '4K';
  }
  const rawSize = String(gi?.imageSize || args?.ImageSize || args?.imageSize || '')
    .trim()
    .toUpperCase();
  if (rawSize === '0.5K' || rawSize === '512' || rawSize === '512PX') return '0.5K';
  if (rawSize === '2K' || rawSize === '2048' || rawSize === '2048PX') return '2K';
  if (rawSize === '4K' || rawSize === '4096' || rawSize === '4096PX') return '4K';
  return '1K';
}

function resolveImageGenOutputTokens(modelId, resTier) {
  const m = String(modelId || '').toLowerCase();
  if (/2[._-]5[-_]flash[-_]image/.test(m)) {
    return 1290;
  }
  if (/3(?:[._-]\d+)?[-_]pro[-_]image/.test(m)) {
    return resTier === '4K' ? 2000 : 1120;
  }
  if (resTier === '0.5K') return 747;
  if (resTier === '2K') return 1680;
  if (resTier === '4K') return 2520;
  return 1120;
}

/**
 * 按 Google AI Studio 官方图片生成计费口径估算 `generate_image` 步骤的输入及输出等价 Token。
 *
 * @param {object} step
 * @param {boolean} hasGeneratedResult
 * @returns {{ modelName: string, inputTokens: number, outputTokens: number, aspectRatio: string, resolutionTier: string, imageName: string }}
 */
export function estimateImageGenStepUsage(step, hasGeneratedResult = true) {
  const gi = step?.generateImage && typeof step.generateImage === 'object' ? step.generateImage : {};
  let args = {};
  const rawArgs = step?.metadata?.toolCall?.argumentsJson;
  if (typeof rawArgs === 'string' && rawArgs.trim()) {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object') args = parsed;
    } catch {
      // 忽略半流式未闭合参数 JSON
    }
  } else if (rawArgs && typeof rawArgs === 'object') {
    args = rawArgs;
  }
  const modelName =
    String(gi.modelName || gi.model || args?.Model || args?.model || '').trim() ||
    'gemini-3.1-flash-image';
  const prompt = String(gi.prompt || args?.Prompt || args?.prompt || '').trim();
  const refImages = Array.isArray(args?.ImagePaths)
    ? args.ImagePaths.length
    : Array.isArray(args?.imagePaths)
      ? args.imagePaths.length
      : 0;
  const inputTokens = estimatePromptTextTokens(prompt) + refImages * IMAGE_REF_INPUT_TOKENS;
  const resolutionTier = resolveImageGenResolutionTier(gi, args);
  const outputTokens = hasGeneratedResult
    ? resolveImageGenOutputTokens(modelName, resolutionTier)
    : 0;
  const aspectRatio = String(gi.aspectRatio || args?.AspectRatio || args?.aspectRatio || '').trim();
  const imageName = String(gi.imageName || args?.ImageName || args?.imageName || '').trim();
  return {
    modelName,
    inputTokens,
    outputTokens,
    aspectRatio,
    resolutionTier,
    imageName,
  };
}

export function extractModelSteps(rawSteps = [], generatorMetadata = [], initialState = null) {
  const genByStep = new Map();
  const orchestratorExecModels = new Set(
    Array.isArray(initialState?.orchestratorExecModels) ? initialState.orchestratorExecModels : []
  );
  const collectOrchestratorExecModel = (pc) => {
    const execModel = pc?.planExecuteConfig?.executionModel;
    if (typeof execModel !== 'string' || !execModel.trim()) {
      return;
    }
    const cleanExec = execModel.trim();
    const cleanPlan = String(pc?.planModel || '').trim();
    if (
      /orchestrator|MODEL_PLACEHOLDER_M(?:667|681|537)\b/i.test(
        `${pc?.modelName || ''} ${cleanPlan}`
      ) ||
      (cleanPlan && cleanExec !== cleanPlan)
    ) {
      orchestratorExecModels.add(cleanExec);
    }
  };
  let latestBreakdownChat = null;
  let latestBreakdownStepIdx = -1;
  let latestBreakdownUnindexed = false;
  let lastKnownGmStepIdx = Number.isFinite(Number(initialState?.lastKnownGmStepIdx))
    ? Number(initialState.lastKnownGmStepIdx)
    : -1;

  for (const gm of generatorMetadata || []) {
    collectOrchestratorExecModel(gm?.plannerConfig);
    if (!gm?.chatModel) {
      continue;
    }
    let gmMaxIdx = -1;
    for (const index of gm?.stepIndices || []) {
      const numIdx = Number(index);
      genByStep.set(numIdx, gm);
      if (Number.isFinite(numIdx) && numIdx > gmMaxIdx) {
        gmMaxIdx = numIdx;
      }
    }
    if (gmMaxIdx >= 0) {
      lastKnownGmStepIdx = Math.max(lastKnownGmStepIdx, gmMaxIdx);
    }
    if (extractContextBreakdown(gm.chatModel)) {
      latestBreakdownChat = gm.chatModel;
      latestBreakdownStepIdx = gmMaxIdx >= 0 ? gmMaxIdx : lastKnownGmStepIdx;
      latestBreakdownUnindexed = gmMaxIdx < 0;
    }
  }

  const result = [];
  let lastCompactionStepIdx = Number.isFinite(Number(initialState?.lastCompactionStepIdx))
    ? Number(initialState.lastCompactionStepIdx)
    : -1;
  let turnCounter = Number.isFinite(Number(initialState?.turnCounter))
    ? Number(initialState.turnCounter)
    : 0;
  let activeTurnIndex =
    initialState && initialState.activeTurnIndex !== undefined
      ? initialState.activeTurnIndex
      : null;
  let pendingTurnPrompts = [];
  let pendingTurnHasMedia = false;
  let hasUnconsumedTurn = false;

  const isUserTurnBoundary = (step) => {
    if (!step || typeof step !== 'object') return false;
    const t = String(step.type || '').trim().toUpperCase();
    if (t === 'CORTEX_STEP_TYPE_USER_INPUT' || t === 'USER_INPUT') {
      return true;
    }
    return Boolean(step.userInput && typeof step.userInput === 'object');
  };

  const hasHumanUserTurn =
    Boolean(initialState?.hasHumanUserTurn) || rawSteps.some(isUserTurnBoundary);

  const isSystemWakeupBoundary = (step) => {
    if (hasHumanUserTurn || !step || typeof step !== 'object') return false;
    if (isCheckpointStep(step)) return false;
    const t = String(step.type || '').trim().toUpperCase();
    if (t !== 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE' && t !== 'SYSTEM_MESSAGE') {
      return false;
    }
    const rawMsg = String(step?.systemMessage?.message || step?.content || '').trim();
    const withoutSummary = rawMsg
      .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '')
      .trim();
    if (!withoutSummary || /BROWSER_HOST_FACTS/i.test(withoutSummary)) return false;
    return true;
  };

  const extractSystemWakeupInfo = (step) => {
    let raw = String(step?.systemMessage?.message || step?.content || '').trim();
    const sysMatches = [...raw.matchAll(/<SYSTEM_MESSAGE>([\s\S]*?)<\/SYSTEM_MESSAGE>/gi)];
    if (sysMatches.length > 0) {
      raw = sysMatches[sysMatches.length - 1][1].trim();
    } else {
      raw = raw.replace(/^The following is a <SYSTEM_MESSAGE>[\s\S]*?<SYSTEM_MESSAGE>/i, '').replace(/<\/SYSTEM_MESSAGE>\s*$/i, '').trim();
    }
    raw = raw.replace(/^\[Message\]\s+timestamp=\S+\s+sender=\S+\s+priority=\S+\s+content=/i, '').trim();

    const doorbellMatch = raw.match(/^\[swarm\]\s+new board message\s+#(\d+)\s*$/i);
    if (doorbellMatch) {
      const tag = `[swarm] #${doorbellMatch[1]}`;
      return { cleanText: tag, legacyPrompt: tag, hasMedia: false, isDoorbellOnly: true };
    }

    const assignMatch = raw.match(
      /^You have just started\.\s*Your assignment\s*\(recorded on the board as #(\d+)\s+for\s+@?([^\s):]+)\)\s*:\s*([\s\S]*)$/i
    );
    if (assignMatch) {
      const seq = assignMatch[1];
      const member = assignMatch[2];
      const bodyLines = String(assignMatch[3] || '')
        .split(/\r?\n/)
        .map((l) => l.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
      const bodyPreview = bodyLines.join(' ');
      const full = bodyPreview ? `#${seq} @${member} · ${bodyPreview}` : `#${seq} @${member}`;
      const cleanText = full.length > 180 ? `${full.slice(0, 179)}…` : full;
      return { cleanText, legacyPrompt: cleanText, hasMedia: false, isDoorbellOnly: false };
    }

    const boardDeltaMatch = raw.match(
      /^\[board\]\s+the latest message is #(\d+)\s*\(you have read up to #(\d+)\)/i
    );
    if (boardDeltaMatch) {
      const tag = `[board] #${boardDeltaMatch[2]} -> #${boardDeltaMatch[1]}`;
      return { cleanText: tag, legacyPrompt: tag, hasMedia: false, isDoorbellOnly: true };
    }

    const monitorTickMatch = raw.match(/^\[monitor\]\s+tick:[^(]*\(iteration\s+(\d+)\)\s*$/i);
    if (monitorTickMatch) {
      const tag = `[monitor] tick #${monitorTickMatch[1]}`;
      return { cleanText: tag, legacyPrompt: tag, hasMedia: false, isDoorbellOnly: false };
    }

    const cleaned = raw
      .split(/\r?\n/)
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join('\n');
    const cleanText = cleaned.length > 180 ? `${cleaned.slice(0, 179)}…` : cleaned;
    return { cleanText, legacyPrompt: cleanText, hasMedia: false, isDoorbellOnly: false };
  };

  const extractUserTurnInfo = (step) => {
    const ui = step?.userInput;
    let raw = '';
    if (typeof ui?.userResponse === 'string' && ui.userResponse.trim()) {
      raw = ui.userResponse;
    } else if (Array.isArray(ui?.items)) {
      raw = ui.items
        .map((it) => (typeof it?.text === 'string' ? it.text : ''))
        .filter(Boolean)
        .join('\n');
    } else if (typeof step?.content === 'string' && step.content.trim()) {
      raw = extractCleanUserRequestBody(step.content);
    }
    const cleaned = String(raw || '')
      .split(/\r?\n/)
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join('\n');
    const mediaArr = Array.isArray(ui?.media)
      ? ui.media
      : Array.isArray(step?.media)
        ? step.media
        : [];
    const hasMedia = mediaArr.length > 0;
    const cleanText = cleaned.length > 180 ? `${cleaned.slice(0, 179)}…` : cleaned;
    const legacyRaw = !cleaned ? (hasMedia ? '[图片/附件提问]' : '') : hasMedia ? `${cleaned} [附图]` : cleaned;
    const legacyPrompt = legacyRaw.length > 180 ? `${legacyRaw.slice(0, 179)}…` : legacyRaw;
    return { cleanText, legacyPrompt, hasMedia };
  };

  let pendingTurnCleanPrompts = [];
  let pendingTurnDoorbellOnly = false;
  let pendingErrorSteps = [];

  const isErrorMessageStep = (step) => {
    if (!step || typeof step !== 'object') return false;
    const t = String(step.type || '').trim().toUpperCase();
    return (
      t === 'CORTEX_STEP_TYPE_ERROR_MESSAGE' ||
      t === 'ERROR_MESSAGE' ||
      Boolean(step.errorMessage && typeof step.errorMessage === 'object')
    );
  };

  const mergeTrailingErrorsIntoStep = (targetStep, errSteps) => {
    if (!targetStep || !Array.isArray(errSteps) || errSteps.length === 0) return;
    const prevEvents = Array.isArray(targetStep.anomaly?.events) ? targetStep.anomaly.events : [];
    const trailingRec = buildStepAnomalyRecord(null, null, null, errSteps);
    if (!trailingRec) return;
    const isStatusOnlyPlaceholder =
      prevEvents.length === 1 &&
      Number(targetStep.anomaly?.count || 0) === 1 &&
      !prevEvents[0].message &&
      !(Number(prevEvents[0].delaySec) > 0) &&
      (prevEvents[0].kind === 'error' || prevEvents[0].kind === 'disconnect');
    if (prevEvents.length === 0 || isStatusOnlyPlaceholder) {
      const nextAnomaly =
        isStatusOnlyPlaceholder &&
        targetStep.anomaly?.severity === 'danger' &&
        trailingRec.anomaly.severity !== 'danger'
          ? { ...trailingRec.anomaly, severity: 'danger' }
          : trailingRec.anomaly;
      targetStep.anomaly = nextAnomaly;
      targetStep.anomalySig =
        nextAnomaly === trailingRec.anomaly
          ? trailingRec.anomalySig
          : trailingRec.anomalySig.replace(':warn:', ':danger:');
      return;
    }
    const mergedKinds = { ...(targetStep.anomaly.kinds || {}) };
    for (const [k, c] of Object.entries(trailingRec.anomaly.kinds || {})) {
      mergedKinds[k] = (mergedKinds[k] || 0) + c;
    }
    const mergedCount = Number(targetStep.anomaly.count || 0) + Number(trailingRec.anomaly.count || 0);
    const mergedDelay = +(
      Number(targetStep.anomaly.totalDelaySec || 0) + Number(trailingRec.anomaly.totalDelaySec || 0)
    ).toFixed(1);
    const mergedSeverity =
      targetStep.anomaly.severity === 'danger' || trailingRec.anomaly.severity === 'danger'
        ? 'danger'
        : 'warn';
    let primaryKind = targetStep.anomaly.primaryKind || trailingRec.anomaly.primaryKind;
    let bestCount = -1;
    let bestPrio = -1;
    for (const [k, c] of Object.entries(mergedKinds)) {
      const prio = ANOMALY_SEVERITY_PRIORITY[k] ?? 1;
      if (c > bestCount || (c === bestCount && prio > bestPrio)) {
        primaryKind = k;
        bestCount = c;
        bestPrio = prio;
      }
    }
    const combinedEvents = [...prevEvents, ...(trailingRec.anomaly.events || [])]
      .slice(0, 6)
      .map((ev, i) => ({ ...ev, attempt: i + 1 }));
    const kindSig = Object.entries(mergedKinds)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([k, v]) => `${k}=${v}`)
      .join(',');
    targetStep.anomaly = {
      count: mergedCount,
      primaryKind,
      severity: mergedSeverity,
      totalDelaySec: mergedDelay,
      kinds: mergedKinds,
      events: combinedEvents,
    };
    targetStep.anomalySig = `${primaryKind}:${mergedCount}:${mergedSeverity}:${mergedDelay}:${kindSig}`;
  };

  rawSteps.forEach((s, index) => {
    const isHumanBoundary = isUserTurnBoundary(s);
    const isWakeupBoundary = !isHumanBoundary && isSystemWakeupBoundary(s);
    if (isHumanBoundary || isWakeupBoundary) {
      if (pendingErrorSteps.length > 0 && result.length > 0) {
        const lastPrev = result[result.length - 1];
        if (lastPrev.turnIndex === activeTurnIndex) {
          mergeTrailingErrorsIntoStep(lastPrev, pendingErrorSteps);
        }
      }
      pendingErrorSteps = [];
      const { cleanText, legacyPrompt, hasMedia, isDoorbellOnly = false } = isHumanBoundary
        ? extractUserTurnInfo(s)
        : extractSystemWakeupInfo(s);
      if (!hasUnconsumedTurn) {
        hasUnconsumedTurn = true;
        pendingTurnPrompts = legacyPrompt ? [legacyPrompt] : [];
        pendingTurnCleanPrompts = cleanText ? [cleanText] : [];
        pendingTurnHasMedia = hasMedia;
        pendingTurnDoorbellOnly = Boolean(isWakeupBoundary && isDoorbellOnly);
      } else if (isWakeupBoundary && pendingTurnDoorbellOnly && !isDoorbellOnly && cleanText) {
        // 合并连续唤醒步时，用紧随其后的真实简报/任务正文覆盖前置的纯 #seq 门铃提示
        pendingTurnPrompts = legacyPrompt ? [legacyPrompt] : [];
        pendingTurnCleanPrompts = [cleanText];
        pendingTurnDoorbellOnly = false;
      } else if (!(isWakeupBoundary && isDoorbellOnly && !pendingTurnDoorbellOnly)) {
        if (
          legacyPrompt &&
          pendingTurnPrompts[pendingTurnPrompts.length - 1] !== legacyPrompt
        ) {
          pendingTurnPrompts.push(legacyPrompt);
        }
        if (
          cleanText &&
          pendingTurnCleanPrompts[pendingTurnCleanPrompts.length - 1] !== cleanText
        ) {
          pendingTurnCleanPrompts.push(cleanText);
        }
        if (hasMedia) pendingTurnHasMedia = true;
      }
    }

    if (isErrorMessageStep(s)) {
      pendingErrorSteps.push(s);
      return;
    }

    const m = s?.metadata || {};
    let u = m?.modelUsage || m?.retryInfos?.[0]?.usage;
    const isImageGen = !u && isGenerateImageStep(s);
    // 实时生成中的步骤尚未上报 `usage` 块（该块在生成结束后才写入）。
    // 若直接丢弃，面板只能看到「已完成」的步骤，输出速度永远滞后一个步骤。
    // 因此对「正在生成、且载荷中已有可度量输出字节」的规划步骤补一个空 usage 对象，
    // 使其走既有的「usage 整块为零 → 按字节估算输出量」路径，从而能算出实时吞吐；
    // 该步骤 isComplete 恒为 false，实时速率 eligible 恒为 false，绝不污染平均值。
    const isInFlightPlanner =
      !u &&
      !isImageGen &&
      isPlannerStep(s) &&
      !isRawStepComplete(s) &&
      measureStepOutputBytes(s) > 0;
    if (isInFlightPlanner) {
      u = {};
    }
    if (!u && !isImageGen) {
      return;
    }
    const stepPendingErrors = pendingErrorSteps;
    pendingErrorSteps = [];

    let stepIsTurnStart = false;
    let stepTurnPrompt = '';
    let stepTurnPromptClean = '';
    let stepTurnHasMedia = false;
    let stepTurnMediaOnly = false;
    if (hasUnconsumedTurn) {
      turnCounter += 1;
      activeTurnIndex = turnCounter;
      stepIsTurnStart = true;
      const joinedPrompt = pendingTurnPrompts.join('\n').trim();
      const joinedClean = pendingTurnCleanPrompts.join('\n').trim();
      stepTurnPrompt =
        joinedPrompt.length > 180 ? `${joinedPrompt.slice(0, 179)}…` : joinedPrompt;
      stepTurnPromptClean =
        joinedClean.length > 180 ? `${joinedClean.slice(0, 179)}…` : joinedClean;
      stepTurnHasMedia = pendingTurnHasMedia;
      stepTurnMediaOnly = Boolean(pendingTurnHasMedia && !stepTurnPromptClean);
      hasUnconsumedTurn = false;
      pendingTurnPrompts = [];
      pendingTurnCleanPrompts = [];
      pendingTurnHasMedia = false;
      pendingTurnDoorbellOnly = false;
    }

    const stepIndex = m.sourceTrajectoryStepInfo?.stepIndex ?? index;
    if (isImageGen) {
      const isClearedImg = s.status === 'CORTEX_STEP_STATUS_CLEARED';
      const explicitlyIncompleteImg = Boolean(
        s.status && s.status !== 'CORTEX_STEP_STATUS_DONE' && !isClearedImg
      );
      const startIsoImg = m.startedAt || m.createdAt || null;
      const startMsImg = parseIsoMs(m.createdAt || m.startedAt);
      const measuredImgDuration = requestDuration(
        startIsoImg,
        isClearedImg ? null : m.completedAt
      );
      const completeImg = !explicitlyIncompleteImg && measuredImgDuration !== null;
      const hasGeneratedMedia = Boolean(
        s?.generateImage?.generatedMedia?.uri ||
          (completeImg &&
            s.status !== 'CORTEX_STEP_STATUS_ERROR' &&
            s.status !== 'CORTEX_STEP_STATUS_CANCELED')
      );
      const imgUsage = estimateImageGenStepUsage(s, hasGeneratedMedia);
      const totalDurationSecImg = completeImg ? measuredImgDuration : null;

      let imgTimingReason = null;
      if (s.status === 'CORTEX_STEP_STATUS_CANCELED') {
        imgTimingReason = 'canceled';
      } else if (s.status === 'CORTEX_STEP_STATUS_ERROR') {
        imgTimingReason = 'error';
      } else if (s.status === 'CORTEX_STEP_STATUS_INTERRUPTED') {
        imgTimingReason = 'interrupted';
      } else if (!completeImg || !(totalDurationSecImg > 0)) {
        imgTimingReason = 'incomplete_or_invalid_timing';
      } else if (!(imgUsage.outputTokens > 0)) {
        imgTimingReason = 'invalid_output_tokens';
      } else if (totalDurationSecImg < MIN_SPEED_DURATION_SECONDS) {
        imgTimingReason = 'short_timing';
      }

      const imgTokPerSec =
        imgTimingReason === null ? imgUsage.outputTokens / totalDurationSecImg : null;
      const anomalyRecImg = buildStepAnomalyRecord(s, m, null, stepPendingErrors);

      result.push({
        stepIndex,
        isCompactionStep: false,
        isImageGenStep: true,
        modelKey: imgUsage.modelName,
        modelSource: 'generateImage.modelName',
        responseModel: imgUsage.modelName,
        modelIdentityVersion: MODEL_IDENTITY_VERSION,
        modelDisplayName: '',
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        createdAt: m.createdAt || m.startedAt || null,
        createdAtMs: Math.floor(startMsImg),
        hasVisibleText: false,
        hasToolCalls: false,
        inputTokens: imgUsage.inputTokens,
        cacheReadTokens: 0,
        outputTokens: imgUsage.outputTokens,
        thinkingTokens: 0,
        responseTokens: imgUsage.outputTokens,
        estimatedContextTokens: 0,
        maxContextBudgetTokens: 0,
        contextBreakdown: null,
        measurementVersion: MEASUREMENT_VERSION,
        isComplete: completeImg,
        nativeTtftSec: null,
        nativeStreamSec: null,
        viewableDelaySec: elapsed(startMsImg, parseIsoMs(m.viewableAt)),
        ttftSec: null,
        ttftSource: 'unavailable',
        thinkingDurationSec: null,
        totalDurationSec: totalDurationSecImg,
        totalTokPerSec: imgTokPerSec,
        speedBasis: imgTokPerSec === null ? 'unavailable' : 'request_total',
        speedSampleEligible: false,
        speedReason: imgTimingReason || 'image_gen',
        ...(anomalyRecImg
          ? { anomaly: anomalyRecImg.anomaly, anomalySig: anomalyRecImg.anomalySig }
          : {}),
        turnIndex: activeTurnIndex,
        isTurnStart: stepIsTurnStart,
        ...(stepIsTurnStart && stepTurnPrompt ? { turnPrompt: stepTurnPrompt } : {}),
        ...(stepIsTurnStart && stepTurnPromptClean ? { turnPromptClean: stepTurnPromptClean } : {}),
        ...(stepIsTurnStart ? { turnHasMedia: stepTurnHasMedia, turnMediaOnly: stepTurnMediaOnly } : {}),
      });
      return;
    }
    if (Array.isArray(m.generatorMetadata)) {
      for (const g of m.generatorMetadata) {
        collectOrchestratorExecModel(g?.plannerConfig);
      }
    }
    const inlineChat = Array.isArray(m.generatorMetadata)
      ? m.generatorMetadata.find((g) => g?.chatModel)
      : null;
    const gm = inlineChat || genByStep.get(Number(stepIndex));
    const chat = gm?.chatModel;
    const p = s.plannerResponse || {};
    const isCompactionStep = isCheckpointStep(s);
    if (isCompactionStep && Number.isFinite(Number(stepIndex))) {
      lastCompactionStepIdx = Math.max(lastCompactionStepIdx, Number(stepIndex));
    }

    const inputTokens = safeTokenCount(u.inputTokens);
    const cacheReadTokens = safeTokenCount(u.cacheReadTokens);
    const outputTokens = safeTokenCount(u.outputTokens);
    const rawThinkingTok = safeTokenCount(
      p.thinkingTokens ??
        u.thinkingOutputTokens ??
        chat?.usage?.thinkingOutputTokens ??
        0
    );
    const rawResponseTok =
      p.responseTokens ??
      u.responseOutputTokens ??
      chat?.usage?.responseOutputTokens;
    const thinkingTokens =
      rawResponseTok !== undefined && rawResponseTok !== null
        ? rawThinkingTok
        : Math.min(outputTokens, rawThinkingTok);
    const responseTokens =
      rawResponseTok !== undefined && rawResponseTok !== null
        ? safeTokenCount(rawResponseTok)
        : Math.max(0, outputTokens - thinkingTokens);

    const start = parseIsoMs(m.createdAt);
    // 轨迹清理可把已生成的步骤改为 CLEARED；仍需原始生成结束时间，避免将清理时间计入测速。
    const isCleared = s.status === 'CORTEX_STEP_STATUS_CLEARED';
    const measuredDuration = requestDuration(
      m.createdAt,
      m.finishedGeneratingAt || (isCleared ? null : m.completedAt)
    );
    const explicitlyIncomplete = Boolean(
      s.status && s.status !== 'CORTEX_STEP_STATUS_DONE' && !isCleared
    );
    const complete = !explicitlyIncomplete && measuredDuration !== null;
    const totalDurationSec = complete ? measuredDuration : null;
    const nativeTtftSec = duration(chat?.timeToFirstToken);

    // 阶段计时器（streamingDuration / thinkingDuration）仅作诊断展示：
    // 缓冲式工具调用会导致 streamingDuration 极小，因此绝不能将其作为速度分母或从总耗时中扣除
    const nativeStreamSec = duration(chat?.streamingDuration);
    const thinkingDurationSec = duration(p.thinkingDuration);

    // 先校验状态、耗时与 Token 合法性，再判定压缩步与短样本。
    // 自定义模型（经本地代理/第三方通道转发）在 protobuf `usage` 中**整块缺失**：
    // 实测本机 987 个自定义步骤的 inputTokens / cacheReadTokens / outputTokens 全为 0，
    // 而 729 个官方步骤无一例全零。因此以「usage 整块为零」作为唯一估算触发条件，
    // 既能为自定义模型补出测速分子，又不会篡改官方模型「输出为 0 就是 0」的语义。
    // 估算值只用于测速，计费口径的 outputTokens 始终保持原生值。
    const usageTokensAbsent = inputTokens === 0 && cacheReadTokens === 0 && outputTokens === 0;
    const estimatedOutputTokens = usageTokensAbsent ? estimateStepOutputTokens(s) : 0;
    const speedOutputTokens = outputTokens > 0 ? outputTokens : estimatedOutputTokens;
    const outputTokensSource =
      outputTokens > 0 ? 'native' : estimatedOutputTokens > 0 ? 'estimated' : 'none';
    let timingReason = null;
    if (s.status === 'CORTEX_STEP_STATUS_CANCELED') {
      timingReason = 'canceled';
    } else if (s.status === 'CORTEX_STEP_STATUS_ERROR') {
      timingReason = 'error';
    } else if (s.status === 'CORTEX_STEP_STATUS_INTERRUPTED') {
      timingReason = 'interrupted';
    } else if (!complete || !(totalDurationSec > 0)) {
      timingReason = 'incomplete_or_invalid_timing';
    } else if (!validCount(u.outputTokens)) {
      timingReason = 'invalid_output_tokens';
    } else if (usageTokensAbsent && !(speedOutputTokens > 0)) {
      // 仅当 usage 整块缺失（自定义模型）且载荷中也没有任何可估算字节时才判为「未上报」；
      // 官方模型原生上报的 0 输出仍视为真实的 0 tok/s，不被改写为不可用。
      timingReason = 'tokens_unavailable';
    } else if (totalDurationSec < MIN_SPEED_DURATION_SECONDS) {
      timingReason = 'short_timing';
    } else if (
      nativeTtftSec !== null &&
      nativeTtftSec > totalDurationSec + 0.01
    ) {
      timingReason = 'inconsistent_timing';
    }

    const totalTokPerSec =
      timingReason === null ? speedOutputTokens / totalDurationSec : null;
    const shortOutputSample =
      totalTokPerSec !== null && speedOutputTokens < MIN_MEAN_OUTPUT_TOKENS;
    const speedReason =
      timingReason ||
      (isCompactionStep
        ? 'compaction'
        : shortOutputSample
          ? 'short_sample'
          : null);

    const context = chat?.chatStartMetadata?.contextWindowMetadata;
    const contextBreakdown = extractContextBreakdown(chat);

    // 模型身份 5 级证据链优先级：仅采信当前请求自身的显式字段；
    // 若 Checkpoint 压缩步骤缺失模型字段，稍后由 inferCompactionStepModels 从同轨迹邻居步骤回退推断
    const isValidModelValue = (value) =>
      typeof value === 'string' &&
      value.trim() &&
      !/^(?:0|unknown|MODEL_(?:UNSPECIFIED|UNKNOWN))$/i.test(value.trim());

    const modelCandidates = [
      ['usage.model', u.model],
      ['chat.usage.model', chat?.usage?.model],
      ['chat.model', chat?.model],
      ['metadata.generatorModel', m.generatorModel],
      ['chat.responseModel', chat?.responseModel],
    ];
    const identity = modelCandidates.find(([, value]) =>
      isValidModelValue(value)
    );
    const rawResponseModel = [
      chat?.responseModel,
      u?.responseModel,
      m?.responseModel,
    ].find(isValidModelValue);

    const resolvedModelKey = identity ? identity[1].trim() : 'unknown';
    const rawDisplayName = String(chat?.modelDisplayName || '').trim();
    const isExplicitNamedWorker = /\bOrchestrator\s+Worker\s*\([^)]+\)/i.test(rawDisplayName);
    const isLeakedPlannerOrchDisplay =
      Boolean(rawDisplayName) &&
      /\borchestrator\b/i.test(rawDisplayName) &&
      !isExplicitNamedWorker;
    const isGenericWorkerDisplay =
      !rawDisplayName ||
      isLeakedPlannerOrchDisplay ||
      /^gemini\s+(?:flash|pro)(?:\s+worker)?$/i.test(rawDisplayName);
    const isHydrogenWorkerStep =
      resolvedModelKey === 'MODEL_PLACEHOLDER_M669' ||
      /^gemini-flash-worker-agy$/i.test(rawResponseModel || '');
    const isNeonWorkerStep = /^gemini-(?:4-)?neon-worker-agy$/i.test(rawResponseModel || '');
    const isExecWorkerStep = orchestratorExecModels.has(resolvedModelKey);

    let resolvedDisplayName = rawDisplayName;
    if (isHydrogenWorkerStep && isGenericWorkerDisplay) {
      resolvedDisplayName = 'Orchestrator Worker (Hydrogen)';
    } else if (isNeonWorkerStep && isGenericWorkerDisplay) {
      resolvedDisplayName = 'Orchestrator Worker (Neon)';
    } else if (isExecWorkerStep && isLeakedPlannerOrchDisplay) {
      // 非 Hydrogen 执行模型（如 Neon / Claude Worker）若继承了主编排器展示名，清空以交由自身模型身份解析
      resolvedDisplayName = '';
    }

    const anomalyRec = buildStepAnomalyRecord(s, m, chat, stepPendingErrors);

    result.push({
      stepIndex,
      isCompactionStep,
      modelKey: resolvedModelKey,
      modelSource: identity?.[0] || 'unavailable',
      responseModel: rawResponseModel ? rawResponseModel.trim() : '',
      modelIdentityVersion: MODEL_IDENTITY_VERSION,
      modelDisplayName: resolvedDisplayName,
      apiProvider: u.apiProvider || chat?.usage?.apiProvider || '',
      createdAt: m.createdAt || null,
      createdAtMs: Math.floor(start),
      hasVisibleText:
        String(p.modifiedResponse || p.response || '').trim().length > 0,
      hasToolCalls: Array.isArray(p.toolCalls) && p.toolCalls.length > 0,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      ...(usageTokensAbsent ? { estimatedOutputTokens, outputTokensSource } : {}),
      thinkingTokens,
      responseTokens,
      estimatedContextTokens: Number(
        context?.estimatedTokensUsed || contextBreakdown?.totalTokens || 0
      ),
      maxContextBudgetTokens: Number(context?.maxContextTokens || 256000),
      ...(context?.maxContextTokens > 0 ? { reportedContextLimitTokens: Number(context.maxContextTokens) } : {}),
      contextBreakdown,
      measurementVersion: MEASUREMENT_VERSION,
      isComplete: complete,
      nativeTtftSec,
      nativeStreamSec,
      viewableDelaySec: elapsed(start, parseIsoMs(m.viewableAt)),
      ttftSec: nativeTtftSec,
      ttftSource: nativeTtftSec === null ? 'unavailable' : 'native',
      thinkingDurationSec,
      totalDurationSec,
      totalTokPerSec,
      speedBasis:
        totalTokPerSec === null
          ? 'unavailable'
          : outputTokensSource === 'estimated'
            ? 'estimated_output'
            : 'request_total',
      speedSampleEligible:
        totalTokPerSec !== null && !shortOutputSample && !isCompactionStep,
      speedReason,
      ...(anomalyRec ? { anomaly: anomalyRec.anomaly, anomalySig: anomalyRec.anomalySig } : {}),
      turnIndex: activeTurnIndex,
      isTurnStart: stepIsTurnStart,
      ...(stepIsTurnStart && stepTurnPrompt ? { turnPrompt: stepTurnPrompt } : {}),
      ...(stepIsTurnStart && stepTurnPromptClean ? { turnPromptClean: stepTurnPromptClean } : {}),
      ...(stepIsTurnStart ? { turnHasMedia: stepTurnHasMedia, turnMediaOnly: stepTurnMediaOnly } : {}),
    });
  });

  if (pendingErrorSteps.length > 0 && result.length > 0) {
    const lastStep = result[result.length - 1];
    if (lastStep.turnIndex === activeTurnIndex) {
      mergeTrailingErrorsIntoStep(lastStep, pendingErrorSteps);
    }
  }

  // 末尾步骤上下文回填：
  // 1. 末尾为普通步骤且缺少 contextBreakdown 时，只要最近有效 generatorMetadata 未跨过压缩边界即可补齐
  //    （含回退/中断后末尾 `stepIndices: []` 沿前序位置继承的拆解；若未索引拆解规模显著高于当前步则跳过，避免放大已回退水位）；
  // 2. 末尾为压缩步骤且其前序压缩前锚点步骤缺少 contextBreakdown（常见于末尾 `stepIndices: []`）时，回填到该压缩前步骤，
  //    确保压缩后仍可继承 5 个静态上下文通道（绝不直接写到压缩步自身）。
  if (result.length > 0 && latestBreakdownChat) {
    const applyFallbackBreakdown = (targetStep) => {
      const fallbackBreakdown = extractContextBreakdown(latestBreakdownChat);
      if (!fallbackBreakdown) return;
      const targetPrompt =
        Number(targetStep?.inputTokens || 0) + Number(targetStep?.cacheReadTokens || 0);
      const bdTotal = Number(fallbackBreakdown.totalTokens || 0);
      if (
        latestBreakdownUnindexed &&
        targetPrompt > 0 &&
        bdTotal > 0 &&
        targetPrompt < bdTotal * 0.5
      ) {
        return;
      }
      const fallbackCtx =
        latestBreakdownChat?.chatStartMetadata?.contextWindowMetadata;
      targetStep.contextBreakdown = fallbackBreakdown;
      if (!targetStep.estimatedContextTokens) {
        targetStep.estimatedContextTokens = Number(
          fallbackCtx?.estimatedTokensUsed || fallbackBreakdown?.totalTokens || 0
        );
      }
      if (fallbackCtx?.maxContextTokens) {
        targetStep.maxContextBudgetTokens = Number(fallbackCtx.maxContextTokens);
        if (!targetStep.reportedContextLimitTokens) {
          targetStep.reportedContextLimitTokens = Number(fallbackCtx.maxContextTokens);
        }
      }
    };

    const lastStep = result[result.length - 1];
    if (
      !lastStep.isCompactionStep &&
      !lastStep.contextBreakdown &&
      (lastCompactionStepIdx < 0 || latestBreakdownStepIdx > lastCompactionStepIdx)
    ) {
      applyFallbackBreakdown(lastStep);
    } else if (
      lastStep.isCompactionStep &&
      (latestBreakdownStepIdx < 0 || latestBreakdownStepIdx <= lastCompactionStepIdx)
    ) {
      for (let i = result.length - 2; i >= 0; i -= 1) {
        const preStep = result[i];
        if (!preStep || preStep.isCompactionStep) break;
        if (!preStep.contextBreakdown) {
          applyFallbackBreakdown(preStep);
        }
        break;
      }
    }
  }

  if (initialState?.lastExplicitDonorStep && result.length > 0) {
    return inferCompactionStepModels([initialState.lastExplicitDonorStep, ...result]).slice(1);
  }
  return inferCompactionStepModels(result);
}

/**
 * 为缺失显式模型标识的上下文压缩步骤（`isCompactionStep`）推断归属模型。
 *
 * 4 轮前后向邻居回退推断规则（仅选取拥有真实显式模型身份 `isExplicitDonor` 的步骤作为捐赠者）：
 * - **第 1 轮（前向同 Provider 优先）**：从当前位置向前（`idx - 1 -> 0`）查找首个 `apiProvider` 兼容的显式模型步骤；
 * - **第 2 轮（后向同 Provider 次之）**：若前向未找到，从当前位置向后（`idx + 1 -> steps.length - 1`）查找首个 `apiProvider` 兼容的显式模型步骤；
 * - **第 3 轮（前向任意显式模型回退）**：若仍未找到，忽略 Provider 限制，向前查找最近的任意显式模型步骤；
 * - **第 4 轮（后向任意显式模型兜底）**：最后向后查找最近的任意显式模型步骤。
 *
 * 命中后将 `modelKey` 补齐并将 `modelSource` 标记为 `'inferred_compaction'`，同时补齐同模型的 `responseModel` 与 `modelDisplayName`。
 *
 * @param {Array<object>} steps 已提取的步骤列表
 * @returns {Array<object>} 补齐压缩步骤模型归属后的步骤列表
 */
export function inferCompactionStepModels(steps) {
  if (!Array.isArray(steps) || steps.length < 2) {
    return steps;
  }

  const isExplicitDonor = (step) =>
    Boolean(
      step &&
        !step.isImageGenStep &&
        step.modelKey &&
        step.modelKey !== 'unknown' &&
        step.modelSource !== 'inferred_compaction' &&
        step.modelSource !== 'legacy_unverified'
    );

  const isProviderCompatible = (target, donor) =>
    !target.apiProvider ||
    !donor.apiProvider ||
    target.apiProvider === donor.apiProvider;

  return steps.map((step, idx) => {
    if (!step?.isCompactionStep) {
      return step;
    }
    const needsModel = !step.modelKey || step.modelKey === 'unknown';
    const needsUpstream =
      step.modelSource === 'inferred_compaction' && !step.responseModel;
    if (!needsModel && !needsUpstream) {
      return step;
    }

    const canDonate = (cand) => {
      if (!isExplicitDonor(cand)) return false;
      if (!needsModel) {
        return cand.modelKey === step.modelKey && Boolean(cand.responseModel);
      }
      return true;
    };

    let donor = null;

    // 第 1 轮：前向查找同 API Provider 的最近显式模型步骤
    for (let j = idx - 1; j >= 0; j--) {
      if (canDonate(steps[j]) && isProviderCompatible(step, steps[j])) {
        donor = steps[j];
        break;
      }
    }
    // 第 2 轮：后向查找同 API Provider 的最近显式模型步骤
    if (!donor) {
      for (let j = idx + 1; j < steps.length; j++) {
        if (canDonate(steps[j]) && isProviderCompatible(step, steps[j])) {
          donor = steps[j];
          break;
        }
      }
    }
    // 第 3 轮：前向查找任意最近显式模型步骤
    if (!donor) {
      for (let j = idx - 1; j >= 0; j--) {
        if (canDonate(steps[j])) {
          donor = steps[j];
          break;
        }
      }
    }
    // 第 4 轮：后向查找任意最近显式模型步骤
    if (!donor) {
      for (let j = idx + 1; j < steps.length; j++) {
        if (canDonate(steps[j])) {
          donor = steps[j];
          break;
        }
      }
    }

    if (!donor) {
      return step;
    }

    const nextModelKey = needsModel ? donor.modelKey : step.modelKey;
    const nextModelSource = needsModel ? 'inferred_compaction' : step.modelSource;
    const donorSameModel = donor.modelKey === nextModelKey;
    const nextResponseModel =
      step.responseModel || (donorSameModel ? donor.responseModel || '' : '');
    const nextDisplayName =
      step.modelDisplayName || (donorSameModel ? donor.modelDisplayName || '' : '');
    const nextMaxBudget =
      !step.reportedContextLimitTokens && donor.maxContextBudgetTokens > 0
        ? donor.maxContextBudgetTokens
        : step.maxContextBudgetTokens;

    if (
      nextModelKey === step.modelKey &&
      nextModelSource === step.modelSource &&
      nextResponseModel === (step.responseModel || '') &&
      nextDisplayName === (step.modelDisplayName || '') &&
      nextMaxBudget === step.maxContextBudgetTokens
    ) {
      return step;
    }

    return {
      ...step,
      modelKey: nextModelKey,
      modelSource: nextModelSource,
      responseModel: nextResponseModel,
      modelDisplayName: nextDisplayName,
      maxContextBudgetTokens: nextMaxBudget,
    };
  });
}

/**
 * 规范化并迁移从磁盘缓存加载的历史步骤对象。
 *
 * 迁移与歧义清理规则：
 * 1. **旧版 `v9` 缓存 `MODEL_PLACEHOLDER_M418` 歧义清理**：
 *    旧版 `v9` 缓存既把真实的 Argon 模型请求记为 `MODEL_PLACEHOLDER_M418`，又把缺失模型元数据的默认回退值硬编码为 `MODEL_PLACEHOLDER_M418`。
 *    在缺乏原始轨迹证据时两者无法区分，因此迁移时保留 Token 用量与时间信息，将 `MODEL_PLACEHOLDER_M418`（及空模型名）
 *    统一重置为 `modelKey: 'unknown'`、`modelSource: 'legacy_unverified'`，并把原值保存在 `legacyModelKey` 中，交由后续全量重载从原始轨迹恢复真实身份。
 * 2. **跨测量版本速度字段失效保护**：
 *    若缓存步骤的 `measurementVersion` 与当前 `MEASUREMENT_VERSION` 不一致，保留计费 Token 数据以防重载失败丢失账单，
 *    但将所有派生速度与阶段耗时字段清空并标记 `speedReason: 'legacy_cache'`，防止旧口径算出的失真速率混入当前统计。
 *
 * @param {object} step 缓存中的步骤对象
 * @returns {object} 迁移并清洗后的步骤对象
 */
export function normalizeCachedStep(step) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) {
    return null;
  }
  if (step.modelIdentityVersion !== MODEL_IDENTITY_VERSION) {
    const ambiguous =
      !step.modelKey || step.modelKey === 'MODEL_PLACEHOLDER_M418';
    step = {
      ...step,
      modelIdentityVersion: MODEL_IDENTITY_VERSION,
      ...(ambiguous
        ? {
            legacyModelKey: step.modelKey || null,
            modelKey: 'unknown',
            modelDisplayName: '',
            modelSource: 'legacy_unverified',
          }
        : { modelSource: 'legacy_explicit' }),
    };
  }

  const DEAD_V3_KEYS = [
    'phaseDurationSec',
    'phaseTokPerSec',
    'phaseReason',
    'answerStartDelaySec',
    'streamDurationSec',
    'streamTokens',
    'streamTokPerSec',
  ];
  const hasDeadV3Key = DEAD_V3_KEYS.some((k) => Object.prototype.hasOwnProperty.call(step, k));
  if (hasDeadV3Key) {
    step = { ...step };
    for (const k of DEAD_V3_KEYS) {
      delete step[k];
    }
  }

  const safeIn = safeTokenCount(step.inputTokens);
  const safeCache = safeTokenCount(step.cacheReadTokens);
  const safeOut = safeTokenCount(step.outputTokens);
  const safeThink = safeTokenCount(step.thinkingTokens);
  const safeResp =
    step.responseTokens !== undefined && step.responseTokens !== null
      ? safeTokenCount(step.responseTokens)
      : Math.max(0, safeOut - safeThink);

  if (
    step.inputTokens !== safeIn ||
    step.cacheReadTokens !== safeCache ||
    step.outputTokens !== safeOut ||
    step.thinkingTokens !== safeThink ||
    step.responseTokens !== safeResp
  ) {
    step = {
      ...step,
      inputTokens: safeIn,
      cacheReadTokens: safeCache,
      outputTokens: safeOut,
      thinkingTokens: safeThink,
      responseTokens: safeResp,
    };
  }

  if (step.measurementVersion === MEASUREMENT_VERSION) {
    return step;
  }

  return {
    ...step,
    measurementVersion: null,
    isComplete: false,
    nativeTtftSec: null,
    nativeStreamSec: null,
    viewableDelaySec: null,
    ttftSec: null,
    ttftSource: 'unavailable',
    thinkingDurationSec: null,
    totalDurationSec: null,
    totalTokPerSec: null,
    speedBasis: 'unavailable',
    speedSampleEligible: false,
    speedReason: 'legacy_cache',
  };
}

/**
 * 提取单个步骤的速度度量摘要及其是否具备纳入平均速度统计的资格。
 *
 * @param {object} step 标准化步骤对象
 * @returns {{ value: number | null, tokens: number, seconds: number, eligible: boolean, reason: string | null }}
 */
export function speedMetric(step) {
  const missing = (reason) => ({
    value: null,
    tokens: 0,
    seconds: 0,
    eligible: false,
    reason,
  });

  if (step.measurementVersion !== MEASUREMENT_VERSION) {
    return missing('legacy_cache');
  }

  const outputTokens = step.outputTokens || step.estimatedOutputTokens || 0;
  // 实时生成中的步骤：用「已生成 Token / 已流逝秒数」给出瞬时吞吐，
  // 仅用于展示，绝不进入平均值统计（eligible 恒为 false）。
  const isLiveGenerating =
    !step.isComplete &&
    !step.isCompactionStep &&
    !step.isImageGenStep &&
    Number.isFinite(Number(step.createdAtMs)) &&
    Number(step.createdAtMs) > 0 &&
    outputTokens > 0 &&
    (step.speedReason == null || step.speedReason === 'incomplete_or_invalid_timing');
  if (isLiveGenerating) {
    const elapsedSec = (Date.now() - Number(step.createdAtMs)) / 1000;
    if (
      elapsedSec >= MIN_SPEED_DURATION_SECONDS &&
      elapsedSec <= LIVE_SPEED_MAX_ELAPSED_SECONDS
    ) {
      return {
        value: outputTokens / elapsedSec,
        tokens: outputTokens,
        seconds: elapsedSec,
        eligible: false,
        isEstimated: step.outputTokensSource === 'estimated',
        reason: 'live',
      };
    }
  }

  if (
    !step.isComplete ||
    !Number.isFinite(step.totalTokPerSec) ||
    !(step.totalDurationSec >= MIN_SPEED_DURATION_SECONDS)
  ) {
    const reason = step.speedReason || 'incomplete_or_invalid_timing';
    return missing(step.isCompactionStep && reason === 'incomplete_or_invalid_timing'
      ? 'compaction_timing_unavailable'
      : reason);
  }

  return {
    value: step.totalTokPerSec,
    tokens: outputTokens,
    seconds: step.totalDurationSec,
    eligible:
      step.speedSampleEligible === true &&
      !step.isCompactionStep &&
      !step.isImageGenStep,
    isEstimated: step.outputTokensSource === 'estimated',
    reason: step.speedReason,
  };
}

/**
 * 创建用于聚合多步骤吞吐率的累加器初始状态。
 *
 * @returns {{ tokens: number, seconds: number, sampleCount: number, excludedCount: number, excludedReasons: Record<string, number> }}
 */
export function createSpeedAccumulator() {
  return {
    tokens: 0,
    seconds: 0,
    sampleCount: 0,
    estimatedSampleCount: 0,
    excludedCount: 0,
    excludedReasons: {},
  };
}

/**
 * 将单个步骤的速度指标累加到汇总累加器中（自动跳过上下文压缩步骤）。
 *
 * @param {ReturnType<typeof createSpeedAccumulator>} acc 速度累加器
 * @param {object} step 标准化步骤对象
 */
export function accumulateSpeed(acc, step) {
  if (step.isCompactionStep || step.isImageGenStep) {
    return;
  }
  const metric = speedMetric(step);
  if (metric.eligible) {
    acc.tokens += metric.tokens;
    acc.seconds += metric.seconds;
    acc.sampleCount++;
    if (metric.isEstimated) acc.estimatedSampleCount++;
  } else {
    acc.excludedCount++;
    acc.excludedReasons[metric.reason] =
      (acc.excludedReasons[metric.reason] || 0) + 1;
  }
}

/**
 * 完成速度累加并计算加权平均吞吐率（`总输出 Tokens / 总有效耗时秒数`）。
 *
 * @param {ReturnType<typeof createSpeedAccumulator>} acc 速度累加器
 * @returns {ReturnType<typeof createSpeedAccumulator> & { avgTokPerSec: number | null }}
 */
export function finishSpeed(acc) {
  return {
    ...acc,
    avgTokPerSec: acc.seconds > 0 ? acc.tokens / acc.seconds : null,
  };
}

/**
 * 一次性汇总一组步骤的整体吞吐率指标。
 *
 * @param {Array<object>} steps 步骤列表
 * @returns {ReturnType<typeof finishSpeed>}
 */
export function summarizeSpeed(steps) {
  const acc = createSpeedAccumulator();
  for (const step of steps) {
    accumulateSpeed(acc, step);
  }
  return finishSpeed(acc);
}

/**
 * 汇总一组步骤的平均原生首字延迟（TTFT）。
 * 仅纳入非压缩、当前测量版本、已完成且 `0 <= nativeTtftSec <= totalDurationSec + 0.01` 的有效样本。
 *
 * @param {Array<object>} steps 步骤列表
 * @returns {{ sampleCount: number, avgSec: number | null }}
 */
export function summarizeTtft(steps) {
  const values = steps
    .filter(
      (s) =>
        !s.isCompactionStep &&
        !s.isImageGenStep &&
        s.measurementVersion === MEASUREMENT_VERSION &&
        s.isComplete &&
        Number.isFinite(s.totalDurationSec) &&
        Number.isFinite(s.nativeTtftSec) &&
        s.nativeTtftSec >= 0 &&
        s.nativeTtftSec <= s.totalDurationSec + 0.01
    )
    .map((s) => s.nativeTtftSec);

  const avgSec = values.length
    ? values.reduce((a, b) => a + b, 0) / values.length
    : null;

  return {
    sampleCount: values.length,
    avgSec,
  };
}

/** 标志着原始轨迹步骤已进入终态的状态枚举集合（兼容 Connect RPC 与 transcript.jsonl） */
const LIVE_TERMINAL_STATUSES = new Set([
  'CORTEX_STEP_STATUS_DONE',
  'CORTEX_STEP_STATUS_CLEARED',
  'CORTEX_STEP_STATUS_ERROR',
  'CORTEX_STEP_STATUS_CANCELED',
  'CORTEX_STEP_STATUS_CANCELLED',
  'DONE',
  'CLEARED',
  'ERROR',
  'CANCELED',
  'CANCELLED',
]);

/**
 * 判断原始步骤状态是否属于等待人工确认或审批状态。
 *
 * @param {unknown} status
 * @returns {boolean}
 */
function isWaitingStepStatus(status) {
  const s = String(status || '').toUpperCase();
  return (
    s.includes('WAIT') ||
    s.includes('CONFIRM') ||
    s.includes('APPROV') ||
    s.includes('BLOCKED')
  );
}

/**
 * 判断单个原始轨迹步骤是否已执行完毕。
 *
 * @param {object} step
 * @returns {boolean}
 */
function isRawStepComplete(step) {
  if (!step || typeof step !== 'object') return true;
  if (typeof step.status === 'string' && step.status.trim()) {
    return LIVE_TERMINAL_STATUSES.has(step.status.trim().toUpperCase());
  }
  return Boolean(
    step.metadata?.completedAt ||
      step.metadata?.finishedGeneratingAt ||
      step.completed_at ||
      step.completedAt
  );
}

function getRawStepStartMs(step) {
  const m = step?.metadata || {};
  return Math.floor(
    parseIsoMs(m.createdAt || m.viewableAt || step?.created_at || step?.createdAt) || 0
  );
}

function getRawStepFinishMs(step) {
  const m = step?.metadata || {};
  const explicitEnd = parseIsoMs(
    m.completedAt || m.finishedGeneratingAt || step?.completed_at || step?.completedAt
  );
  if (explicitEnd > 0) return Math.floor(explicitEnd);
  if (typeof step?.content === 'string') {
    const mCompleted = step.content.match(/^Completed At:\s*(\S+)/m);
    if (mCompleted && mCompleted[1]) {
      const parsed = parseIsoMs(mCompleted[1]);
      if (parsed > 0) return Math.floor(parsed);
    }
  }
  return 0;
}

function getRawStepEndMs(step) {
  const finishMs = getRawStepFinishMs(step);
  if (finishMs > 0) return finishMs;
  const m = step?.metadata || {};
  return Math.floor(
    parseIsoMs(m.viewableAt || m.createdAt || step?.created_at || step?.createdAt) || 0
  );
}

function getStepStableId(step, fallbackIdx) {
  const idx =
    step?.step_index ??
    step?.stepIndex ??
    step?.metadata?.sourceTrajectoryStepInfo?.stepIndex;
  return idx !== undefined && idx !== null ? idx : fallbackIdx;
}

/**
 * 反转义 `transcript.jsonl` 或工具参数中可能被二次 JSON 序列化的字段值。
 *
 * @param {unknown} val
 * @returns {unknown}
 */
function unwrapArgValue(val) {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // 半流式或非标准 JSON 回退至正则反转义
    }
  }
  return trimmed
    .replace(/^"+|"+$/g, '')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
    .replace(/\\n/g, ' ')
    .replace(/\\r/g, '');
}

function unwrapArgString(val) {
  const unwrapped = unwrapArgValue(val);
  if (typeof unwrapped === 'string') return unwrapped.trim();
  if (typeof unwrapped === 'number' && Number.isFinite(unwrapped)) return String(unwrapped);
  return '';
}

/**
 * 截取路径末尾的文件或目录基名（兼容 Windows 反斜杠、`file://` URI 及二次转义字符串）。
 *
 * @param {unknown} rawPath
 * @returns {string}
 */
function shortBasename(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  let cleaned = unwrapArgString(rawPath).replace(/^file:\/\/\/?/i, '');
  try {
    if (cleaned.includes('%')) {
      cleaned = decodeURIComponent(cleaned);
    }
  } catch {
    // 忽略 URI 解码异常
  }
  cleaned = cleaned.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

/**
 * 将多行或含 Markdown 标记的文本清洗为紧凑的单行预览摘要。
 *
 * @param {unknown} rawText
 * @param {number} [maxLen=52]
 * @param {boolean} [takeLastLine=false]
 * @returns {string}
 */
function cleanSingleLineSnippet(rawText, maxLen = 52, takeLastLine = false) {
  if (typeof rawText !== 'string' || !rawText.trim()) return '';
  const lines = rawText
    .split(/\r?\n/)
    .map((l) =>
      l
        .replace(/^[#>*\-\d.\s]+/, '')
        .replace(/[`*_~]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter(Boolean);
  if (lines.length === 0) return '';
  const target = takeLastLine ? lines[lines.length - 1] : lines[0];
  return target.length > maxLen ? `${target.slice(0, maxLen - 1)}…` : target;
}

/**
 * 从可能尚未流式接收完毕的半截 JSON 字符串中按字段名提取字符串值。
 *
 * @param {string} rawJson
 * @param {string[]} keys
 * @returns {string}
 */
function extractPartialJsonStringField(rawJson, keys) {
  if (typeof rawJson !== 'string' || !rawJson) return '';
  for (const key of keys) {
    const re = new RegExp(`"${key}"\\s*:\\s*"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)`, 'i');
    const m = rawJson.match(re);
    if (m && m[1]) {
      return m[1]
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\')
        .replace(/\\n/g, ' ')
        .replace(/\\r/g, '')
        .trim();
    }
  }
  return '';
}

function getStepPlannerToolCalls(step) {
  if (Array.isArray(step?.plannerResponse?.toolCalls)) {
    return step.plannerResponse.toolCalls;
  }
  if (Array.isArray(step?.tool_calls)) {
    return step.tool_calls;
  }
  if (Array.isArray(step?.toolCalls)) {
    return step.toolCalls;
  }
  return [];
}

function getStepResponseText(step) {
  const p = step?.plannerResponse || {};
  return String(p.modifiedResponse || p.response || step?.content || '').trim();
}

function getStepThinkingText(step) {
  const p = step?.plannerResponse || {};
  return String(p.rawThinking || p.thinking || step?.thinking || '').trim();
}

function isPlannerStep(step) {
  const t = String(step?.type || '').toUpperCase();
  return (
    t === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' ||
    t === 'PLANNER_RESPONSE' ||
    Boolean(step?.plannerResponse) ||
    Array.isArray(step?.tool_calls)
  );
}

function isCheckpointStep(step) {
  const t = String(step?.type || '').toUpperCase();
  if (
    t === 'CORTEX_STEP_TYPE_CHECKPOINT' ||
    t === 'CHECKPOINT' ||
    t.includes('CHECKPOINT') ||
    Boolean(step?.checkpoint && typeof step.checkpoint === 'object')
  ) {
    return true;
  }
  if (t.includes('SYSTEM') && typeof step?.content === 'string') {
    return /^\s*#\s*Resuming from a compaction\b/i.test(step.content);
  }
  return false;
}

function isAuxiliaryMetaStep(step) {
  const t = String(step?.type || '').toUpperCase();
  return t.includes('MEMENTO') || t.includes('EPHEMERAL');
}

const MAX_EXTRACTED_TASK_STEPS = 12;

function normalizeTaskStepStatus(rawStatus) {
  const s = String(rawStatus ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (s === 'done' || s === 'completed' || s === 'complete') return 'done';
  if (s === 'in_progress' || s === 'inprogress' || s === 'running' || s === 'active') {
    return 'in_progress';
  }
  if (s === 'failed' || s === 'fail' || s === 'error') return 'failed';
  if (s === 'skipped' || s === 'skip') return 'skipped';
  return 'pending';
}

function unescapePartialJsonStr(raw) {
  return String(raw || '')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
    .replace(/\\n/g, ' ')
    .replace(/\\r/g, '')
    .trim();
}

function cleanTaskStepTitle(raw, maxLen = 60) {
  const s = String(raw || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function parsePartialTaskStepsFromJson(rawArgsStr) {
  if (typeof rawArgsStr !== 'string' || !rawArgsStr.includes('"title"')) return [];
  const items = [];
  const objRe = /\{[^{}]*\}/g;
  let match;
  while ((match = objRe.exec(rawArgsStr)) !== null && items.length < MAX_EXTRACTED_TASK_STEPS) {
    const chunk = match[0];
    const titleM = chunk.match(/"title"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"/i);
    const statusM = chunk.match(/"status"\s*:\s*"([^"\\]*)"/i);
    const title = titleM ? cleanTaskStepTitle(unescapePartialJsonStr(titleM[1]), 60) : '';
    if (!title) continue;
    items.push({
      title,
      status: normalizeTaskStepStatus(statusM ? statusM[1] : 'pending'),
    });
  }
  return items;
}

function buildTaskStepsSummary(rawStepsVal, rawArgsStr = '') {
  const unwrapped = unwrapArgValue(rawStepsVal);
  let allItems = [];
  if (Array.isArray(unwrapped)) {
    for (let i = 0; i < unwrapped.length; i += 1) {
      const entry = unwrapped[i];
      if (!entry || typeof entry !== 'object') continue;
      const title = cleanTaskStepTitle(
        unwrapArgString(entry.title ?? entry.Title ?? entry.label ?? entry.name),
        60
      );
      if (!title) continue;
      const status = normalizeTaskStepStatus(entry.status ?? entry.Status);
      allItems.push({ title, status });
    }
  } else if (rawArgsStr) {
    allItems = parsePartialTaskStepsFromJson(rawArgsStr);
  }
  if (allItems.length === 0) return null;

  let done = 0;
  let inProgress = 0;
  let failed = 0;
  let skipped = 0;
  let firstInProgressTitle = '';
  let firstPendingTitle = '';
  let lastFailedTitle = '';
  let lastDoneTitle = '';

  for (const item of allItems) {
    if (item.status === 'done') {
      done += 1;
      lastDoneTitle = item.title;
    } else if (item.status === 'in_progress') {
      inProgress += 1;
      if (!firstInProgressTitle) firstInProgressTitle = item.title;
    } else if (item.status === 'failed') {
      failed += 1;
      lastFailedTitle = item.title;
    } else if (item.status === 'skipped') {
      skipped += 1;
    } else if (!firstPendingTitle) {
      firstPendingTitle = item.title;
    }
  }

  const currentTitle =
    firstInProgressTitle || firstPendingTitle || lastFailedTitle || lastDoneTitle || '';
  return {
    total: allItems.length,
    done,
    inProgress,
    failed,
    skipped,
    currentTitle,
    items: allItems.slice(0, MAX_EXTRACTED_TASK_STEPS),
  };
}

function extractTaskStepsFromToolCall(rawToolCall, fallbackStep = null) {
  const stepToolCall = fallbackStep?.metadata?.toolCall || {};
  const stepType = String(fallbackStep?.type || '').toUpperCase();
  const rawName = String(
    rawToolCall?.name ||
      rawToolCall?.toolName ||
      rawToolCall?.function?.name ||
      stepToolCall?.name ||
      ''
  )
    .trim()
    .toLowerCase()
    .replace(/^default_api:/, '');
  const isStepsTool =
    rawName === 'update_steps' ||
    (!rawName && (stepType.includes('UPDATE_STEPS') || Boolean(fallbackStep?.updateSteps)));
  if (!isStepsTool) return null;

  const candidateArgs =
    rawToolCall?.args ??
    rawToolCall?.arguments ??
    rawToolCall?.argumentsJson ??
    rawToolCall?.function?.arguments ??
    stepToolCall?.argumentsJson;

  let args = {};
  let rawArgsStr = '';
  if (candidateArgs && typeof candidateArgs === 'object') {
    args = candidateArgs;
  } else if (typeof candidateArgs === 'string' && candidateArgs.trim()) {
    rawArgsStr = candidateArgs.trim();
    try {
      const parsed = JSON.parse(rawArgsStr);
      if (parsed && typeof parsed === 'object') args = parsed;
    } catch {
      // 半流式 JSON 将回退至正则提取已完成条目
    }
  }

  const rawSteps = args?.steps ?? args?.Steps ?? fallbackStep?.updateSteps?.steps;
  return buildTaskStepsSummary(rawSteps, rawArgsStr);
}

export function extractLatestTaskSteps(rawSteps = [], minIdx = 0) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return null;
  const floor = Math.max(0, minIdx, rawSteps.length - 200);
  for (let i = rawSteps.length - 1; i >= floor; i -= 1) {
    const st = rawSteps[i];
    if (!st || typeof st !== 'object') continue;
    if (st.metadata?.toolCall || st.updateSteps || String(st.type || '').toUpperCase().includes('UPDATE_STEPS')) {
      const direct = extractTaskStepsFromToolCall(st.metadata?.toolCall || null, st);
      if (direct) return direct;
    }
    const plannerCalls = getStepPlannerToolCalls(st);
    for (let j = plannerCalls.length - 1; j >= 0; j -= 1) {
      const fromPlanner = extractTaskStepsFromToolCall(plannerCalls[j], null);
      if (fromPlanner) return fromPlanner;
    }
  }
  return null;
}

/**
 * 解析工具调用对象或半流式 JSON 参数，返回适合界面单行展示的中文动作标签与详情描述。
 *
 * @param {object|null|undefined} rawToolCall
 * @param {object|null|undefined} [fallbackStep=null]
 * @returns {{ toolName: string, isAskUser: boolean, label: string, detail: string }}
 */
export function summarizeToolCall(rawToolCall, fallbackStep = null) {
  const stepToolCall = fallbackStep?.metadata?.toolCall || {};
  const stepType = String(fallbackStep?.type || '').toUpperCase();
  let rawName = String(
    rawToolCall?.name ||
      rawToolCall?.toolName ||
      rawToolCall?.function?.name ||
      stepToolCall?.name ||
      ''
  ).trim();

  if (!rawName) {
    if (
      stepType.includes('RUN_COMMAND') ||
      stepType.includes('COMMAND_STATUS') ||
      fallbackStep?.runCommand
    ) {
      rawName = 'run_command';
    } else if (stepType.includes('INVOKE_SUBAGENT') || fallbackStep?.invokeSubagent) {
      rawName = 'invoke_subagent';
    } else if (
      stepType.includes('VIEW_FILE') ||
      stepType.includes('READ_FILE') ||
      fallbackStep?.viewFile ||
      fallbackStep?.readFile
    ) {
      rawName = 'read_file';
    } else if (
      stepType.includes('CODE_ACTION') ||
      stepType.includes('EDIT_FILE') ||
      fallbackStep?.codeAction ||
      fallbackStep?.editFile
    ) {
      rawName = 'edit_file';
    } else if (stepType.includes('GREP_SEARCH') || fallbackStep?.grepSearch) {
      rawName = 'grep_search';
    } else if (
      stepType.includes('FIND_BY_NAME') ||
      stepType === 'CORTEX_STEP_TYPE_FIND' ||
      fallbackStep?.findByName
    ) {
      rawName = 'find_by_name';
    } else if (stepType.includes('SEARCH_WEB') || fallbackStep?.searchWeb) {
      rawName = 'search_web';
    } else if (stepType.includes('GENERATE_IMAGE') || fallbackStep?.generateImage) {
      rawName = 'generate_image';
    } else if (stepType.includes('UPDATE_STEPS') || fallbackStep?.updateSteps) {
      rawName = 'update_steps';
    } else if (stepType.includes('UPDATE_FOCUS') || fallbackStep?.updateFocus) {
      rawName = 'update_focus';
    }
  }

  const nameLower = rawName.toLowerCase().replace(/^default_api:/, '');
  let args = {};
  let rawArgsStr = '';

  const candidateArgs =
    rawToolCall?.args ??
    rawToolCall?.arguments ??
    rawToolCall?.argumentsJson ??
    rawToolCall?.function?.arguments ??
    stepToolCall?.argumentsJson;

  if (candidateArgs && typeof candidateArgs === 'object') {
    args = candidateArgs;
  } else if (typeof candidateArgs === 'string' && candidateArgs.trim()) {
    rawArgsStr = candidateArgs.trim();
    try {
      const parsed = JSON.parse(rawArgsStr);
      if (parsed && typeof parsed === 'object') args = parsed;
    } catch {
      // 半流式 JSON 尚未闭合，后续通过正则提取关键字段
    }
  }

  const stepPayload =
    fallbackStep?.runCommand ||
    fallbackStep?.commandStatus ||
    fallbackStep?.viewFile ||
    fallbackStep?.readFile ||
    fallbackStep?.viewFileOutline ||
    fallbackStep?.viewCodeItem ||
    fallbackStep?.codeAction ||
    fallbackStep?.editFile ||
    fallbackStep?.replaceFileContent ||
    fallbackStep?.writeToFile ||
    fallbackStep?.grepSearch ||
    fallbackStep?.findByName ||
    fallbackStep?.listDir ||
    fallbackStep?.searchWeb ||
    fallbackStep?.readUrlContent ||
    null;

  const pickField = (keys) => {
    for (const k of keys) {
      const fromArgs = unwrapArgString(args?.[k]);
      if (fromArgs) return fromArgs;
      const camelKey = k.charAt(0).toLowerCase() + k.slice(1);
      const fromArgsCamel = unwrapArgString(args?.[camelKey]);
      if (fromArgsCamel) return fromArgsCamel;
      if (stepPayload && typeof stepPayload === 'object') {
        const fromStep = unwrapArgString(stepPayload[k] ?? stepPayload[camelKey]);
        if (fromStep) return fromStep;
      }
    }
    return extractPartialJsonStringField(rawArgsStr, keys);
  };

  if (
    nameLower === 'run_command' ||
    nameLower === 'command_status' ||
    nameLower === 'send_command_input'
  ) {
    const summary = pickField(['toolSummary', 'Description', 'Summary']);
    const cmd = pickField(['CommandLine', 'Command', 'command']);
    const cmdSnippet = cleanSingleLineSnippet(cmd, 48);
    const detail =
      summary && cmdSnippet && summary !== cmdSnippet
        ? `${summary} (${cmdSnippet})`
        : summary || cmdSnippet || '';
    return {
      toolName: nameLower,
      actionKey: 'run_command',
      isAskUser: false,
      label: '执行命令',
      detail,
    };
  }

  if (
    nameLower === 'read_file' ||
    nameLower === 'view_file' ||
    nameLower === 'view_file_outline' ||
    nameLower === 'view_code_item' ||
    nameLower === 'read_notebook'
  ) {
    const file = shortBasename(
      pickField(['Path', 'AbsolutePath', 'AbsolutePathUri', 'FilePath', 'File', 'Uri'])
    );
    const startLine = pickField(['StartLine', 'startLine']);
    const endLine = pickField(['EndLine', 'endLine']);
    const rangeSuffix =
      startLine && endLine
        ? `:${startLine}-${endLine}`
        : startLine
          ? `:${startLine}+`
          : '';
    return {
      toolName: nameLower,
      actionKey: 'read_file',
      isAskUser: false,
      label: '读取文件',
      detail: file ? `${file}${rangeSuffix}` : '',
    };
  }

  if (
    nameLower === 'edit_file' ||
    nameLower === 'replace_file_content' ||
    nameLower === 'multi_replace_file_content' ||
    nameLower === 'edit_notebook'
  ) {
    const file = shortBasename(
      pickField(['Path', 'TargetFile', 'AbsolutePath', 'AbsolutePathUri', 'FilePath', 'Uri'])
    );
    return {
      toolName: nameLower,
      actionKey: 'edit_file',
      isAskUser: false,
      label: '修改文件',
      detail: file || '',
    };
  }

  if (nameLower === 'write_file' || nameLower === 'write_to_file') {
    const file = shortBasename(
      pickField(['Path', 'TargetFile', 'AbsolutePath', 'AbsolutePathUri', 'FilePath', 'Uri'])
    );
    return {
      toolName: nameLower,
      actionKey: 'write_file',
      isAskUser: false,
      label: '写入文件',
      detail: file || '',
    };
  }

  if (nameLower === 'grep_search' || nameLower === 'ripgrep') {
    const query = pickField(['Query', 'Pattern', 'query']);
    const searchPath = shortBasename(pickField(['SearchPath', 'DirectoryPath', 'Path']));
    const detail =
      query && searchPath
        ? `${cleanSingleLineSnippet(query, 32)} (${searchPath})`
        : cleanSingleLineSnippet(query, 48) || searchPath || '';
    return {
      toolName: nameLower,
      actionKey: 'grep_search',
      isAskUser: false,
      label: '搜索代码',
      detail,
    };
  }

  if (nameLower === 'find_by_name' || nameLower === 'list_dir') {
    const pattern = pickField(['Pattern', 'Query']);
    const dir = shortBasename(pickField(['SearchDirectory', 'DirectoryPath', 'Path']));
    return {
      toolName: nameLower,
      actionKey: 'find_file',
      isAskUser: false,
      label: '查找文件',
      detail: pattern && dir ? `${pattern} (${dir})` : pattern || dir || '',
    };
  }

  if (nameLower === 'search_web' || nameLower === 'read_url_content' || nameLower === 'fetch_url') {
    const isUrl = nameLower.includes('url');
    const target = pickField(['query', 'Query', 'Url', 'url']);
    return {
      toolName: nameLower,
      actionKey: isUrl ? 'read_url' : 'search_web',
      isAskUser: false,
      label: isUrl ? '读取网页' : '网页搜索',
      detail: cleanSingleLineSnippet(target, 52) || '',
    };
  }

  if (nameLower === 'generate_image') {
    const imgName =
      pickField(['ImageName', 'imageName']) ||
      String(fallbackStep?.generateImage?.imageName || '').trim();
    const ratio =
      pickField(['AspectRatio', 'aspectRatio']) ||
      String(fallbackStep?.generateImage?.aspectRatio || '').trim();
    const detail = imgName && ratio ? `${imgName} (${ratio})` : imgName || ratio || '';
    return {
      toolName: nameLower,
      actionKey: 'generate_image',
      isAskUser: false,
      label: '生成图片',
      detail,
    };
  }

  if (nameLower === 'invoke_subagent') {
    const subSpec = fallbackStep?.invokeSubagent?.subagents?.[0] || {};
    const role =
      pickField(['Role', 'role']) ||
      String(subSpec.role || '').trim() ||
      pickField(['TypeName', 'typeName']) ||
      String(subSpec.typeName || '').trim();
    return {
      toolName: nameLower,
      actionKey: 'invoke_subagent',
      isAskUser: false,
      label: '调用子代理',
      detail: role || '',
    };
  }

  if (nameLower === 'send_message') {
    const recipient = pickField(['Recipient', 'recipient']);
    return {
      toolName: nameLower,
      actionKey: 'send_message',
      isAskUser: false,
      label: '通信子代理',
      detail: recipient ? recipient.slice(0, 8) : '',
    };
  }

  if (nameLower === 'manage_subagents' || nameLower === 'define_subagent') {
    const subName = pickField(['Name', 'Action', 'action']);
    return {
      toolName: nameLower,
      actionKey: 'manage_subagents',
      isAskUser: false,
      label: '管理子代理',
      detail: subName || '',
    };
  }

  if (nameLower === 'swarm') {
    const action = pickField(['action', 'Action']).toLowerCase();
    const memberName = pickField(['name', 'Name']).replace(/^@+/, '').trim();
    if (action === 'add') {
      const rawTasks = unwrapArgValue(args?.tasks);
      const rawCount = Number(unwrapArgValue(args?.n) || 0);
      const shardCount = Array.isArray(rawTasks) && rawTasks.length > 1
        ? rawTasks.length
        : rawCount > 1
          ? Math.floor(rawCount)
          : 0;
      const detail = memberName
        ? shardCount > 1
          ? `@${memberName}-1..${shardCount}`
          : `@${memberName}`
        : '';
      return {
        toolName: nameLower,
        actionKey: 'swarm_add',
        isAskUser: false,
        label: '派生工蜂',
        detail,
      };
    }
    if (action === 'title') {
      return {
        toolName: nameLower,
        actionKey: 'swarm_title',
        isAskUser: false,
        label: '命名蜂群',
        detail: cleanSingleLineSnippet(pickField(['title', 'Title']), 44) || '',
      };
    }
    if (action === 'kill') {
      return {
        toolName: nameLower,
        actionKey: 'swarm_kill',
        isAskUser: false,
        label: '终止工蜂',
        detail: memberName ? `@${memberName}` : '',
      };
    }
    if (action === 'model') {
      const target = memberName ? `@${memberName}` : '@coordinator';
      const nextModel = pickField(['model', 'Model']);
      return {
        toolName: nameLower,
        actionKey: 'swarm_model',
        isAskUser: false,
        label: '切换工蜂模型',
        detail: nextModel ? `${target} -> ${nextModel}` : target,
      };
    }
    if (action === 'channel') {
      const op = pickField(['op', 'Op']);
      const ch = pickField(['channel', 'Channel']).replace(/^#+/, '').trim();
      return {
        toolName: nameLower,
        actionKey: 'swarm_channel',
        isAskUser: false,
        label: '蜂群频道',
        detail: ch ? `${op ? `${op} ` : ''}#${ch}` : op || '',
      };
    }
    return {
      toolName: nameLower,
      actionKey: 'swarm_status',
      isAskUser: false,
      label: '巡检蜂群',
      detail: action || 'status',
    };
  }

  if (nameLower === 'post_message') {
    const channel = pickField(['channel', 'Channel']).replace(/^#+/, '').trim();
    const textSnippet = cleanSingleLineSnippet(pickField(['text', 'Text']), 48);
    const detail =
      channel && channel !== 'main'
        ? `[#${channel}]${textSnippet ? ` ${textSnippet}` : ''}`
        : textSnippet || '';
    return {
      toolName: nameLower,
      actionKey: 'post_message',
      isAskUser: false,
      label: '发布看板',
      detail,
    };
  }

  if (nameLower === 'read_board') {
    const rawStatus = unwrapArgValue(args?.status) ?? pickField(['status']);
    const isStatus = String(rawStatus).trim().toLowerCase() === 'true';
    const rawSeqs = unwrapArgValue(args?.seqs);
    const seqsLabel =
      Array.isArray(rawSeqs) && rawSeqs.length > 0
        ? `${rawSeqs
            .slice(0, 4)
            .map((n) => `#${String(unwrapArgValue(n) ?? n).trim()}`)
            .join(', ')}${rawSeqs.length > 4 ? '…' : ''}`
        : '';
    const sinceVal = unwrapArgValue(args?.since) ?? pickField(['since']);
    const channel = pickField(['channel', 'Channel']).replace(/^#+/, '').trim();
    const detail = isStatus
      ? 'status'
      : [
          channel && channel !== 'main' ? `#${channel}` : '',
          seqsLabel ||
            (sinceVal !== undefined && sinceVal !== null && String(sinceVal).trim() !== ''
              ? `#${String(sinceVal).trim()}+`
              : ''),
        ]
          .filter(Boolean)
          .join(' ');
    return {
      toolName: nameLower,
      actionKey: 'read_board',
      isAskUser: false,
      label: '读取看板',
      detail,
    };
  }

  if (nameLower === 'swarm_wait') {
    const sinceVal = unwrapArgValue(args?.since) ?? pickField(['since']);
    const detail =
      sinceVal !== undefined && sinceVal !== null && String(sinceVal).trim() !== ''
        ? `#${String(sinceVal).trim()}+`
        : '';
    return {
      toolName: nameLower,
      actionKey: 'swarm_wait',
      isAskUser: false,
      isSwarmWait: true,
      label: '看板待命',
      detail,
    };
  }

  if (nameLower === 'manage_task') {
    const action = pickField(['Action', 'action']);
    const taskId = pickField(['TaskId', 'taskId']);
    return {
      toolName: nameLower,
      actionKey: 'manage_task',
      isAskUser: false,
      label: '后台任务',
      detail: taskId ? `${action || 'status'} (${taskId})` : action || '',
    };
  }

  if (nameLower === 'schedule') {
    const dur = pickField(['DurationSeconds']);
    const cron = pickField(['CronExpression']);
    return {
      toolName: nameLower,
      actionKey: 'schedule',
      isAskUser: false,
      label: '定时任务',
      detail: dur ? `${dur}s` : cron || '',
    };
  }

  if (nameLower === 'update_steps') {
    const summary = buildTaskStepsSummary(
      args?.steps ?? args?.Steps ?? fallbackStep?.updateSteps?.steps,
      rawArgsStr
    );
    const detail = summary
      ? summary.currentTitle
        ? `${summary.done}/${summary.total} · ${summary.currentTitle}`
        : `${summary.done}/${summary.total}`
      : '';
    return {
      toolName: nameLower,
      actionKey: 'update_steps',
      isAskUser: false,
      label: '更新进度',
      detail,
    };
  }

  if (nameLower === 'update_focus') {
    const focusText =
      pickField(['focus', 'Focus', 'status', 'Status']) ||
      unwrapArgString(fallbackStep?.updateFocus?.focus);
    return {
      toolName: nameLower,
      actionKey: 'update_focus',
      isAskUser: false,
      label: '更新状态',
      detail: cleanTaskStepTitle(focusText, 56) || '',
    };
  }

  if (nameLower === 'ask_question') {
    const rawQuestions = unwrapArgValue(args?.questions);
    const qText =
      (Array.isArray(rawQuestions) ? rawQuestions[0]?.question : '') ||
      extractPartialJsonStringField(
        typeof args?.questions === 'string' ? args.questions : rawArgsStr,
        ['question']
      );
    return {
      toolName: nameLower,
      actionKey: 'ask_question',
      isAskUser: true,
      label: '等待用户选择',
      detail: cleanSingleLineSnippet(qText, 50) || '',
    };
  }

  if (nameLower === 'search_marketplace' || nameLower === 'list_plugin_accounts') {
    const rawQueries = unwrapArgValue(args?.queries);
    const q = Array.isArray(rawQueries) ? rawQueries.join(', ') : '';
    return {
      toolName: nameLower,
      actionKey: 'search_marketplace',
      isAskUser: false,
      label: '查询插件',
      detail: cleanSingleLineSnippet(q, 48) || '',
    };
  }

  if (isMcpToolItem(nameLower)) {
    const mcpClean = nameLower.replace(/^mcp[_-]/i, '').replace(/_/g, ' · ');
    return {
      toolName: nameLower,
      actionKey: 'mcp_tool',
      isAskUser: false,
      label: '调用 MCP',
      detail: mcpClean || '',
    };
  }

  return {
    toolName: nameLower || 'tool',
    actionKey: 'tool_call',
    isAskUser: false,
    label: '调用工具',
    detail: nameLower || '',
  };
}

/**
 * 从当前正在运行的会话原始步骤数组 (`rawSteps`，兼容 `GetCascadeTrajectory` 与 `transcript.jsonl`) 中提取模型实时动作摘要。
 *
 * 状态判定覆盖完整 Agent 循环：
 * 1. 轨迹为空或刚创建：显示“准备推理”；
 * 2. 末尾步骤未完成 (`!isRawStepComplete(lastStep)`)：
 *    - 若为 `CHECKPOINT`：显示“上下文压缩”；
 *    - 若为 `PLANNER_RESPONSE`：按 `toolCalls -> response -> thinking -> 首字等待` 优先级提取当前流式动作；
 *    - 若为工具执行步骤：结合 `status` 判定是否处于“等待确认”，并回溯最近一次 `PLANNER_RESPONSE` 匹配对应的工具名与 `[m/n]` 批次进度；
 * 3. 末尾步骤已完成 (`DONE`) 但会话仍处于 `RUNNING`：
 *    - 若最近一次 `PLANNER_RESPONSE` 声明了 `N` 个工具调用，而其后仅有 `M < N` 个完成步骤，则判定第 `M + 1` 个工具正在执行中；
 *    - 若 `M >= N`（全部工具已返回结果）或末尾为 `USER_INPUT`，则判定模型正在汇总工具结果并准备下一轮推理。
 *
 * @param {Array<object>} [rawSteps=[]]
 * @param {boolean} [isRunning=false]
 * @param {number} [fallbackStartMs=0]
 * @returns {{
 *   phase: 'thinking' | 'responding' | 'tool' | 'waiting' | 'compacting',
 *   label: string,
 *   detail: string,
 *   stepProgress: string,
 *   startedAtMs: number,
 *   signature: string
 * } | null}
 */
export function getMaxMeaningfulStepIndex(rawSteps = []) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return -1;
  let idx = rawSteps.length - 1;
  while (idx > 0 && isAuxiliaryMetaStep(rawSteps[idx]) && isRawStepComplete(rawSteps[idx])) {
    idx--;
  }
  const numId = Number(getStepStableId(rawSteps[idx], idx));
  return Number.isFinite(numId) ? numId : idx;
}

/**
 * 判断后台任务步骤是否显式声明为长期常驻守护进程（`IsDaemon: true`），
 * 避免如 dev server / 独立长期 cron 等守护任务令已完成会话永久卡在「运行中」。
 *
 * @param {object|null|undefined} step
 * @returns {boolean}
 */
export function isDaemonBackgroundTaskStep(step) {
  if (!step || typeof step !== 'object') return false;
  if (step.runCommand?.isDaemon === true || step.schedule?.isDaemon === true) return true;
  const rawArgs = String(step?.metadata?.toolCall?.argumentsJson || '').trim();
  if (!rawArgs || !/isdaemon/i.test(rawArgs)) return false;
  try {
    const parsed = JSON.parse(rawArgs);
    return parsed?.IsDaemon === true || parsed?.isDaemon === true;
  } catch {
    return /["']?isDaemon["']?\s*:\s*true\b/i.test(rawArgs);
  }
}

/**
 * 从原始步骤数组（SQLite 或 Connect RPC 轨迹）中提取所有仍在运行的非守护后台任务。
 *
 * 仅采信携带结构化 `taskDetails` 且 `status` 尚未进入终态的步骤，天然免疫 append-only
 * `transcript.jsonl` 中历史后台任务永久停留在 `"status":"RUNNING"` 的误判。
 *
 * @param {Array<object>} [rawSteps=[]]
 * @returns {Array<{ step: object, stepId: string|number, id: string, toolName: string, title: string, startedAtMs: number }>}
 */
export function extractActiveBackgroundTasks(rawSteps = []) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return [];
  const tasks = [];
  const seen = new Set();
  for (let i = 0; i < rawSteps.length; i += 1) {
    const st = rawSteps[i];
    if (!st || typeof st !== 'object') continue;
    const td = st.taskDetails;
    if (!td || typeof td !== 'object') continue;
    if (isRawStepComplete(st)) continue;
    if (isDaemonBackgroundTaskStep(st)) continue;

    const stepId = getStepStableId(st, i);
    const id = String(td.id || '').trim();
    const dedupeKey = id || `step:${stepId}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const info = summarizeToolCall(null, st);
    const tdTitle = cleanTaskStepTitle(td.title, 60);
    const tdDesc = cleanTaskStepTitle(td.description, 52);
    const title = tdTitle || info.detail || tdDesc || '';
    const startedAtMs =
      getRawStepStartMs(st) || parseIsoMs(td.movedToBackgroundAt) || 0;
    tasks.push({
      step: st,
      stepId,
      id,
      toolName: info.toolName || 'run_command',
      title,
      startedAtMs,
    });
  }
  return tasks;
}

function buildBackgroundTasksActivity(activeBgTasks, fallbackStartMs = 0) {
  const primary = activeBgTasks[activeBgTasks.length - 1];
  const isTimer = primary.toolName === 'schedule';
  const actionKey = isTimer ? 'schedule' : 'background_task';
  const label = isTimer ? '定时任务' : '后台任务';
  const detail =
    activeBgTasks.length > 1
      ? primary.title
        ? `${primary.title} (+${activeBgTasks.length - 1})`
        : `+${activeBgTasks.length}`
      : primary.title || '';
  const startedAtMs = primary.startedAtMs || Math.floor(fallbackStartMs || 0);
  const idSig = activeBgTasks.map((t) => t.id || t.stepId).join(',');
  return {
    phase: 'tool',
    toolName: primary.toolName || 'run_command',
    actionKey,
    waitingApproval: false,
    detailKey: '',
    label,
    detail,
    stepProgress: activeBgTasks.length > 1 ? String(activeBgTasks.length) : '',
    startedAtMs,
    signature: `bg-task:${idSig}:${detail}`,
  };
}

export function extractLiveActivity(rawSteps = [], isRunning = false, fallbackStartMs = 0) {
  if (!isRunning) return null;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    const startMs = Math.floor(fallbackStartMs || 0);
    return {
      phase: 'thinking',
      actionKey: 'thinking',
      waitingApproval: false,
      detailKey: '',
      label: '推理中',
      detail: '',
      stepProgress: '',
      startedAtMs: startMs,
      signature: `init:0`,
    };
  }

  const hasBracketPrefix = (text) => /^\[\d+\s*\/\s*\d+\]/.test(String(text || '').trim());

  let lastPlannerIdx = -1;
  let lastUserIdx = -1;
  let lastCheckpointIdx = -1;
  for (let i = rawSteps.length - 1; i >= 0; i--) {
    const st = rawSteps[i];
    const t = String(st?.type || '').toUpperCase();
    if (lastCheckpointIdx === -1 && isCheckpointStep(st)) {
      lastCheckpointIdx = i;
    }
    if (lastPlannerIdx === -1 && isPlannerStep(st)) {
      lastPlannerIdx = i;
    }
    if (lastUserIdx === -1 && t.includes('USER_INPUT')) {
      lastUserIdx = i;
    }
    if (lastPlannerIdx !== -1 && lastUserIdx !== -1 && lastCheckpointIdx !== -1) break;
  }

  // 忽略末尾已完成的辅助元数据步骤（如 MEMENTO / EPHEMERAL_MESSAGE），避免掩盖正在运行或刚完成的压缩/工具步骤
  let lastIdx = rawSteps.length - 1;
  while (lastIdx > 0 && isAuxiliaryMetaStep(rawSteps[lastIdx]) && isRawStepComplete(rawSteps[lastIdx])) {
    lastIdx--;
  }
  const lastStep = rawSteps[lastIdx];
  const lastStepId = getStepStableId(lastStep, lastIdx);
  const lastComplete = isRawStepComplete(lastStep);
  const taskSteps = extractLatestTaskSteps(rawSteps, lastUserIdx >= 0 ? lastUserIdx + 1 : 0);
  const activeBgTasks = extractActiveBackgroundTasks(rawSteps);

  const resolveActivity = () => {
  // 情况 A：最后一个有效步骤本身尚未完成（正在流式生成、正在上下文压缩或正在执行工具）
  if (!lastComplete) {
    if (
      lastStep?.taskDetails &&
      typeof lastStep.taskDetails === 'object' &&
      !isDaemonBackgroundTaskStep(lastStep) &&
      activeBgTasks.length > 0
    ) {
      return buildBackgroundTasksActivity(activeBgTasks, fallbackStartMs);
    }
    const prevStepEndMs =
      lastIdx > 0
        ? getRawStepFinishMs(rawSteps[lastIdx - 1]) || getRawStepEndMs(rawSteps[lastIdx - 1])
        : 0;
    const startMs =
      getRawStepStartMs(lastStep) || prevStepEndMs || Math.floor(fallbackStartMs || 0);

    if (isCheckpointStep(lastStep)) {
      return {
        phase: 'compacting',
        actionKey: 'compacting',
        waitingApproval: false,
        detailKey: '',
        label: '上下文压缩',
        detail: '',
        stepProgress: '',
        startedAtMs: startMs,
        signature: `compacting:${lastStepId}`,
      };
    }

    if (isPlannerStep(lastStep)) {
      const tools = getStepPlannerToolCalls(lastStep);
      const respText = getStepResponseText(lastStep);
      const thinkText = getStepThinkingText(lastStep);

      if (tools.length > 0) {
        const activeTool = tools[tools.length - 1];
        const info = summarizeToolCall(activeTool, lastStep);
        const stepProgress =
          tools.length > 1 && !hasBracketPrefix(info.detail) ? `${tools.length}/${tools.length}` : '';
        const phase = info.isAskUser || info.isSwarmWait ? 'waiting' : 'tool';
        return {
          phase,
          toolName: info.toolName,
          actionKey: info.actionKey,
          waitingApproval: false,
          detailKey: '',
          label: info.label,
          detail: info.detail,
          stepProgress,
          startedAtMs: startMs,
          signature: `planner-tool:${lastStepId}:${tools.length}:${info.actionKey}:${info.detail}`,
        };
      }

      if (respText.length > 0) {
        const snippet = cleanSingleLineSnippet(respText, 52, true);
        return {
          phase: 'responding',
          actionKey: 'responding',
          waitingApproval: false,
          detailKey: '',
          label: '正在输出回复',
          detail: snippet,
          stepProgress: '',
          startedAtMs: startMs,
          signature: `responding:${lastStepId}:${snippet}`,
        };
      }

      if (thinkText.length > 0) {
        const snippet = cleanSingleLineSnippet(thinkText, 52, true);
        return {
          phase: 'thinking',
          actionKey: 'thinking',
          waitingApproval: false,
          detailKey: '',
          label: '推理中',
          detail: snippet,
          stepProgress: '',
          startedAtMs: startMs,
          signature: `thinking:${lastStepId}:${snippet}`,
        };
      }

      return {
        phase: 'thinking',
        actionKey: 'thinking',
        waitingApproval: false,
        detailKey: '',
        label: '推理中',
        detail: '',
        stepProgress: '',
        startedAtMs: startMs,
        signature: `waiting-ttft:${lastStepId}`,
      };
    }

    // 末尾是未完成的工具执行步骤（仅关联压缩边界之后的最近一轮 PLANNER_RESPONSE）
    let matchedPlannerTool = null;
    let stepProgress = '';
    if (lastPlannerIdx >= 0 && lastPlannerIdx > lastUserIdx && lastPlannerIdx > lastCheckpointIdx) {
      const pTools = getStepPlannerToolCalls(rawSteps[lastPlannerIdx]);
      const toolStepsAfterPlanner = [];
      for (let k = lastPlannerIdx + 1; k <= lastIdx; k++) {
        const kt = String(rawSteps[k]?.type || '').toUpperCase();
        if (!kt.includes('CHECKPOINT') && !kt.includes('MEMENTO') && !kt.includes('EPHEMERAL')) {
          toolStepsAfterPlanner.push(rawSteps[k]);
        }
      }
      const toolIdx = toolStepsAfterPlanner.length - 1;
      if (toolIdx >= 0 && toolIdx < pTools.length) {
        matchedPlannerTool = pTools[toolIdx];
        if (pTools.length > 1) {
          stepProgress = `${toolIdx + 1}/${pTools.length}`;
        }
      }
    }

    const info = summarizeToolCall(matchedPlannerTool, lastStep);
    if (hasBracketPrefix(info.detail)) {
      stepProgress = '';
    }
    const waiting = isWaitingStepStatus(lastStep?.status) || info.isAskUser || Boolean(info.isSwarmWait);
    const waitingApproval = Boolean(waiting && !info.isAskUser && !info.isSwarmWait);
    const resolvedStartMs = startMs || prevStepEndMs || 0;
    const label = waitingApproval ? `等待确认 · ${info.label}` : info.label;

    return {
      phase: waiting ? 'waiting' : 'tool',
      toolName: info.toolName,
      actionKey: info.actionKey,
      waitingApproval,
      detailKey: '',
      label,
      detail: info.detail,
      stepProgress,
      startedAtMs: resolvedStartMs,
      signature: `step-run:${lastStepId}:${waiting}:${info.actionKey}:${stepProgress}:${info.detail}`,
    };
  }

  // 情况 A2：最新关键里程碑是已完成态 (DONE) 的上下文压缩步骤（如 transcript.jsonl 写入的 CHECKPOINT
  // 或 RPC 压缩刚完成正组装压缩后上下文准备下一轮推理），严禁穿透回溯到压缩前的旧工具操作
  if (lastCheckpointIdx >= 0 && lastCheckpointIdx > lastPlannerIdx && lastCheckpointIdx > lastUserIdx) {
    let hasPostCheckpointToolStep = false;
    for (let k = lastCheckpointIdx + 1; k <= lastIdx; k++) {
      const kt = String(rawSteps[k]?.type || '').toUpperCase();
      if (
        !isCheckpointStep(rawSteps[k]) &&
        !isAuxiliaryMetaStep(rawSteps[k]) &&
        !kt.includes('GENERIC') &&
        !kt.includes('SYSTEM')
      ) {
        hasPostCheckpointToolStep = true;
        break;
      }
    }
    if (!hasPostCheckpointToolStep) {
      const cpStep = rawSteps[lastCheckpointIdx];
      const cpStepId = getStepStableId(cpStep, lastCheckpointIdx);
      const prevBeforeCpMs =
        lastCheckpointIdx > 0
          ? getRawStepFinishMs(rawSteps[lastCheckpointIdx - 1]) ||
            getRawStepEndMs(rawSteps[lastCheckpointIdx - 1])
          : 0;
      const cpFinishMs = getRawStepFinishMs(cpStep);
      const cpStartMs =
        cpFinishMs ||
        getRawStepStartMs(cpStep) ||
        prevBeforeCpMs ||
        Math.floor(fallbackStartMs || 0);
      return {
        phase: 'compacting',
        actionKey: 'compacting',
        waitingApproval: false,
        detailKey: cpFinishMs > 0 ? 'compaction_resuming' : '',
        label: '上下文压缩',
        detail: cpFinishMs > 0 ? '已完成压缩，正在恢复推理' : '',
        stepProgress: '',
        startedAtMs: cpStartMs,
        signature: cpFinishMs > 0 ? `compacting-done:${cpStepId}` : `compacting:${cpStepId}`,
      };
    }
  }

  // 情况 B：末尾步骤已是完成态 (DONE)，但整个会话仍处于 RUNNING 状态（仅在压缩边界之后匹配上一轮 PLANNER_RESPONSE）
  if (lastPlannerIdx >= 0 && lastPlannerIdx > lastUserIdx && lastPlannerIdx > lastCheckpointIdx) {
    const plannerStep = rawSteps[lastPlannerIdx];
    const plannerStepId = getStepStableId(plannerStep, lastPlannerIdx);
    const pTools = getStepPlannerToolCalls(plannerStep);
    const toolStepsAfterPlanner = [];
    for (let k = lastPlannerIdx + 1; k <= lastIdx; k++) {
      const kt = String(rawSteps[k]?.type || '').toUpperCase();
      if (!kt.includes('CHECKPOINT') && !kt.includes('MEMENTO') && !kt.includes('EPHEMERAL')) {
        toolStepsAfterPlanner.push(rawSteps[k]);
      }
    }
    const completedAfterPlanner = toolStepsAfterPlanner.length;

    // B1：上一轮 PLANNER_RESPONSE 发出的 N 个工具调用尚有未落盘完成的项 (completedAfterPlanner < N)
    if (pTools.length > 0 && completedAfterPlanner < pTools.length) {
      const currentTool = pTools[completedAfterPlanner];
      const info = summarizeToolCall(currentTool, null);
      const stepProgress =
        pTools.length > 1 && !hasBracketPrefix(info.detail)
          ? `${completedAfterPlanner + 1}/${pTools.length}`
          : '';
      // 优先采用上一已完成步骤的真实完成时刻，若为 transcript.jsonl 无完成时间戳则回退至步骤创建时刻
      const startMs =
        getRawStepFinishMs(lastStep) ||
        getRawStepFinishMs(plannerStep) ||
        getRawStepEndMs(lastStep) ||
        getRawStepEndMs(plannerStep) ||
        0;
      const phase = info.isAskUser || info.isSwarmWait ? 'waiting' : 'tool';

      return {
        phase,
        toolName: info.toolName,
        actionKey: info.actionKey,
        waitingApproval: false,
        detailKey: '',
        label: info.label,
        detail: info.detail,
        stepProgress,
        startedAtMs: startMs,
        signature: `pending-tool:${plannerStepId}:${completedAfterPlanner}:${info.actionKey}:${stepProgress}:${info.detail}`,
      };
    }

    // B1.5：若存在尚未完成的后台任务（如模型已结束本轮回复等待 run_command / schedule 完成），优先展示后台任务状态
    if (activeBgTasks.length > 0) {
      return buildBackgroundTasksActivity(activeBgTasks, fallbackStartMs);
    }

    // B2：上一轮发出的工具已全部执行完毕，按各自对应的工具完成步骤提取目标文件/命令
    if (pTools.length > 0 && completedAfterPlanner >= pTools.length) {
      const infos = pTools.map((t, idx) =>
        summarizeToolCall(t, toolStepsAfterPlanner[idx] || lastStep)
      );
      const swarmWaitInfo = infos.find((x) => x.isSwarmWait);
      if (swarmWaitInfo) {
        const startMs = getRawStepFinishMs(lastStep) || getRawStepEndMs(lastStep) || 0;
        return {
          phase: 'waiting',
          toolName: swarmWaitInfo.toolName,
          actionKey: swarmWaitInfo.actionKey,
          waitingApproval: false,
          detailKey: '',
          label: swarmWaitInfo.label,
          detail: swarmWaitInfo.detail,
          stepProgress: '',
          startedAtMs: startMs,
          signature: `swarm-wait:${lastStepId}:${swarmWaitInfo.detail}`,
        };
      }
      const lastToolInfo = infos[infos.length - 1];
      const allSameLabel = infos.every((x) => x.actionKey === lastToolInfo.actionKey);
      const detailsList = infos.map((x) => x.detail).filter(Boolean);
      const combinedDetail =
        infos.length > 1 && allSameLabel
          ? cleanSingleLineSnippet(detailsList.join(', '), 64)
          : lastToolInfo.detail || cleanSingleLineSnippet(detailsList.join(', '), 64);
      const stepProgress =
        pTools.length > 1 && !hasBracketPrefix(combinedDetail)
          ? `${pTools.length}/${pTools.length}`
          : '';
      const startMs = getRawStepFinishMs(lastStep) || getRawStepEndMs(lastStep) || 0;
      return {
        phase: 'thinking',
        toolName: lastToolInfo.toolName,
        actionKey: lastToolInfo.actionKey,
        waitingApproval: false,
        detailKey: '',
        label: lastToolInfo.label,
        detail: combinedDetail,
        stepProgress,
        startedAtMs: startMs,
        signature: `post-tool-think:${lastStepId}:${lastToolInfo.actionKey}:${combinedDetail}`,
      };
    }

    // B2.5：Connect RPC / SQLite 轨迹中工具作为独立步骤存在（plannerResponse.toolCalls 为空）时，直接提取最后一个工具步骤的目标文件/命令
    if (lastIdx > lastPlannerIdx) {
      const stepTypeUpper = String(lastStep?.type || '').toUpperCase();
      const hasStepToolMeta = Boolean(lastStep?.metadata?.toolCall?.name);
      if (!stepTypeUpper.includes('USER_INPUT') && (!stepTypeUpper.includes('GENERIC') || hasStepToolMeta)) {
        const lastInfo = summarizeToolCall(null, lastStep);
        if (lastInfo.toolName !== 'tool' || lastInfo.detail) {
          const startMs = getRawStepFinishMs(lastStep) || getRawStepEndMs(lastStep) || 0;
          if (lastInfo.isSwarmWait) {
            return {
              phase: 'waiting',
              toolName: lastInfo.toolName,
              actionKey: lastInfo.actionKey,
              waitingApproval: false,
              detailKey: '',
              label: lastInfo.label,
              detail: lastInfo.detail,
              stepProgress: '',
              startedAtMs: startMs,
              signature: `swarm-wait:${lastStepId}:${lastInfo.detail}`,
            };
          }
          return {
            phase: 'thinking',
            toolName: lastInfo.toolName,
            actionKey: lastInfo.actionKey,
            waitingApproval: false,
            detailKey: '',
            label: lastInfo.label,
            detail: lastInfo.detail,
            stepProgress: '',
            startedAtMs: startMs,
            signature: `post-step-tool:${lastStepId}:${lastInfo.actionKey}:${lastInfo.detail}`,
          };
        }
      }
    }

    // B3：末尾即为无工具调用的 PLANNER_RESPONSE（但会话仍处于 RUNNING），展示最新回复或思考摘要
    if (lastPlannerIdx === lastIdx) {
      const respText = getStepResponseText(plannerStep);
      const thinkText = getStepThinkingText(plannerStep);
      const startMs = getRawStepFinishMs(plannerStep) || getRawStepStartMs(plannerStep) || 0;
      if (respText.length > 0) {
        const snippet = cleanSingleLineSnippet(respText, 52, true);
        if (snippet) {
          return {
            phase: 'responding',
            actionKey: 'responding',
            waitingApproval: false,
            detailKey: '',
            label: '正在输出回复',
            detail: snippet,
            stepProgress: '',
            startedAtMs: startMs,
            signature: `responding-done:${lastStepId}:${snippet}`,
          };
        }
      }
      if (thinkText.length > 0) {
        const snippet = cleanSingleLineSnippet(thinkText, 52, true);
        if (snippet) {
          return {
            phase: 'thinking',
            actionKey: 'thinking',
            waitingApproval: false,
            detailKey: '',
            label: '推理中',
            detail: snippet,
            stepProgress: '',
            startedAtMs: startMs,
            signature: `thinking-done:${lastStepId}:${snippet}`,
          };
        }
      }
    }
  }

  // B4：末尾是 USER_INPUT 或普通完成步骤（若仍有未完成后台任务，优先保留后台任务跟踪）
  if (activeBgTasks.length > 0) {
    return buildBackgroundTasksActivity(activeBgTasks, fallbackStartMs);
  }
  const startMs = getRawStepFinishMs(lastStep) || getRawStepStartMs(lastStep) || 0;
  return {
    phase: 'thinking',
    actionKey: 'thinking',
    waitingApproval: false,
    detailKey: '',
    label: '推理中',
    detail: '',
    stepProgress: '',
    startedAtMs: startMs,
    signature: `post-step-think:${lastStepId}`,
  };
  };

  const activity = resolveActivity();
  return taskSteps ? { ...activity, taskSteps } : activity;
}

/**
 * 识别并规范化蜂群（Native Swarm）工蜂节点的身份信息，剥离冗余的 `Swarm Worker (<name>)` 包裹。
 *
 * @param {{ role?: string, typeName?: string, agentScriptName?: string, memberName?: string }} [input={}]
 * @returns {{ isSwarmWorker: boolean, memberName: string, isMonitor: boolean, isNarrator: boolean, isAuxiliary: boolean }}
 */
export function parseSwarmWorkerRole(input = {}) {
  const rawRole = String(input?.role || '').trim();
  const rawType = String(input?.typeName || '').trim().toLowerCase();
  const rawScript = String(input?.agentScriptName || '').trim();
  const explicitMember = String(input?.memberName || '').trim();

  const wrapperMatch = rawRole.match(/^Swarm\s+Worker\s*\(([^)]+)\)\s*$/i);
  const isSwarmWorker = Boolean(
    explicitMember || wrapperMatch || rawType === 'worker' || rawType === 'swarm_worker'
  );
  if (!isSwarmWorker) {
    return {
      isSwarmWorker: false,
      memberName: '',
      isMonitor: false,
      isNarrator: false,
      isAuxiliary: false,
    };
  }

  const candidate =
    explicitMember ||
    (wrapperMatch ? wrapperMatch[1] : '') ||
    rawScript ||
    (rawRole.toLowerCase() !== 'worker' && rawRole.toLowerCase() !== 'swarm worker' ? rawRole : '');
  const memberName = String(candidate || '').replace(/^@+/, '').trim();
  const isMonitor = /^monitor(?:-\d+)?$/i.test(memberName);
  const isNarrator = /^narrator(?:-\d+)?$/i.test(memberName);
  return {
    isSwarmWorker: true,
    memberName,
    isMonitor,
    isNarrator,
    isAuxiliary: isMonitor || isNarrator,
  };
}

/**
 * 判断原始轨迹步骤是否已调用 `swarm_wait` 进入留言板待命状态（且后续尚未收到新的用户提问或系统唤醒消息）。
 *
 * @param {Array<object>} [rawSteps=[]]
 * @returns {boolean}
 */
export function isParkedOnSwarmWait(rawSteps = []) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return false;
  let lastIdx = rawSteps.length - 1;
  while (lastIdx > 0 && isAuxiliaryMetaStep(rawSteps[lastIdx]) && isRawStepComplete(rawSteps[lastIdx])) {
    lastIdx--;
  }
  let lastPlannerIdx = -1;
  for (let i = lastIdx; i >= 0; i--) {
    const st = rawSteps[i];
    const t = String(st?.type || '').trim().toUpperCase();
    if (t.includes('USER_INPUT') || t.includes('SYSTEM_MESSAGE') || isCheckpointStep(st)) {
      return false;
    }
    if (isPlannerStep(st)) {
      lastPlannerIdx = i;
      break;
    }
  }
  if (lastPlannerIdx < 0) return false;

  const pTools = getStepPlannerToolCalls(rawSteps[lastPlannerIdx]);
  if (
    pTools.some((tc) => {
      const n = String(tc?.name || tc?.toolName || tc?.function?.name || '')
        .trim()
        .toLowerCase()
        .replace(/^default_api:/, '');
      return n === 'swarm_wait';
    })
  ) {
    return true;
  }

  for (let k = lastPlannerIdx + 1; k <= lastIdx; k++) {
    const st = rawSteps[k];
    const toolName = String(st?.metadata?.toolCall?.name || '')
      .trim()
      .toLowerCase()
      .replace(/^default_api:/, '');
    if (toolName === 'swarm_wait') return true;
    const rawContent = String(st?.content || '').trim();
    if (/Waiting for a message that calls on you|Waiting for any message posted after/i.test(rawContent)) {
      return true;
    }
  }
  return false;
}

function parseSwarmToolArgs(rawToolCall) {
  if (!rawToolCall || typeof rawToolCall !== 'object') return null;
  const direct = rawToolCall.args || rawToolCall.arguments;
  if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
    return direct;
  }
  const rawJson =
    typeof rawToolCall.argumentsJson === 'string'
      ? rawToolCall.argumentsJson
      : typeof direct === 'string'
        ? direct
        : typeof rawToolCall.function?.arguments === 'string'
          ? rawToolCall.function.arguments
          : '';
  if (!rawJson.trim()) return null;
  try {
    const parsed = JSON.parse(rawJson);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeSwarmToolName(rawToolCall) {
  return String(
    rawToolCall?.name || rawToolCall?.toolName || rawToolCall?.function?.name || ''
  )
    .trim()
    .toLowerCase()
    .replace(/^default_api:/, '');
}

function isSwarmStepCompletedSuccess(step) {
  const st = typeof step?.status === 'string' ? step.status.trim().toUpperCase() : '';
  if (st) {
    if (!LIVE_TERMINAL_STATUSES.has(st)) {
      return false;
    }
    if (st.includes('ERROR') || st.includes('CANCEL') || st.includes('FAIL')) {
      return false;
    }
  }
  const tcSt =
    typeof step?.metadata?.toolCall?.status === 'string'
      ? step.metadata.toolCall.status.trim().toUpperCase()
      : '';
  if (tcSt) {
    if (
      tcSt.includes('ERROR') ||
      tcSt.includes('CANCEL') ||
      tcSt.includes('FAIL') ||
      /(?:WAIT|PEND|RUN|GENERAT|IN_PROGRESS|STREAM)/i.test(tcSt)
    ) {
      return false;
    }
  }
  return true;
}

function extractSwarmCallIntent(rawToolCall) {
  const args = parseSwarmToolArgs(rawToolCall);
  if (!args || typeof args.action !== 'string') return null;
  const action = args.action.trim().toLowerCase();
  if (action === 'title') {
    if (typeof args.title !== 'string') return null;
    const nextTitle = args.title.trim();
    if (!nextTitle) return null;
    return { action: 'title', value: nextTitle, sig: `title:${nextTitle}` };
  }
  if (action === 'kill') {
    if (typeof args.name !== 'string') return null;
    const member = args.name.trim().replace(/^@+/, '').toLowerCase();
    if (!member) return null;
    return { action: 'kill', value: member, sig: `kill:${member}` };
  }
  return null;
}

/**
 * 从原始轨迹 RPC 步骤中提取 Native Swarm 元数据（纯 RPC 解析，无需读取远端磁盘 `members.json`）：
 * - `title`：最后一次成功调用 `swarm(action: "title")` 设置的蜂群标题；
 * - `killedMembers`：被 `swarm(action: "kill")` 终止的工蜂成员名（小写去 `@`）及其终止时间戳映射。
 *
 * @param {Array<object>} [rawSteps=[]]
 * @returns {{ title?: string, killedMembers?: Record<string, number> } | null}
 */
export function extractSwarmMetaFromSteps(rawSteps = []) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return null;

  const executedToolCallIds = new Set();
  for (const st of rawSteps) {
    const tc = st?.metadata?.toolCall;
    if (!tc || normalizeSwarmToolName(tc) !== 'swarm') continue;
    const tcId = String(tc.id || tc.toolCallId || '').trim();
    if (tcId) {
      executedToolCallIds.add(tcId);
    }
  }

  let title = '';
  const killedMap = new Map();

  const applyIntent = (intent, stepMs) => {
    if (!intent) return;
    if (intent.action === 'title') {
      title = intent.value;
    } else if (intent.action === 'kill') {
      const prevMs = killedMap.get(intent.value);
      killedMap.set(intent.value, prevMs === undefined ? stepMs : Math.max(prevMs, stepMs));
    }
  };

  for (let i = 0; i < rawSteps.length; i++) {
    const st = rawSteps[i];
    if (!st || typeof st !== 'object') continue;
    const stepMs =
      parseIsoMs(st?.metadata?.completedAt || st?.metadata?.createdAt || st?.created_at) || 0;

    const execTc = st?.metadata?.toolCall;
    if (execTc && normalizeSwarmToolName(execTc) === 'swarm') {
      if (isSwarmStepCompletedSuccess(st)) {
        applyIntent(extractSwarmCallIntent(execTc), stepMs);
      }
      continue;
    }

    if (!isSwarmStepCompletedSuccess(st)) continue;
    const plannerCalls = getStepPlannerToolCalls(st);
    if (plannerCalls.length === 0) continue;

    // 收集同一轮次内无 toolCall.id 的执行步骤签名，防止失败或进行中的无 ID 执行步骤回落误触发 planner 提案
    let turnIdlessExecCounts = null;
    for (const tc of plannerCalls) {
      if (normalizeSwarmToolName(tc) !== 'swarm') continue;
      const tcId = String(tc?.id || tc?.toolCallId || '').trim();
      if (tcId && executedToolCallIds.has(tcId)) {
        continue;
      }
      const intent = extractSwarmCallIntent(tc);
      if (!intent) continue;
      if (!tcId) {
        if (!turnIdlessExecCounts) {
          turnIdlessExecCounts = new Map();
          for (let j = i + 1; j < rawSteps.length; j++) {
            const nextSt = rawSteps[j];
            if (!nextSt || typeof nextSt !== 'object') continue;
            const nt = String(nextSt.type || '').trim().toUpperCase();
            if (
              isPlannerStep(nextSt) ||
              nt.includes('USER_INPUT') ||
              nt.includes('SYSTEM_MESSAGE') ||
              isCheckpointStep(nextSt)
            ) {
              break;
            }
            const nextExecTc = nextSt?.metadata?.toolCall;
            if (!nextExecTc || normalizeSwarmToolName(nextExecTc) !== 'swarm') continue;
            const nextExecId = String(nextExecTc.id || nextExecTc.toolCallId || '').trim();
            if (nextExecId) continue;
            const nextIntent = extractSwarmCallIntent(nextExecTc);
            if (!nextIntent) continue;
            turnIdlessExecCounts.set(
              nextIntent.sig,
              (turnIdlessExecCounts.get(nextIntent.sig) || 0) + 1
            );
          }
        }
        const matchedCount = turnIdlessExecCounts.get(intent.sig) || 0;
        if (matchedCount > 0) {
          turnIdlessExecCounts.set(intent.sig, matchedCount - 1);
          continue;
        }
      }
      applyIntent(intent, stepMs);
    }
  }

  if (!title && killedMap.size === 0) return null;
  let killedMembers = null;
  if (killedMap.size > 0) {
    killedMembers = {};
    for (const [member, killMs] of killedMap.entries()) {
      Object.defineProperty(killedMembers, member, {
        value: killMs,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return {
    ...(title ? { title } : {}),
    ...(killedMembers ? { killedMembers } : {}),
  };
}


