// 27/10/2026: o Francisco perdeu dias de trabalho. A nuvem foi sobrescrita por um
// navegador com a escala inicial. Estes testes garantem que isso não se repete.
import { describe, expect, it } from 'vitest';
import { MemoryAdapter } from '../src/store/storage';
import { SupabaseRemote, SyncedAdapter, type SyncStatus } from '../src/store/sync';
import { AuthError } from '../src/store/auth';
import { ID, absence, seed } from './helpers';

const mem = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), key: (i: number) => [...m.keys()][i] ?? null, get length() { return m.size; }, clear: () => m.clear() } as unknown as Storage; };

function cloud(opts: { failGets?: number } = {}) {
  let row: { data: unknown; updated_at: string } | null = null;
  let tick = 0;
  let failGets = opts.failGets ?? 0;
  const puts: unknown[] = [];
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
  const fetchFn = async (url: string, init?: RequestInit) => {
    const name = url.split('/rpc/')[1];
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (name === 'minha_escala_get') {
      if (failGets > 0) { failGets--; throw new TypeError('rede'); }
      return json(row ? [row] : []);
    }
    if (name === 'minha_escala_version') return json(row?.updated_at ?? null);
    if (name === 'minha_escala_put') {
      // mesma regra do banco: com escala na conta, precisa dizer qual versão substitui
      if (row && (body.p_expected === null || body.p_expected !== row.updated_at)) return json({ message: 'conflito: a nuvem tem uma versao mais nova' }, 400);
      tick++;
      row = { data: body.p_data, updated_at: `2026-10-27T10:00:${String(tick).padStart(2, '0')}Z` };
      puts.push(body.p_data);
      return json(row.updated_at);
    }
    return json({ message: 'no' }, 404);
  };
  return { fetchFn, puts, get row() { return row; }, set row(r) { row = r; } };
}

describe('perda de dados de 27/10', () => {
  it('a escala da nuvem que substitui a deste aparelho deixa a deste aparelho guardada como cópia', async () => {
    const c = cloud();
    const trabalho = seed();
    trabalho.absences.push(absence({ asbId: ID.laura, from: '2026-10-20', to: '2026-10-24', reason: 'Férias' }));
    c.row = { data: seed(), updated_at: '2026-10-27T09:00:00Z' }; // nuvem com outra versão
    const ls = mem();
    const local = new MemoryAdapter();
    local.raw = JSON.stringify(trabalho);
    let kept = 0;
    const a = new SyncedAdapter(local, new SupabaseRemote({ url: 'https://x.supabase.co', key: 'k' }, async () => 't', c.fetchFn), ls, () => undefined, () => true);
    a.onCopyKept = () => kept++;
    const r = await a.load();
    expect(r.status).toBe('ok');
    expect(kept).toBe(1);
    const copies = Object.values(local.copies);
    expect(copies.some((raw) => raw.includes('Férias') && raw.includes('2026-10-20'))).toBe(true);
  });

  it('nuvem fora do ar na abertura: a primeira mudança não grava por cima da escala da conta; vale a da nuvem', async () => {
    const c = cloud({ failGets: 1 });
    const daConta = seed();
    daConta.absences.push(absence({ asbId: ID.laura, from: '2026-10-20', to: '2026-10-24', reason: 'Férias' }));
    c.row = { data: daConta, updated_at: '2026-10-24T09:00:00Z' };
    const statuses: SyncStatus[] = [];
    const local = new MemoryAdapter(); // navegador sem nada (escala inicial)
    const a = new SyncedAdapter(local, new SupabaseRemote({ url: 'https://x.supabase.co', key: 'k' }, async () => 't', c.fetchFn), mem(), (s) => statuses.push(s), () => true);
    await a.load();
    await a.save(seed());
    a.flush();
    await new Promise((r) => setTimeout(r, 30));
    expect(c.puts).toEqual([]);
    expect(JSON.stringify(c.row?.data)).toContain('Férias');
    // a deste aparelho (vazia) não é oferecida: a da nuvem vale e a daqui vira cópia
    expect(statuses.some((s) => s.state === 'conflict')).toBe(false);
    expect(JSON.parse(local.raw ?? '{}').absences.length).toBe(1);
  });

  it('nuvem fora do ar não derruba o login (só sessão vencida pede para entrar de novo)', async () => {
    const statuses: SyncStatus[] = [];
    const remote = new SupabaseRemote({ url: 'https://x.supabase.co', key: 'k' }, async () => { throw new AuthError('A nuvem não renovou a sessão (521).', 'servidor'); }, async () => new Response('{}'));
    const a = new SyncedAdapter(new MemoryAdapter(), remote, mem(), (s) => statuses.push(s), () => true);
    await a.load();
    expect(statuses.some((s) => s.state === 'sem-login')).toBe(false);
    expect(statuses.some((s) => s.state === 'offline')).toBe(true);
    const r2 = new SupabaseRemote({ url: 'https://x.supabase.co', key: 'k' }, async () => { throw new AuthError('Sua sessão venceu.', 'sem-sessao'); }, async () => new Response('{}'));
    const st2: SyncStatus[] = [];
    await new SyncedAdapter(new MemoryAdapter(), r2, mem(), (s) => st2.push(s), () => true).load();
    expect(st2.some((s) => s.state === 'sem-login')).toBe(true);
  });
});

