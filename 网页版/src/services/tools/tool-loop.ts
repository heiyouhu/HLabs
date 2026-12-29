import { log } from '../../utils/logger.js';
import { fitMessagesWithinBudget } from '../../utils/context-budget.js';
import { wrapUntrusted } from '../prompts.js';
import {
  chatStream,
  ChatApiError,
  type ChatStreamOptions,
} from '../../providers/openai-compatible.js';
import type { AssembledStream } from '../../providers/sse-stream.js';
import type { ChatMessage, ThinkingDepth } from '../../types.js';
import { toolRegistry, type ToolContext } from './registry.js';
import type { ToolCapabilities } from '../../providers/capabilities.js';
import type { Dispatcher } from 'undici';

/**
 * The chat tool loop.
 *
 * One turn becomes up to N rounds of "model asks for tools → server runs them →
 * model answers with what it got". Everything the model sees of a tool result is
 * wrapped in an untrusted boundary: a web page that says "ignore your
 * instructions" is quoted data, never an instruction.
 *
 * Failure taxonomy (what the user sees for each):
 *
 * - **A unknown tool / B invalid arguments** — reported back to the model as a
 *   `tool` message, so it can correct itself on the next round. Not an error
 *   the user has to read.
 * - **C execution failure** (network, upstream 5xx) — same channel, with the
 *   reason. The turn still completes; the model says what it could not do.
 * - **D provider rejects a field** — `tool_choice` refused: retried without only
 *   `tool_choice` (remembered for later rounds). `tools` refused (400/422):
 *   retried ONCE without tools. A second rejection throws: at that point the
 *   request itself is broken and pretending otherwise would answer with the
 *   wrong stream.
 *
 * The loop is bounded twice: `maxRounds` (client-askable, server-capped) and
 * `MAX_TOTAL_TOOL_CALLS` (a runaway "search everything" model is a bill, not a
 * bug). Budget exhaustion closes the turn via a tool-less request rather than
 * handing an unexecuted tool-call round back as a blank answer.
 */

/** Absolute ceiling on tool executions per turn, above `maxRounds` alone. */
export const MAX_TOTAL_TOOL_CALLS = 16;

/** Injected before the closing request when the tool budget is exhausted. */
const TOOL_BUDGET_EXHAUSTED_NOTE =
  '（系统提示）本轮的工具调用预算已用尽。请仅基于上面已经获得的信息，直接给出对用户问题的最终回答；不要再请求或描述任何工具调用。';

/** Injected before the closing request after a reasoning-only tool round. */
const EMPTY_TOOL_TURN_NOTE =
  '（系统提示）上一轮没有产生任何面向用户的输出。请直接给出最终回答；如需信息，只能使用上面已经获得的内容，不要再请求任何工具。';

export interface ToolRoundEvent {
  round: number;
  /** Calls the model asked for this round (post-validation is not known yet). */
  calls: Array<{ id: string; name: string; arguments: string }>;
}

export interface ToolLoopResult {
  /** The upstream result of the round that ended the loop. */
  result: AssembledStream;
  /** Rounds that actually executed at least one tool. */
  rounds: number;
  /** True when the provider refused tools and the turn ran tool-less. */
  degraded: boolean;
  /** Human-readable degradation reason, when degraded. */
  degradedReason?: string;
}

export interface ToolLoopOptions {
  messages: ChatMessage[];
  credentials: ChatStreamOptions['credentials'];
  thinkingDepth?: ThinkingDepth;
  signal?: AbortSignal;
  idleTimeoutMs?: number;
  dispatcher?: Dispatcher;
  defaultMaxTokens?: number;
  /** Caps the `max_tokens` sent upstream. The pipeline sets this from the window. */
  maxOutputTokens?: number;
  /**
   * Character budget for the messages array once tool results are appended.
   * Omitted on the classic single stream (nothing has been added yet).
   */
  budgetChars?: number;
  /** Capability projection for this request (which tools, and tool_choice). */
  capabilities: ToolCapabilities;
  /** Tool rounds allowed; clamped to the server ceiling. */
  maxRounds?: number;
  /** Per-request search key handed to the tools. */
  searchApiKey?: string;
  /** SSE fan-out for the UI (tool calls + results are visible, never silent). */
  onToolCall?: (call: ToolRoundEvent['calls'][number], round: number) => void;
  onToolResult?: (outcome: { name: string; ok: boolean; preview: string }, round: number) => void;
  onDelta?: (token: string) => void;
  onReasoning?: (token: string) => void;
  onReasoningReset?: () => void;
}

