// 홈 [최근 알림 | 공지]의 '공지' 탭 목록 (나의 홈 Home.tsx · 작업실 홈 Dashboard.tsx가 같이 쓴다).
// 운영팀이 관리자 화면 공지에서 '보이는 곳 = 홈 공지 탭'으로 쓴 글을 BE GET /me/site-notices?place=home 으로 받는다.
// 예전에는 이 자리가 정적 목록(notices.ts)이라 공지 하나 고치려면 다시 배포해야 했다.
// 본문은 마크다운이지만 좁은 옆 칸이라 첫 줄만 글자로 보여 준다 (자세한 것은 띠·창 공지가 맡는다)
import { api } from '../../core/api';
import { day } from '../../core/labels';
import { Loaded, useLoad } from '../../core/ui';
import { firstLine } from './noticeText';

type HomeNotice = { id: string; title: string; body: string; postedOn: string };

/** 홈 공지 목록 받기. 탭 빨간 점을 위해 부모(홈·작업실 홈)도 같은 것을 부른다: 같은 주소 요청은 api.ts가 하나로 합친다 */
export const useHomeNotices = () => useLoad(() => api.get<HomeNotice[]>('/me/site-notices?place=home'), []);

export default function HomeNotices() {
  const list = useHomeNotices();
  return (
    <Loaded state={list} rows={2}>
      {(rows) =>
        rows.length === 0 ? (
          <p className="muted">새 공지가 없어요.</p>
        ) : (
          <ol className="plain notices" role="list">
            {rows.map((n) => (
              <li key={n.id}>
                <time className="notices__date" dateTime={n.postedOn}>
                  {day(n.postedOn)}
                </time>
                <p className="notices__title">{n.title}</p>
                <p className="notices__body">{firstLine(n.body)}</p>
              </li>
            ))}
          </ol>
        )
      }
    </Loaded>
  );
}
