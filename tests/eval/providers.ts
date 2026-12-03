import type { AgentToolName, ModelCaller, PlanningTurn } from '../../src/lib/ai/salesAgentEngine.ts'
import { claudeRequestBody, openAiTokenParams } from '../../src/lib/ai/salesAgentEngine.ts'
import { judgeReplyWithCaller, type JudgeVerdict } from '../../src/lib/ai/replyJudge.ts'
import { createOllamaCaller, ollamaConfigFromEnv } from '../../src/lib/ai/providers/ollama.ts'

export type EvalProviderName = 'gemini' | 'openrouter' | 'openai' | 'anthropic' | 'ollama'

export interface ToolDeclaration {
  name: string
  description: string
  parameters?: { type?: string; properties?: Record<string, unknown>; required?: string[] }
}

export interface ProviderUsage {
  promptTokens: number
  completionTokens: number
}

const DEFAULT_MODELS: Record<EvalProviderName, string> = {
  gemini: 'gemini-2.5-flash',
  openrouter: 'google/gemini-2.5-flash',
  openai: 'gpt-6-luna',
  anthropic: 'claude-haiku-5-5',
  ollama: 'qwen3:4b',
}

export function providerFromEnv(): { provider: EvalProviderName; model: string; apiKey: string } {
  const raw = (process.env.EVAL_PROVIDER || 'gemini').toLowerCase()
  if (raw !== 'gemini' && raw !== 'openrouter' && raw !== 'openai' && raw !== 'anthropic' && raw !== 'ollama') {
    throw new Error(`EVAL_PROVIDER must be gemini, openrouter, openai, anthropic or ollama, got ${raw}`)
  }
  if (raw === 'ollama') return { provider: raw, model: ollamaConfigFromEnv().model, apiKey: '' }
  const provider = raw
  const model = process.env.EVAL_MODEL?.trim() || DEFAULT_MODELS[provider]
  const apiKey = provider === 'gemini'
    ? (process.env.GEMINI_API_KEY || process.env.GEMINI_KEY || '').trim()
    : provider === 'openai'
      ? (process.env.OPENAI_API_KEY || '').trim()
      : provider === 'anthropic'
        ? (process.env.CLAUDE_API_KEY || process.env.ANTHROPIC_API_KEY || '').trim()
        : (process.env.OPENROUTER_API_KEY || '').trim()
  return { provider, model, apiKey }
}

/**
 * Request body for an OpenAI-compatible chat completion. OpenAI's own gpt-5+ models take
 * the engine's parameters (openAiTokenParams) and reject a custom temperature; OpenRouter
 * keeps the body it always had.
 */
export function chatCompletionsBody(
  provider: 'openai' | 'openrouter',
  model: string,
  messages: unknown[],
  tools: unknown[],
): Record<string, unknown> {
  const params = provider === 'openai' ? openAiTokenParams(model, 1024) : {}
  const newModel = 'max_completion_tokens' in params
  return {
    model,
    ...(newModel ? {} : { temperature: 0.2 }),
    ...params,
    messages,
    ...(tools.length > 0 ? { tools } : {}),
  }
}

function geminiDeclarations(tools: ToolDeclaration[]) {
  return [{
    functionDeclarations: tools.map((tool) => {
      const hasProperties = Object.keys(tool.parameters?.properties || {}).length > 0
      return {
        name: tool.name,
        description: tool.description,
        ...(hasProperties ? { parameters: tool.parameters } : {}),
      }
    }),
  }]
}

export function geminiContents(turns: PlanningTurn[]) {
  const contents: unknown[] = []
  for (const turn of turns) {
    if (turn.role === 'user') {
      contents.push({ role: 'user', parts: [{ text: turn.text }] })
    } else if (turn.role === 'assistant') {
      const parts: unknown[] = []
      if (turn.text) parts.push({ text: turn.text })
      if (turn.toolCall) {
        // Gemini rejects a later step whose functionCall lost its thought signature (HTTP 400)
        parts.push({
          functionCall: { name: turn.toolCall.name, args: turn.toolCall.args || {} },
          ...(turn.toolCall.thoughtSignature ? { thoughtSignature: turn.toolCall.thoughtSignature } : {}),
        })
      }
      if (parts.length > 0) contents.push({ role: 'model', parts })
    } else {
      contents.push({
        role: 'user',
        parts: [{ functionResponse: { name: turn.toolName, response: { result: turn.result } } }],
      })
    }
  }
  return contents
}

