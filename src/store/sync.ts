// Sincronização pela nuvem (Supabase): o localStorage continua sendo a cópia local
// (abre na hora, funciona sem internet) e a nuvem guarda uma escala por conta. Quem entra
// com o e-mail e a senha da conta vê e altera a mesma escala em qualquer aparelho.

import type { AppData } from '../domain';
import { COPY_PREFIX, migrate, parseBackup, type LoadResult, type StorageAdapter } from './storage';
import { CLOUD_PROJECT } from '../config/cloud';

/** Configuração antiga (código da escala), só para importar o código para a conta. */
export const SYNC_CONFIG_KEY = 'escala-ceo:sync';
export const SYNC_META_KEY = 'escala-ceo:sync-meta';

export interface CloudProject {
  url: string;
  key: string;
}

interface SyncMeta {
  /** updated_at da nuvem que esta cópia local já tem (null = nunca sincronizou). */
  remoteAt: string | null;
  /** Há mudança local ainda não enviada. */
  dirty: boolean;
}

export type SyncStatus =
  | { state: 'off' }
  | { state: 'syncing' }
  | { state: 'ok'; at: string }
  | { state: 'offline'; error: string }
  | { state: 'error'; error: string }
  /** A sessão venceu: a pessoa precisa entrar de novo. */
  | { state: 'sem-login' }
  /** A nuvem tem uma versão mais nova e este aparelho tem mudanças não enviadas: a pessoa decide. */
  | { state: 'conflict'; remoteAt: string; mine: string; cloud: string };

/**
 * Projeto Supabase do app: o de src/config/cloud.ts, ou o das variáveis de build
 * VITE_SUPABASE_URL e VITE_SUPABASE_KEY quando definidas (para apontar para outro projeto).
 */
export function builtInProject(): CloudProject | null {
  const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
  const url = env.VITE_SUPABASE_URL?.trim() || CLOUD_PROJECT.url;
  const key = env.VITE_SUPABASE_KEY?.trim() || CLOUD_PROJECT.key;
  return url && key ? { url, key } : null;
}

