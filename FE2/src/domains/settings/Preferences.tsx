// 설정창의 앱 설정 항목: 모양, 접근성, 시간과 날짜, 화면, 알림 메일, 단축키(목록은 core/shortcuts.ts).
// 값은 계정에 저장하고(prefs.ts → PATCH /me/preferences) 바꾸는 즉시 화면에 건다. 저장 버튼이 없다.
import { useContext, useRef, useState, type ReactNode } from 'react';
import { type Me } from '../../core/api';
import { setPref, usePrefs, type Prefs } from '../../core/prefs';
import { SavedContext } from './unsaved';
import { SHORTCUTS, searchShortcuts } from '../../core/shortcuts';
import { ShortcutTable } from '../../shell/Shortcuts';
import { PageHead } from '../../core/ui';

/**
 * 저장 결과: 성공은 프로필처럼 창 아래 떠 있는 "저장했어요." 줄로 알린다. 페이지 맨 아래 줄은 긴 페이지에서 화면 밖에 떠서
 * 위쪽 스위치를 누른 사람이 못 보고, 한 창 안에서 저장 확인이 두 모양이 된다. 실패 문장만 페이지 안에 남긴다(오래 읽어야 해서)
 */
function useSave() {
  const markSaved = useContext(SavedContext);
  const [failed, setFailed] = useState(false);
  // 빠르게 여러 번 바꾸면 응답이 보낸 순서와 다르게 올 수 있다. 앞 요청이 늦게 실패해 마지막 변경의 "저장했어요"를 덮지 않게
  // 마지막으로 보낸 요청의 결과만 보인다
  const last = useRef(0);
  const save = <K extends keyof Prefs>(key: K, value: Prefs[K]) => {
    const n = ++last.current;
    setFailed(false);
    setPref(key, value)
      .then(() => n === last.current && markSaved())
      .catch(() => n === last.current && setFailed(true));
  };
  // role=status 칸은 늘 두고 글만 바꾼다. 글과 함께 새로 끼운 live region은 화면낭독기가 읽지 않는 일이 많아서
  // 실패할 때마다 칸을 뺐다 끼우면 실패를 조용히 넘긴다
  const line = (
    <p className="field__help is-error" role="status">
      {failed ? '계정에 저장하지 못했어요. 이 기기에는 바뀌었어요. 잠시 뒤 다시 바꿔 주세요.' : ''}
    </p>
  );
  return { save, line };
}

function Page({ title, lead, children, line }: { title: string; lead: string; children: ReactNode; line: ReactNode }) {
  return (
    <div className="container stack-xl">
      <PageHead title={title} lead={lead} />
      <div className="settings">{children}</div>
      {line}
    </div>
  );
}

function Row({ title, line, children }: { title: string; line?: ReactNode; children: ReactNode }) {
  return (
    <section className="setting">
      <div className="stack-sm">
        <h3>{title}</h3>
        {line && <p className="muted">{line}</p>}
      </div>
      <div className="stack">{children}</div>
    </section>
  );
}

/** 여럿 중 하나 (라디오 카드) */
function Pick<K extends keyof Prefs>(props: {
  k: K;
  label: string;
  value: Prefs[K];
  options: { value: Prefs[K]; title: string; help?: string; sample?: string }[];
  onPick: (k: K, v: Prefs[K]) => void;
}) {
  return (
    <div className="choice-cards" role="radiogroup" aria-label={props.label}>
      {props.options.map((o) => (
        <label key={String(o.value)} className="choice-card">
          <input type="radio" name={props.k} checked={props.value === o.value} onChange={() => props.onPick(props.k, o.value)} />
          <span className="choice-card__title" style={o.sample ? { fontSize: o.sample } : undefined}>
            {o.title}
          </span>
          {o.help && <span className="choice-card__help">{o.help}</span>}
        </label>
      ))}
    </div>
  );
}

