import {
  cloneElement,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type ReactNode,
} from "react";
import { errorText } from "./api";
import { navigation } from "./router";
import { warnBeforeLeave } from "./platform";
import { doneLoad, failLoad, sameData, startLoad, type LoadState } from "./loadState";
import { I } from "./icons";
import { uiZoom } from "./uiScale";

export { I };

/**
 * 데이터를 읽는 칸의 네 상태(읽는 중·비어 있음·오류·채워짐)를 한 곳에서 다룬다.
 * - 요청마다 번호를 매겨 마지막 요청의 응답만 화면에 건다. 작업실·검색어·달·쪽을 빨리 바꾸면
 *   늦게 온 이전 응답이 새 결과를 덮을 수 있어서다. deps가 바뀌거나 화면이 사라질 때(cleanup)도 번호를 올려
 *   그 전 응답을 버린다(사라진 화면에 setState도 하지 않는다). reload로 부른 요청도 같은 규칙을 따른다.
 * - 다시 읽기(폴링·탭으로 돌아올 때 갱신)가 실패해도 마지막 data는 남긴다. 429·잠깐의 네트워크 오류 한 번에
 *   화면 전체가 오류 칸으로 바뀌지 않게 하려는 것이다. 이때는 Loaded가 내용 위에 작은 오류 줄을 띄운다
 */
/** deps를 비교용 글자로. 순환 참조 등으로 못 바꾸면 늘 같은 값: 대상 구분 없이 예전처럼 마지막 값을 보인다 */
function depsKey(deps: unknown[]): string {
  try {
    return JSON.stringify(deps);
  } catch {
    return '?';
  }
}

export function useLoad<T>(load: () => Promise<T>, deps: unknown[]) {
  const [state, setState] = useState<LoadState<T>>({ loading: true });
  const seq = useRef(0);
  // 대상 비교는 deps의 '값'으로: 같은 내용의 새 객체(예: me를 다시 받음)는 같은 대상이라 예전 값을 둔 채 다시 읽는다
  const key = depsKey(deps);
  const run = useCallback(() => {
    const n = ++seq.current;
    // 상태 바꾸기 규칙은 core/loadState.ts (대상이 바뀌면 예전 data를 버리고, 실패 때 값을 남기는 것은 같은 대상뿐)
    setState((s) => startLoad(s, key));
    load()
      .then(
        // 받은 내용이 전과 같으면 예전 객체를 그대로 둔다 → React가 렌더를 건너뛴다 (실시간 신호·2초 폴링마다 화면 전체가 다시 그려졌다)
        (data) => n === seq.current && setState((s) => doneLoad(s, key, data, sameData)),
      )
      .catch((e) => n === seq.current && setState((s) => failLoad(s, key, errorText(e))));
  // eslint-disable-next-line react-hooks/use-memo, react-hooks/exhaustive-deps -- 부르는 쪽이 넘긴 deps가 바뀔 때만 다시 읽는다 (load는 매 렌더 새 함수)
  }, deps);
  useEffect(() => {
    run();
    return () => {
      // eslint-disable-next-line react-hooks/exhaustive-deps -- seq는 DOM이 아니라 요청 번호: 정리할 때 올려 늦은 응답을 버리는 것이 목적이다
      seq.current++;
    };
  }, [run]);
  // 대상(deps)이 바뀌었으면 새 값이 올 때까지 예전 data를 보이지 않는다 (#9-2 — 작업실을 바꾸면 B 작업실 이름 옆에
  // A의 프로젝트가 보였고, B 요청이 실패하면 A 목록이 오류 줄과 함께 남았다). 같은 대상 다시 읽기(reload)는 예전 값을 둔 채 바꾼다
  const mine = state.owner === key;
  return { data: mine ? state.data : undefined, error: mine ? state.error : undefined, loading: mine ? state.loading : true, reload: run };
}

