// 광고주가 받은 프로젝트에서 스스로 나가기 확인 (프로젝트 설정 탭 > 나가기·프로젝트 목록·홈 광고주 카드·사이드바가 같이 쓴다).
// 나가면 이 프로젝트를 더 볼 수 없고 다시 들어오려면 제작팀이 초대해야 해서 빨간 확인 창으로 묻는다.
// 나간 뒤에는 사이드바·홈 목록이 바로 바뀌게 membershipChanged를 보내고(core/membership.ts), 부르는 쪽이 정한 곳(보통 홈)으로 간다
import { api } from '../../core/api';
import { membershipChanged } from '../../core/membership';
import type { ConfirmAsk } from '../../core/ui';

export const leaveAsk = (p: { id: string; title: string; workspace?: { name: string } | null }, done: () => void): ConfirmAsk => ({
  title: '프로젝트 나가기',
  question: `«${p.title}»에서 나갈까요? 이 프로젝트의 시안·납품·견적서를 더 볼 수 없어요. 다시 보려면 ${p.workspace?.name ?? '제작팀'}에서 다시 초대해야 해요.`,
  confirmLabel: '나가기',
  onConfirm: () =>
    api.post(`/projects/${p.id}/clients/me/leave`).then(() => {
      membershipChanged();
      done();
    }),
});
