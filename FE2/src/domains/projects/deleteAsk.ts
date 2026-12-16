// 프로젝트 삭제 확인 (목록 ⋯ 메뉴와 프로젝트 설정 탭 > 위험 구역이 같이 쓴다). 되살리기가 없어 빨간 확인 창으로 한 번 더 묻는다.
// 따로 둔 까닭 (#2): 프로젝트 화면이 이것 하나 때문에 ProjectList 조각 전체를 끌어오고 있었다
import { api } from '../../core/api';
import type { ConfirmAsk } from '../../core/ui';

export const deleteAsk = (p: { id: string; title: string }, done: () => void): ConfirmAsk => ({
  title: '프로젝트 삭제',
  question: `«${p.title}»을 삭제할까요? 시안·납품·파일·의견이 모두 사라지고 광고주도 더 볼 수 없어요. 되돌릴 수 없어요.`,
  confirmLabel: '삭제',
  onConfirm: () => api.del(`/projects/${p.id}`).then(done),
});