/** 버튼 하나의 요청: 진행 중 표시, 오류 문장 */
export function useAction() {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (fn: () => Promise<unknown>) => {
    if (pending.current) return false;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await fn();
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return { busy, error, setError, run };
}

/**
 * 읽는 중이면 뼈대, 처음부터 실패면 다시 하기, 아니면 내용.
 * 이미 받은 내용이 있는데 다시 읽기만 실패했으면 내용을 그대로 두고 위에 작은 오류 줄만 띄운다(useLoad 참고).
 * 이 줄은 role="status"다: 보던 내용은 남아 있어 끼어들어 읽을(alert) 만큼 급하지 않다
 */
export function Loaded<T>({
  state,
  rows = 3,
  children,
}: {
  state: { data?: T; error?: string; loading: boolean; reload: () => void };
  rows?: number;
  children: (data: T) => ReactNode;
}) {
  if (state.error && state.data === undefined)
    return (
      <div className="notice notice--error" role="alert">
        <p>{state.error}</p>
        <button type="button" className="btn btn--quiet" onClick={state.reload}>
          다시 불러오기
        </button>
      </div>
    );
  if (state.data === undefined)
    return (
      <div className="skeleton" aria-busy="true" aria-label="불러오는 중">
        {Array.from({ length: rows }, (_, i) => (
          <span key={i} />
        ))}
      </div>
    );
  if (state.error)
    return (
      <>
        <p className="error-line" role="status">
          {state.error}{" "}
          <button type="button" className="text-btn" onClick={state.reload}>
            다시 불러오기
          </button>
        </p>
        {children(state.data)}
      </>
    );
  return <>{children(state.data)}</>;
}

/**
 * 화면·설정 칸의 머리: 제목(+배지) · 설명 · 오른쪽 동작이 늘 같은 모양으로 한 줄에 선다.
 * 앱 화면은 level 1(h1), 설정 창 안 칸은 level 2(h2). eyebrow는 제목 위 작은 영문 표시(data-en)
 */
export function PageHead({ title, lead, badge, actions, level = 2, eyebrow, id }: { title: ReactNode; lead?: ReactNode; badge?: ReactNode; actions?: ReactNode; level?: 1 | 2; eyebrow?: string; id?: string }) {
  const H = level === 1 ? 'h1' : 'h2';
  return (
    <div className="page-head">
      <div>
        <H className="title-badge" id={id} data-en={eyebrow}>
          {title}
          {badge}
        </H>
        {lead && <p className="lead">{lead}</p>}
      </div>
      {actions && <div className="page-head__actions">{actions}</div>}
    </div>
  );
}

export function Empty({
  title,
  line,
  children,
}: {
  title: string;
  line: string;
  children?: ReactNode;
}) {
  return (
    <div className="empty">
      <h3>{title}</h3>
      <p>{line}</p>
      {children}
    </div>
  );
}

export function ErrorLine({ text }: { text: string }) {
  return (
    <p className="error-line" role="alert">
      {text}
    </p>
  );
}

/** 입력칸: 위에 이름, 아래에 도움말(오류가 나면 오류로 바뀜) */
export function Field({
  label,
  help,
  error,
  children,
}: {
  label: string;
  help?: string;
  error?: string;
  children: ReactNode;
}) {
  const helpId = useId();
  const text = error || help;
  // 도움말은 label 밖에 두고 aria-describedby로 잇는다: label이 도움말까지 감싸면 입력 칸의 이름(접근성 이름)에 도움말 문장이 통째로 섞였다.
  // 칸이 하나(대부분)일 때만 이어 준다. 모양은 그대로 (label은 display: contents로 .field 격자에 그대로 놓인다)
  // 오류면 aria-invalid도 같이 건다: 붉은 문장만 있고 칸이 '틀림' 상태가 아니면 화면 읽기 사용자는 어느 칸이 틀렸는지 모른다.
  // 부르는 쪽이 직접 건 aria-describedby·aria-invalid는 덮지 않고 잇거나 그대로 둔다 (사용자 Auth는 직접 건다)
  const control =
    text && isValidElement<{ "aria-describedby"?: string; "aria-invalid"?: boolean | "true" | "false" }>(children)
      ? cloneElement(children, {
          "aria-describedby": [children.props["aria-describedby"], helpId].filter(Boolean).join(" "),
          "aria-invalid": children.props["aria-invalid"] ?? (error ? true : undefined),
        })
      : children;
  return (
    <div className="field">
      <label className="field__wrap">
        <span className="field__label">{label}</span>
        {control}
      </label>
      {/* 도움말이 오류로 바뀌는 순간 화면 읽기 프로그램이 읽어 주게 polite 알림 영역으로 둔다
          (web.dev 접근 가능한 오류 안내: 칸을 떠날 때 생긴 오류는 polite로 한 번만 알린다. alert는 말하던 것을 끊어 ErrorLine에만 쓴다) */}
      <span id={helpId} className={error ? "field__help is-error" : "field__help"} aria-live="polite">
        {text}
      </span>
    </div>
  );
}

/**
 * 네이티브 dialog: 포커스 가두기·Esc 닫기를 브라우저가 해 준다.
 * dirty = 쓰다 만 내용이 있다. 그러면 Esc·바깥 누르기·'닫기' 세 길 모두 한 번 물어 예일 때만 닫는다
 * (실수로 바깥을 눌러 긴 글이 사라지지 않게). 안의 '취소' 같은 단추는 부르는 쪽이 정한다
 */
export function Dialog({
  open,
  title,
  onClose,
  dirty = false,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  dirty?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => open && dirty ? warnBeforeLeave() : undefined, [open, dirty]);
  const downOnSelf = useRef(false); // 안에서 눌러 바깥에서 뗀 경우는 바깥 누르기가 아니다 (아래 onClick)
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      d.showModal();
      // showModal은 첫 포커스 요소인 머리의 '닫기'로 포커스를 옮겨 입력 칸의 autoFocus를 덮는다. 쓸 칸이 있으면 첫 칸으로 옮긴다.
      // [autofocus]로는 못 찾는다(React는 autoFocus를 DOM 속성으로 남기지 않는다). 입력 칸이 없는 확인 창은 그대로 둔다
      d.querySelector<HTMLElement>(
        '.dialog__body > :not(.dialog__head) :is(input:not([type=hidden]):not([type=checkbox]):not([type=radio]), textarea, select)',
      )?.focus();
    }
    if (!open && d.open) d.close();
  }, [open]);
  const ask = () => (dirty ? askDiscard(onClose) : onClose());
  return (
    <dialog
      closedby={dirty ? "none" : undefined}
      ref={ref}
      className="dialog"
      aria-label={title}
      onKeyDown={(e) => {
        // closedby=none에서는 Esc가 cancel을 만들지 않는다. 입력 중인 이 창에서만
        // requestClose를 명시해 기존 cancel/버리기 확인 경로를 사용한다.
        if (!dirty || e.key !== 'Escape' || e.nativeEvent.isComposing || (e.target as Element).closest('dialog') !== ref.current) return;
        e.preventDefault();
        e.stopPropagation();
        if (typeof ref.current?.requestClose === 'function') ref.current.requestClose();
        else ask(); // requestClose가 없는 브라우저에서도 같은 확인 정책
      }}
      onCancel={(e) => {
        // 중첩 dialog에서 Esc(cancel)가 React 트리를 따라 바깥 설정창 onCancel까지 번져 설정창 전체가 닫히지 않게.
        // dirty가 아니면 네이티브 기본 동작(이 창만 닫기 → close → onClose)은 그대로 둔다
        e.stopPropagation();
        if (!dirty) return;
        // 기본 닫힘을 막아야 '아니요'를 골랐을 때 창이 그대로 남는다
        e.preventDefault();
        ask();
      }}
      onClose={() => {
        // 브라우저가 cancel을 막지 못하고 닫아 버린 경우(Chrome은 Esc를 연달아 누르면 preventDefault를 무시한다):
        // 아직 열려 있어야 하는데 '아니요'면 다시 연다
        if (open && dirty) {
          ref.current?.showModal();
          ask();
        } else onClose();
      }}
      // 누른 곳도 바깥이어야 닫는다: 입력칸 글자를 끌어 고르다 창 밖에서 떼면 click이 dialog에 와서, 쓰던 내용과 함께 닫혀 버렸다
      onMouseDown={(e) => {
        downOnSelf.current = e.target === ref.current;
      }}
      onClick={(e) => e.target === ref.current && downOnSelf.current && ask()}
    >
      {open && (
        <div className="dialog__body">
          <div className="dialog__head">
            <h2>{title}</h2>
            {/* 창 닫기는 어디서나 오른쪽 위 X 하나로 (설정창의 동그란 X와 같은 뜻) */}
            <IconButton icon={I.close} label="닫기" className="dialog__close" onClick={ask} />
          </div>
          {children}
        </div>
      )}
    </dialog>
  );
}