function openRouterMessages(systemInstruction: string, turns: PlanningTurn[]) {
  const messages: unknown[] = [{ role: 'system', content: systemInstruction }]
  for (const turn of turns) {
    if (turn.role === 'user') messages.push({ role: 'user', content: turn.text })
    else if (turn.role === 'assistant') {
      messages.push({
        role: 'assistant',
        content: turn.text || null,
        ...(turn.toolCall
          ? {
              tool_calls: [{
                id: turn.toolCall.id || `call-${turn.toolCall.name}`,
                type: 'function',
                function: { name: turn.toolCall.name, arguments: JSON.stringify(turn.toolCall.args || {}) },
              }],
            }
          : {}),
      })
    } else {
      messages.push({
        role: 'tool',
        tool_call_id: turn.toolCallId || `call-${turn.toolName}`,
        content: turn.result,
      })
    }
  }
  return messages
}

function openRouterTools(tools: ToolDeclaration[]) {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters?.properties
        ? tool.parameters
        : { type: 'object', properties: {} },
    },
  }))
}

async function readBody(response: Response): Promise<string> {
  const text = await response.text()
  if (!response.ok) throw new Error(`model HTTP ${response.status}: ${text.slice(0, 400)}`)
  return text
}

type GeminiPart = {
  text?: string
  thought?: boolean
  thoughtSignature?: string
  thought_signature?: string
  functionCall?: { name?: string; args?: Record<string, unknown>; thoughtSignature?: string; thought_signature?: string }
}

/**
 * Reply text and the first tool call of one Gemini step. The thought signature can sit on
 * the functionCall part (either spelling) or on a thought part before it; the engine's
 * callGeminiApi accepts all three, and so must the eval, or the next step is rejected.
 */
export function geminiStep(parts: GeminiPart[], step: number): {
  text: string
  toolCall?: { name: AgentToolName; args: Record<string, unknown>; id: string; thoughtSignature?: string }
} {
  let text = ''
  let pendingSignature: string | undefined
  let toolCall: { name: AgentToolName; args: Record<string, unknown>; id: string; thoughtSignature?: string } | undefined
  for (const part of parts) {
    const partSignature = part.thoughtSignature || part.thought_signature
    if (partSignature) pendingSignature = partSignature
    if (part.thought) continue
    if (part.text) text += part.text
    if (part.functionCall?.name && !toolCall) {
      const signature = partSignature || part.functionCall.thoughtSignature || part.functionCall.thought_signature || pendingSignature
      toolCall = {
        name: part.functionCall.name as AgentToolName,
        args: part.functionCall.args || {},
        id: `live-${step}`,
        ...(signature ? { thoughtSignature: signature } : {}),
      }
    }
  }
  return { text: text.trim(), ...(toolCall ? { toolCall } : {}) }
}

/** Reply text, first tool call and usage of one Messages API response (thinking blocks skipped). */
export function claudeStep(data: any): {
  text: string
  toolCall?: { name: AgentToolName; args: Record<string, unknown>; id: string }
  usage: { promptTokens: number; completionTokens: number; cacheReadTokens: number }
} {
  let text = ''
  let toolCall: { name: AgentToolName; args: Record<string, unknown>; id: string } | undefined
  for (const block of data?.content || []) {
    if (block.type === 'text') text += block.text
    if (block.type === 'tool_use' && !toolCall) toolCall = { name: block.name, args: block.input || {}, id: block.id }
  }
  const usage = data?.usage || {}
  const cacheReadTokens = usage.cache_read_input_tokens || 0
  return {
    text: text.trim(),
    ...(toolCall ? { toolCall } : {}),
    usage: {
      promptTokens: (usage.input_tokens || 0) + cacheReadTokens + (usage.cache_creation_input_tokens || 0),
      completionTokens: usage.output_tokens || 0,
      cacheReadTokens,
    },
  }
}

