import { externalLinkClick, isDesktop } from '../../core/platform';
import { useContext, useEffect, useRef, useState, type CSSProperties } from 'react';
import { todayKST } from '../../core/kstDate';
import { API, api, ApiError, blob, setToken, type Contact, type Me } from '../../core/api';
import { showUid } from '../../core/invite';
import { PhotoCrop } from '../../core/PhotoCrop';
import { day, dayTime } from '../../core/labels';
import { Avatar, bandStyle, ConfirmButton, ConfirmDialog, Dialog, ErrorLine, Field, I, Icon, IconButton, Loaded, Menu, useAction, useLoad, WsMark, type ConfirmAsk, PageHead } from '../../core/ui';
import { oauthLink, rememberSettingsReturn } from '../auth/Auth';
import { SavedContext, useUnsaved } from '../settings/unsaved';
import { TEAM_ROLE_COLORS } from '../workspaces/TeamRoles';
import { copyText, download as saveFile, oauthLinkClick, startOAuth, webOrigin } from '../../core/platform';

type Session = { id: string; device: string; ip: string; lastUsedAt: string; current: boolean };
type Provider = { provider: string; email: string; connectedAt: string };
/** 전화기(수화기) 그림. 공용 I에 없고 연락처 줄에서만 쓴다 */
const PHONE_ICON = 'M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.8.7a2 2 0 0 1 1.7 2z';

const PARTS = {
  profile: { title: '프로필', lead: '팀원과 광고주에게 표시되는 이름과 연락처예요.' },
  security: { title: '보안 및 로그인', lead: '비밀번호와 구글 계정 연결, 로그인된 기기를 관리해요.' },
  account: { title: '계정', lead: '로그인 이메일을 바꾸거나 탈퇴해요.' },
};

/**
 * 설정창 안에서 다른 항목으로 가는 길 (SettingsPanel이 넘긴다). 둘 다 저장하지 않은 변경 확인(guard)을 거친다:
 * 여기서 setQuery를 직접 부르면 고치던 연락처가 알림 줄 없이 버려진다
 */
type Go = { open: (key: string) => unknown; openWs: (workspaceId: string) => void };

/** 설정창의 내 계정 항목: profile = 이름·전화, security = 비밀번호·구글·기기, account = 이메일 바꾸기·탈퇴 */
export default function Account({ me, onChange, onLogout, part, open, openWs }: { me: Me; onChange: () => Promise<void>; onLogout: () => void; part: keyof typeof PARTS } & Go) {
  // 비밀번호를 바꾸거나 만들면 BE가 다른 기기를 모두 끊고 이 기기에도 새 세션을 준다. 아래 기기 목록이 끊긴 기기를 그대로 보이지 않게 새로 읽힌다
  const [sessionsKey, setSessionsKey] = useState(0);
  return (
    <div className="container stack-xl">
      <PageHead title={PARTS[part].title} lead={part === 'account' ? `${me.email}로 로그인되어 있어요.` : PARTS[part].lead} />
      <div className="settings">
        {part === 'profile' && <Profile me={me} onChange={onChange} open={open} />}
        {part === 'security' && (
          <>
            <Password me={me} onChange={onChange} onDone={() => setSessionsKey((k) => k + 1)} />
            <Google me={me} />
            <Sessions key={sessionsKey} />
          </>
        )}
        {part === 'account' && (
          <>
            <Email me={me} />
            <Export />
            <WorkspaceTrash onChange={onChange} />
            <Withdraw me={me} onDone={onLogout} openWs={openWs} />
            <Consent me={me} />
          </>
        )}
      </div>
    </div>
  );
}