/** 켜고 끄기 한 줄 (디스코드 설정처럼 왼쪽에 이름·설명, 오른쪽 끝에 스위치, 줄 사이 구분선). 줄 어디를 눌러도 바뀐다 */
function Toggle<K extends keyof Prefs>({ k, label, help, on, onFlip }: { k: K; label: string; help?: string; on: boolean; onFlip: (k: K, v: Prefs[K]) => void }) {
  const id = `toggle-${String(k)}`;
  return (
    <label className="switch switch-row">
      <span className="switch-row__text">
        <span className="switch-row__title" id={id}>
          {label}
        </span>
        {help && <span className="switch-row__help">{help}</span>}
      </span>
      <input type="checkbox" role="switch" checked={on} onChange={(e) => onFlip(k, e.target.checked as Prefs[K])} aria-labelledby={id} />
      <span className="switch__track" aria-hidden="true" />
    </label>
  );
}

export function Appearance() {
  const p = usePrefs();
  const { save, line } = useSave();
  return (
    <Page title="모양" lead="테마와 글자 크기를 설정해요. 변경 사항은 바로 적용돼요." line={line}>
      <Row title="테마" line="'기기 설정 따르기'를 고르면 기기의 다크 모드에 맞춰 바뀌어요.">
        <Pick
          k="theme"
          label="테마"
          value={p.theme}
          onPick={save}
          options={[
            { value: 'system', title: '기기 설정 따르기' },
            { value: 'light', title: '밝게' },
            { value: 'dark', title: '어둡게' },
          ]}
        />
      </Row>
      <Row title="글자 크기" line="글자와 버튼, 간격 크기를 함께 조절해요.">
        <Pick
          k="text"
          label="글자 크기"
          value={p.text}
          onPick={save}
          options={[
            { value: 'sm', title: '작게', sample: '0.9rem' },
            { value: 'md', title: '보통', sample: '1rem' },
            { value: 'lg', title: '크게', sample: '1.12rem' },
            { value: 'xl', title: '아주 크게', sample: '1.24rem' },
          ]}
        />
      </Row>
    </Page>
  );
}

export function Accessibility() {
  const p = usePrefs();
  const { save, line } = useSave();
  return (
    <Page title="접근성" lead="화면 움직임과 링크 표시를 보기 편하게 설정해요." line={line}>
      <Row title="움직임" line="화면이 열리고 닫힐 때의 움직임이에요. 기기에서 동작 줄이기를 사용 중이면 해당 설정을 따라요.">
        <Pick
          k="motion"
          label="움직임"
          value={p.motion}
          onPick={save}
          options={[
            { value: 'system', title: '기기 설정 따르기' },
            { value: 'reduce', title: '늘 줄이기', help: '움직임 없이 바로 바뀌어요.' },
          ]}
        />
      </Row>
      <Row title="링크" line="링크를 색만으로 구분하기 어렵다면 켜 주세요.">
        <Toggle k="underline" label="링크에 늘 밑줄 긋기" help="글자색만으로 링크를 알아보기 어려울 때" on={p.underline} onFlip={save} />
      </Row>
    </Page>
  );
}

export function TimePrefs() {
  const p = usePrefs();
  const { save, line } = useSave();
  return (
    <Page title="시간과 날짜" lead="기록과 달력에 시간과 날짜를 보여 주는 방식이에요." line={line}>
      <Row title="시간 표시">
        <Pick
          k="clock"
          label="시간 표시"
          value={p.clock}
          onPick={save}
          options={[
            { value: '24', title: '24시간', help: '예: 15:05' },
            { value: '12', title: '오전·오후', help: '예: 오후 3:05' },
          ]}
        />
      </Row>
      <Row title="한 주의 시작 요일" line="홈의 달력이 이 요일부터 시작해요.">
        <Pick
          k="weekStart"
          label="한 주의 시작 요일"
          value={p.weekStart}
          onPick={save}
          options={[
            { value: 'mon', title: '월요일' },
            { value: 'sun', title: '일요일' },
          ]}
        />
      </Row>
    </Page>
  );
}