export function createLiveCaller(input: {
  provider: EvalProviderName
  model: string
  apiKey: string
  tools: ToolDeclaration[]
  usage: ProviderUsage
}): ModelCaller {
  if (input.provider === 'ollama') {
    return createOllamaCaller({
      config: ollamaConfigFromEnv({ ...process.env, EVAL_MODEL: input.model }),
      tools: input.tools,
      onUsage: (usage) => {
        input.usage.promptTokens += usage.promptTokens
        input.usage.completionTokens += usage.completionTokens
      },
    })
  }
  return async (step) => {
    const selected = input.tools.filter((tool) => step.toolNames.includes(tool.name))
    if (input.provider === 'anthropic') {
      // The engine's own request body (claudeRequestBody), so the eval tests what production sends
      const response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal: AbortSignal.timeout(45_000),
        headers: { 'Content-Type': 'application/json', 'x-api-key': input.apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify(claudeRequestBody({
          model: input.model,
          staticSystemPrompt: step.systemInstruction,
          dynamicSystemPrompt: '',
          turns: step.turns,
          toolSet: selected as never,
          maxTokens: 1024,
        })),
      })
      const data = JSON.parse(await readBody(response))
      const parsed = claudeStep(data)
      input.usage.promptTokens += parsed.usage.promptTokens
      input.usage.completionTokens += parsed.usage.completionTokens
      if (!parsed.text && !parsed.toolCall) throw new Error(`Claude returned no text or tool call (stop_reason ${data.stop_reason})`)
      return {
        text: parsed.text,
        toolCall: parsed.toolCall,
        usage: {
          promptTokens: parsed.usage.promptTokens,
          completionTokens: parsed.usage.completionTokens,
          totalTokens: parsed.usage.promptTokens + parsed.usage.completionTokens,
          provider: 'claude',
          cacheReadTokens: parsed.usage.cacheReadTokens,
        },
      }
    }
    if (input.provider === 'gemini') {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${input.model}:generateContent?key=${encodeURIComponent(input.apiKey)}`,
        {
          method: 'POST',
          signal: AbortSignal.timeout(25_000),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            system_instruction: { parts: [{ text: step.systemInstruction }] },
            contents: geminiContents(step.turns),
            ...(selected.length > 0 ? { tools: geminiDeclarations(selected) } : {}),
            generationConfig: {
              temperature: 0.2,
              maxOutputTokens: 1024,
              thinkingConfig: { thinkingLevel: 'low' },
            },
          }),
        },
      )
      const data = JSON.parse(await readBody(response))
      const usage = data.usageMetadata || {}
      input.usage.promptTokens += usage.promptTokenCount || 0
      input.usage.completionTokens += (usage.candidatesTokenCount || 0) + (usage.thoughtsTokenCount || 0)
      const { text, toolCall } = geminiStep(data.candidates?.[0]?.content?.parts || [], step.step)
      if (!text && !toolCall) throw new Error('Gemini returned an empty candidate')
      return {
        text: text.trim(),
        toolCall,
        usage: {
          promptTokens: usage.promptTokenCount || 0,
          completionTokens: (usage.candidatesTokenCount || 0) + (usage.thoughtsTokenCount || 0),
          totalTokens: usage.totalTokenCount || 0,
          provider: 'gemini',
        },
      }
    }

    const url = input.provider === 'openai'
      ? 'https://api.openai.com/v1/chat/completions'
      : 'https://openrouter.ai/api/v1/chat/completions'
    const response = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(25_000),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${input.apiKey}`,
      },
      body: JSON.stringify(chatCompletionsBody(
        input.provider === 'openai' ? 'openai' : 'openrouter',
        input.model,
        openRouterMessages(step.systemInstruction, step.turns),
        selected.length > 0 ? openRouterTools(selected) : [],
      )),
    })
    const data = JSON.parse(await readBody(response))
    const usage = data.usage || {}
    input.usage.promptTokens += usage.prompt_tokens || 0
    input.usage.completionTokens += usage.completion_tokens || 0
    const message = data.choices?.[0]?.message || {}
    const call = message.tool_calls?.[0] as { id?: string; function?: { name?: string; arguments?: string } } | undefined
    let args: Record<string, unknown> = {}
    if (call?.function?.arguments) {
      try {
        args = JSON.parse(call.function.arguments)
      } catch {
        args = {}
      }
    }
    const text = typeof message.content === 'string' ? message.content : ''
    if (!text && !call) throw new Error(`${input.provider === 'openai' ? 'OpenAI' : 'OpenRouter'} returned an empty choice${data.error?.message ? `: ${data.error.message}` : ''}`)
    return {
      text: text.trim(),
      toolCall: call?.function?.name
        ? { name: call.function.name as AgentToolName, args, id: call.id || `live-${step.step}` }
        : undefined,
      usage: {
        promptTokens: usage.prompt_tokens || 0,
        completionTokens: usage.completion_tokens || 0,
        totalTokens: usage.total_tokens || 0,
        provider: 'openai',
      },
    }
  }
}

export async function judgeReply(input: {
  provider: EvalProviderName
  model: string
  apiKey: string
  question: string
  answer: string
  evidence: string
}): Promise<JudgeVerdict | null> {
  const caller = createLiveCaller({
    provider: input.provider,
    model: input.model,
    apiKey: input.apiKey,
    tools: [],
    usage: { promptTokens: 0, completionTokens: 0 },
  })
  return judgeReplyWithCaller(caller, input)
}