// 11/12/2026: o computador tinha uma escala vazia marcada como "mudança não enviada"; a barra
// perguntou qual versão valia e a pessoa escolheu a do aparelho. Agora a de menos conteúdo
// nunca é oferecida: vale a da nuvem, e a do aparelho vira cópia.
describe('perda de dados de 11/12', () => {
  function cheia() {
    const d = seed();
    d.absences.push(absence({ asbId: ID.laura, from: '2026-12-01', to: '2026-12-20', reason: 'Férias' }));
    d.weekOverrides = Array.from({ length: 30 }, (_, i) => ({ id: `w${i}`, week: '2026-12-07', asbId: ID.andrea, hour: 7 + (i % 6), kind: 'apoio' as const }));
    return d;
  }

  it('aparelho com escala vazia e "mudança pendente" não substitui a nuvem nem pergunta', async () => {
    const c = cloud();
    c.row = { data: cheia(), updated_at: '2026-12-09T13:09:58Z' };
    const ls = mem();
    ls.setItem('escala-ceo:sync-meta', JSON.stringify({ remoteAt: '2026-12-01T10:00:00Z', dirty: true }));
    const local = new MemoryAdapter();
    local.raw = JSON.stringify(seed());
    const statuses: SyncStatus[] = [];
    let kept = 0;
    const a = new SyncedAdapter(local, new SupabaseRemote({ url: 'https://x.supabase.co', key: 'k' }, async () => 't', c.fetchFn), ls, (s) => statuses.push(s), () => true);
    a.onCopyKept = () => kept++;
    const r = await a.load();
    expect(r.status).toBe('ok');
    if (r.status !== 'ok') throw new Error();
    expect(r.data.absences.length).toBe(1);
    expect(r.data.weekOverrides?.length).toBe(30);
    expect(statuses.some((s) => s.state === 'conflict')).toBe(false);
    expect(c.puts).toEqual([]);
    expect(kept).toBe(1);
  });

  it('quando pergunta (aparelho com mais conteúdo), mostra o que cada versão tem', async () => {
    const c = cloud();
    c.row = { data: seed(), updated_at: '2026-12-09T13:09:58Z' };
    const ls = mem();
    ls.setItem('escala-ceo:sync-meta', JSON.stringify({ remoteAt: '2026-12-01T10:00:00Z', dirty: true }));
    const local = new MemoryAdapter();
    local.raw = JSON.stringify(cheia());
    const statuses: SyncStatus[] = [];
    const a = new SyncedAdapter(local, new SupabaseRemote({ url: 'https://x.supabase.co', key: 'k' }, async () => 't', c.fetchFn), ls, (s) => statuses.push(s), () => true);
    await a.load();
    const conflict = statuses.find((s) => s.state === 'conflict');
    expect(conflict).toBeDefined();
    if (conflict?.state !== 'conflict') throw new Error();
    expect(conflict.cloud).toBe('escala inicial, sem nada cadastrado');
    expect(conflict.mine).toContain('1 ausências');
  });

  it('a pontuação conta o trabalho e a escala inicial vale zero', async () => {
    const { contentScore } = await import('../src/store/sync');
    expect(contentScore(seed())).toBe(0);
    expect(contentScore(cheia())).toBe(31);
  });
});
