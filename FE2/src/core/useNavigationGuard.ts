import { useEffect } from 'react';
import { navigation } from './router';

export function useNavigationGuard(active: boolean, blocks: (to: URL) => boolean, onBlocked?: () => void) {
  useEffect(() => {
    if (!active) return;
    return navigation().register({ blocks, onBlocked });
  }, [active, blocks, onBlocked]);
}