export function Screens() {
  const p = usePrefs();
  const { save, line } = useSave();
  return (
    <Page title="화면" lead="시작 화면과 오른쪽 보조 패널의 표시 여부를 설정해요." line={line}>
      <Row title="처음 열 화면" line="로그인하거나 앱을 열면 이 화면부터 보여요.">
        <Pick
          k="start"
          label="처음 열 화면"
          value={p.start}
          onPick={save}
          options={[
            { value: 'home', title: '홈', help: '모든 작업실과 광고주로 받은 프로젝트를 한곳에' },
            { value: 'projects', title: '프로젝트', help: '진행 중인 프로젝트 목록' },
          ]}
        />
      </Row>
      <Row title="오른쪽 보조 패널" line="넓은 화면 오른쪽에 프로젝트 현황, 다가오는 마감, 최근 소식을 표시해요.">
        <Toggle k="wing" label="오른쪽 보조 패널 보이기" help="넓은 화면에서 한눈에 보기·마감·최근 소식" on={p.wing} onFlip={save} />
      </Row>
    </Page>
  );
}

export function Notifications({ me }: { me: Me }) {
  const p = usePrefs();
  const { save, line } = useSave();
  // 받지 않는 메일의 스위치는 눌러도 아무 일이 없어 헷갈린다. 작업실이 없으면(광고주) 제작팀 메일을 통째로,
  // 대표인 작업실이 없으면 요금제 안내를 숨긴다. 작업실에 들어가거나 역할이 바뀌면 me가 새로 와서 다시 보인다
  const team = me.workspaces.length > 0;
  const owns = me.workspaces.some((w) => w.role === 'OWNER'); // 요금제 안내 메일은 대표만 받는다 (BE billing-notice.rules.ts)
  return (
    <Page title="알림 메일" lead="이메일로 받을 알림을 선택해요. 이메일 알림을 꺼도 앱 내 알림은 받을 수 있어요." line={line}>
      <Row title="광고주로 받는 메일">
        <Toggle k="emailReviewRequests" label="시안 검토 요청" help="새 시안을 검토해 달라는 요청과 시안 승인 취소" on={p.emailReviewRequests} onFlip={save} />
        <Toggle k="emailDeliveryReminders" label="수령 확인 알림" help="결과물을 아직 확인하지 않았을 때" on={p.emailDeliveryReminders} onFlip={save} />
      </Row>
      {team && (
        <Row title="제작팀으로 받는 메일">
          <Toggle k="emailDeliveryDecisions" label="광고주의 수령 확인·수정 요청" help="광고주가 결과물을 받았거나 고쳐 달라고 했을 때" on={p.emailDeliveryDecisions} onFlip={save} />
          {owns && <Toggle k="emailPlanReminders" label="요금제 안내" help="라이선스가 곧 끝나거나 끝났을 때 (대표)" on={p.emailPlanReminders} onFlip={save} />}
        </Row>
      )}
      <Row title="필수 안내 메일" line={<>보안, 이용 기한, 결제 관련 필수 안내는 <strong className="setting__must">수신을 해제할 수 없어요.</strong></>}>
        <ul className="plain stack-sm">
          <li>가입 확인, 비밀번호 재설정, 이메일 주소 바꾸기, 새 기기 로그인 같은 보안 알림</li>
          <li>작업실 초대</li>
          <li>결과물 도착 및 자동 수령 확정 안내</li>
          <li>환불 안내</li>
          <li>구독 결제 예정·결제 완료(영수증)·결제 실패·해지 안내</li>
        </ul>
      </Row>
    </Page>
  );
}

export function Keys() {
  // 표는 core/shortcuts.ts 목록을 그대로 그린다: 키를 바꾸면 이 표와 Ctrl+/ 도움말이 함께 바뀐다 (예전엔 여기 손으로 적어 어긋났다)
  const [q, setQ] = useState('');
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  const list = searchShortcuts(SHORTCUTS, q, mac);
  return (
    <div className="container stack-xl">
      <PageHead title="단축키" lead={<>키보드만으로 모든 곳을 다닐 수 있어요. 어디서나 {mac ? '⌘' : 'Ctrl'}+/ 로 이 표를 열어요.</>} />
      <input className="input" type="search" placeholder="단축키 찾기 (예: 쪽지, ctrl k)" aria-label="단축키 찾기" value={q} onChange={(e) => setQ(e.target.value)} />
      <ShortcutTable list={list} />
    </div>
  );
}
