import { useState, type ReactNode } from 'react';
import logo from '../../assets/logo.svg';
import { STEPS } from '../../core/labels';
import { Link } from '../../core/router';
import { I, Icon } from '../../core/ui';
import './landing.css';

// 로그인 전 '/' 소개 화면. 처음 온 사람이 로그인 폼부터 보면 무엇을 하는 곳인지 모른 채 가입을 정해야 해서,
// 하는 일·흐름·자주 묻는 것을 한 장에 보이고 가입(시작하기)·로그인으로 보낸다.
// [모양] savee.com처럼: 아주 큰 가운데 제목 + 흐르는 시안 벽, 섹션마다 큰 제목·한 줄·그림, 큰 꼬리말. 화이트(기본)/그레이 테마 (landing.css)
//
// [지어내지 않기] 가격·회사 정보·연락처·이용자 수 같은 숫자는 넣지 않는다. 정해지지 않은 자리는 [ ] 빈칸으로 둔다
//   (그럴듯한 값을 넣으면 사실처럼 읽히고, 요금은 표시광고법상 문제가 된다). 정해지면 BLANK 자리를 바꾼다.
// [기능 문장] 실제로 되는 일만 적는다 (API 문서). 기능이 바뀌면 여기와 Help.tsx도 같이 고친다.
const BLANK = '[          ]';

// 시작하기는 바로 가입 칸으로: Auth가 ?mode=signup을 읽어 가입 모드로 연다
const SIGNUP = '/login?mode=signup';

/** 주요 기능 카드. 아이콘이 먼저 읽히고 글은 한 줄 */
const FEATURES: { icon: string; title: string; line: string }[] = [
  { icon: I.fileText, title: '브리프', line: '제품 정보와 원하는 분위기를 정리해요.' },
  { icon: I.sparkles, title: 'AI 시안', line: '브리프와 제품·참고 사진으로 촬영 전 시안을 만들어요.' },
  { icon: I.approve, title: '검토와 승인', line: '광고주가 시안을 보고 승인하거나 고칠 점을 남겨요.' },
  { icon: I.message, title: '의견', line: '사진 위에 의견을 달아요. 팀끼리만 보는 의견도 따로 둘 수 있어요.' },
  { icon: I.package, title: '납품', line: '결과물을 회차별로 전달하고 광고주가 수령 여부를 확인해요.' },
  { icon: I.link, title: '공유 링크', line: '납품물과 승인된 시안을 로그인 없이 볼 수 있는 링크로 공유해요.' },
];

/** 진행 방식 세 단계 (아래 줄에는 프로젝트 화면의 여덟 단계 이름을 그대로) */
const HOW: { title: string; line: string }[] = [
  { title: '브리프와 자료 모으기', line: '찍을 제품과 원하는 느낌을 적고, 제품 사진·참고 사진·문서를 올려요.' },
  { title: 'AI 시안으로 미리 맞추기', line: '촬영 전에 시안을 만들어 광고주와 방향을 먼저 맞춰요.' },
  { title: '촬영하고 납품하기', line: '승인된 방향으로 작업하고 결과물을 회차별로 전달해요.' },
];

/** 자주 묻는 질문. 실제 동작만 (기능 문장 규칙) */
const FAQ: { q: string; a: string }[] = [
  { q: '광고주도 가입해야 하나요?', a: '네. 초대받은 프로젝트만 보이고, 브리프 확인·시안 승인·납품 수령을 할 수 있어요. 광고주에게는 요금이 부과되지 않아요.' },
  { q: '팀원은 모든 프로젝트를 보나요?', a: '아니요. 대표와 관리자는 작업실 전체를, 팀원은 맡은 프로젝트만 봐요.' },
  { q: 'AI 시안 요금은 어떻게 매겨지나요?', a: `만들어진 시안 장수만큼 부과돼요. 생성에 실패하거나 취소된 시안은 부과되지 않아요. 장당 요금: ${BLANK}` },
  { q: '올린 자료는 시안에 어떻게 쓰이나요?', a: '제품 사진은 그대로 맞출 제품으로, 참고 사진은 느낌으로, 문서의 글은 브리프와 함께 읽혀 시안을 만들 때 쓰여요.' },
  { q: '실수로 지운 자료를 되살릴 수 있나요?', a: '지운 자료는 30일 동안 프로젝트 설정의 휴지통에 남아 있어 되살릴 수 있어요.' },
];

