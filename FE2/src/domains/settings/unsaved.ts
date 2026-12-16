// 설정창의 "저장하지 않은 변경" (디스코드 설정과 같은 방식).
// 저장할 것이 있는 칸(예: 프로필)은 고치는 중인지와 저장하는 방법을 설정창에 알린다. 설정창은 창 아래에 알림 줄을 띄워
// [되돌리기]·[변경 저장]을 한곳에서 하게 하고, 저장하지 않은 채 다른 항목으로 가거나 닫으려 하면 줄을 흔들어 알린다 (SettingsPanel).
// 바로 저장되는 칸(모양·알림 메일 등)은 쓰지 않는다.
import { createContext, useContext, useEffect, useId, useRef } from 'react';

/** save: 저장하고 성공 여부를 돌려준다 (실패하면 칸이 오류를 보여 준다) */
export type UnsavedEntry = { dirty: boolean; save: () => Promise<boolean> };
export const UnsavedContext = createContext<(id: string, entry: UnsavedEntry | null) => void>(() => undefined);
/**
 * 칸이 알림 줄을 거치지 않고 스스로 저장했을 때(입력칸에서 Enter) 설정창에 알린다.
 * 알림 줄의 [변경 저장]과 같은 "저장했어요."를 띄워, 어떤 방법으로 저장해도 같은 확인을 보게 한다 (슬랙·리니어 프로필 편집처럼)
 */
export const SavedContext = createContext<() => void>(() => undefined);
/** 설정창 안에서 다른 항목을 여는 함수 (저장하지 않은 변경이 있으면 막고 줄을 흔든다). 설정창 밖이면 null.
 *  왜: 칸 안의 단추(작업실 탭의 '업그레이드')가 주소를 직접 바꾸면 이 확인을 건너뛰고 고치던 내용이 사라졌다 */
export const SettingsOpenContext = createContext<((key: string) => void) | null>(null);

/** 이 칸이 고치는 중인지와 저장 방법을 설정창에 알린다. 칸이 사라지면 지운다 */
export function useUnsaved(dirty: boolean, save: () => Promise<boolean>) {
  const register = useContext(UnsavedContext);
  const id = useId();
  const latest = useRef(save);
  // eslint-disable-next-line react-hooks/refs -- 저장 함수는 매번 새로 만들어지므로 마지막 것을 ref에 둔다
  latest.current = save; // 저장 함수는 매번 새로 만들어지므로 마지막 것을 부른다
  useEffect(() => {
    register(id, { dirty, save: () => latest.current() });
  }, [register, id, dirty]);
  useEffect(() => () => register(id, null), [register, id]);
}
