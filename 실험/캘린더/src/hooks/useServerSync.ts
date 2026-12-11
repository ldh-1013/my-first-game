import { useEffect } from 'react';
import { useCalendarStore } from '../store/calendarStore';
import { isApplyingRemote, loadSyncConfig, recordLocalChanges, syncNow } from '../utils/sync';

/** 이 간격마다 서버에 새 변경이 있는지 물어본다. Claude가 추가한 일정이 이만큼 늦게 보일 수 있다. */
const POLL_MS = 30_000;
/** 일정을 고친 뒤 이만큼 조용하면 서버로 보낸다 (연달아 고칠 때 요청을 한 번으로 모은다) */
const PUSH_DELAY_MS = 1_500;

/**
 * 서버 동기화를 앱 수명에 붙인다. App에서 한 번만 부른다. useAutoBackup과 같은 자리.
 *
 * 언제 서버와 주고받나:
 *  - 앱을 켰을 때
 *  - 일정을 고친 직후 (1.5초 모아서)
 *  - 30초마다 (창이 보일 때만)
 *  - 창으로 돌아왔을 때, 인터넷이 다시 연결됐을 때
 *
 * 동기화를 켜지 않았으면 syncNow가 바로 끝나서 사실상 아무 일도 하지 않는다.
 */
export function useServerSync(): void {
  useEffect(() => {
    let pushTimer: number | undefined;
    const schedulePush = () => {
      window.clearTimeout(pushTimer);
      pushTimer = window.setTimeout(() => void syncNow(), PUSH_DELAY_MS);
    };

    // 1) 일정이 바뀔 때마다 무엇이 바뀌었는지 '보낼 목록'에 적는다.
    //    단, 서버에서 받아 온 변경을 반영하는 중이면 건너뛴다 (되돌려 보내지 않도록).
    const stop = useCalendarStore.subscribe((state, prev) => {
      if (state.events === prev.events || isApplyingRemote()) return;
      recordLocalChanges(prev.events, state.events);
      if (loadSyncConfig()) schedulePush();
    });

    // 2) 켤 때 한 번, 그 뒤로는 주기적으로
    void syncNow();
    const poll = window.setInterval(() => {
      if (!document.hidden) void syncNow();
    }, POLL_MS);

    // 3) 창이 다시 보이거나 인터넷이 돌아오면 바로
    const onWake = () => {
      if (!document.hidden) void syncNow();
    };
    window.addEventListener('focus', onWake);
    window.addEventListener('online', onWake);
    document.addEventListener('visibilitychange', onWake);

    return () => {
      stop();
      window.clearTimeout(pushTimer);
      window.clearInterval(poll);
      window.removeEventListener('focus', onWake);
      window.removeEventListener('online', onWake);
      document.removeEventListener('visibilitychange', onWake);
    };
  }, []);
}