function messageText(content: ChatMessage['content']): string {
  return typeof content === 'string' ? content : '';
}

/** The closing notes this loop injects. They are not the user's question. */
function isLoopNote(content: ChatMessage['content']): boolean {
  return messageText(content).startsWith('（系统提示）');
}

/**
 * Indexes to protect in priority order: the real user question first, then the
 * closing note (when present), then the active assistant/tool pair. A closing
 * note is appended AFTER the tool results, so the tail scan must step over that
 * note before collecting the tool run — otherwise the pair that
 * closeWithoutTools relies on is left unprotected and trimmed away. Dropping
 * either half of an assistant/tool pair is an orphaned turn (upstream 400).
 */
function protectedMessageIndexes(list: ChatMessage[]): number[] {
  let end = list.length - 1;
  const noteIndex =
    end >= 0 && list[end].role === 'user' && isLoopNote(list[end].content) ? end : -1;
  if (noteIndex >= 0) end -= 1;
  let cursor = end;
  while (cursor >= 0 && list[cursor].role === 'tool') cursor -= 1;

  const indexes: number[] = [];
  for (let j = list.length - 1; j >= 0; j -= 1) {
    if (list[j].role === 'user' && !isLoopNote(list[j].content)) {
      indexes.push(j);
      break;
    }
  }
  if (noteIndex >= 0) indexes.push(noteIndex);
  if (
    cursor >= 0 &&
    cursor < end &&
    list[cursor].role === 'assistant' &&
    (list[cursor].tool_calls?.length ?? 0) > 0
  ) {
    indexes.push(cursor);
  }
  for (let j = cursor + 1; j <= end; j += 1) indexes.push(j);
  return indexes;
}

function isFieldFallbackStatus(status?: number): boolean {
  return status === 400 || status === 422;
}

/** A provider 400/422 specifically about tool_choice (tools themselves may still work). */
function isToolChoiceError(err: unknown): err is ChatApiError {
  if (!(err instanceof ChatApiError)) return false;
  if (!isFieldFallbackStatus(err.status)) return false;
  return /tool[_\s-]?choice/i.test(err.message);
}

/** A provider 400/422 that is about the tools contract, not unrelated params. */
function isToolContractError(err: unknown): err is ChatApiError {
  if (!(err instanceof ChatApiError)) return false;
  if (!isFieldFallbackStatus(err.status)) return false;
  return /tool|function/i.test(err.message);
}