function Section({ title, line, children }: { title: string; line?: React.ReactNode; children: React.ReactNode }) {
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

/** 프로필: 이름·별명·직함·소개, 연락처(기본 + 더 두기), 작업실별 별명 */
function Profile({ me, onChange, open }: { me: Me; onChange: () => Promise<void>; open: Go['open'] }) {
  // 미리보기 카드는 프로필 화면 오른쪽에 붙여 둔다: 사진·배경을 바꿔도 결과가 한참 아래 '이름과 별명' 옆에만 보여 스크롤해야 확인됐다.
  // 이름 칸은 저장 전에도 카드에 바로 보이도록 Identity가 쓰는 중인 값을 올려 받는다
  const [draft, setDraft] = useState({ name: me.name, nickname: me.nickname ?? '', title: me.title ?? '', bio: me.bio ?? '' });
  return (
    <div className="profile-layout">
      <div className="profile-layout__main">
        <Photo me={me} onChange={onChange} />
        <CardBackground me={me} onChange={onChange} />
        <Identity me={me} onChange={onChange} onDraft={setDraft} />
        {/* 저장한 뒤 서버가 맞춘 모양(소문자 이메일·전화 저장 모양)으로 다시 보이게, 바뀌면 새로 그린다 */}
        <Contacts key={JSON.stringify([me.phone, me.contacts])} me={me} onChange={onChange} open={open} />
        {me.workspaces.length > 0 && <WorkspaceNicknames me={me} onChange={onChange} />}
      </div>
      <ProfileCard {...draft} avatar={me.avatar} banner={me.banner} bannerColor={me.bannerColor} />
    </div>
  );
}

/**
 * 프로필 카드 배경 (디스코드 프로필 배너처럼): 띠 색을 고르거나 사진을 넣는다. 사진이 있으면 사진이 먼저 보인다.
 * 사진처럼 고르면 바로 저장한다 (알림 줄 저장을 거치지 않는다 — 옆 미리보기 카드에 바로 보인다)
 */
function CardBackground({ me, onChange }: { me: Me; onChange: () => Promise<void> }) {
  const act = useAction();
  const setColor = (c: string | null) => void act.run(() => api.patch('/me', { bannerColor: c }).then(onChange));
  const upload = (file: Blob | undefined) => uploadPhoto(act, '/me/banner', file, onChange);
  const [pick, setPick] = useState<File | null>(null); // 고른 사진: 위치를 고른 뒤 잘라서 올린다
  return (
    <Section title="카드 배경" line="프로필 카드 상단에 표시할 배경색이나 사진을 설정해요.">
      <div className="stack-sm">
        <div className="acct-band-preview" style={bandStyle(me.banner, me.bannerColor)} aria-hidden="true" />
        <fieldset className="team-colors" disabled={act.busy}>
          <legend className="visually-hidden">배경색</legend>
          <label className="team-colors__swatch acct-band-default" data-tip="기본">
            <input type="radio" name="band-color" className="visually-hidden" checked={!me.bannerColor} onChange={() => setColor(null)} aria-label="기본색" />
          </label>
          {TEAM_ROLE_COLORS.map(([c, label]) => (
            <label key={c} className="team-colors__swatch" style={{ '--team': c } as CSSProperties} data-tip={label}>
              <input type="radio" name="band-color" className="visually-hidden" checked={me.bannerColor === c} onChange={() => setColor(c)} aria-label={label} />
            </label>
          ))}
        </fieldset>
        <div className="actions actions--start">
          <label className="btn btn--quiet btn--small" aria-busy={act.busy}>
            <Icon d={I.image} />
            {act.busy ? '저장하는 중' : me.banner ? '배경 사진 바꾸기' : '배경 사진 넣기'}
            <input
              type="file"
              accept="image/jpeg,image/png,image/webp"
              className="visually-hidden"
              disabled={act.busy}
              onChange={(e) => {
                setPick(e.target.files?.[0] ?? null);
                e.target.value = '';
              }}
            />
          </label>
          {me.banner && (
            <IconButton icon={I.trash} label="배경 사진 지우기" tone="danger" disabled={act.busy} onClick={() => void act.run(() => api.del('/me/banner').then(onChange))} />
          )}
        </div>
        <PhotoCrop file={pick} aspect={3} outWidth={1500} title="배경 사진 위치" onCancel={() => setPick(null)} onDone={(b) => (setPick(null), upload(b))} />
        {me.banner && <p className="muted">사진이 있으면 색 대신 사진이 보여요. 가로로 긴 사진(3:1)이 가장 잘 맞아요.</p>}
        {act.error && <ErrorLine text={act.error} />}
      </div>
    </Section>
  );
}

const MAX_PHOTO = 5 * 1024 * 1024; // BE /me/avatar 한도와 같다 (JPG·PNG·WebP 5MB)

/** 프로필 사진·카드 배경 올리기. 5MB를 넘으면 보내기 전에 막는다 (Photo 설명 참고) */
function uploadPhoto(act: ReturnType<typeof useAction>, path: string, file: Blob | undefined, onChange: () => Promise<void>) {
  if (!file) return;
  if (file.size > MAX_PHOTO) {
    act.setError('사진은 5MB까지 올릴 수 있어요. 더 작은 사진을 골라 주세요.');
    return;
  }
  const form = new FormData();
  // 위치 고르기(PhotoCrop)가 자른 사진: 사진은 JPEG, 투명할 수 있는 원본은 WebP. 서버는 파일 내용으로 형식을 본다
  form.append('file', file, file.type === 'image/webp' ? 'photo.webp' : 'photo.jpg');
  // 응답(MyProfile)을 직접 쓰지 않고 me를 다시 읽는다: 설정창 왼쪽 위 얼굴·윗줄 내 칩 등 me를 보는 모든 곳이 같이 바뀌게
  void act.run(() => api.upload(path, form).then(onChange));
}

/**
 * 프로필 사진 (디스코드·슬랙 아바타). 팀원 목록·프로젝트 팀원 등 이름 옆 동그라미에 첫 글자 대신 보인다.
 * 다른 칸과 달리 알림 줄 저장을 거치지 않고 고르면 바로 올린다: 그림은 "고친 값"을 견줄 글자가 아니고, 작업실 아이콘(Team.tsx)과 같은 방식이라 앱 안에서 한 가지로 익히게.
 * 5MB를 넘으면 보내기 전에 막는다: 큰 파일을 다 올린 뒤에야 413으로 거절당하면 느린 망에서 한참 기다린 끝에 실패를 보게 된다
 */
function Photo({ me, onChange }: { me: Me; onChange: () => Promise<void> }) {
  const act = useAction();
  const shown = me.nickname ?? me.name;
  const upload = (file: Blob | undefined) => uploadPhoto(act, '/me/avatar', file, onChange);
  const [pick, setPick] = useState<File | null>(null);
  return (
    <Section title="프로필 사진" line="팀원 목록과 프로젝트에서 이름 옆에 표시돼요. 사진을 등록하지 않으면 이름의 첫 글자가 표시돼요.">
      <div className="icon-edit">
        <Avatar name={shown} src={me.avatar} size={88} />
        <div className="stack-sm">
          <MyUid uid={me.uid} />
          <p className="muted">정사각형 사진이 가장 잘 보여요. JPG·PNG·WebP, 5MB까지.</p>
          <div className="actions actions--start">
            {/* label 안의 숨은 파일 칸: 단추 모양 그대로 키보드로도 열린다 (포커스 테두리는 app.css .btn:has(input[type=file]:focus-visible)) */}
            <label className="btn btn--quiet btn--small" aria-busy={act.busy}>
              <Icon d={I.camera} />
              {act.busy ? '올리는 중' : '사진 바꾸기'}
              <input
                type="file"
                accept="image/jpeg,image/png,image/webp"
                className="visually-hidden"
                disabled={act.busy}
                onChange={(e) => {
                  setPick(e.target.files?.[0] ?? null);
                  e.target.value = ''; // 같은 파일을 다시 골라도 올라가게
                }}
              />
            </label>
            {me.avatar && (
              <IconButton icon={I.trash} label="사진 지우기" tone="danger" disabled={act.busy} onClick={() => void act.run(() => api.del('/me/avatar').then(onChange))} />
            )}
          </div>
          {act.error && <ErrorLine text={act.error} />}
          <PhotoCrop file={pick} aspect={1} round outWidth={512} title="프로필 사진 위치" onCancel={() => setPick(null)} onDone={(b) => (setPick(null), upload(b))} />
        </div>
      </div>
    </Section>
  );
}

/**
 * 내 UID: 이메일을 알리지 않고 초대받는 9자리 번호 (BE /users/by-uid/:uid, 초대 body의 uid).
 * 사진 옆 맨 위에 둔다: 초대받으려는 사람이 프로필을 열자마자 찾게.
 * 3자리씩 띄어 보여 주는 것은 소리 내어 불러 주거나 눈으로 옮겨 적을 때 틀리지 않게 하려는 것. 복사는 띄어쓰기 없는 원래 값으로 한다
 * (붙여 넣는 쪽 입력칸이 공백을 지우지 않아도 그대로 맞게).
 */
function MyUid({ uid }: { uid: string }) {
  const [state, setState] = useState<'idle' | 'done' | 'failed'>('idle');
  // '복사했어요'는 2초 뒤 지운다: 계속 남아 있으면 다시 눌렀을 때 복사가 됐는지 알 수 없다
  useEffect(() => {
    if (state !== 'done') return;
    const t = setTimeout(() => setState('idle'), 2000);
    return () => clearTimeout(t);
  }, [state]);
  const copy = () => {
    // 먼저 비웠다가 다시 'done'으로: '복사했어요'가 떠 있을 때 또 눌러도 state가 바뀌어 2초 타이머가 다시 시작되고,
    // status 글자도 ''에서 '복사했어요'로 새로 들어가 화면 읽기 프로그램이 두 번째 복사도 읽어 준다
    // (클릭 중 setState는 바로 그려지고, 복사 결과는 그 뒤 비동기로 오므로 둘이 한 번에 묶이지 않는다)
    setState('idle');
    // clipboard가 아예 없는 환경(비보안 http, TypeError)도 같은 실패로 다루려고 then 안에서 부른다 (Deliveries.tsx CopyButton과 같은 방식)
    return Promise.resolve()
      .then(() => copyText(uid))
      .then(
        () => setState('done'),
        () => setState('failed'),
      );
  };
  return (
    <div className="stack-sm">
      <div className="actions actions--start">
        <span className="muted">내 UID</span>
        <strong className="acct-uid">{showUid(uid)}</strong>
        {/* 이름은 고정하고 아이콘만 바꾼다: 이름까지 '복사했어요'로 바꾸면 초점이 단추에 있어 아래 status와 두 번 읽힌다 */}
        <IconButton icon={state === 'done' ? I.check : I.copy} label="UID 복사하기" onClick={() => void copy()} />
        <span role="status" className="muted">
          {state === 'done' ? '복사했어요' : ''}
        </span>
      </div>
      <p className="muted">이 번호를 알려 주면 이메일 없이 초대받을 수 있어요.</p>
      {state === 'failed' && <ErrorLine text="복사하지 못했어요. 번호를 직접 골라 복사해 주세요." />}
    </div>
  );
}

/**
 * 저장할 것이 있는 칸. 저장 단추는 따로 없고, 고치면 설정창 아래에 알림 줄([되돌리기]·[변경 저장])이 뜬다 (디스코드 설정, settings/unsaved.ts).
 * 입력칸에서 Enter를 눌러도 이 칸만 저장하고, 알림 줄 저장과 같은 "저장했어요."를 띄운다.
 * value = 이 칸이 저장할 값 전부. 처음(또는 마지막으로 저장한) 값과 견주어 고칠 것이 있는지 판단한다:
 * 입력 이벤트만 세면 원래대로 돌려놓아도 줄이 남고, 연락처 개수만 세면 하나 빼고 하나 더할 때 줄이 사라져 지운 것이 조용히 버려진다
 */
function SaveForm({ onSave, value, children }: { onSave: () => Promise<unknown>; value: unknown; children: React.ReactNode }) {
  const now = JSON.stringify(value);
  // 기준은 서버 값이 아니라 마지막으로 저장한 입력 값: 서버가 모양을 맞춰(앞뒤 공백·줄바꿈 등) 돌려줘도 저장 직후 다시 "고침"이 되지 않게
  const [base, setBase] = useState(now);
  const saved = useContext(SavedContext);
  const act = useAction();
  const formRef = useRef<HTMLFormElement>(null);
  // 알림 줄 [변경 저장]은 submit을 거치지 않아 required·type=email 검사가 돌지 않는다. 직접 검사하고, 틀리면 줄을 남긴다
  const save = () =>
    formRef.current && !formRef.current.reportValidity()
      ? Promise.resolve(false)
      : act.run(onSave).then((ok) => {
      if (ok) setBase(now);
      return ok;
    });
  useUnsaved(now !== base, save);
  return (
    <form
      ref={formRef}
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        void save().then((ok) => ok && saved());
      }}
    >
      {children}
      {/* 입력칸이 여럿인 폼은 submit 단추가 없으면 Enter로 제출되지 않는다(HTML 표준) — 칸마다 Enter 동작이 달랐다 (#13-5).
          보이지 않는 단추로 어느 칸에서든 Enter = 저장. 탭 순서에는 넣지 않는다 */}
      <button type="submit" tabIndex={-1} className="visually-hidden" aria-hidden="true">
        저장
      </button>
      {act.error && <ErrorLine text={act.error} />}
    </form>
  );
}