// 쓰던 내용 버리기 확인을 브라우저 confirm() 대신 앱 안 확인 창으로 묻는다.
// confirm()은 주소창 이름이 박힌 브라우저 창이라 모양이 다르고, 나중에 Electron 등으로 옮기면 그대로 쓸 수 없다.
// 앱 뿌리(App·AdminApp)에 ConfirmHost를 하나 두고, 어디서나 askDiscard로 연다 (열린 dialog 위에 새 dialog가 겹쳐 뜬다)
let pushAsk: ((a: ConfirmAsk | null) => void) | null = null;
export function askDiscard(onYes: () => void) {
  // shortcut: 호스트가 없으면(뿌리에 안 붙인 새 진입점) 묻지 않고 닫는다. 새 진입점을 만들면 ConfirmHost를 붙일 것
  if (!pushAsk) return onYes();
  pushAsk({ title: "닫을까요?", question: "쓰던 내용이 있습니다", confirmLabel: "버리고 닫기", onConfirm: async () => onYes() });
}
export function ConfirmHost() {
  const [ask, setAsk] = useState<ConfirmAsk | null>(null);
  const decision = useRef<((leave: boolean) => void) | null>(null);
  useEffect(() => navigation().setPrompt(decide => {
    decision.current = decide;
    setAsk({ title: "저장하지 않고 이동할까요?", question: "지금 작성 중인 내용은 사라져요. 계속 작성하려면 취소를 눌러 주세요.", confirmLabel: "버리고 이동", onConfirm: async () => {
      decision.current = null;
      decide(true);
    } });
  }), []);
  useEffect(() => {
    pushAsk = setAsk;
    return () => {
      pushAsk = null;
    };
  }, []);
  return <ConfirmDialog ask={ask} onClose={() => { decision.current?.(false); decision.current = null; setAsk(null); }} />;
}