/** Código da escala guardado pela versão antiga do app neste navegador, se houver. */
export function readLegacyCode(store: Storage = window.localStorage): string | null {
  try {
    const raw = store.getItem(SYNC_CONFIG_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as { code?: unknown };
    return typeof v.code === 'string' && v.code.trim() ? v.code.trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

export function clearLegacyCode(store: Storage = window.localStorage): void {
  try {
    store.removeItem(SYNC_CONFIG_KEY);
  } catch {
    // sem localStorage
  }
}

export function readSyncMeta(store: Storage): SyncMeta {
  try {
    const raw = store.getItem(SYNC_META_KEY);
    if (raw) {
      const v = JSON.parse(raw) as Partial<SyncMeta>;
      return { remoteAt: typeof v.remoteAt === 'string' ? v.remoteAt : null, dirty: v.dirty === true };
    }
  } catch {
    // começa do zero
  }
  return { remoteAt: null, dirty: false };
}

export function writeSyncMeta(meta: SyncMeta, store: Storage): void {
  try {
    store.setItem(SYNC_META_KEY, JSON.stringify(meta));
  } catch {
    // sem espaço: o próximo ciclo tenta de novo
  }
}

/** Endereço do projeto com https:// e sem barra no fim. */
export function normalizeUrl(url: string): string {
  const t = url.trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(t) ? t : `https://${t}`;
}

export class SyncError extends Error {
  constructor(message: string, readonly offline = false, readonly conflict = false, readonly auth = false) {
    super(message);
    this.name = 'SyncError';
  }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Erro ao obter o token: só "sem sessão" pede login de novo; nuvem fora do ar é só falta de conexão. */
function tokenError(e: unknown): SyncError {
  const kind = (e as { kind?: string } | null)?.kind;
  const msg = e instanceof Error ? e.message : 'Entre de novo.';
  if (kind === 'sem-sessao' || kind === 'credenciais') return new SyncError(msg, false, false, true);
  return new SyncError(msg, true);
}

/** Devolve um token de acesso válido; com force, renova antes (depois de um 401). */
export type TokenProvider = (force?: boolean) => Promise<string>;

/** Chamadas às funções do Supabase (ver docs/supabase.sql), sempre com a sessão da conta. */
export class SupabaseRemote {
  constructor(
    private readonly cfg: CloudProject,
    private readonly token: TokenProvider,
    private readonly fetchFn: FetchLike = (i, o) => fetch(i, o),
  ) {}

  private async rpc<T>(name: string, body: Record<string, unknown>, opts: { keepalive?: boolean; timeoutMs?: number } = {}, retry = true): Promise<T> {
    const base = normalizeUrl(this.cfg.url);
    let token: string;
    try {
      token = await this.token();
    } catch (e) {
      throw tokenError(e);
    }
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
    const timer = ctrl && opts.timeoutMs ? setTimeout(() => ctrl.abort(), opts.timeoutMs) : null;
    let res: Response;
    try {
      res = await this.fetchFn(`${base}/rest/v1/rpc/${name}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: this.cfg.key, Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
        keepalive: opts.keepalive,
        signal: ctrl?.signal,
      });
    } catch (e) {
      throw new SyncError(e instanceof Error && e.name === 'AbortError' ? 'A nuvem demorou para responder.' : 'Sem conexão com a nuvem.', true);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!res.ok) {
      let detail = '';
      try {
        const j = (await res.json()) as { message?: string; hint?: string };
        detail = j.message ?? '';
      } catch {
        // sem detalhe
      }
      if (/conflito|reducao/i.test(detail)) throw new SyncError('A nuvem tem uma versão mais nova.', false, true);
      if (res.status === 401) {
        // Token vencido no meio do caminho: renova uma vez e repete.
        if (retry) {
          try {
            await this.token(true);
          } catch (e) {
            throw tokenError(e);
          }
          return this.rpc<T>(name, body, opts, false);
        }
        throw new SyncError('Sua sessão venceu. Entre de novo.', false, false, true);
      }
      if (res.status === 403 || /sem login/i.test(detail)) throw new SyncError('A nuvem não reconheceu sua conta. Entre de novo.', false, false, true);
      if (res.status === 404) throw new SyncError('As funções da escala não existem nesse projeto (rode docs/supabase.sql).');
      if (res.status >= 500 || res.status === 429) throw new SyncError(`A nuvem está indisponível (${res.status}).`, true);
      throw new SyncError(detail ? `A nuvem recusou: ${detail}` : `A nuvem recusou a chamada (${res.status}).`);
    }
    const text = await res.text();
    try {
      return (text ? JSON.parse(text) : null) as T;
    } catch {
      throw new SyncError('A resposta da nuvem não é a esperada. Confira o endereço do projeto.');
    }
  }

  /** Escala guardada na conta, ou null se a conta ainda não tem nada. */
  async get(timeoutMs = 8000): Promise<{ raw: string; updatedAt: string } | null> {
    const rows = await this.rpc<Array<{ data: unknown; updated_at: string }>>('minha_escala_get', {}, { timeoutMs });
    const row = Array.isArray(rows) ? rows[0] : undefined;
    if (!row || row.data === null || row.data === undefined) return null;
    return { raw: JSON.stringify(row.data), updatedAt: row.updated_at };
  }

  async version(timeoutMs = 8000): Promise<string | null> {
    const v = await this.rpc<string | null>('minha_escala_version', {}, { timeoutMs });
    return typeof v === 'string' ? v : null;
  }

  /**
   * Grava e devolve o updated_at novo. Com `expected`, só grava se a nuvem ainda estiver
   * naquela versão (senão a função do banco devolve "conflito").
   */
  async put(data: AppData, opts: { keepalive?: boolean; timeoutMs?: number; expected?: string | null; allowShrink?: boolean } = {}): Promise<string> {
    // keepalive (ao fechar a página) só vale para corpos pequenos (limite do navegador, 64 KB);
    // acima disso o envio normal é tentado, e, se não der tempo, a cópia local fica marcada
    // como pendente e sobe na próxima abertura.
    const keepalive = opts.keepalive && JSON.stringify(data).length < 60000;
    // A nuvem recusa gravar uma versão com menos da metade do conteúdo da que está lá
    // ("reducao"), a não ser pela função própria, usada só em ações explícitas da pessoa
    // (voltar à escala inicial, importar backup).
    const fn = opts.allowShrink ? 'minha_escala_put_reduzir' : 'minha_escala_put';
    const v = await this.rpc<string>(fn, { p_data: data, p_expected: opts.expected ?? null }, { timeoutMs: opts.timeoutMs ?? 15000, keepalive });
    if (typeof v !== 'string') throw new SyncError('A nuvem não confirmou a gravação.');
    return v;
  }

  /** Traz a escala de um código antigo para a conta (se a conta ainda estiver vazia). Devolve o updated_at da conta ou null. */
  async importCode(code: string, timeoutMs = 8000): Promise<string | null> {
    const v = await this.rpc<string | null>('minha_escala_importar_codigo', { p_codigo: code }, { timeoutMs });
    return typeof v === 'string' ? v : null;
  }

  /** Conversa com a Cléo guardada na conta (o painel decide o formato). */
  async conversaGet(timeoutMs = 8000): Promise<unknown> {
    return this.rpc<unknown>('cleo_conversa_get', {}, { timeoutMs });
  }

  async conversaPut(payload: unknown, timeoutMs = 8000): Promise<void> {
    await this.rpc<unknown>('cleo_conversa_put', { p_messages: payload }, { timeoutMs });
  }
}

function clock(): string {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}

const PUSH_DELAY_MS = 1500;

/**
 * Quanto trabalho a escala tem: ausências, folgas, trocas, horas extras, ajustes da semana
 * e do dia, dias fechados, responsáveis fixos e histórico. A escala inicial vale 0.
 * Mesma conta de escala_ceo.pontuacao() no banco (docs/supabase.sql).
 */
export function contentScore(d: AppData): number {
  const n = (v: unknown) => (Array.isArray(v) ? v.length : 0);
  return (
    n(d.absences) + n(d.dentistAbsences) + n(d.shiftChanges) + n(d.extraShifts) + n(d.weekOverrides) +
    n(d.dayOverrides) + n(d.closedDates) + n(d.history) + (d.tasks ?? []).reduce((s, t) => s + n(t.holdersByPeriod), 0)
  );
}

/** Resumo curto de uma versão, para a pessoa saber o que está escolhendo. */
export function contentSummary(d: AppData): string {
  const n = (v: unknown) => (Array.isArray(v) ? v.length : 0);
  if (contentScore(d) === 0) return 'escala inicial, sem nada cadastrado';
  return `${n(d.absences)} ausências, ${n(d.dentistAbsences)} folgas de dentista, ${n(d.shiftChanges)} trocas, ${n(d.extraShifts)} horas extras, ${n(d.weekOverrides) + n(d.dayOverrides)} ajustes no quadro`;
}

/** As duas escalas têm o mesmo conteúdo? (ignora a ordem das chaves do JSON) */
function sameContent(a: AppData, b: AppData): boolean {
  const norm = (v: unknown): unknown => (Array.isArray(v) ? v.map(norm) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, norm((v as Record<string, unknown>)[k])])) : v);
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}
const POLL_MS = 30000;

/**
 * Adapter que junta a cópia local com a nuvem.
 * - load: lê o local e confere a nuvem; o mais novo vence (uma mudança local ainda não
 *   enviada vence a nuvem, porque é o que a pessoa está fazendo agora).
 * - save: grava local na hora e envia para a nuvem logo depois (junta mudanças seguidas).
 * - subscribe: além das outras abas, confere a nuvem de tempos em tempos.
 */
export class SyncedAdapter implements StorageAdapter {
  private pushTimer: ReturnType<typeof setTimeout> | null = null;
  private pending: AppData | null = null;
  private pushing = false;
  private checking = false;
  private meta: SyncMeta;
  private lastSeenRemoteAt: string | null = null;
  /** A nuvem já foi lida nesta abertura (sabemos se a conta tem escala e qual versão). */
  private remoteChecked = false;
  /** Avisado quando a versão deste aparelho foi guardada como cópia antes de usar a da nuvem. */
  onCopyKept?: () => void;
  /** Quem mostra a escala na tela (a store), para receber a versão da nuvem quando ela vence. */
  private listener: ((data: AppData) => void) | null = null;
  /** A próxima gravação pode reduzir a escala (ação explícita: voltar à escala inicial, importar). */
  private shrinkAllowed = false;

  /** A próxima gravação é uma troca pedida pela pessoa e pode apagar conteúdo. */
  allowShrink(): void {
    this.shrinkAllowed = true;
  }
  /** Versão da nuvem que bateu de frente com uma mudança daqui (esperando a decisão da pessoa). */
  private conflict: { raw: string; updatedAt: string } | null = null;

  constructor(
    private readonly local: StorageAdapter,
    private readonly remote: SupabaseRemote,
    private readonly store: Storage,
    private readonly onStatus: (s: SyncStatus) => void,
    private readonly visible: () => boolean = () => (typeof document === 'undefined' ? true : document.visibilityState === 'visible'),
  ) {
    this.meta = readSyncMeta(store);
  }

  private setMeta(meta: SyncMeta) {
    this.meta = meta;
    writeSyncMeta(meta, this.store);
  }

  private async keepCopySafe(raw: string) {
    try {
      await this.local.keepCopy(raw);
      pruneCopies(this.store, 5);
    } catch {
      // sem espaço para a cópia: segue sem ela
    }
  }

  /**
   * A nuvem e este aparelho têm versões diferentes. Se a deste aparelho tem menos conteúdo,
   * vale a da nuvem, sem perguntar: a deste aparelho fica guardada como cópia. Perguntar aqui
   * foi o que apagou a escala em 11/12/2026 (a pessoa escolheu a versão vazia do aparelho).
   * Só pergunta quando este aparelho tem pelo menos tanto quanto a nuvem, e mostra o que
   * cada versão tem. Devolve a escala que passou a valer, quando resolveu sozinho.
   */
  private async enterConflict(remote: { raw: string; updatedAt: string }, pending: AppData): Promise<AppData | null> {
    if (this.pushTimer) clearTimeout(this.pushTimer);
    this.pushTimer = null;
    let cloud: AppData;
    try {
      cloud = migrate(parseBackup(remote.raw));
    } catch {
      // nuvem ilegível: não grava por cima; segue com a deste aparelho sem enviar
      this.pending = pending;
      this.onStatus({ state: 'error', error: 'A escala na nuvem está com problema. Nada foi enviado.' });
      return null;
    }
    if (contentScore(pending) < contentScore(cloud)) {
      await this.keepCopySafe(JSON.stringify(pending));
      this.onCopyKept?.();
      this.pending = null;
      this.conflict = null;
      await this.local.save(cloud);
      this.setMeta({ remoteAt: remote.updatedAt, dirty: false });
      this.lastSeenRemoteAt = remote.updatedAt;
      this.remoteChecked = true;
      this.onStatus({ state: 'ok', at: clock() });
      this.listener?.(cloud);
      return cloud;
    }
    this.conflict = remote;
    this.pending = pending;
    this.onStatus({ state: 'conflict', remoteAt: remote.updatedAt, mine: contentSummary(pending), cloud: contentSummary(cloud) });
    return null;
  }

  /**
   * Decisão da pessoa num conflito: 'mine' manda a versão deste aparelho por cima da nuvem;
   * 'cloud' usa a da nuvem e descarta as mudanças daqui. A versão perdedora fica guardada
   * como cópia de segurança no navegador.
   */
  async resolveConflict(choice: 'mine' | 'cloud', onData: (data: AppData) => void): Promise<void> {
    const c = this.conflict;
    if (!c) return;
    if (choice === 'mine') {
      const mine = this.pending;
      this.conflict = null;
      if (!mine) return;
      await this.keepCopySafe(c.raw);
      this.pending = null;
      this.pushing = true;
      this.onStatus({ state: 'syncing' });
      try {
        const at = await this.remote.put(mine, { expected: c.updatedAt });
        this.setMeta({ remoteAt: at, dirty: false });
        this.lastSeenRemoteAt = at;
        this.onStatus({ state: 'ok', at: clock() });
      } catch (e) {
        if (e instanceof SyncError && e.conflict) {
          const fresh = await this.remote.get().catch(() => null);
          if (fresh) await this.enterConflict(fresh, mine);
          else this.fail(e);
        } else {
          this.pending = mine;
          this.fail(e);
        }
      } finally {
        this.pushing = false;
      }
      return;
    }
    const local = await this.local.load();
    if (local.status === 'ok') await this.keepCopySafe(JSON.stringify(local.data));
    else if (local.status === 'invalid') await this.keepCopySafe(local.raw);
    try {
      const data = migrate(parseBackup(c.raw));
      this.conflict = null;
      this.pending = null;
      await this.local.save(data);
      this.setMeta({ remoteAt: c.updatedAt, dirty: false });
      this.lastSeenRemoteAt = c.updatedAt;
      this.onStatus({ state: 'ok', at: clock() });
      onData(data);
    } catch (e) {
      this.onStatus({ state: 'error', error: `A escala na nuvem está com problema: ${e instanceof Error ? e.message : String(e)}` });
    }
  }

  private fail(e: unknown) {
    const err = e instanceof SyncError ? e : new SyncError(e instanceof Error ? e.message : 'Erro ao sincronizar.');
    if (err.auth) this.onStatus({ state: 'sem-login' });
    else this.onStatus(err.offline ? { state: 'offline', error: err.message } : { state: 'error', error: err.message });
  }

  async load(): Promise<LoadResult> {
    const localResult = await this.local.load();
    this.onStatus({ state: 'syncing' });
    let remote: { raw: string; updatedAt: string } | null;
    try {
      remote = await this.remote.get(6000);
    } catch (e) {
      this.fail(e);
      return localResult;
    }
    this.remoteChecked = true;
    if (!remote) {
      // Código ainda vazio: este aparelho é o primeiro; o que estiver aqui sobe no próximo save.
      if (localResult.status === 'ok') {
        this.schedulePush(localResult.data, 0);
      }
      this.onStatus({ state: 'ok', at: clock() });
      return localResult;
    }
    if (localResult.status === 'ok' && this.meta.dirty) {
      if (remote.updatedAt !== this.meta.remoteAt) {
        // Mudança daqui não enviada e a nuvem mudou por outro aparelho.
        const won = await this.enterConflict(remote, localResult.data);
        return won ? { status: 'ok', data: won } : localResult;
      }
      this.schedulePush(localResult.data, 0);
      this.onStatus({ state: 'ok', at: clock() });
      return localResult;
    }
    if (localResult.status === 'ok' && remote.updatedAt === this.meta.remoteAt) {
      this.onStatus({ state: 'ok', at: clock() });
      return localResult;
    }
    // A nuvem é mais nova (ou este aparelho nunca sincronizou): usa a nuvem.
    let data: AppData;
    try {
      data = migrate(parseBackup(remote.raw));
    } catch (e) {
      this.onStatus({ state: 'error', error: `A escala na nuvem está com problema: ${e instanceof Error ? e.message : String(e)}` });
      return localResult;
    }
    if (localResult.status === 'invalid') await this.keepCopySafe(localResult.raw);
    else if (localResult.status === 'ok' && !sameContent(localResult.data, data)) {
      // A versão deste aparelho é diferente da que veio da nuvem: fica guardada como cópia.
      await this.keepCopySafe(JSON.stringify(localResult.data));
      this.onCopyKept?.();
    }
    await this.local.save(data);
    this.setMeta({ remoteAt: remote.updatedAt, dirty: false });
    this.lastSeenRemoteAt = remote.updatedAt;
    this.remoteChecked = true;
    this.onStatus({ state: 'ok', at: clock() });
    return { status: 'ok', data };
  }

  async save(data: AppData): Promise<void> {
    const p = this.local.save(data);
    this.setMeta({ ...this.meta, dirty: true });
    this.schedulePush(data, PUSH_DELAY_MS);
    await p;
  }

  async clear(): Promise<void> {
    await this.local.clear();
  }

  keepCopy(raw: string): Promise<string> {
    return this.local.keepCopy(raw);
  }

  private schedulePush(data: AppData, delay: number) {
    this.pending = data;
    if (this.pushTimer) clearTimeout(this.pushTimer);
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      void this.pushNow();
    }, delay);
  }

  private async pushNow(keepalive = false): Promise<void> {
    if (this.pushing || this.conflict) return;
    if (this.checking) {
      // Uma conferência da nuvem está no meio: espera ela terminar.
      if (this.pending) this.schedulePush(this.pending, 500);
      return;
    }
    const data = this.pending;
    if (!data) return;
    this.pending = null;
    this.pushing = true;
    this.onStatus({ state: 'syncing' });
    if (!this.remoteChecked) {
      // A abertura não conseguiu ler a nuvem: antes de gravar, confere o que tem lá.
      // Se a conta já tem escala, a pessoa decide qual vale (nada é gravado por cima).
      try {
        const fresh = await this.remote.get();
        this.remoteChecked = true;
        if (fresh && fresh.updatedAt !== this.meta.remoteAt) {
          this.pushing = false;
          await this.enterConflict(fresh, this.pending ?? data);
          return;
        }
      } catch (e) {
        this.pending = this.pending ?? data;
        this.pushing = false;
        this.fail(e);
        return;
      }
    }
    try {
      const allowShrink = this.shrinkAllowed;
      const at = await this.remote.put(data, { keepalive, timeoutMs: keepalive ? 4000 : 15000, expected: this.meta.remoteAt, allowShrink });
      if (allowShrink) this.shrinkAllowed = false;
      this.setMeta({ remoteAt: at, dirty: this.pending !== null });
      this.lastSeenRemoteAt = at;
      this.onStatus({ state: 'ok', at: clock() });
    } catch (e) {
      if (e instanceof SyncError && e.conflict) {
        // Alguém gravou na nuvem depois da última versão que este aparelho viu.
        const latest = this.pending ?? data;
        const fresh = await this.remote.get().catch(() => null);
        if (fresh) await this.enterConflict(fresh, latest);
        else {
          this.pending = latest;
          this.fail(e);
        }
      } else {
        // Fica pendente: tenta de novo na próxima mudança ou na próxima conferência.
        if (!this.pending) this.pending = data;
        this.fail(e);
      }
    } finally {
      this.pushing = false;
      if (this.pending && !this.pushTimer && !this.conflict) this.schedulePush(this.pending, PUSH_DELAY_MS);
    }
  }

  flush(): void {
    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
      this.pushTimer = null;
    }
    if (this.pending) void this.pushNow(true);
  }

  /** Confere a nuvem: se mudou lá e não há mudança pendente aqui, traz a versão nova. */
  async check(onChange: (data: AppData) => void): Promise<void> {
    if (this.pushing || this.checking || this.conflict) return;
    if (this.pending) {
      // Ficou algo para enviar (sem conexão antes): tenta agora (com conferência de versão).
      if (this.pushTimer) clearTimeout(this.pushTimer);
      this.pushTimer = null;
      await this.pushNow();
      return;
    }
    this.checking = true;
    try {
      let version: string | null;
      try {
        version = await this.remote.version(8000);
      } catch (e) {
        this.fail(e);
        return;
      }
      if (!version || version === this.meta.remoteAt || version === this.lastSeenRemoteAt) {
        this.onStatus({ state: 'ok', at: clock() });
        return;
      }
      if (this.meta.dirty || this.pending) {
        // Esta cópia tem mudança não enviada: o envio (com conferência de versão) decide.
        const local = await this.local.load();
        if (local.status === 'ok') this.schedulePush(this.pending ?? local.data, 0);
        return;
      }
      let remote: { raw: string; updatedAt: string } | null;
      try {
        remote = await this.remote.get(8000);
      } catch (e) {
        this.fail(e);
        return;
      }
      if (!remote) return;
      // Mudou algo aqui enquanto a nuvem respondia: o envio pendente vai bater na conferência de versão.
      if (this.pending) return;
      try {
        const data = migrate(parseBackup(remote.raw));
        await this.local.save(data);
        this.setMeta({ remoteAt: remote.updatedAt, dirty: false });
        this.lastSeenRemoteAt = remote.updatedAt;
        this.onStatus({ state: 'ok', at: clock() });
        onChange(data);
      } catch (e) {
        this.fail(e);
      }
    } finally {
      this.checking = false;
    }
  }

  subscribe(onChange: (data: AppData) => void): () => void {
    this.listener = onChange;
    const stopLocal = this.local.subscribe?.(onChange) ?? (() => undefined);
    const tick = () => {
      if (this.visible()) void this.check(onChange);
    };
    const timer = setInterval(tick, POLL_MS);
    const onVisible = () => {
      if (this.visible()) tick();
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
    if (typeof window !== 'undefined') window.addEventListener('online', onVisible);
    return () => {
      clearInterval(timer);
      stopLocal();
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
      if (typeof window !== 'undefined') window.removeEventListener('online', onVisible);
    };
  }
}

/** Cópias de segurança guardadas no navegador (chave e data). */
export function listCopies(store: Storage): Array<{ key: string; when: string }> {
  const out: Array<{ key: string; when: string }> = [];
  for (let i = 0; i < store.length; i++) {
    const k = store.key(i);
    if (k && k.startsWith(COPY_PREFIX)) out.push({ key: k, when: k.slice(COPY_PREFIX.length) });
  }
  return out.sort((a, b) => b.key.localeCompare(a.key));
}

/** Limpa as cópias de segurança antigas guardadas no navegador (mantém as últimas). */
export function pruneCopies(store: Storage, keep = 5): void {
  const keys: string[] = [];
  for (let i = 0; i < store.length; i++) {
    const k = store.key(i);
    if (k && k.startsWith(COPY_PREFIX)) keys.push(k);
  }
  keys.sort();
  for (const k of keys.slice(0, Math.max(0, keys.length - keep))) store.removeItem(k);
}