function Identity({ me, onChange, onDraft }: { me: Me; onChange: () => Promise<void>; onDraft: (d: { name: string; nickname: string; title: string; bio: string }) => void }) {
  const [name, setName] = useState(me.name);
  const [nickname, setNickname] = useState(me.nickname ?? '');
  const [title, setTitle] = useState(me.title ?? '');
  const [bio, setBio] = useState(me.bio ?? '');
  useEffect(() => onDraft({ name, nickname, title, bio }), [name, nickname, title, bio, onDraft]);
  return (
    <Section title="이름과 별명" line="별명을 설정하면 시안과 활동 기록에 이름 대신 표시돼요. 팀원 목록에는 이름과 별명이 함께 표시돼요.">
      <SaveForm
        value={[name, nickname, title, bio]}
        onSave={async () => {
          // 빈 칸은 지우기 (BE가 빈 값을 null로 받는다)
          await api.patch('/me', { name, nickname, title, bio });
          await onChange();
        }}
      >
        <Field label="이름" help="가입할 때 적은 이름이에요. 사용량 기록에는 이 이름이 남아요.">
          <input className="input" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} maxLength={10} required />
        </Field>
        <Field label="별명 (선택)" help={`10자까지.${me.workspaces.length > 0 ? ' 작업실마다 다른 별명은 아래에서 정해요.' : ''}`}>
          <input className="input" autoComplete="nickname" value={nickname} onChange={(e) => setNickname(e.target.value)} maxLength={10} />
        </Field>
        <Field label="직함 (선택)" help="예: 촬영 감독, 마케팅 담당">
          <input className="input" autoComplete="organization-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={50} />
        </Field>
        <Field label="소개 (선택)" help={`팀원에게 보여요. ${[...bio].length}/300자`}>
          <textarea className="input" rows={3} value={bio} onChange={(e) => setBio(e.target.value)} maxLength={300} />
        </Field>
      </SaveForm>
    </Section>
  );
}

