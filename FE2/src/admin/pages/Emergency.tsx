// 긴급 설정: 급할 때 서버를 다시 띄우지 않고 기능을 멈추는 스위치 (BE GET·PUT /api/emergency, system-settings.service.ts).
// 모든 역할이 지금 상태를 보고, 켜고 끄기는 소유자만 (감사 기록 system.switch). 켜면 API 서버에는 최대 5초 뒤에 닿는다
import { useState } from 'react';
import { Loaded, useLoad } from '../../core/ui';
import { admin, when } from '../api';
import { Chip, Head, ReasonDialog } from '../parts';
import { useMe } from '../session';

type Switch = { key: 'signup_blocked' | 'ai_paused' | 'share_links_paused'; on: boolean; updatedBy: string | null; updatedAt: string | null };

const INFO: Record<Switch['key'], { title: string; what: string; onLabel: string }> = {
  signup_blocked: {
    title: '새 가입 막기',
    what: '이메일 가입과 구글 첫 가입을 막아요. 이미 있는 계정의 로그인은 그대로예요.',
    onLabel: '가입 막음',
  },
  ai_paused: {
    title: 'AI 시안 만들기 멈춤',
    what: '새로 만들기·다시 만들기·고쳐서 새로 만들기를 막아요. 이미 만들고 있는 시안은 끝까지 만들어요.',
    onLabel: 'AI 멈춤',
  },
  share_links_paused: {
    title: '공유 링크 멈춤',
    what: '공유 링크를 열거나 새로 만들 수 없게 해요. 끄면 링크가 다시 열려요.',
    onLabel: '링크 멈춤',
  },
};

export default function Emergency() {
  const owner = useMe().role === 'OWNER';
  const d = useLoad(() => admin.get<Switch[]>('/emergency'), []);
  // 켜고 끄는 이유를 함께 받아 감사 기록에 남긴다 (긴급할 때 막히지 않게 비워도 된다)
  const [flipping, setFlipping] = useState<Switch | null>(null);
  const flip = (s: Switch) => setFlipping(s);
  return (
    <>
      <Head en="Emergency" title="긴급 설정" lead="문제가 생겼을 때 서버를 재시작하지 않고 기능을 잠시 멈춰요. 켜고 끄기는 소유자만 할 수 있어요." />
      <Loaded state={d} rows={3}>
        {(list) => (
          <div className="em-list">
            {list.map((s) => (
              <section key={s.key} className="em-item" data-on={s.on || undefined}>
                <div className="em-item__text">
                  <h2>
                    {INFO[s.key].title} {s.on ? <Chip tone="clay">{INFO[s.key].onLabel}</Chip> : <Chip tone="olive">정상</Chip>}
                  </h2>
                  <p className="muted">{INFO[s.key].what}</p>
                  {s.updatedAt && (
                    <small className="muted">
                      마지막 변경 {when(s.updatedAt)}
                      {s.updatedBy ? ` · ${s.updatedBy}` : ''}
                    </small>
                  )}
                </div>
                <label className="switch" data-tip={owner ? undefined : '소유자만 바꿀 수 있어요'}>
                  <input type="checkbox" role="switch" checked={s.on} disabled={!owner} onChange={() => flip(s)} aria-label={INFO[s.key].title} />
                  <span className="switch__track" aria-hidden="true" />
                </label>
              </section>
            ))}
          </div>
        )}
      </Loaded>
      {flipping && (
        <ReasonDialog
          open
          title={flipping.on ? `${INFO[flipping.key].title} 끄기` : INFO[flipping.key].title}
          question={flipping.on ? '기능을 다시 사용할 수 있도록 제한을 해제할까요?' : `${INFO[flipping.key].what} 지금 켤까요?`}
          label="사유 (선택, 감사 기록에 남아요)"
          confirmLabel={flipping.on ? '끄기' : '켜기'}
          danger={!flipping.on}
          required={false}
          onClose={() => setFlipping(null)}
          onConfirm={(reason) =>
            admin.put(`/emergency/${flipping.key}`, { on: !flipping.on, ...(reason.trim() ? { reason: reason.trim().slice(0, 200) } : {}) }).then(d.reload)
          }
        />
      )}
    </>
  );
}
