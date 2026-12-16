// 다시 쓰는 초대 링크 칸 (작업실 설정). 규칙(누가 만들고 취소하나)은 BE가 정하고 화면은 결과만 보인다.
// 예전 WsMore.tsx에서 나눴다 (NotifyLevel.tsx 머리 주석)
import { useState } from 'react';
import { WHY } from './inviteLinkWhy';
import { api } from '../../core/api';
import { day } from '../../core/labels';
import { copyText } from '../../core/platform';
import { ErrorLine, I, Icon, IconButton, Loaded, useAction, useLoad } from '../../core/ui';

type InviteLink = { id: string; code: string; url: string; expiresAt: string | null; maxUses: number | null; uses: number; valid: boolean; reason: string | null; createdBy: { id: string; name: string } };

/** 다시 쓰는 초대 링크 (디스코드 초대 링크): 기간·횟수를 정해 만들고, 목록에서 복사·취소. 링크로 들어온 사람은 팀원(MEMBER) */
export function InviteLinks({ wid }: { wid: string }) {
  const links = useLoad(() => api.get<InviteLink[]>(`/workspaces/${wid}/invite-links`), [wid]);
  const act = useAction();
  const [days, setDays] = useState('7');
  const [max, setMax] = useState('');
  const [copied, setCopied] = useState('');
  const create = () =>
    act.run(async () => {
      const l = await api.post<InviteLink>(`/workspaces/${wid}/invite-links`, {
        expiresAt: days ? new Date(Date.now() + Number(days) * 86400000).toISOString() : null,
        maxUses: max ? Number(max) : null,
      });
      await copyText(l.url).then(() => setCopied(l.id)).catch(() => undefined);
      links.reload();
    });
  return (
    <div className="wing__box stack">
      <h3>초대 링크</h3>
      <p className="muted">링크를 아는 사람은 누구나 팀원으로 들어올 수 있어요. 차단한 사람은 못 들어와요.</p>
      <div className="actions actions--start">
        <select className="input ws-pick" aria-label="쓸 수 있는 기간" value={days} onChange={(e) => setDays(e.target.value)}>
          <option value="1">1일</option>
          <option value="7">7일</option>
          <option value="30">30일</option>
          <option value="">기간 없음</option>
        </select>
        <select className="input ws-pick" aria-label="쓸 수 있는 횟수" value={max} onChange={(e) => setMax(e.target.value)}>
          <option value="">횟수 없음</option>
          <option value="1">1번</option>
          <option value="5">5번</option>
          <option value="10">10번</option>
          <option value="50">50번</option>
        </select>
        <button type="button" className="btn btn--small" disabled={act.busy} onClick={() => void create()}>
          <Icon d={I.link} />
          링크 만들고 복사
        </button>
      </div>
      {act.error && <ErrorLine text={act.error} />}
      <Loaded state={links} rows={2}>
        {(ls) =>
          ls.length === 0 ? null : (
            <ul className="stack-sm" role="list">
              {ls.map((l) => (
                <li key={l.id} className={l.valid ? 'ws-line' : 'ws-line muted'}>
                  <code>{l.code}</code>
                  <span className="muted">
                    {l.valid ? `${l.uses}${l.maxUses ? `/${l.maxUses}` : ''}명 · ${l.expiresAt ? `${day(l.expiresAt)}까지` : '기간 없음'}` : WHY[l.reason ?? ''] ?? '못 씀'} · {l.createdBy.name}
                  </span>
                  {l.valid && (
                    <>
                      <IconButton icon={I.copy} label={copied === l.id ? '복사했어요' : '링크 복사'} onClick={() => void copyText(l.url).then(() => setCopied(l.id)).catch(() => undefined)} />
                      <IconButton icon={I.trash} label="링크 취소" tone="danger" onClick={() => void act.run(() => api.del(`/workspaces/${wid}/invite-links/${l.id}`).then(links.reload))} />
                    </>
                  )}
                </li>
              ))}
            </ul>
          )
        }
      </Loaded>
    </div>
  );
}
