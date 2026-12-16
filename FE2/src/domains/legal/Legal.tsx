import type { ReactNode } from 'react';
import logo from '../../assets/logo.svg';
import { Link } from '../../core/router';
import { I, Icon } from '../../core/ui';
import { SITE } from '../../core/site';

// 이용약관(/terms)·개인정보 처리방침(/privacy). 로그인 없이 연다. 가입 화면은 주소로 옮기지 않고 LegalBody를 떠 있는 창으로 띄운다.
//
// [판] VERSION은 BE src/domains/auth/terms.ts의 TERMS_VERSION과 같아야 한다.
//   가입할 때 BE가 이 판을 계정에 적어 두므로(GET /me termsVersion), 화면의 판과 저장된 판이 다르면 누가 무엇에 동의했는지 흐려진다.
//   글을 고쳐 판을 올릴 때는 BE 상수·schema 기본값과 함께 바꾼다.
//
// [초안] 출시 전 법률 검토를 받지 않은 글이다. 검토 전에는 맨 위 '초안' 표시를 떼지 않는다.
//   문의처·사업자 정보처럼 정해지지 않은 자리는 [ ] 빈칸으로 둔다 (그럴듯한 값을 지어 넣으면 사실처럼 읽힌다).
//
// 글은 지금 BE가 실제로 하는 일에 맞춘다 (API 문서, core/infra/ai·mail·storage). 기능이 바뀌면 여기도 같이 고친다.
const VERSION = '2026-11-11';
const BLANK = '[          ]';

type Kind = 'terms' | 'privacy';

export default function Legal({ kind }: { kind: Kind }) {
  const terms = kind === 'terms';
  return (
    <main className="legal" id="main">
      <article className="legal__doc stock">
        {/* 위쪽 길잡이: 나가는 길이 맨 아래 'Scenarié로 가기'뿐이면 긴 글을 끝까지 내려야 돌아간다 */}
        <Link to="/">
          <img src={logo} alt="Scenarié 홈" width={140} height={27} />
        </Link>
        <header className="legal__head">
          <h1>{terms ? '이용약관' : '개인정보 처리방침'}</h1>
          <nav className="legal__nav" aria-label="약관 문서">
            <Link to="/terms" aria-current={terms ? 'page' : undefined}>
              이용약관
            </Link>
            <Link to="/privacy" aria-current={terms ? undefined : 'page'}>
              개인정보 처리방침
            </Link>
          </nav>
        </header>
        <LegalBody kind={kind} />
        <Link to="/" className="btn btn--quiet">
          <Icon d={I.home} />
          Scenarié로 가기
        </Link>
      </article>
    </main>
  );
}

/**
 * 약관 본문만 (판·초안 표시 포함). 주소 화면(/terms·/privacy)과 가입 화면의 '보기' 창(Auth.tsx Consent)이 같이 쓴다.
 * 가입 중에는 창으로 띄워야 한다: 페이지로 옮겨 갔다 뒤로 오면 쓰던 가입 칸(가입 모드·입력)이 사라지고 로그인 화면이 된다
 */
export function LegalBody({ kind }: { kind: Kind }) {
  return (
    <>
      <p className="legal__draft" role="note">
        <Icon d={I.flag} />
        초안 — 법률 검토 전이에요. 출시 전에 바뀔 수 있어요.
      </p>
      <p className="muted">
        {/* 좁은 창에서 날짜가 '2026-/11-11'로 끊기지 않게 값 단위로 묶는다 */}
        시행일 <span style={{ whiteSpace: 'nowrap' }}>{VERSION}</span> · 버전 <span style={{ whiteSpace: 'nowrap' }}>{VERSION}</span>
      </p>
      {kind === 'terms' ? <Terms /> : <Privacy />}
    </>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="legal__section">
      <h2>{title}</h2>
      {children}
    </section>
  );
}

