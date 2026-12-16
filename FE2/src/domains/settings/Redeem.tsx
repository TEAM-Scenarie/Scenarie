import { useState } from 'react';
import { ApiError, api } from '../../core/api';
import { day, EDITION_OBJ, fullDay, lastDay, periodLabel, type Benefit, type Edition, type Period } from '../../core/labels';
import { ErrorLine, Field, I, Icon, Loaded, Tabs, useAction, useLoad, PageHead } from '../../core/ui';
import { EditionBadge, licenseChanged } from '../workspaces/LicenseBadge';
import { GRANT_ICON } from '../workspaces/Money';

/**
 * 내 설정 > 코드 등록: 프로모션 코드와 제품 키(윈도우 제품 키처럼 5글자 × 5묶음)를 넣는 곳.
 * 프로모션 코드는 혜택(무료 AI 시안·크레딧·단가 할인)을, 제품 키는 라이선스(PRO·기업용 + 기간)를 준다.
 * 요금제는 계정 단위라 둘 다 내 계정에 붙고, 내가 대표인 작업실 전부에 적용된다 (받을 작업실을 고르지 않는다).
 *
 * - 프로모션 코드: 'WELCOME2026'처럼 글자·숫자 한 덩어리 (4~32자). 대문자로 바꿔 보인다.
 * - 제품 키: XXXXX-XXXXX-XXXXX-XXXXX-XXXXX. 글자를 칠 때마다 다섯 글자씩 '-'를 넣고, 통째로 붙여 넣어도 맞춰 준다.
 *   서버가 만드는 키에는 헷갈리는 글자(O·0, I·1)가 없다. 칸에서는 막지 않는다: 잘못 읽고 친 키는 서버가 '코드를 확인해 주세요'로 알린다.
 *
 * POST /me/codes { kind, code } → 201 { code, kind, edition, period, note, benefits, license, endsAt, redeemedAt } (BE API 문서 '코드 등록').
 * 제품 키가 어느 판·기간인지는 등록에 성공해야 알 수 있다 (키 글자로는 알 수 없고, 미리 물어보는 API를 두면 남의 키를 맞혀 볼 수 있다).
 * 그래서 성공 문장에서 처음 판 배지와 끝나는 날을 보인다. 등록한 코드 카드: 키는 판 배지 + 기간, 프로모션은 혜택 목록.
 * 404(경로 없음)는 코드 등록 API가 없는 옛 서버뿐이라 '준비 중'으로 알린다. 목록(GET /me/codes)도 그때는 빈 목록으로 본다.
 */
type Kind = 'promo' | 'key';
type Redeemed = {
  code: string;
  kind: Kind;
  edition: Edition | null; // 제품 키의 판 (프로모션 코드는 null)
  period: Period | null; // 제품 키의 기간 (프로모션 코드는 null)
  note: string; // 운영자가 덧붙인 안내 글
  benefits: Benefit[]; // 프로모션 코드의 혜택 (제품 키는 빈 목록)
  license: { edition: Edition; endsAt: string } | null; // 제품 키: 등록 직후 내 계정 라이선스
  endsAt: string | null;
  redeemedAt: string;
};
/**
 * 성공 문장: 무엇이 언제까지 생겼는지 (내 계정에, 내가 대표인 작업실 전부에 적용).
 *   제품 키: '이제 PRO를 이용할 수 있어요. 2027년 11월 13일까지예요.' (같은 판 연장이면 늘어난 끝 날짜). 판 이름은 셋뿐이라 조사를 미리 붙여 둔다
 *   프로모션: 혜택이 여럿이면 쉼표로 잇는다 (판은 문장 앞 배지로 따로 보인다)
 */
const doneLine = (d: Redeemed) =>
  (d.license
    ? `이제 ${EDITION_OBJ[d.license.edition]} 써요. ${fullDay(d.license.endsAt)}까지예요.`
    : `${d.benefits.map((b) => `'${b.label}'`).join(', ')} 혜택이 생겼어요.${d.endsAt ? ` ${lastDay(d.endsAt)}까지예요.` : ''}`) +
  (d.note ? ` ${d.note}` : '');
const oldServer = (err: unknown) => err instanceof ApiError && err.status === 404 && err.code === 'NOT_FOUND';
const KEY_LEN = 25;

/** 제품 키 칸: 글자·숫자만 남기고 대문자로, 다섯 글자마다 '-' */
function formatKey(raw: string) {
  const s = raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, KEY_LEN);
  return s.replace(/(.{5})(?=.)/g, '$1-');
}
const promoOk = (s: string) => /^[A-Z0-9]{4,32}$/.test(s);
const keyOk = (s: string) => s.replace(/-/g, '').length === KEY_LEN;