/** 프로필 미리보기: 팀원에게 이렇게 보여요 (고치는 즉시 바뀐다) */
function ProfileCard({ name, nickname, title, bio, avatar, banner, bannerColor }: { name: string; nickname: string; title: string; bio: string; avatar: string | null; banner: string | null; bannerColor: string | null }) {
  const shown = nickname.trim() || name.trim() || '이름';
  return (
    <aside className="profile-card" aria-label="미리보기: 팀원에게 보이는 모습">
      <div className="profile-card__band" style={bandStyle(banner, bannerColor)} aria-hidden="true" />
      {/* 얼굴은 공용 Avatar로 (사진이 있으면 사진). 띠에 반쯤 걸치는 자리 잡기만 이 화면의 감싸개(.acct-card-face)가 한다 */}
      <span className="acct-card-face">
        <Avatar name={shown} src={avatar} size={64} />
      </span>
      <div className="profile-card__body">
        <p className="profile-card__name">{shown}</p>
        {nickname.trim() && name.trim() && <p className="muted">{name.trim()}</p>}
        {title.trim() && <p className="profile-card__title">{title.trim()}</p>}
        {bio.trim() && <p className="profile-card__bio">{bio.trim()}</p>}
        <p className="profile-card__note">미리보기</p>
      </div>
    </aside>
  );
}

/** 이메일 가리기 (화면 공유 중에 드러나지 않게): fe1-smoke@example.com → fe1•••••@example.com */
const maskEmail = (email: string) => {
  const [local, domain = ''] = email.split('@');
  return `${local.slice(0, Math.min(3, Math.max(1, local.length - 1)))}${'•'.repeat(5)}@${domain}`;
};

type ContactRow = Contact & { key: number };
const MAX_PER_KIND = 5; // BE users/profile.ts MAX_CONTACTS_PER_KIND와 같다

function Contacts({ me, onChange, open }: { me: Me; onChange: () => Promise<void>; open: Go['open'] }) {
  const [phone, setPhone] = useState(me.phone ?? '');
  const [rows, setRows] = useState<ContactRow[]>(() => me.contacts.map((c, i) => ({ ...c, key: i })));
  const [seq, setSeq] = useState(me.contacts.length);
  const add = (kind: Contact['kind']) => {
    setRows((r) => [...r, { kind, label: '', value: '', key: seq }]);
    setSeq((n) => n + 1);
  };
  const change = (key: number, patch: Partial<Contact>) => setRows((r) => r.map((x) => (x.key === key ? { ...x, ...patch } : x)));
  const count = (kind: Contact['kind']) => rows.filter((r) => r.kind === kind).length;
  return (
    <Section title="연락처" line="연락처는 같은 작업실 팀원에게만 보여요. 추가 연락처는 로그인이나 알림 메일에는 쓰지 않아요.">
      <SaveForm
        // 빈 값 줄은 보내지 않으므로 견줄 때도 뺀다: 저장 뒤 화면에서 정리해도 다시 "고침"으로 뜨지 않게
        value={[phone, rows.filter((r) => r.value.trim()).map(({ kind, label, value }) => [kind, label, value])]}
        onSave={async () => {
          await api.patch('/me', {
            phone: phone.trim() ? phone : null,
            contacts: rows.filter((r) => r.value.trim()).map(({ kind, label, value }) => ({ kind, label, value })),
          });
          await onChange();
          setRows((r) => r.filter((x) => x.value.trim())); // 보내지 않은 빈 줄은 화면에서도 정리
        }}
      >
        <LoginEmail email={me.email} open={open} />
        <Field label="전화번호 (선택)" help="예: 010-1234-5678">
          <input className="input" type="tel" autoComplete="tel" inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} />
        </Field>
        {rows.length > 0 && (
          <ul className="plain stack-sm" aria-label="추가 연락처">
            {rows.map((r) => (
              <li key={r.key} className="contact-row acct-contact">
                {/* 이름표·값을 채우면 placeholder가 사라져 이메일 줄과 전화 줄이 같아 보인다. 맨 앞 그림으로 종류를 늘 보인다 */}
                <span className="acct-contact__kind" role="img" aria-label={r.kind === 'email' ? '이메일' : '전화번호'}>
                  <Icon d={r.kind === 'email' ? I.mail : PHONE_ICON} />
                </span>
                <input className="input" aria-label="이름표" placeholder={r.kind === 'email' ? '업무용' : '사무실'} value={r.label} maxLength={20} onChange={(e) => change(r.key, { label: e.target.value })} />
                <input
                  className="input"
                  aria-label={r.kind === 'email' ? '이메일' : '전화번호'}
                  type={r.kind === 'email' ? 'email' : 'tel'}
                  inputMode={r.kind === 'email' ? 'email' : 'tel'}
                  placeholder={r.kind === 'email' ? 'name@company.com' : '02-123-4567'}
                  value={r.value}
                  onChange={(e) => change(r.key, { value: e.target.value })}
                />
                {/* 위 [+ 이메일]·[+ 전화번호]와 짝이 되는 빨간 − (회색 X는 "닫기"로 읽힌다) */}
                <IconButton icon={I.minus} tone="danger" label="빼기" onClick={() => setRows((x) => x.filter((y) => y.key !== r.key))} />
              </li>
            ))}
          </ul>
        )}
        <div className="actions actions--start">
          <button type="button" className="btn btn--quiet btn--small" onClick={() => add('email')} disabled={count('email') >= MAX_PER_KIND}>
            <Icon d={I.plus} />
            이메일
          </button>
          <button type="button" className="btn btn--quiet btn--small" onClick={() => add('phone')} disabled={count('phone') >= MAX_PER_KIND}>
            <Icon d={I.plus} />
            전화번호
          </button>
        </div>
      </SaveForm>
    </Section>
  );
}