function Terms() {
  return (
    <>
      <Section title="제1조 (목적)">
        <p>
          이 약관은 {SITE.company}(이하 "회사")가 제공하는 Scenarié(이하 "서비스")를 이용할 때 회사와 이용자 사이의 권리·의무와 책임, 이용 조건을 정합니다.
        </p>
      </Section>
      <Section title="제2조 (서비스 내용)">
        <p>서비스는 광고 촬영 제작팀이 프로젝트를 브리프부터 납품까지 함께 진행하는 온라인 작업실입니다. 주요 기능은 다음과 같습니다.</p>
        <ul>
          <li>작업실(팀) 만들기, 팀원 초대와 역할 관리</li>
          <li>프로젝트와 브리프 작성, 광고주 초대와 브리프 확인</li>
          <li>브리프를 바탕으로 한 AI 시안 이미지 생성과 검토·승인</li>
          <li>파일 올리기, 납품 회차 관리, 공유 링크</li>
          <li>견적서 작성과 사용량 확인</li>
        </ul>
      </Section>
      <Section title="제3조 (가입과 계정)">
        <ul>
          <li>이메일과 비밀번호, 또는 구글 계정으로 가입할 수 있습니다. 가입할 때 이 약관과 개인정보 수집·이용에 동의해야 합니다.</li>
          <li>이메일로 가입하면 인증 메일의 링크를 눌러 이메일 인증을 마쳐야 로그인할 수 있습니다.</li>
          <li>계정 정보는 본인이 관리하며, 다른 사람에게 빌려주거나 넘길 수 없습니다. 계정이 도용된 것을 알게 되면 바로 비밀번호를 바꾸고 회사에 알려 주세요.</li>
        </ul>
      </Section>
      <Section title="제4조 (이용자의 콘텐츠)">
        <ul>
          <li>이용자가 올린 브리프, 파일, 의견, 납품물(이하 "콘텐츠")의 권리는 이용자 또는 원래 권리자에게 있습니다.</li>
          <li>회사는 서비스를 제공하는 데 필요한 범위(저장, 미리 보기 만들기, 초대받은 사람에게 보여 주기, AI 시안 생성 요청)에서만 콘텐츠를 다룹니다.</li>
          <li>이용자는 콘텐츠를 올리고 공유할 권리가 있어야 합니다. 남의 저작권·초상권·상표권을 침해하는 콘텐츠를 올려서는 안 됩니다.</li>
        </ul>
      </Section>
      <Section title="제5조 (AI 시안)">
        <ul>
          <li>AI 시안은 브리프 내용으로 만든 문장을 외부 AI 이미지 서비스에 보내 생성합니다. 결과물은 참고용 시안이며, 정확성이나 제3자 권리 침해가 없음을 보장하지 않습니다.</li>
          <li>시안을 실제 광고에 쓰기 전에 권리 관계를 확인하는 것은 이용자의 책임입니다.</li>
          <li>AI 시안 생성에는 요금제별 크레딧이 사용되며, 크레딧이 부족하면 생성이 제한될 수 있습니다.</li>
        </ul>
      </Section>
      <Section title="제6조 (금지 행위)">
        <ul>
          <li>남의 정보로 가입하거나 남의 계정을 쓰는 행위</li>
          <li>법령이나 공공질서에 어긋나는 콘텐츠를 올리거나 AI 시안 생성에 쓰는 행위</li>
          <li>서비스를 방해하거나, 허락 없이 자동화된 방법으로 대량 요청을 보내는 행위</li>
          <li>초대·공유 기능으로 받는 사람이 원하지 않는 광고성 메시지를 보내는 행위</li>
        </ul>
      </Section>
      <Section title="제7조 (서비스 변경과 중단)">
        <p>회사는 점검, 설비 고장, 외부 서비스(AI·메일·구글 로그인) 장애 등으로 서비스의 전부 또는 일부를 잠시 멈출 수 있습니다. 미리 알릴 수 있으면 서비스 안에서 알립니다.</p>
      </Section>
      <Section title="제8조 (이용 제한)">
        <p>제6조를 어기면 회사는 계정 이용을 정지할 수 있습니다. 정지된 계정은 로그인할 수 없고, 다른 사람이 찾거나 초대할 수 없습니다.</p>
      </Section>
      <Section title="제9조 (탈퇴)">
        <ul>
          <li>이용자는 설정에서 언제든 탈퇴할 수 있습니다. 혼자 대표(OWNER)로 있는 작업실이 있으면 대표를 넘기거나 작업실을 정리한 뒤 탈퇴할 수 있습니다.</li>
          <li>탈퇴하면 모든 기기에서 로그아웃되고, 개인정보 처리방침에 적은 정보가 지워집니다. 작업실에 남긴 브리프·파일은 팀의 작업물이라 남고, 작성자는 "탈퇴한 사용자"로 보입니다.</li>
        </ul>
      </Section>
      <Section title="제10조 (책임의 한계)">
        <p>회사는 천재지변, 이용자의 잘못, 외부 서비스 장애처럼 회사가 막을 수 없는 일로 생긴 손해에는 책임지지 않습니다. 다만 회사의 고의나 중대한 과실로 생긴 손해는 그렇지 않습니다.</p>
      </Section>
      <Section title="제11조 (약관 변경)">
        <p>약관을 바꾸면 시행 7일 전(이용자에게 불리한 변경은 30일 전)부터 서비스 안에서 알립니다. 바뀐 약관에 동의하지 않으면 탈퇴할 수 있습니다.</p>
      </Section>
      <Section title="제12조 (분쟁)">
        <p>이 약관은 대한민국 법을 따릅니다. 분쟁이 생기면 {BLANK} 법원을 관할 법원으로 합니다.</p>
      </Section>
    </>
  );
}

