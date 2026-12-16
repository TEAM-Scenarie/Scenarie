// 웹/Electron이 함께 쓰는 내부 이동 보호. 화면을 버리기 전에 결정하고,
// 뒤로/앞으로 이동은 기존 history 위치로 돌아온 뒤 확인하므로 스택을 덮지 않는다.
export type NavigationGuard = { blocks: (to: URL) => boolean; onBlocked?: () => void };
type State = Record<string, unknown>;
type Entry = { id: string; index: number };
export type NavigationHost = {
  url: () => string;
  state: () => unknown;
  push: (state: State, to: string) => void;
  replace: (state: State, to: string) => void;
  traverse: (delta: number) => void;
};
const KEY = '__scenarieNavigation';
const object = (s: unknown): State => s && typeof s === 'object' ? s as State : {};
const entry = (s: unknown): Entry | undefined => {
  const v = object(s)[KEY] as Entry | undefined;
  return v && typeof v.id === 'string' && Number.isInteger(v.index) ? v : undefined;
};

export class NavigationController {
  private id: string;
  private index: number;
  private guards = new Set<NavigationGuard>();
  private prompting = false;
  private approved = false;
  private restoring: { index: number; after: () => void } | null = null;
  private permitted: number | null = null;
  private prompt: (decide: (leave: boolean) => void) => void = decide => decide(false);

  private host: NavigationHost;
  constructor(host: NavigationHost, id: string) {
    this.host = host;
    const current = entry(host.state());
    this.id = current?.id ?? id;
    this.index = current?.index ?? 0;
    this.write(host.url(), true);
  }

  setPrompt(prompt: (decide: (leave: boolean) => void) => void) {
    this.prompt = prompt;
    return () => { this.prompt = decide => decide(false); };
  }

  register(guard: NavigationGuard) {
    this.guards.add(guard);
    return () => { this.guards.delete(guard); };
  }

  private write(to: string, replace: boolean) {
    if (!replace) this.index++;
    const state = { ...object(this.host.state()), [KEY]: { id: this.id, index: this.index } };
    if (replace) this.host.replace(state, to);
    else this.host.push(state, to);
  }

  private check(to: URL, commit: () => void) {
    if (this.approved) { commit(); return true; }
    if (this.prompting || this.restoring) return false;
    const guards = [...this.guards].filter(g => g.blocks(to));
    const blockers = guards.filter(g => g.onBlocked);
    if (blockers.length) {
      blockers.forEach(g => g.onBlocked?.());
      return false;
    }
    if (!guards.length) { commit(); return true; }
    this.prompting = true;
    this.prompt(leave => {
      this.prompting = false;
      if (leave) {
        this.approved = true;
        try { commit(); } finally { this.approved = false; }
      }
    });
    return false;
  }

  action(commit: () => void) {
    return this.check(new URL("/__leave_current_work__", this.host.url()), commit);
  }

  navigate(to: string, replace: boolean, commit: () => void, after?: () => void, committed = false) {
    const current = new URL(this.host.url());
    const next = new URL(to, current);
    if (next.protocol !== current.protocol || next.host !== current.host) throw new Error('앱 안에서 열 수 없는 주소예요.');
    const run = () => {
      this.write(next.href, replace);
      after?.();
      commit();
    };
    if (committed) { run(); return true; }
    return this.check(next, run);
  }

  /** true면 이 popstate는 복구용 또는 확인 전 이동이므로 앱에 전달하지 않는다. */
  pop(): boolean {
    const next = entry(this.host.state());
    if (!next || next.id !== this.id) return false; // 문서 경계는 beforeunload/네이티브 창 정책이 담당한다
    if (this.restoring) {
      if (next.index !== this.restoring.index) {
        this.host.traverse(this.restoring.index - next.index);
      } else {
        const after = this.restoring.after;
        this.restoring = null;
        after();
      }
      return true;
    }
    if (this.permitted === next.index) {
      this.permitted = null;
      this.index = next.index;
      return false;
    }
    const to = new URL(this.host.url());
    const blocked = [...this.guards].some(g => g.blocks(to));
    if (!blocked || next.index === this.index) {
      this.index = next.index;
      return false;
    }
    const delta = this.index - next.index;
    this.restoring = { index: this.index, after: () => {
      this.check(to, () => {
        this.permitted = next.index;
        this.host.traverse(-delta);
      });
    } };
    this.host.traverse(delta);
    return true;
  }
}

/** 내부 탭을 오가도 브리프는 유지되지만 견적서/정보는 설정 항목을 떠나면 내려간다. */
export function leavesProject(to: URL, pid: string, section?: 'quote' | 'info') {
  if (to.pathname !== `/projects/${pid}`) return true;
  return !!section && (to.searchParams.get('tab') !== 'settings' || to.searchParams.get('section') !== section);
}