/** 로그인 이메일: 가려 두고 [보이기]로 연다 (디스코드 내 계정처럼). 바꾸기는 설정 > 계정 */
function LoginEmail({ email, open }: { email: string; open: Go['open'] }) {
  const [shown, setShown] = useState(false);
  return (
    <div className="field">
      <span className="field__label" id="login-email">
        로그인 이메일
      </span>
      <p className="reveal" aria-labelledby="login-email">
        <span>{shown ? email : maskEmail(email)}</span>
        {/* I에 눈 감은 모양이 없어 그림은 늘 눈 하나다. 그래서 이름은 '이메일 보이기'로 고정하고 켜짐/꺼짐은 aria-pressed로만 알린다.
            이름까지 상태 따라 바꾸면 그림(보이기)과 툴팁(가리기)이 어긋나고, 화면 읽기에서 '가리기, 눌림'처럼 지금 보이는지 헷갈리게 들린다 */}
        <IconButton icon={I.eye} label="이메일 보이기" onClick={() => setShown((v) => !v)} aria-pressed={shown} />
      </p>
      {/* 글자만 있으면 설정 목록에서 '계정'을 다시 찾아야 한다. 단추로 바로 가되, 위 연락처를 고치던 중이면 open의 guard가 막고 알림 줄을 흔든다.
          type="button": 이 줄은 연락처 저장 폼 안이라 기본(submit)이면 누를 때 연락처가 저장된다 */}
      <span className="field__help">
        바꾸려면{' '}
        <button type="button" className="text-btn acct-inline-link" onClick={() => open('account')}>
          설정 &gt; 계정
        </button>
        에서 바꿔요.
      </span>
    </div>
  );
}

/**
 * 작업실마다 다른 별명 (디스코드의 서버 별명). 그 작업실의 팀원 목록·기록에 보인다.
 * 한 줄에 [작업실 | 별명 칸], 빈 칸에는 지금 보이는 이름이 흐리게 보인다. 저장은 알림 줄에서 바뀐 작업실만 한 번에
 */
function WorkspaceNicknames({ me, onChange }: { me: Me; onChange: () => Promise<void> }) {
  const saved = Object.fromEntries(me.workspaces.map((w) => [w.id, w.nickname ?? '']));
  const [names, setNames] = useState(saved);
  const fallback = me.nickname ?? me.name;
  return (
    <Section title="작업실별 별명" line={`해당 작업실에서만 표시되는 별명이에요. 비워 두면 다음 이름으로 표시돼요: ${fallback}`}>
      <SaveForm
        value={names}
        onSave={async () => {
          const changed = me.workspaces.filter((w) => names[w.id].trim() !== saved[w.id]);
          // 하나씩 저장하다 중간에 실패해도 앞에서 저장된 것은 화면에 반영한다(finally에서 다시 읽기).
          // 오류는 그대로 다시 던져 SaveForm이 이유를 보인다
          try {
            for (const w of changed) await api.patch(`/workspaces/${w.id}/me`, { nickname: names[w.id] });
          } finally {
            if (changed.length) await onChange();
          }
        }}
      >
        <ul className="plain nick-list">
          {me.workspaces.map((w) => (
            <li key={w.id} className="nick-row">
              {/* 왼쪽 레일·작업실 메뉴와 같은 그림이어야 바로 알아본다 (첫 글자가 같은 작업실도 구별된다) */}
              <span className="ws-tile" aria-hidden="true">
                <WsMark ws={w} />
              </span>
              <label className="nick-row__name" htmlFor={`nick-${w.id}`}>
                {w.name}
              </label>
              <input
                id={`nick-${w.id}`}
                className="input"
                value={names[w.id]}
                onChange={(e) => setNames((n) => ({ ...n, [w.id]: e.target.value }))}
                maxLength={10}
                placeholder={fallback}
              />
            </li>
          ))}
        </ul>
      </SaveForm>
    </Section>
  );
}

function Password({ me, onChange, onDone }: { me: Me; onChange: () => Promise<void>; onDone: () => void }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [done, setDone] = useState(false);
  const act = useReauthAction();
  return (
    <Section title={me.hasPassword ? '비밀번호 바꾸기' : '비밀번호 만들기'} line="바꾸면 다른 기기에서는 모두 로그아웃돼요.">
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          act.run(async () => {
            const r = me.hasPassword
              ? await api.patch<{ accessToken: string }>('/me/password', { currentPassword: current, newPassword: next })
              : await api.post<{ accessToken: string }>('/me/password', { newPassword: next });
            setToken(r.accessToken);
            setCurrent('');
            setNext('');
            setDone(true);
            onDone();
            await onChange();
          });
        }}
      >
        {/* 비밀번호 관리자가 어느 계정의 비밀번호를 바꾸는지 알게 하는 숨은 아이디 칸 (#13-7) */}
        <input type="email" autoComplete="username" value={me.email} readOnly hidden />
        {me.hasPassword && (
          <Field label="현재 비밀번호">
            <input className="input" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required />
          </Field>
        )}
        <Field label="새 비밀번호" help="8자 이상 입력해 주세요.">
          <input className="input" type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} minLength={8} required />
        </Field>
        {act.error && <ErrorLine text={act.error} />}
        {act.reauth && <Reauth back="security" />}
        {done && <p role="status" className="muted">바꿨어요. 다른 기기는 모두 로그아웃됐어요.</p>}
        <div>
          <button type="submit" className="btn btn--quiet" disabled={act.busy || !next}>
            <Icon d={I.key} />
            {me.hasPassword ? '바꾸기' : '만들기'}
          </button>
        </div>
      </form>
    </Section>
  );
}

function Email({ me }: { me: Me }) {
  const [email, setEmail] = useState('');
  const [current, setCurrent] = useState('');
  const [sent, setSent] = useState('');
  const act = useReauthAction();
  return (
    <Section title="이메일 주소 바꾸기" line="새 이메일 주소로 확인 메일을 보내요. 메일의 링크를 누르면 이메일 주소 변경이 완료돼요.">
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          // 다시 보낼 때 옛 "보냈어요"가 새 오류와 함께 보이지 않게 먼저 지운다
          setSent('');
          act.run(async () => {
            await api.post('/me/email', { newEmail: email, ...(me.hasPassword && { currentPassword: current }) });
            setCurrent(''); // 화면 공유·자리 비움에 비밀번호가 채워진 채 남지 않게
            setSent(`${email}로 확인 메일을 보냈어요. 1시간 안에 링크를 눌러 주세요. 다시 보내면 앞의 링크는 쓸 수 없어요.`);
          });
        }}
      >
        <Field label="새 이메일">
          {/* off: 새 이메일 + 현재 비밀번호 칸이 로그인 폼처럼 보여, 확정 전에 브라우저가 새 이메일로 비밀번호를 저장하려 했다 (#13-7) */}
          <input className="input" type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </Field>
        {me.hasPassword && (
          <Field label="현재 비밀번호" help="본인인지 한 번 더 확인해요.">
            <input className="input" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required />
          </Field>
        )}
        {act.error && <ErrorLine text={act.error} />}
        {act.reauth && <Reauth back="account" />}
        {sent && <p role="status" className="notice">{sent}</p>}
        <div>
          <button type="submit" className="btn btn--quiet" disabled={act.busy || !email}>
            <Icon d={I.send} />
            확인 메일 보내기
          </button>
        </div>
      </form>
    </Section>
  );
}

