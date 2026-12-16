import { useState } from 'react';
import { Dialog, ErrorLine, I, Icon, useAction } from '../../core/ui';

/**
 * 초대 거절 단추: 아이콘 + 글자, 누르면 한 번 더 묻는다.
 * 왜 공용 ConfirmButton을 안 쓰나: ConfirmButton은 글자만 또는 아이콘만 그린다. 수락·거절은 카드의 주 동작이라
 *   아이콘만 두면 둘을 헷갈리기 쉽고(✓와 ✕), 글자만 두면 옆 수락 단추와 모양이 맞지 않는다. 그래서 두 초대 화면(받은 초대·메일 링크)이 이것을 같이 쓴다.
 * 거절은 되돌릴 수 없다 (다시 들어가려면 새 초대가 필요): 바로 옆 수락과 헷갈려 눌러도 한 번 더 묻는다.
 * disabled: 수락이 진행 중이면 거절을 막는다. 둘이 겹치면 BE는 먼저 온 하나만 받고 다른 쪽에 404를 줘 "이미 처리된 초대" 안내가 잘못 뜬다
 */
export function DeclineButton({ where, disabled, onConfirm }: { where: string; disabled: boolean; onConfirm: () => Promise<unknown> }) {
  const [open, setOpen] = useState(false);
  const act = useAction();
  return (
    <>
      <button type="button" className="btn btn--quiet" disabled={disabled} onClick={() => setOpen(true)}>
        <Icon d={I.close} />
        거절하기
      </button>
      <Dialog open={open} title="거절하기" onClose={() => setOpen(false)}>
        <p>{where} 초대를 거절할까요? 다시 들어가려면 새 초대를 받아야 해요.</p>
        {act.error && <ErrorLine text={act.error} />}
        <div className="actions">
          <button type="button" className="btn btn--quiet" onClick={() => setOpen(false)}>
            취소
          </button>
          <button
            type="button"
            className="btn btn--danger"
            disabled={act.busy}
            aria-busy={act.busy}
            onClick={() => act.run(onConfirm).then((ok) => ok && setOpen(false))}
          >
            거절하기
          </button>
        </div>
      </Dialog>
    </>
  );
}