/** 되돌릴 수 없는 일 앞에서 한 번 더 묻는다 */
export function ConfirmButton({
  label,
  question,
  confirmLabel,
  onConfirm,
  className = "btn btn--quiet",
  disabled = false,
  icon,
}: {
  label: string;
  question: string;
  confirmLabel: string;
  onConfirm: () => Promise<unknown>;
  className?: string;
  /** 있으면 글자 대신 아이콘 단추로 그린다 (label은 툴팁·화면 읽기 이름이 된다). 줄마다 붙는 지우기·빼기에 쓴다 */
  icon?: string;
  /** 옆 버튼의 요청이 진행 중일 때 이 버튼을 막는다 (예: 수락 중에는 거절을 못 열게) */
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const act = useAction();
  // 닫을 때 지난 오류를 지운다: 다시 열었을 때 이미 지난 실패 문장이 보이지 않게 (ConfirmDialog와 같게)
  const close = () => {
    act.setError("");
    setOpen(false);
  };
  return (
    <>
      {icon ? (
        <IconButton
          icon={icon}
          label={label}
          tone="danger"
          disabled={disabled}
          onClick={() => setOpen(true)}
        />
      ) : (
        <button
          type="button"
          className={className}
          disabled={disabled}
          onClick={() => setOpen(true)}
        >
          {label}
        </button>
      )}
{/* 열 때만 그린다 (#12-2): 목록 행마다 닫힌 <dialog>와 hook이 미리 만들어져 있었다 */}
      {open && (
      <Dialog open={open} title={label} onClose={close}>
        <p>{question}</p>
        {act.error && <ErrorLine text={act.error} />}
        <div className="actions">
          <button type="button" className="btn btn--quiet" autoFocus onClick={close}>
            취소
          </button>
          <button
            type="button"
            className="btn btn--danger"
            disabled={act.busy}
            aria-busy={act.busy}
            onClick={() => act.run(onConfirm).then((ok) => ok && close())}
          >
            {confirmLabel}
          </button>
        </div>
      </Dialog>
      )}
    </>
  );
}

/** 주소의 일부(초대 링크·메일 링크)로 열린 화면에서 쓰는 가운데 카드 */
export function Sheet({
  title,
  lead,
  children,
}: {
  title: string;
  lead?: string;
  children: ReactNode;
}) {
  return (
    <main className="sheet-page" id="main">
      <div className="sheet stock">
        <h1>{title}</h1>
        {lead && <p className="lead">{lead}</p>}
        {children}
      </div>
    </main>
  );
}

/** 24칸 선 아이콘 하나 (d = path). 색은 글자색, 굵기는 app.css .icon */
export function Icon({ d, className }: { d: string; className?: string }) {
  return (
    <svg
      className={className ? `icon ${className}` : "icon"}
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
}

/**
 * 아이콘만 있는 단추 (디스코드·슬랙의 줄 끝 단추처럼). 글자가 없으니 label이 꼭 있어야 한다:
 * 화면 읽기 프로그램이 읽는 이름(aria-label)이자, 마우스를 올리거나 키보드로 왔을 때 뜨는 툴팁(data-tip, app.css)이다.
 * tone="danger"는 지우기처럼 되돌리기 어려운 일 (올렸을 때 빨갛게)
 */
export function IconButton({
  icon,
  label,
  tone,
  className = "",
  ...rest
}: { icon: string; label: string; tone?: "danger" } & Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  "children" | "aria-label"
>) {
  return (
    <button
      type="button"
      {...rest}
      className={`icon-btn${tone === "danger" ? " icon-btn--danger" : ""}${className ? ` ${className}` : ""}`}
      aria-label={label}
      data-tip={label}
    >
      <Icon d={icon} />
    </button>
  );
}

/**
 * 사람 얼굴 칸: 프로필 사진이 있으면 사진, 없으면 이름 첫 글자 (디스코드·슬랙 아바타). 옆에 이름을 같이 쓰므로 그림 자체는 읽지 않는다.
 * size는 px (기본 32). 모양은 app.css .avatar
 */
export function Avatar({
  name,
  src,
  size = 32,
  presence,
  person,
}: {
  name: string;
  src?: string | null;
  /** 이 사람의 userId. 주면 얼굴에 올리거나 눌렀을 때 사람 카드가 뜬다 (core/ProfileCard.tsx가 data-person을 본다) */
  person?: string;
  size?: number;
  /** 접속 상태 점 (슬랙처럼 오른쪽 아래). 볼 수 없는 사람이면 넘기지 않는다 → 점 없음 (core/presence.ts usePresence) */
  presence?: { state: "active" | "away" | "offline"; dnd?: boolean };
}) {
  if (presence) {
    const label = `${presence.state === "active" ? "활동 중" : presence.state === "away" ? "자리 비움" : "오프라인"}${presence.dnd ? " · 알림 일시 중지" : ""}`;
    // 사진은 둥글게 잘리는(overflow) 상자라 점을 바깥 감싸개에 얹는다. 점 뜻은 말풍선(title)과 화면 읽기용 글로
    return (
      <span className="avatar-wrap" title={label} data-person={person}>
        <Avatar name={name} src={src} size={size} />
        <span className={`avatar__dot is-${presence.state}${presence.dnd ? " is-dnd" : ""}`} aria-hidden="true" />
        <span className="visually-hidden">{label}</span>
      </span>
    );
  }
  return (
    <span
      className="avatar"
      style={{ "--avatar": `${size}px` } as CSSProperties}
      aria-hidden="true"
      data-person={person}
    >
      {src ? (
        <img src={src} alt="" width={size} height={size} draggable={false} />
      ) : (
        ([...name.trim()][0] ?? "?")
      )}
    </span>
  );
}

/** 프로필 카드 위 띠의 배경: 사진이 있으면 사진, 없으면 고른 색, 둘 다 없으면 CSS 기본색 (내 설정 미리보기·이름 카드가 같이 쓴다) */
export const bandStyle = (
  banner?: string | null,
  color?: string | null,
): CSSProperties | undefined =>
  banner
    ? {
        // 따옴표·역빗금·줄바꿈을 %로 바꿔 둔다: 값이 url("…") 밖으로 빠져나가 다른 주소를 부르지 못하게 (data URL에는 원래 없는 글자)
        backgroundImage: `url("${banner.replace(/["\\\n\r]/g, encodeURIComponent)}")`,
        backgroundSize: "cover",
        backgroundPosition: "center",
      }
    : color
      ? { background: color }
      : undefined;

export function GearIcon() {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
      {/* 톱니바퀴 (Lucide settings, ISC). 해 모양(밝게 보기)과 헷갈리지 않게 바퀴 테두리가 있는 모양 */}
      <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

/**
 * 가로 탭 (WAI-ARIA tabs). Tab 한 번에 들어와(지금 탭만 tabIndex 0) ←→·Home·End로 옮기면 바로 그 탭이 열린다.
 * 내용 칸은 부르는 쪽이 <div role="tabpanel" id={panelId} aria-labelledby={`${idPrefix}-${value}`}>로 감싼다.
 * 모양은 app.css .tabs (밑줄 탭). count가 있으면 이름 옆에 숫자 배지
 */
export function Tabs<K extends string>({
  label,
  items,
  value,
  onChange,
  idPrefix = "tab",
  panelId = "tab-panel",
}: {
  label: string;
  /** locked: 아직 열리지 않은 탭이면 그 이유 (예: '6단계 촬영·제작부터 열려요'). 자물쇠와 함께 흐리게 보이고, 열리지 않고, 마우스를 올리면 title로·누르면 탭 줄 아래 한 줄(role=status)로 이유를 알린다 */
  items: {
    key: K;
    label: string;
    count?: number;
    icon?: string;
    locked?: string;
    /** 이 탭에 아직 안 본 새 항목이 있음 (공지·최근 소식, core/seen.ts): 이름 옆 빨간 점 */
    dot?: boolean;
  }[];
  value: K;
  onChange: (key: K) => void;
  idPrefix?: string;
  panelId?: string;
}) {
  const list = useRef<HTMLDivElement>(null);
  // ←→·Home·End는 열린 탭 사이에서만 옮긴다 (잠긴 탭에 포커스가 가도 열 수 없으니 건너뛴다)
  const open = items.filter((t) => !t.locked);
  const move = (key: K) => {
    onChange(key);
    list.current?.querySelector<HTMLElement>(`#${idPrefix}-${key}`)?.focus();
  };
  // 좁은 화면에서 탭 줄이 가로로 넘치면(휴대폰 프로젝트 탭) 고른 탭을 줄 가운데로 데려온다: 메일 링크로 '납품' 탭에 들어오면
  // 고른 탭이 줄 밖에 숨어 어디 있는지 모른다. 줄 안의 가로 스크롤만 옮긴다 (scrollIntoView는 화면 전체를 세로로도 움직인다).
  // 넘치지 않는 탭 줄에서는 아무 일도 하지 않아 다른 화면의 탭은 그대로다
  useEffect(() => {
    const l = list.current;
    const el = l?.querySelector<HTMLElement>(`#${idPrefix}-${value}`);
    if (!l || !el || l.scrollWidth <= l.clientWidth) return;
    l.scrollLeft +=
      el.getBoundingClientRect().left -
      l.getBoundingClientRect().left -
      (l.clientWidth - el.offsetWidth) / 2;
  }, [value, idPrefix]);
  // 줄 밖에 탭이 더 있으면 그쪽 끝을 흐리게(app.css .tabs[data-more]): 스크롤바를 숨겨 두어 390px에서 뒤쪽 탭이 있는지 몰랐다.
  // 상태로 두면 스크롤마다 다시 그리므로 속성만 바로 바꾼다
  useEffect(() => {
    const l = list.current;
    if (!l) return;
    const mark = () => {
      const left = l.scrollLeft > 1;
      const right = l.scrollLeft + l.clientWidth < l.scrollWidth - 1;
      const more = left && right ? "both" : left ? "left" : right ? "right" : "";
      if (more) l.dataset.more = more;
      else delete l.dataset.more;
    };
    mark();
    l.addEventListener("scroll", mark, { passive: true });
    const ro = new ResizeObserver(mark);
    ro.observe(l);
    return () => {
      l.removeEventListener("scroll", mark);
      ro.disconnect();
    };
  }, [items.length]);
  // 잠긴 탭을 누르면 그 이유를 탭 줄 바로 아래 한 줄로 보인다. 말풍선(::after)은 탭 줄의 가로 스크롤(overflow)에 잘리고
  // 휴대폰에는 hover가 없어, 눌러도 왜 안 열리는지 눈으로 볼 길이 없었다. 다른 탭을 고르면 지운다
  const [note, setNote] = useState<string>();
  // 떠 있는 안내라 오래 두면 아래 내용을 가린다: 4초 뒤 스스로 닫는다
  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(undefined), 4000);
    return () => clearTimeout(t);
  }, [note]);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- 다른 탭을 고르면 잠긴 탭 안내를 지운다
  useEffect(() => setNote(undefined), [value]);
  return (
    <>
      <div className="tabs" role="tablist" aria-label={label} ref={list}>
        {items.map((t) => {
          const i = open.indexOf(t);
          return (
            <button
              key={t.key}
              type="button"
              role="tab"
              id={`${idPrefix}-${t.key}`}
              aria-selected={value === t.key}
              aria-controls={panelId}
              aria-disabled={t.locked ? true : undefined}
              title={t.locked}
              tabIndex={value === t.key ? 0 : -1}
              className={t.locked ? "tabs__item is-locked" : "tabs__item"}
              onClick={() => (t.locked ? setNote(t.locked) : onChange(t.key))}
              onKeyDown={(e) => {
                const next = {
                  ArrowRight: open[i + 1],
                  ArrowLeft: open[i - 1],
                  Home: open[0],
                  End: open[open.length - 1],
                }[e.key];
                if (!next) return;
                e.preventDefault();
                move(next.key);
              }}
            >
              {t.icon && <Icon d={t.icon} />}
              {t.label}
              {t.locked && (
                <>
                  <Icon d={I.lock} className="tabs__lock" />
                  <span className="visually-hidden">, {t.locked}</span>
                </>
              )}
              {t.count !== undefined && t.count > 0 && (
                <span className="tabs__count">{t.count}</span>
              )}
              {t.dot && (
                <span className="unread-dot tabs__dot" role="img" aria-label="새 항목 있음" />
              )}
            </button>
          );
        })}
      </div>
      {/* 탭 줄 밖에 둔다: tablist 안에는 tab만 있어야 한다. 화면 읽기는 탭 이름 뒤 숨은 글자로 이미 이유를 듣고, 누르면 이 줄로 한 번 더 듣는다 */}
      {note && (
        <p className="tabs__note" role="status">
          <Icon d={I.lock} />
          {note}
        </p>
      )}
    </>
  );
}