function Google({ me }: { me: Me }) {
  const providers = useLoad(() => api.get<Provider[]>('/me/providers'), []);
  const [asking, setAsking] = useState(false);
  const [password, setPassword] = useState('');
  const act = useReauthAction();
  // 구글에 다녀온 결과(Auth.tsx oauthLink)는 처음 그릴 때 한 번만 보인다. 설정을 닫았다 열 때마다 다시 뜨지 않게 읽고 비운다.
  // 비우기는 렌더가 아니라 이펙트에서 한다: StrictMode(개발)는 첫 렌더를 두 번 하며 useState 초기화도 다시 부르는데,
  // 렌더 중에 비우면 두 번째 결과(null)가 남아 안내가 사라진다. 이펙트는 두 번의 렌더가 끝난 뒤에 돌므로 값이 남는다
  const [linked] = useState(() => pendingLink);
  useEffect(() => {
    pendingLink = null;
  }, []);
  /** 창을 닫으면 친 비밀번호와 옛 오류를 지운다: 다시 열 때 새 상태로 (ConfirmDialog의 close와 같은 방식) */
  const close = () => {
    setAsking(false);
    setPassword('');
    act.setError('');
  };
  const start = () =>
    act.run(async () => {
      const { url } = await api.post<{ url: string }>('/me/providers/google', me.hasPassword ? { currentPassword: password } : undefined);
      // 받은 주소로 바로 떠나기 전에 구글 주소인지 본다: 응답이 잘못 오거나 바뀌어도 javascript:·엉뚱한 사이트로 보내지 않게.
      // 개발 중 흉내 낸 로그인 서버(localhost)만 http를 허락한다. 아니면 던져서 평소의 오류 줄을 띄운다 (new URL은 상대 주소에서 던진다)
      const u = new URL(url);
      if (!((u.protocol === 'https:' && u.hostname === 'accounts.google.com') || (u.protocol === 'http:' && u.hostname === 'localhost'))) throw new Error('unexpected oauth url');
      await startOAuth(url); // core/platform.ts (데스크톱 앱은 기본 브라우저로)
    });
  return (
    <Section title="구글 계정" line="구글 계정을 연결하면 구글로 로그인할 수 있어요.">
      {linked?.linked && (
        <p role="status" className="notice">
          구글 계정을 연결했어요. 이제 구글로 로그인할 수 있어요.
        </p>
      )}
      {linked?.error && <ErrorLine text={linked.error} />}
      <Loaded state={providers} rows={1}>
        {(ps) => {
          const g = ps.find((p) => p.provider === 'google');
          return g ? (
            <div className="stack-sm">
              <p>
                구글 계정 {g.email} · {day(g.connectedAt)}에 연결했어요.
              </p>
              {/* 비밀번호가 없으면 구글이 마지막 로그인 수단이라 BE가 409 LAST_LOGIN_METHOD로 막는다. 확인창까지 가서 거절당하지 않게 이유를 미리 보인다 */}
              {me.hasPassword ? (
                <ConfirmButton
                  label="구글 연결 끊기"
                  question="연결을 해제하면 구글로 로그인할 수 없어요. 이메일과 비밀번호로 로그인해 주세요."
                  confirmLabel="끊기"
                  onConfirm={() => api.del('/me/providers/google').then(providers.reload)}
                />
              ) : (
                <p className="muted">구글 계정 연결을 해제하려면 먼저 비밀번호를 설정해 주세요. 위의 비밀번호 만들기에서 설정할 수 있어요.</p>
              )}
            </div>
          ) : (
            <div>
              <button type="button" className="btn btn--quiet" disabled={isDesktop() && !window.scenarieDesktop?.startOAuth} onClick={() => (me.hasPassword ? setAsking(true) : start())}>
                <Icon d={I.link} />
                구글 계정 연결
              </button>
              {isDesktop() && !window.scenarieDesktop?.startOAuth && <p className="muted">구글 계정 연결은 앱 업데이트 후 사용할 수 있어요. 이메일 로그인은 계속 이용할 수 있어요.</p>}
            </div>
          );
        }}
      </Loaded>
      {act.error && !asking && <ErrorLine text={act.error} />}
      {act.reauth && !asking && <Reauth back="security" />}
      <Dialog open={asking} title="구글 계정 연결" onClose={close}>
        <form className="stack" onSubmit={(e) => { e.preventDefault(); start(); }}>
          <Field label="현재 비밀번호" help="본인 확인 후 구글 계정 연결 화면으로 이동해요.">
            <input className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus />
          </Field>
          {act.error && <ErrorLine text={act.error} />}
          <div className="actions">
            <button type="button" className="btn btn--quiet" onClick={close}>
              취소
            </button>
            <button type="submit" className="btn" disabled={act.busy || !password}>
              <Icon d={I.external} />
              구글로 가기
            </button>
          </div>
        </form>
      </Dialog>
    </Section>
  );
}

// 기기는 한 쪽에 3개씩: 여러 브라우저·기기에서 로그인해 두면 목록이 설정창을 몇 화면씩 밀어냈다 (설정창은 스크롤 없이 한눈에)
const SESSION_PAGE = 3;