type Theme = 'gray' | 'white';
const THEME_KEY = 'scenarie.landing.theme';
const readTheme = (): Theme => {
  try {
    return localStorage.getItem(THEME_KEY) === 'gray' ? 'gray' : 'white';
  } catch {
    return 'white';
  }
};

export default function Landing() {
  const [theme, setThemeState] = useState<Theme>(readTheme);
  const setTheme = (t: Theme) => {
    setThemeState(t);
    try {
      localStorage.setItem(THEME_KEY, t);
    } catch {
      /* 저장이 막혀도 이번 방문에는 바뀐다 */
    }
  };
  return (
    <div className="lp" data-lp-theme={theme}>
      <header className="lp-bar">
        <div className="lp-wrap lp-bar__in">
          <img src={logo} alt="Scenarié" width={120} height={23} className="lp-bar__logo" />
          <nav aria-label="소개 안의 위치" className="lp-bar__links">
            <a href="#how">진행 방식</a>
            <a href="#team">팀</a>
            <a href="#faq">질문</a>
          </nav>
          <div className="lp-bar__end">
            <div className="lp-theme" role="group" aria-label="테마">
              <button type="button" aria-pressed={theme === 'white'} aria-label="화이트 테마" onClick={() => setTheme('white')}>
                <span className="lp-sw lp-sw--white" aria-hidden="true" />
              </button>
              <button type="button" aria-pressed={theme === 'gray'} aria-label="그레이 테마" onClick={() => setTheme('gray')}>
                <span className="lp-sw lp-sw--gray" aria-hidden="true" />
              </button>
            </div>
            {/* 입구는 기능마다 하나: 로그인은 여기, 가입은 시작하기 */}
            <Link to="/login" className="lp-link">
              로그인
            </Link>
            <Link to={SIGNUP} className="lp-btn lp-btn--sm">
              무료로 시작
            </Link>
          </div>
        </div>
      </header>

      <main id="main">
        {/* 첫 화면: 아주 큰 가운데 제목 + 아래로 흐르는 시안 벽 (참고: savee.com) */}
        <section className="lp-hero" aria-labelledby="landing-title">
          <div className="lp-wrap lp-hero__in">
            {/* Scenarié는 촬영을 하지 않는다: 광고·촬영 제작팀이 쓰는 작업 도구다 (스튜디오처럼 읽히지 않게) */}
            <h1 id="landing-title">시안부터 납품까지, 광고 제작을 한곳에서</h1>
            <p className="lp-lead">브리프를 쓰고, AI 시안으로 광고주와 먼저 맞추고, 결과물까지 같은 자리에서 주고받아요.</p>
            <div className="lp-cta">
              <Link to={SIGNUP} className="lp-btn">
                무료로 시작
              </Link>
              <a href="#how" className="lp-btn lp-btn--ghost">
                진행 방식 보기
              </a>
            </div>
          </div>
          <Wall />
        </section>

        <section id="how" className="lp-section" aria-labelledby="how-title">
          <div className="lp-wrap">
            <h2 id="how-title" className="lp-h2">촬영 전에 방향이 엇갈려 다시 찍은 적 있나요?</h2>
            <p className="lp-sub">브리프와 자료를 모으고, AI 시안으로 광고주와 먼저 맞춘 뒤 촬영해요. 승인된 방향이 기록으로 남아요.</p>
            <ol className="lp-steps">
              {HOW.map((s, i) => (
                <li key={s.title}>
                  <span className="lp-steps__no">{String(i + 1).padStart(2, '0')}</span>
                  <h3>{s.title}</h3>
                  <p>{s.line}</p>
                </li>
              ))}
            </ol>
            {/* 흐름 이름: 프로젝트 화면의 여덟 단계(labels STEPS)를 그대로. 소개와 실제 화면의 단계 이름이 어긋나지 않게 */}
            <ol className="lp-flow" aria-label="프로젝트 진행 단계">
              {STEPS.map((s) => (
                <li key={s.status}>{s.name}</li>
              ))}
            </ol>
          </div>
        </section>

        <section className="lp-section" aria-labelledby="review-title">
          <div className="lp-wrap">
            <h2 id="review-title" className="lp-h2">시안 위에서 바로 이야기해요.</h2>
            <p className="lp-sub">광고주는 초대받은 프로젝트에서 시안을 보고 승인하거나 고칠 점을 남겨요. 메일이 오가며 버전이 섞일 일이 없어요.</p>
            <Link to={SIGNUP} className="lp-btn lp-btn--ghost">
              프로젝트 만들기
            </Link>
            <div className="lp-window">
              <div className="lp-window__bar" aria-hidden="true">
                <i />
                <i />
                <i />
                <span>scenarie · 봄 시즌 캠페인</span>
              </div>
              <ProjectMock />
            </div>
          </div>
        </section>

        <section id="team" className="lp-section" aria-labelledby="team-title">
          <div className="lp-wrap">
            <h2 id="team-title" className="lp-h2">팀 전체가 쓰는 하나의 작업실.</h2>
            <p className="lp-sub">대표·관리자·팀원이 한 작업실에서 프로젝트를 나눠 맡고, 광고주는 자기 프로젝트만 봐요.</p>
            <ul className="lp-grid4">
              {FEATURES.map((f) => (
                <li key={f.title}>
                  <Icon d={f.icon} className="lp-grid4__icon" />
                  <h3>{f.title}</h3>
                  <p>{f.line}</p>
                </li>
              ))}
            </ul>
          </div>
        </section>

        <section className="lp-section" aria-labelledby="price-title">
          <div className="lp-wrap">
            <h2 id="price-title" className="lp-h2">AI 시안은 쓴 만큼만.</h2>
            <p className="lp-sub">만들어진 시안 장수만큼 부과되고, 실패하거나 취소된 시안은 부과되지 않아요.</p>
            <div className="lp-price">
              <div>
                <p className="lp-price__name">FREE</p>
                <p className="lp-price__line">매주 무료 크레딧으로 시작</p>
              </div>
              <div>
                <p className="lp-price__name">PRO</p>
                <p className="lp-price__line">월 {BLANK} · 장당 {BLANK}</p>
              </div>
              <Link to={SIGNUP} className="lp-btn">
                무료로 시작
              </Link>
            </div>
          </div>
        </section>

        <section id="faq" className="lp-section" aria-labelledby="faq-title">
          <div className="lp-wrap lp-faq">
            <div>
              <h2 id="faq-title" className="lp-h2">자주 묻는 질문</h2>
              <p className="lp-sub">더 궁금한 점은 문의해 주세요. 문의: {BLANK}</p>
            </div>
            <div>
              {FAQ.map((f) => (
                <Faq key={f.q} q={f.q}>
                  {f.a}
                </Faq>
              ))}
            </div>
          </div>
        </section>
      </main>

      {/* 큰 꼬리말: 큰 한 줄 + 링크 묶음. 처리방침은 굵게 (개인정보 보호법) */}
      <footer className="lp-foot">
        <div className="lp-wrap">
          <p className="lp-foot__big">Scenarié</p>
          <div className="lp-foot__cols">
            <nav aria-label="서비스">
              <b>서비스</b>
              <a href="#how">진행 방식</a>
              <a href="#team">팀</a>
              <Link to={SIGNUP}>무료로 시작</Link>
            </nav>
            <nav aria-label="도움">
              <b>도움</b>
              <Link to="/help">도움말</Link>
              <a href="#faq">자주 묻는 질문</a>
            </nav>
            <nav aria-label="사이트 정보">
              <b>정보</b>
              <Link to="/terms">이용약관</Link>
              <Link to="/privacy">
                <b>개인정보 처리방침</b>
              </Link>
            </nav>
          </div>
          <p className="lp-foot__copy">© {new Date().getFullYear()} Scenarié</p>
        </div>
      </footer>
    </div>
  );
}

