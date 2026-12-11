// Laço da conversa: manda a pergunta, executa as ferramentas que a Cléo pedir (aqui no
// navegador) e devolve o resultado até ela responder em texto.
import type { ChatMessage, CleoResponse, ContentBlock } from './client';
import { TOOLS, runTool, type ToolContext } from './tools';

export interface TurnEvent {
  type: 'tool';
  name: string;
  input: Record<string, unknown>;
  text: string;
  changed: boolean;
}

export interface TurnResult {
  /** Texto final da Cléo (vazio se ela só chamou ferramentas e parou). */
  text: string;
  /** Histórico completo para a próxima rodada. */
  messages: ChatMessage[];
  changed: boolean;
}

/** Etapas por pedido: um pedido longo ("monte as duas semanas") pode precisar de muitas. */
const MAX_ROUNDS = 30;

type ToolUse = Extract<ContentBlock, { type: 'tool_use' }>;

export async function runTurn(
  history: ChatMessage[],
  userText: string,
  ctx: ToolContext,
  send: (messages: ChatMessage[]) => Promise<CleoResponse>,
  onEvent?: (e: TurnEvent) => void,
): Promise<TurnResult> {
  const messages: ChatMessage[] = [...repairHistory(history), { role: 'user', content: userText }];
  let changed = false;
  let cutOff = false;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const res = await send(messages);
    messages.push({ role: 'assistant', content: res.content });
    if (res.stop_reason === 'refusal') {
      return { text: textOf(res.content) || 'Não consigo ajudar com esse pedido.', messages, changed };
    }
    // Todo pedido de ferramenta recebe resposta, seja qual for o motivo da parada: um pedido
    // sem resposta no histórico fazia toda mensagem seguinte dar erro (07/12/2026).
    const uses = res.content.filter((b): b is ToolUse => b.type === 'tool_use');
    if (uses.length > 0) {
      const results: ContentBlock[] = [];
      for (const u of uses) {
        let out: { text: string; changed?: boolean };
        try {
          out = runTool(u.name, (u.input && typeof u.input === 'object' ? u.input : {}) as Record<string, unknown>, ctx);
        } catch (e) {
          out = { text: `ERRO: ${e instanceof Error ? e.message : String(e)}` };
        }
        if (out.changed) changed = true;
        onEvent?.({ type: 'tool', name: u.name, input: u.input ?? {}, text: out.text, changed: !!out.changed });
        results.push({ type: 'tool_result', tool_use_id: u.id, content: out.text, is_error: out.text.startsWith('ERRO:') || undefined });
      }
      if (res.stop_reason === 'max_tokens') {
        results.push({ type: 'text', text: 'Sua resposta foi cortada por tamanho. Continue de onde parou, em partes menores (use colocar_varios_no_quadro para muitas mudanças no quadro).' } as unknown as ContentBlock);
      }
      messages.push({ role: 'user', content: results });
      continue;
    }
    if (res.stop_reason === 'pause_turn') continue;
    if (res.stop_reason === 'max_tokens' && !cutOff) {
      // Resposta cortada no meio do texto: pede para terminar, uma vez.
      cutOff = true;
      messages.push({ role: 'user', content: 'Continue de onde parou, de forma mais curta.' });
      continue;
    }
    return { text: textOf(res.content), messages, changed };
  }
  return { text: 'Fiz muitas etapas e parei por aqui. Confira o quadro e me diga o que ainda falta, que eu continuo.', messages, changed };
}

/**
 * Conserta um histórico salvo: todo pedido de ferramenta da Cléo precisa de uma resposta logo
 * na mensagem seguinte. Conversas antigas podiam ter ficado com pedidos sem resposta (resposta
 * cortada) e travavam. Os que faltam viram "não executado".
 */
export function repairHistory(history: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let i = 0; i < history.length; i++) {
    const m = history[i];
    out.push(m);
    if (m.role !== 'assistant' || typeof m.content === 'string') continue;
    const ids = m.content.filter((b): b is ToolUse => b.type === 'tool_use').map((b) => b.id);
    if (ids.length === 0) continue;
    const next = history[i + 1];
    const answered = new Set(
      next && next.role === 'user' && Array.isArray(next.content)
        ? next.content.filter((b): b is Extract<ContentBlock, { type: 'tool_result' }> => b.type === 'tool_result').map((b) => b.tool_use_id)
        : [],
    );
    const missing = ids.filter((id) => !answered.has(id));
    if (missing.length === 0) continue;
    const filler: ContentBlock[] = missing.map((id) => ({ type: 'tool_result', tool_use_id: id, content: 'Não executado (a resposta anterior foi interrompida).', is_error: true }));
    if (next && next.role === 'user' && Array.isArray(next.content)) {
      out.push({ role: 'user', content: [...filler, ...next.content] });
      i++;
    } else {
      out.push({ role: 'user', content: filler });
    }
  }
  return out;
}

export function textOf(content: ContentBlock[]): string {
  return content
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

/** Mantém o histórico curto: as últimas N mensagens, começando sempre numa pergunta da pessoa. */
export function trimHistory(messages: ChatMessage[], keep = 60): ChatMessage[] {
  if (messages.length <= keep) return messages;
  const isQuestion = (m: ChatMessage) => m.role === 'user' && typeof m.content === 'string';
  const min = messages.length - keep;
  let start = messages.findIndex((m, i) => i >= min && isQuestion(m));
  // Sem pergunta dentro da janela: volta até a última antes dela (fica um pouco maior, mas íntegro).
  if (start < 0) {
    start = min;
    while (start > 0 && !isQuestion(messages[start])) start--;
  }
  return messages.slice(start);
}

export { TOOLS };