function Sessions() {
  const list = useLoad(() => api.get<Session[]>('/me/sessions'), []);
  const [ask, setAsk] = useState<ConfirmAsk | null>(null);
  const [page, setPage] = useState(0);
  // 로그아웃시켜 줄이 줄면 남은 마지막 쪽으로 당긴다
  const at = (n: number) => Math.min(page, Math.max(0, Math.ceil(n / SESSION_PAGE) - 1));
  /** 한 기기 로그아웃: 확인을 받고(아래 "모두 로그아웃"과 같게), 실패는 확인창 안에 보인다. 404 = 이미 끝난 세션이니 목록만 맞춘다 */
  const end = (s: Session) =>
    setAsk({
      title: '이 기기 로그아웃',
      question: `${s.device}에서 로그아웃해요. 진행 중인 이메일 변경 확인 링크가 있으면 그 링크도 쓸 수 없게 돼요.`,
      confirmLabel: '로그아웃시키기',
      onConfirm: () =>
        api
          .del(`/me/sessions/${s.id}`)
          .catch((e) => {
            if (!(e instanceof ApiError && e.status === 404)) throw e;
          })
          .then(list.reload),
    });
  return (
    <Section title="로그인된 기기" line="모르는 기기가 있으면 로그아웃시켜 주세요.">
      <Loaded state={list} rows={2}>
        {(ss) => (
          <>
            {/* 모르는 기기인지 판단할 근거로 IP를 같이 보인다 (같은 'Chrome on Windows' 여러 줄도 구별된다).
                지금 이 기기는 맨 위에 표시와 함께 둥근 상자에 담는다. 상자에 스크롤(overflow)을 걸지 않는다:
                줄마다 ⋯ 메뉴가 position:absolute로 줄 아래에 열리는데, 스크롤 상자 안이면 잘리거나 상자를 스크롤해야 보인다 */}
            <ul className="plain nick-list acct-sessions">
              {[...ss].sort((a, b) => Number(b.current) - Number(a.current)).slice(at(ss.length) * SESSION_PAGE, (at(ss.length) + 1) * SESSION_PAGE).map((s) => (
                <li key={s.id} className="version-row acct-sessions__row">
                  <span className="stack-sm">
                    <span>
                      {/* 전용 class: 같은 줄의 ⋯ 단추·열린 메뉴 아이콘까지 크기·색을 덮지 않게 이 체크만 집는다 */}
                      {s.current && <Icon d={I.check} className="acct-sessions__check" />}
                      {s.device}
                      {s.current && <span className="chip chip--small acct-sessions__now">지금 이 기기</span>}
                    </span>
                    <span className="muted">
                      {s.ip}
                      {!s.current && ` · ${dayTime(s.lastUsedAt)}`}
                    </span>
                  </span>
                  {/* 기기마다 글자 단추가 늘어서지 않게 ⋯ 안에 둔다 */}
                  {!s.current && (
                    <Menu label={`${s.device} 관리`} items={[{ label: '로그아웃시키기', icon: I.logout, danger: true, onSelect: () => end(s) }]} />
                  )}
                </li>
              ))}
            </ul>
            {ss.length > SESSION_PAGE && (
              <div className="pager">
                <IconButton icon={I.chevronLeft} label="이전 쪽" disabled={at(ss.length) === 0} onClick={() => setPage(at(ss.length) - 1)} />
                <span className="muted">
                  {at(ss.length) + 1} / {Math.ceil(ss.length / SESSION_PAGE)}
                </span>
                <IconButton icon={I.chevronRight} label="다음 쪽" disabled={at(ss.length) >= Math.ceil(ss.length / SESSION_PAGE) - 1} onClick={() => setPage(at(ss.length) + 1)} />
              </div>
            )}
            {ss.length > 1 && (
              <div>
                <ConfirmButton label="다른 기기 모두 로그아웃" question="이 기기를 뺀 모든 기기에서 로그아웃해요." confirmLabel="모두 로그아웃" onConfirm={() => api.del('/me/sessions').then(list.reload)} />
              </div>
            )}
          </>
        )}
      </Loaded>
      <ConfirmDialog ask={ask} onClose={() => setAsk(null)} />
    </Section>
  );
}

/**
 * 내 데이터 내려받기 (GET /me/export, ZIP). 로그인 머리말이 필요해 링크 대신 받아서 저장한다 (사용량 CSV와 같은 방식).
 * 기록을 모두 읽는 무거운 요청이고 BE가 분당 5회로 막으니, 받는 동안 단추를 잠가 여러 번 눌리지 않게 한다.
 * 파일 이름은 BE Content-Disposition과 같은 꼴로 직접 붙인다: 공용 blob()이 머리말을 돌려주지 않는다
 */
function Export() {
  const act = useAction();
  const download = () =>
    act.run(async () => {
      const file = await blob('/me/export');
      await saveFile(file, `scenarie-export-${todayKST()}.zip`); // 한국 날짜 (toISOString은 UTC라 아침 9시 전엔 전날이 붙었다, #9-5) // core/platform.ts (데스크톱 앱 대비)
    });
  return (
    <Section title="내 데이터 내려받기" line={<>프로필, 속한 작업실, 참여한 프로젝트, 내가 쓴 의견과 활동, 올린 파일 목록을 ZIP으로 받아요.<br />파일 자체는 포함되지 않아요.</>}>
      <div>
        <button type="button" className="btn btn--quiet" onClick={() => void download()} disabled={act.busy}>
          <Icon d={I.download} />
          {act.busy ? '만들고 있어요' : 'ZIP 내려받기'}
        </button>
      </div>
      {act.error && <ErrorLine text={act.error} />}
    </Section>
  );
}

type TrashedWs = { id: string; name: string; icon?: string | null; deletedAt: string; daysLeft: number };

/**
 * 지운 작업실 되살리기 (GET /me/trash/workspaces, 내가 OWNER였던 것만). 되살릴 것이 없으면 칸 자체를 숨긴다: 쓸 일 없는 입구를 늘 두지 않는다.
 * 되살리면 내 정보(작업실 목록)를 다시 읽어 옆 막대에 바로 돌아오게 한다
 */
function WorkspaceTrash({ onChange }: { onChange: () => Promise<void> }) {
  const list = useLoad(() => api.get<TrashedWs[]>('/me/trash/workspaces'), []);
  const act = useAction();
  if (!list.data?.length) return null;
  return (
    <Section title="지운 작업실" line="지운 지 30일 안이면 멤버·프로젝트·자료와 함께 되살릴 수 있어요. 그때 취소된 초대는 돌아오지 않아요.">
      <ul className="plain nick-list" aria-label="지운 작업실">
        {list.data.map((w) => (
          <li key={w.id} className="nick-row">
            <span className="ws-tile" aria-hidden="true">
              <WsMark ws={w} />
            </span>
            <span className="nick-row__name">
              {w.name} <span className="muted">· {w.daysLeft > 0 ? `${w.daysLeft}일 남음` : '곧 되살릴 수 없어요'}</span>
            </span>
            <IconButton
              icon={I.undo}
              label={`${w.name} 되살리기`}
              disabled={act.busy}
              onClick={() =>
                void act.run(async () => {
                  // 실패(30일 지나 정리됨 등 404)해도 목록을 다시 읽어, 되살릴 수 없는 칸이 살아 있는 단추로 남지 않게 한다
                  try {
                    await api.post(`/workspaces/${w.id}/restore`);
                  } finally {
                    list.reload();
                  }
                  await onChange();
                })
              }
            />
          </li>
        ))}
      </ul>
      {act.error && <ErrorLine text={act.error} />}
    </Section>
  );
}