/**
 * 첫 화면 아래 시안 벽: 다섯 줄이 번갈아 위·아래로 천천히 흐른다 (참고: savee.com의 레퍼런스 벽).
 * 사진은 우리 AI 시안 생성기(BizRouter gemini-2.5-flash-image)로 만든 예시 8장 (public/landing). 컷마다 높이를 달리해 모아 둔 느낌을 낸다.
 * 꾸밈이라 화면 읽기에서는 숨긴다 (움직임 줄이기면 멈춤, landing.css)
 */
function Wall() {
  return (
    <div className="lp-wall" aria-hidden="true">
      {[0, 1, 2, 3, 4].map((col) => (
        <div key={col} className={col % 2 ? 'lp-wall__col is-down' : 'lp-wall__col'}>
          {/* 같은 줄을 두 번 이어 붙여 반만큼 밀면 이음매 없이 돈다 */}
          {[0, 1].map((k) =>
            PHOTOS.map((_, i) => {
              const n = (i + col * 3) % PHOTOS.length;
              return <img key={`${k}-${i}`} className="lp-wall__shot" src={PHOTOS[n]} alt="" loading="lazy" decoding="async" style={{ height: HEIGHTS[(i + col) % HEIGHTS.length] }} />;
            }),
          )}
        </div>
      ))}
    </div>
  );
}