function Privacy() {
  return (
    <>
      <Section title="1. 수집하는 개인정보">
        <ul>
          <li>
            <b>가입할 때:</b> 이메일, 이름, 비밀번호(되돌릴 수 없게 바꿔 저장). 구글로 가입하면 구글 계정의 이메일·이름과 구글 계정 식별값을 받고 비밀번호는 받지 않습니다.
          </li>
          <li>
            <b>가입하면 정해지는 값:</b> UID(초대용 9자리 번호), 약관·개인정보 동의 시각과 동의한 판
          </li>
          <li>
            <b>이용자가 원할 때 적는 값:</b> 별명(계정·작업실별), 직함, 소개, 전화번호, 더 둔 연락처(이메일·전화), 프로필 사진
          </li>
          <li>
            <b>서비스를 쓰는 동안 생기는 값:</b> 로그인 기록(접속 IP, 브라우저·기기 정보, 시각), 활동 기록
          </li>
          <li>
            <b>이용자가 올리는 콘텐츠:</b> 브리프, 파일(사진·문서), 의견, 납품물. 이 안에 다른 사람의 정보가 들어 있을 수 있습니다.
          </li>
        </ul>
      </Section>
      <Section title="2. 이용 목적">
        <ul>
          <li>회원 확인, 로그인, 계정 보호(새 기기 로그인 알림, 기기별 로그아웃)</li>
          <li>작업실·프로젝트 협업: 팀원과 광고주에게 이름·별명·사진·연락처를 보여 주고, 이메일이나 UID로 초대</li>
          <li>AI 시안 생성, 파일 저장과 납품</li>
          <li>알림 메일(초대, 인증, 비밀번호 재설정, 업무 알림) 보내기</li>
          <li>부정 이용 막기, 문의 응대</li>
        </ul>
      </Section>
      <Section title="3. 보유 기간">
        <ul>
          <li>회원 정보는 탈퇴할 때까지 보관합니다.</li>
          <li>
            탈퇴하면 바로: 이름, 전화번호, 비밀번호, 프로필(별명·직함·소개·연락처·프로필 사진), 구글 연결, 로그인 기록의 IP·기기 정보를 지우고, 이메일은 알아볼 수 없게 바꿉니다. 같은 이메일로 다시 가입할 수 있습니다.
          </li>
          <li>
            탈퇴 뒤에도 남는 것: 팀의 작업물(브리프·파일·의견)과 활동 기록은 작업실에 남고 작성자는 "탈퇴한 사용자"로 보입니다. 계정 행은 이 연결을 위해 이름·연락처 없이 남고, UID는 다시 쓰이지 않습니다.
          </li>
          <li>법령이 따로 보관을 정한 정보는 그 기간 동안 보관합니다: {BLANK}</li>
        </ul>
      </Section>
      <Section title="4. 처리 위탁과 국외 이전">
        <div className="legal__table" role="region" aria-label="처리 위탁과 국외 이전" tabIndex={0}>
          <table>
            <thead>
              <tr>
                <th scope="col">받는 곳</th>
                <th scope="col">보내는 정보</th>
                <th scope="col">목적</th>
                <th scope="col">나라·보유 기간</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>OpenAI (이미지 생성 API)</td>
                <td>브리프 내용으로 만든 시안 생성 문장. 참고 이미지를 함께 보내게 되면 그 이미지</td>
                <td>AI 시안 생성</td>
                <td>미국 · 요청을 처리하는 동안 (공급사 정책: {BLANK})</td>
              </tr>
              <tr>
                <td>메일 발송 업체 (SMTP): {BLANK}</td>
                <td>받는 사람 이메일, 메일 본문(이름, 작업실·프로젝트 이름, 링크)</td>
                <td>인증·초대·알림 메일 보내기</td>
                <td>{BLANK}</td>
              </tr>
              <tr>
                <td>Google (구글 로그인)</td>
                <td>로그인 요청. 구글에서 이메일·이름·계정 식별값을 받음</td>
                <td>구글 계정으로 가입·로그인</td>
                <td>미국 · 구글 정책을 따름</td>
              </tr>
              <tr>
                <td>서버·파일 보관: {BLANK}</td>
                <td>서비스의 모든 정보와 올린 파일</td>
                <td>서비스 운영</td>
                <td>{BLANK}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p className="muted">시안 생성 문장에는 브리프에 적은 내용이 들어갑니다. 브리프에 사람의 개인정보를 적지 말아 주세요.</p>
      </Section>
      <Section title="5. 다른 사람에게 보이는 정보">
        <p>
          같은 작업실 팀원과 초대받은 광고주에게는 이름(또는 별명), 프로필 사진, 직함, 소개, 이용자가 둔 연락처가 보입니다. UID를 아는 사람은 UID로 나를 찾아 초대할 수 있습니다. 공유 링크를 만들면 링크를 가진 누구나 그 링크에 담긴 파일을 볼 수 있습니다.
        </p>
      </Section>
      <Section title="6. 이용자의 권리">
        <ul>
          <li>설정에서 내 정보를 보고 고치고, 프로필 사진과 연락처를 지울 수 있습니다.</li>
          <li>로그인한 기기 목록을 보고 기기별로 로그아웃할 수 있습니다.</li>
          <li>언제든 탈퇴해 개인정보 처리를 멈추게 할 수 있습니다.</li>
          <li>열람·정정·삭제·처리 정지를 아래 문의처로 요청할 수도 있습니다. 회사는 10일 안에 답합니다.</li>
        </ul>
      </Section>
      <Section title="7. 안전하게 지키는 방법">
        <ul>
          <li>비밀번호는 되돌릴 수 없게 바꿔 저장하고, 로그인 토큰은 브라우저 스크립트가 읽을 수 없는 쿠키에 둡니다.</li>
          <li>파일은 권한이 있는 사람에게만 짧은 시간 쓸 수 있는 주소로 내려 줍니다.</li>
          <li>비밀번호를 바꾸면 다른 기기는 모두 로그아웃됩니다.</li>
        </ul>
      </Section>
      <Section title="8. 개인정보 보호책임자와 문의처">
        <ul>
          {/* 문의처는 core/site.ts 한 곳에서 (Footer와 같은 값). 지금은 임시 자리표시 */}
          <li>회사: {SITE.company}</li>
          <li>개인정보 보호책임자: {SITE.privacyOfficer}</li>
          <li>이메일: {SITE.email}</li>
          <li>전화: {SITE.phone}</li>
        </ul>
        <p className="muted">개인정보 침해 신고: 개인정보침해신고센터(국번 없이 118), 개인정보분쟁조정위원회(1833-6972)</p>
      </Section>
      <Section title="9. 방침 변경">
        <p>이 방침을 바꾸면 시행 7일 전부터 서비스 안에서 알립니다.</p>
      </Section>
    </>
  );
}