/**
 * 메뉴 한 줄. color: 아이콘 대신 색 점(팀 역할처럼 색이 곧 이름인 것), hint: 오른쪽 흐린 보조 글자(예: 인원수),
 * checked: 고르기 메뉴(하나만 고름)의 지금 값 — 있으면 menuitemradio로 읽히고 고른 줄 끝에 ✓
 */
export type MenuItem = {
  label: string;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  icon?: string;
  color?: string;
  hint?: string;
  checked?: boolean;
  multi?: boolean;
  divider?: boolean;
  lead?: ReactNode;
}; // divider: 이 줄 위에 나눔선 (묶음 사이). lead: 아이콘 자리에 그림(작업실 아이콘 등)을 그대로 넣을 때

/**
 * 드롭다운 메뉴 (WAI-ARIA menu button). 단추를 누르거나 ↓로 열고, ↑↓·Home·End로 고르고 Enter로 실행, ESC·Tab·바깥 누르기로 닫힌다.
 * 닫히면 포커스는 단추로 돌아간다. 기본 단추는 ⋯ (더보기). align="end"면 오른쪽 끝에 맞춰 연다.
 * 모양은 app.css .menu·.menu__item (작업실 메뉴와 같다)
 */
export function Menu({
  label,
  items,
  trigger,
  align = "end",
  className = "icon-btn",
  tip = true,
}: {
  label: string;
  items: MenuItem[];
  trigger?: ReactNode;
  align?: "start" | "end";
  className?: string;
  /** 단추 말풍선(data-tip). 말풍선이 바로 옆 내용(쪽지 글 등)을 가리는 자리에서는 끈다 (이름은 aria-label로 그대로 읽힌다) */
  tip?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const menuItems = () => [
    ...(wrap.current?.querySelectorAll<HTMLElement>(
      "[role^=menuitem]:not([disabled])",
    ) ?? []),
  ];
  const focusItem = (i: number) => {
    const all = menuItems();
    all[(i + all.length) % all.length]?.focus();
  };
  const close = (refocus = true) => {
    setOpen(false);
    if (refocus) btn.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    // 화면 밖으로 나가면 반대쪽에 맞춰 연다 (폰에서 왼쪽 끝 단추의 메뉴를 오른쪽 맞춤으로 열면 왼쪽 밖으로 나간다)
    const menu = wrap.current?.querySelector<HTMLElement>("[role=menu]");
    if (menu) {
      const r = menu.getBoundingClientRect();
      // 가로도 창뿐 아니라 메뉴를 자르는 가장 가까운 상자(overflow) 안에 들어오게 본다:
      // 쪽지 창의 받은 쪽지 ⋯는 오른쪽 맞춤으로 열면 대화 상자 왼쪽 밖으로 잘려 '신고'를 누를 수 없었다
      let left = 0;
      let right = innerWidth;
      for (let p = wrap.current?.parentElement; p; p = p.parentElement) {
        const cs = getComputedStyle(p);
        if (/auto|scroll|hidden|clip/.test(cs.overflowX)) {
          const pr = p.getBoundingClientRect();
          left = Math.max(left, pr.left);
          right = Math.min(right, pr.right);
          break;
        }
      }
      if (r.left < left + 8) Object.assign(menu.style, { left: "0", right: "auto" });
      else if (r.right > right - 8)
        Object.assign(menu.style, { left: "auto", right: "0" });
      // 세로도 본다: 가장 가까운 스크롤 조상(팀원 목록 상자 등, 없으면 창) 아래 끝을 넘으면 위로 연다.
      // 상자 안 ⋯ 메뉴의 아래 항목(대표 넘기기·내보내기)이 상자에 잘려 안 보이던 문제
      let lo = 0;
      let hi = innerHeight;
      for (let p = wrap.current?.parentElement; p; p = p.parentElement) {
        if (/auto|scroll/.test(getComputedStyle(p).overflowY)) {
          const pr = p.getBoundingClientRect();
          lo = Math.max(lo, pr.top);
          hi = Math.min(hi, pr.bottom);
          break;
        }
      }
      if (menu.getBoundingClientRect().bottom > hi) {
        Object.assign(menu.style, { top: "auto", bottom: "calc(100% + var(--space-xs))" });
        const m = menu.getBoundingClientRect();
        // 위로 열어도 넘치면(맨 아래·맨 위 줄 등) 상자 밖 화면 기준(fixed)으로 단추 옆에 그린다
        if (m.top < lo) {
          const b = btn.current!.getBoundingClientRect();
          const z = uiZoom(); // 화면 좌표 → CSS px (core/uiScale.ts)
          Object.assign(menu.style, {
            position: "fixed",
            bottom: "auto",
            right: "auto",
            left: `${m.left / z}px`,
            top: `${Math.max(8, Math.min(b.bottom + 4, innerHeight - m.height - 8)) / z}px`,
          });
        }
      }
    }
    focusItem(0);
    const onDown = (e: PointerEvent) =>
      !wrap.current?.contains(e.target as Node) && setOpen(false);
    addEventListener("pointerdown", onDown);
    return () => removeEventListener("pointerdown", onDown);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 메뉴를 열고 닫을 때만 돈다 (focusItem은 매 렌더 새 함수)
  }, [open]);
  // 고를 항목이 하나도 없으면(예: 팀원 목록의 내 줄·대표 줄) ⋯ 단추 자체를 숨긴다.
  // 단추만 두면 눌러도 빈 상자만 열려 "점 3개가 작동하지 않는다"로 보였다
  if (items.length === 0) return null;
  return (
    <div className={`dropdown dropdown--${align}`} ref={wrap}>
      <button
        ref={btn}
        type="button"
        className={className}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={trigger ? undefined : label}
        data-tip={trigger || !tip ? undefined : label}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        {trigger ?? <Icon d={I.more} className="icon--more" />}
      </button>
      {open && (
        <div
          className="menu"
          role="menu"
          aria-label={label}
          onKeyDown={(e) => {
            const all = menuItems();
            const i = all.indexOf(document.activeElement as HTMLElement);
            if (e.key === "ArrowDown") focusItem(i + 1);
            else if (e.key === "ArrowUp") focusItem(i - 1);
            else if (e.key === "Home") focusItem(0);
            else if (e.key === "End") focusItem(all.length - 1);
            else if (e.key === "Escape") close();
            else if (e.key === "Tab") return close(false);
            else return;
            e.preventDefault();
            e.stopPropagation(); // ESC가 바깥 창(설정창 등)까지 닫지 않게
          }}
        >
          {items.map((it) => (
            <button
              key={it.label}
              type="button"
              role={
                it.checked === undefined
                  ? "menuitem"
                  : it.multi
                    ? "menuitemcheckbox"
                    : "menuitemradio"
              }
              aria-checked={it.checked}
              tabIndex={-1}
              // 체크 항목은 열린 채 남으므로 진짜 disabled를 걸면 누른 항목에서 포커스가 빠져 ↑↓·ESC가 먹지 않는다. aria-disabled로만 막는다
              disabled={it.disabled && !it.multi}
              aria-disabled={(it.multi && it.disabled) || undefined}
              className={`menu__item${it.danger ? " menu__item--danger" : ""}${it.divider ? " menu__item--divider" : ""}`}
              onClick={() => {
                if (it.multi && it.disabled) return;
                // 여러 개 고르는 체크 항목(팀 역할)은 열어 둔 채 바로 바꾼다 — 디스코드 역할 토글처럼. 바깥·ESC로 닫는다
                if (!it.multi) close();
                it.onSelect();
              }}
            >
              {it.lead ? (
                <span className="menu__lead" aria-hidden="true">
                  {it.lead}
                </span>
              ) : it.color ? (
                <span
                  className="menu__dot"
                  style={{ background: it.color }}
                  aria-hidden="true"
                />
              ) : (
                it.icon && <Icon d={it.icon} />
              )}
              <span className="menu__text">{it.label}</span>
              {it.hint && <span className="menu__hint">{it.hint}</span>}
              {it.checked && <Icon d={I.check} className="menu__check-end" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** 확인 창에 넣을 내용. ⋯ 메뉴 항목처럼 단추가 따로 없는 곳에서 연다 */
export type ConfirmAsk = {
  title: string;
  question: string;
  confirmLabel: string;
  onConfirm: () => Promise<unknown>;
  /** 기본 true(빨간 확인). 승인처럼 위험하지는 않지만 되돌리기 어려운 일은 false로 보통 단추를 쓴다 */
  danger?: boolean;
};

/** ConfirmButton과 같은 확인 창(취소 + 빨간 확인)을 코드로 연다: ask가 있으면 열리고 null이면 닫힌다 */
export function ConfirmDialog(props: { ask: ConfirmAsk | null; onClose: () => void }) {
  // 물을 것이 있을 때만 그린다 (#12-2): 닫힌 확인 창이 행·화면마다 <dialog>와 hook을 들고 있었다
  return props.ask ? <ConfirmDialogOpen ask={props.ask} onClose={props.onClose} /> : null;
}

function ConfirmDialogOpen({
  ask,
  onClose,
}: {
  ask: ConfirmAsk | null;
  onClose: () => void;
}) {
  const act = useAction();
  const close = () => {
    act.setError("");
    onClose();
  };
  return (
    <Dialog open={!!ask} title={ask?.title ?? ""} onClose={close}>
      <p>{ask?.question}</p>
      {act.error && <ErrorLine text={act.error} />}
      <div className="actions">
        <button type="button" className="btn btn--quiet" autoFocus onClick={close}>
          취소
        </button>
        <button
          type="button"
          className={ask?.danger === false ? "btn" : "btn btn--danger"}
          disabled={act.busy}
          aria-busy={act.busy}
          onClick={() =>
            ask && act.run(ask.onConfirm).then((ok) => ok && close())
          }
        >
          {ask?.confirmLabel}
        </button>
      </div>
    </Dialog>
  );
}

/** 작업실 표시: 아이콘이 있으면 그림, 없으면 이름 첫 글자. 감싸는 칸(.ws-tile)의 크기·모양을 그대로 채운다 */
export function WsMark({ ws }: { ws: { name: string; icon?: string | null } }) {
  return ws.icon ? (
    <img
      className="ws-img"
      src={ws.icon}
      alt=""
      width={128}
      height={128}
      draggable={false}
    />
  ) : (
    <>{[...ws.name][0]}</>
  );
}