// AI로 만든 예시 시안 (제품·분위기를 모두 다르게: 향수·세럼·캔들·헤드폰·립스틱·커피·스니커즈·음료)
const PHOTOS = ['01-perfume', '02-serum', '03-candle', '04-headphones', '05-lipstick', '06-coffee', '07-sneakers', '08-beverage'].map((n) => `/landing/${n}.webp`);
const HEIGHTS = [220, 170, 260, 190, 240, 200];

function Faq({ q, children }: { q: string; children: ReactNode }) {
  return (
    <details className="lp-faq__item">
      <summary>
        {q}
        <Icon d={I.plus} />
      </summary>
      <p>{children}</p>
    </details>
  );
}

/**
 * 첫 화면 창 안: 실제 프로젝트 화면을 줄인 목업 (참고: 결과 창을 그대로 보이는 소개 방식).
 * 왼쪽 프로젝트 목록 · 가운데 단계 줄과 AI 시안 4장 · 오른쪽 광고주 의견. 시안 한 장에 '승인'이 붙고 의견이 차례로 올라온다 (landing.css).
 * 꾸밈이라 화면 읽기에서는 숨긴다. 숫자·이름은 예시 (실제 사용자 정보가 아님)
 */
function ProjectMock() {
  return (
    <div className="pm" aria-hidden="true">
      <aside className="pm-side">
        <div className="pm-ws">
          <b>알</b>
          <span>
            알파 스튜디오
            <small>대표</small>
          </span>
        </div>
        <p className="pm-side__label">내 프로젝트</p>
        <ul>
          <li className="is-on">
            <i style={{ background: '#d4af37' }} />봄 시즌 캠페인
          </li>
          <li>
            <i style={{ background: '#8fb5a0' }} />그린티 세럼
          </li>
          <li>
            <i style={{ background: '#a39ad1' }} />캔들 라인업
          </li>
        </ul>
      </aside>
      <div className="pm-main">
        <div className="pm-head">
          <div>
            <b>봄 시즌 캠페인</b>
            <span className="pm-chip">광고주 검토</span>
          </div>
          <span className="pm-btn">시안 만들기</span>
        </div>
        <div className="pm-track">
          {STEPS.map((s, i) => (
            <i key={s.status} className={i < 3 ? 'is-past' : i === 3 ? 'is-now' : ''} />
          ))}
        </div>
        <div className="pm-shots">
          {SHOTS.map((c, i) => (
            <figure key={i} className={i === 1 ? 'pm-shot is-picked' : 'pm-shot'}>
              <img src={c} alt="" loading="lazy" decoding="async" />
              <figcaption>v{i + 1}</figcaption>
              {i === 1 && <span className="pm-ok">✓ 승인</span>}
            </figure>
          ))}
        </div>
      </div>
      <aside className="pm-thread">
        <p className="pm-side__label">의견</p>
        <div className="pm-msg pm-msg--1">
          <b>광고주 · 김민지</b>
          <span>v2 느낌 좋아요. 라벨만 조금 더 크게요.</span>
        </div>
        <div className="pm-msg pm-msg--2 is-team">
          <b>알파 스튜디오</b>
          <span>네, 라벨 키워서 다시 올릴게요.</span>
        </div>
        <div className="pm-msg pm-msg--3">
          <b>광고주 · 김민지</b>
          <span>v2로 확정할게요 👍</span>
        </div>
        <div className="pm-input">의견 남기기…</div>
      </aside>
    </div>
  );
}

// 목업 속 시안 4장 (위 PHOTOS 중 향수 캠페인처럼 보이는 따뜻한 컷)
const SHOTS = [PHOTOS[0], PHOTOS[2], PHOTOS[1], PHOTOS[5]];