export default function Redeem() {
  const [kind, setKind] = useState<Kind>('promo');
  const [promo, setPromo] = useState('');
  const [key, setKey] = useState('');
  const [sent, setSent] = useState('');
  const [sentEdition, setSentEdition] = useState<Edition | null>(null);
  const act = useAction();
  const mine = useLoad(
    () =>
      api.get<Redeemed[]>('/me/codes').catch((err: unknown) => {
        if (oldServer(err)) return [];
        throw err;
      }),
    [],
  );
  const value = kind === 'promo' ? promo : key;
  const ready = kind === 'promo' ? promoOk(promo) : keyOk(key);
  const reset = () => (act.setError(''), setSent(''), setSentEdition(null));

  return (
    <div className="container stack-xl">
      <PageHead title="코드 등록" lead={<>프로모션 코드를 등록하면 혜택을 받고, 제품 키를 등록하면 PRO·MAX·ENTERPRISE 라이선스가 적용돼요. 내가 대표인 모든 작업실에 적용돼요.</>} />
      <form
        className="stack redeem"
        onSubmit={(e) => {
          e.preventDefault();
          void act.run(async () => {
            let done: Redeemed;
            try {
              done = await api.post<Redeemed>('/me/codes', { kind, code: kind === 'promo' ? promo : key.replace(/-/g, '') });
            } catch (err) {
              // 코드 등록 API가 없는 옛 서버: 경로가 없어 404가 온다 → 오류가 아니라 준비 중 안내
              if (oldServer(err)) {
                setSent('코드 등록은 아직 준비 중이에요.');
                return;
              }
              throw err;
            }
            setSent(doneLine(done));
            setSentEdition(done.license?.edition ?? null);
            if (kind === 'promo') setPromo('');
            else setKey('');
            mine.reload();
            licenseChanged(); // 왼쪽 아래 배지·작업실 판 표시도 바로 새 판으로
          });
        }}
      >
        <Tabs
          label="코드 종류"
          idPrefix="redeem"
          panelId="redeem-panel"
          items={[
            { key: 'promo', label: '프로모션 코드', icon: I.sparkles },
            { key: 'key', label: '제품 키', icon: I.key },
          ]}
          value={kind}
          onChange={(k) => {
            setKind(k);
            reset();
          }}
        />
        <div id="redeem-panel" role="tabpanel" aria-labelledby={`redeem-${kind}`} className="stack-sm">
          {kind === 'promo' ? (
            <Field label="프로모션 코드" help="영문과 숫자 4~32자예요. 대소문자를 구분하지 않아요.">
              <input
                className="input redeem__input"
                autoComplete="off"
                spellCheck={false}
                placeholder="WELCOME2026"
                maxLength={32}
                value={promo}
                onChange={(e) => (setPromo(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '')), reset())}
              />
            </Field>
          ) : (
            <Field label="제품 키" help="5자씩 5묶음이에요. 한 번에 붙여 넣어도 돼요.">
              <input
                className="input redeem__input redeem__input--key"
                autoComplete="off"
                spellCheck={false}
                placeholder="XXXXX-XXXXX-XXXXX-XXXXX-XXXXX"
                inputMode="text"
                value={key}
                onChange={(e) => (setKey(formatKey(e.target.value)), reset())}
                aria-describedby="redeem-count"
              />
            </Field>
          )}
          {kind === 'key' && (
            <p id="redeem-count" className="muted redeem__count" aria-live="polite">
              {key.replace(/-/g, '').length} / {KEY_LEN}
            </p>
          )}
        </div>
        {act.error && <ErrorLine text={act.error} />}
        {sent && (
          <p className="notice" role="status">
            {sentEdition && <EditionBadge edition={sentEdition} />} {sent}
          </p>
        )}
        <div className="actions actions--start">
          <button type="submit" className="btn" disabled={act.busy || !ready} aria-busy={act.busy}>
            <Icon d={I.check} />
            등록하기
          </button>
          {value && (
            <button type="button" className="btn btn--quiet" onClick={() => (kind === 'promo' ? setPromo('') : setKey(''), reset())}>
              지우기
            </button>
          )}
        </div>
      </form>
      <section className="stack-sm" aria-labelledby="redeem-mine">
        <h3 id="redeem-mine">등록한 코드</h3>
        <Loaded state={mine} rows={2}>
          {(list) =>
            list.length === 0 ? (
              <p className="muted">아직 등록한 코드가 없어요.</p>
            ) : (
              // 코드 한 장 = 카드 하나: 첫 혜택 아이콘 · 판 배지 + 받은 작업실, 혜택 목록(혜택마다 한 줄), 아래 줄에 코드·등록일·기한,
              // 메모는 따로 한 줄 (한 덩어리 글로 이어 붙이면 어디서 끊기는지 몰랐다)
              <ul className="plain redeem-list">
                {list.map((c) => (
                  <li key={c.code} className={`redeem-card redeem-card--${c.kind === 'key' ? 'key' : (c.benefits[0]?.type.toLowerCase() ?? 'free_images')}`}>
                    <span className="redeem-card__icon" aria-hidden="true">
                      <Icon d={c.kind === 'key' ? I.key : GRANT_ICON[c.benefits[0]?.type ?? 'FREE_IMAGES']} />
                    </span>
                    <span className="redeem-card__body">
                      <span className="redeem-card__top">
                        {c.edition && <EditionBadge edition={c.edition} />}
                        {c.period && <b>{periodLabel(c.period)}</b>}
                        {c.benefits.length === 1 && <b>{c.benefits[0].label}</b>}
                      </span>
                      {c.benefits.length > 1 && (
                        <ul className="plain redeem-card__benefits">
                          {c.benefits.map((b) => (
                            <li key={b.type}>
                              <Icon d={GRANT_ICON[b.type]} />
                              <b>{b.label}</b>
                            </li>
                          ))}
                        </ul>
                      )}
                      <span className="redeem-card__meta">
                        <code>{c.kind === 'key' ? formatKey(c.code) : c.code}</code>
                        <span>{day(c.redeemedAt)} 등록</span>
                        {/* 라이선스 끝은 그 시각(등록한 시각) 그대로라 그날까지, 기간 혜택 끝은 다음 달 1일 0시라 하루 앞까지 */}
                        {c.license ? <span>{fullDay(c.license.endsAt)}까지</span> : c.endsAt && <span>{lastDay(c.endsAt)}까지</span>}
                      </span>
                      {c.note && <span className="redeem-card__note">{c.note}</span>}
                    </span>
                  </li>
                ))}
              </ul>
            )
          }
        </Loaded>
      </section>
    </div>
  );
}