function Withdraw({ me, onDone, openWs }: { me: Me; onDone: () => void; openWs: Go['openWs'] }) {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  // 비밀번호가 없는 계정은 입력칸 없이 단추 두 번이면 끝나 버리므로, 되돌릴 수 없는 일답게 이메일 주소를 직접 쳐야 단추가 열린다 (깃허브·리니어 계정 삭제처럼)
  const [typed, setTyped] = useState('');
  const act = useReauthAction();
  const owned = me.workspaces.filter((w) => w.role === 'OWNER');
  /** 닫으면 친 비밀번호·이메일과 옛 오류를 지운다: 다시 열 때 새 상태로 */
  const close = () => {
    setOpen(false);
    setPassword('');
    setTyped('');
    act.setError('');
  };
  return (
    <Section title="탈퇴하기" line="탈퇴한 계정은 복구할 수 없어요. 작업실 대표라면 먼저 다른 팀원에게 대표 권한을 이전해 주세요.">
      {/* "먼저 대표를 넘겨 주세요"만 있으면 어느 작업실인지, 어디서 넘기는지 찾아 헤맨다. 대표인 작업실을 늘어놓고
          줄마다 그 작업실 설정(대표 넘기기가 있는 작업실 항목)으로 바로 간다. 다른 작업실이면 openWs가 작업실부터 바꾼다 */}
      {owned.length > 0 && (
        <ul className="plain nick-list acct-owned" aria-label="대표로 있는 작업실">
          {owned.map((w) => (
            <li key={w.id} className="nick-row">
              <span className="ws-tile" aria-hidden="true">
                <WsMark ws={w} />
              </span>
              <span className="nick-row__name">{w.name}</span>
              <IconButton icon={I.chevronRight} label={`${w.name} 작업실 설정에서 대표 넘기기`} onClick={() => openWs(w.id)} />
            </li>
          ))}
        </ul>
      )}
      <div>
        <button type="button" className="btn btn--danger" onClick={() => setOpen(true)}>
          탈퇴하기
        </button>
      </div>
      <Dialog open={open} title="정말 탈퇴할까요" onClose={close}>
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            act.run(async () => {
              await api.del('/me', me.hasPassword ? { currentPassword: password } : {});
              onDone();
            });
          }}
        >
          {/* 대표인 작업실은 다른 대표가 없으면 BE가 409 SOLE_WORKSPACE_OWNER로 막는다. 누르기 전에 어느 작업실인지 보이게 */}
          {owned.length > 0 && <p className="muted">대표로 있는 작업실: {owned.map((w) => w.name).join(', ')}. 다른 대표가 없는 작업실은 먼저 대표를 넘겨 주세요.</p>}
          {me.hasPassword ? (
            <Field label="현재 비밀번호">
              <input className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus />
            </Field>
          ) : (
            <Field label={`확인하려면 이메일 ${me.email}을 그대로 적어 주세요`}>
              <input className="input" type="email" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} required autoFocus />
            </Field>
          )}
          {act.error && <ErrorLine text={act.error} />}
          {act.reauth && <Reauth back="account" />}
          <div className="actions">
            <button type="button" className="btn btn--quiet" onClick={close}>
              취소
            </button>
            <button type="submit" className="btn btn--danger" disabled={act.busy || (!me.hasPassword && typed.trim().toLowerCase() !== me.email.toLowerCase())}>
              탈퇴하기
            </button>
          </div>
        </form>
      </Dialog>
    </Section>
  );
}

/**
 * 약관 동의 기록 한 줄: 언제, 어느 판에 동의했는지와 그 글 (가입할 때 받은 값, BE GET /me).
 * 새 탭으로 연다: 이 설정창은 주소(?settings=)로 떠 있어 같은 탭에서 열면 창이 닫히고 보던 화면을 잃는다
 */
function Consent({ me }: { me: Me }) {
  return (
    <p className="muted acct-consent">
      약관 동의: {day(me.termsAgreedAt)} ({me.termsVersion} 버전) ·{' '}
      <a onClick={externalLinkClick} href={`${webOrigin()}/terms`} target="_blank" rel="noreferrer">
        이용약관
      </a>{' '}
      ·{' '}
      <a onClick={externalLinkClick} href={`${webOrigin()}/privacy`} target="_blank" rel="noreferrer">
        개인정보 처리방침
      </a>
    </p>
  );
}

/** 구글 계정 연결에서 돌아온 결과 (Auth.tsx가 앱을 열 때 주소에서 읽어 둔 값). Google이 처음 그린 뒤 비워 한 번만 보이게 한다 */
let pendingLink = oauthLink;

/**
 * useAction + "다시 로그인해야 함" 표시. 비밀번호 없는 계정은 로그인한 지 10분이 지나면 비밀번호 만들기·이메일 바꾸기·구글 잇기·탈퇴를
 * BE가 403 RECENT_LOGIN_REQUIRED로 막는다. 오류 문장만 보이면 직접 로그아웃했다 다시 들어와 설정을 찾아와야 하므로, 같은 자리에 재인증 단추를 낸다
 */
function useReauthAction() {
  const act = useAction();
  const [reauth, setReauth] = useState(false);
  const run = (fn: () => Promise<unknown>) => {
    setReauth(false);
    return act.run(async () => {
      try {
        await fn();
      } catch (e) {
        setReauth(e instanceof ApiError && e.code === 'RECENT_LOGIN_REQUIRED');
        throw e;
      }
    });
  };
  const setError = (text: string) => {
    act.setError(text);
    if (!text) setReauth(false);
  };
  return { ...act, run, setError, reauth };
}

/**
 * 구글로 다시 로그인하는 단추 (깃허브 sudo mode·구글 "다시 로그인하여 본인 확인"처럼 막힌 자리에서 바로).
 * 돌아올 설정 항목을 적어 두면 로그인 콜백(Auth.tsx)이 그 항목을 다시 연다
 */
function Reauth({ back }: { back: keyof typeof PARTS }) {
  return (
    <div>
      <a
        className="btn btn--quiet"
        href={`${API}/auth/oauth/google`}
        // 저장소가 막혀 있으면 첫 화면으로 돌아온다 (Auth.tsx rememberReturn이 삼킨다)
        onClick={(e) => (rememberSettingsReturn(back), oauthLinkClick(e))}
      >
        <Icon d={I.refresh} />
        구글로 다시 확인하기
      </a>
    </div>
  );
}