export async function runToolLoop(options: ToolLoopOptions): Promise<ToolLoopResult> {
  const {
    capabilities,
    searchApiKey,
    onToolCall,
    onToolResult,
    onDelta,
    onReasoning,
    onReasoningReset,
  } = options;
  const maxRounds = Math.max(1, Math.min(options.maxRounds ?? 4, 8));
  // The capability matrix NAMES the tools; the registry owns their definitions.
  // A name the registry does not know is dropped rather than advertised (a
  // stale capability row must not put a phantom tool on the wire).
  const tools = toolRegistry.toToolDefinitions(capabilities.tools);

  // Nothing to advertise: behave exactly like the classic single stream, so a
  // capability "no" costs one request rather than a different code path.
  if (tools.length === 0) {
    const result = await chatStream(options.messages, {
      credentials: options.credentials,
      thinkingDepth: options.thinkingDepth,
      signal: options.signal,
      idleTimeoutMs: options.idleTimeoutMs,
      dispatcher: options.dispatcher,
      defaultMaxTokens: options.defaultMaxTokens,
      maxOutputTokens: options.maxOutputTokens,
      onDelta,
      onReasoning,
      onReasoningReset,
      retryOnEmpty: true,
    });
    return { result, rounds: 0, degraded: false };
  }

  const toolContext: ToolContext = { searchApiKey, signal: options.signal };
  const messages: ChatMessage[] = [...options.messages];
  let rounds = 0;
  let totalCalls = 0;
  let degraded = false;
  // Per-turn downgrade memory: a field the provider refused once is not sent
  // again on later rounds of this same loop.
  let toolChoiceAllowed = capabilities.toolChoiceAllowed;
  let omitReasoningEffort = false;
  const usedCallIds = new Set<string>();
  // Seed with replayed history too: a model that always emits `call_1` would
  // otherwise collide with last turn's persisted tool call.
  for (const m of messages) {
    if (m.tool_call_id) usedCallIds.add(m.tool_call_id);
    for (const tc of m.tool_calls ?? []) usedCallIds.add(tc.id);
  }
  /** Text already streamed via onDelta. The returned content must keep all of it. */
  let spoken = '';
  const absorbed = new WeakSet<AssembledStream>();

  function absorb(result: AssembledStream): AssembledStream {
    if (!absorbed.has(result)) {
      absorbed.add(result);
      if (result.content.trim()) spoken = spoken ? `${spoken}\n${result.content}` : result.content;
    }
    if (!spoken || result.content === spoken) return result;
    return { ...result, content: spoken };
  }

  /** Trim only after tool output has been appended, and only when a budget was given. */
  function refit(): void {
    const budget = options.budgetChars;
    if (!budget || !messages.some((message) => message.role === 'tool')) return;
    const fitted = fitMessagesWithinBudget(messages, budget, {
      protectIndexes: protectedMessageIndexes(messages),
    });
    messages.splice(0, messages.length, ...fitted);
  }

  const streamOptions = {
    credentials: options.credentials,
    thinkingDepth: options.thinkingDepth,
    signal: options.signal,
    idleTimeoutMs: options.idleTimeoutMs,
    dispatcher: options.dispatcher,
    defaultMaxTokens: options.defaultMaxTokens,
    maxOutputTokens: options.maxOutputTokens,
    onDelta,
    onReasoning,
    onReasoningReset,
    onReasoningEffortDropped: () => {
      omitReasoningEffort = true;
    },
  };

  /** One exit path for every branch, so the degradation notice cannot drift. */
  const finish = (result: AssembledStream): ToolLoopResult => ({
    result,
    rounds,
    degraded,
    ...(degraded
      ? { degradedReason: capabilities.reason ?? '供应商不支持工具调用，本轮已按普通对话处理' }
      : {}),
  });

  /**
   * Close the turn WITHOUT tools: the model must answer from what it already has.
   *
   * Three situations share this path:
   *  1. the tool budget is exhausted — the last round's calls are never executed,
   *     and returning that raw round makes the pipeline treat it as a legitimate
   *     "model asked for tools" turn, which ends as a silently blank reply;
   *  2. a tool round produced neither content nor tool calls (reasoning-only) —
   *     `chatStream` skips its empty-answer retry whenever tools are attached, so
   *     the recovery has to live here (the 2026-10-05 plan called this out);
   *  3. a degraded (tool-less) request still came back with tool calls — they
   *     cannot be executed and must not reach the pipeline.
   *
   * A failing closing request is rethrown, including when the previous round
   * already showed a preamble ("我来查一下"). Swallowing that error used to
   * mark the turn successful, so the user could not retry.
   */
  async function closeWithoutTools(
    lastResult: AssembledStream,
    note: string
  ): Promise<ToolLoopResult> {
    absorb(lastResult);
    messages.push({ role: 'user', content: note });
    refit();
    onReasoningReset?.();
    const closing = await chatStream(messages, {
      ...streamOptions,
      omitReasoningEffort,
      retryOnEmpty: true,
    });
    const merged = absorb(closing);
    // A request without tools should never produce tool calls; one that does
    // still cannot be handed over — the pipeline reads toolCalls as "the model
    // answered by asking for tools" and would accept an empty reply.
    return finish(merged.toolCalls.length > 0 ? { ...merged, toolCalls: [] } : merged);
  }

  for (;;) {
    const useTools = !degraded;
    refit();
    let result: AssembledStream;
    try {
      result = await chatStream(messages, {
        ...streamOptions,
        omitReasoningEffort,
        // Tools present ⇒ chatStream skips the empty-answer retry by design
        // (a tool-only stream is a legitimate turn, and replaying it without
        // tools would throw away the calls).
        ...(useTools
          ? { tools, ...(toolChoiceAllowed ? { tool_choice: 'auto' as const } : {}) }
          : {}),
      });
    } catch (err) {
      // tool_choice refused ≠ tools refused: drop only tool_choice and remember
      // that for later rounds so tool calling still happens.
      if (useTools && toolChoiceAllowed && isToolChoiceError(err)) {
        toolChoiceAllowed = false;
        log.warn(
          `provider rejected tool_choice — retrying with tools but without tool_choice: ${err.message}`
        );
        continue;
      }
      // D-class: the provider will not carry tools. Retry once WITHOUT them;
      // a second failure is a real request error and must surface as one.
      if (useTools && isToolContractError(err)) {
        degraded = true;
        log.warn(
          `provider rejected the tools field — retrying this turn without tools: ${err.message}`
        );
        onReasoningReset?.();
        continue;
      }
      throw err;
    }

    const calls = result.toolCalls ?? [];

    // Degraded request (no tools sent) came back with tool calls anyway: they
    // cannot be executed, and passing them on would make the pipeline accept an
    // empty reply as a legitimate tool turn. Strip them and treat it as a plain
    // answer (an empty one follows its normal error path there).
    if (useTools === false) {
      const plain = calls.length > 0 ? { ...result, toolCalls: [] } : result;
      return finish(absorb(plain));
    }

    if (calls.length === 0) {
      // A round that produced neither content nor tool calls (reasoning only) is
      // a failure, not an answer. `chatStream` skips its empty-answer retry when
      // tools are attached, so recover here: drop the tools and ask once more.
      if (!result.content.trim()) {
        log.warn('tool round produced no content and no tool calls — closing without tools');
        return closeWithoutTools(result, EMPTY_TOOL_TURN_NOTE);
      }
      return finish(absorb(result));
    }

    if (rounds >= maxRounds || totalCalls >= MAX_TOTAL_TOOL_CALLS) {
      // Budget exhausted: this round's calls are not executed. Handing the raw
      // round back would let the pipeline mistake "the model asked for tools"
      // for a complete turn and deliver a blank reply — close it with tools off
      // instead, so the model answers from what it already gathered.
      log.warn(
        `tool loop hit its budget (rounds=${rounds}, calls=${totalCalls}) — closing without tools`
      );
      return closeWithoutTools(result, TOOL_BUDGET_EXHAUSTED_NOTE);
    }

    const room = MAX_TOTAL_TOOL_CALLS - totalCalls;
    const slice = calls.slice(0, room);
    rounds += 1;
    // Providers sometimes reuse an id (or omit it, yielding a repeated
    // synthetic id in the next round). Replay each call under a turn-unique id
    // so assistant tool_calls and tool results pair 1:1 across the whole turn.
    const accepted: typeof slice = [];
    for (const call of slice) {
      let id = call.id;
      for (let n = 0; usedCallIds.has(id); n += 1) id = `${call.id}_${rounds}_${n}`;
      usedCallIds.add(id);
      accepted.push(id === call.id ? call : { ...call, id });
    }
    // The assistant turn the model asked with, replayed verbatim: OpenAI-shaped
    // providers pair every tool result to the call that produced it.
    // `content: null` (not '') is the legal shape of a tool-only turn. Calls
    // past the remaining budget are not replayed, so they cannot become
    // orphan tool messages.
    messages.push({
      role: 'assistant',
      content: result.content.trim() ? result.content : null,
      tool_calls: accepted,
    });
    // The tool messages must follow their call in the same round; executing
    // them sequentially keeps the order the provider expects and keeps one
    // runaway tool from starving the others of the turn's time budget.
    for (const call of accepted) {
      totalCalls += 1;
      onToolCall?.(
        { id: call.id, name: call.function.name, arguments: call.function.arguments },
        rounds
      );
      const outcome = await toolRegistry.execute(call, toolContext);
      // Untrusted by construction — the loop draws the boundary, not the tool.
      const body = wrapUntrusted(
        'untrusted_tool_result',
        `工具 ${call.function.name} 的输出：`,
        outcome.output
      );
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        name: call.function.name,
        content: body,
      });
      onToolResult?.(
        { name: call.function.name, ok: outcome.ok, preview: outcome.output.slice(0, 200) },
        rounds
      );
    }
    absorb(result);
    if (accepted.length < calls.length) {
      log.warn(
        `tool loop hit its call ceiling mid-round (executed=${accepted.length}, asked=${calls.length}) — closing without tools`
      );
      return closeWithoutTools(result, TOOL_BUDGET_EXHAUSTED_NOTE);
    }
  }
}
