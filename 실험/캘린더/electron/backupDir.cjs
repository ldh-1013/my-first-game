const path = require('path');
const os = require('os');

/* ===========================================================================
   자동 백업 폴더 결정

   평소에는 문서\나의 캘린더 백업이다. 그런데 app.getPath('documents')는 Windows가
   "문서" 폴더 위치를 못 찾으면(OneDrive 리디렉션 후 동기화 끊김, 폴더 이동·삭제,
   레지스트리 Known Folder 경로 손상 등) 값을 돌려주는 대신 예외를 던진다.
   그 예외가 before-quit까지 새어 나가면 종료할 때마다 오류 창이 뜨고,
   IPC 쪽에서는 백업이 조용히 한 번도 안 만들어진다.

   그래서 이 함수는 절대 던지지 않는다. 문서 폴더를 못 얻으면 userData 아래로,
   그것도 안 되면 홈 폴더 아래로 내려간다. 돌려준 경로가 곧 실제 백업 위치라서
   설정 메뉴의 "백업 폴더 열기"도 같은 곳을 연다.

   Electron에 의존하지 않게 getPath를 주입받는다 — 던지는 상황을 직접 넣어 시험할 수 있다.
   =========================================================================== */

const BACKUP_DIR_NAME = '나의 캘린더 백업';

/**
 * @param {(name: string) => string} getPath  app.getPath
 * @param {(info: { error: Error, dir: string }) => void} [onFallback]  대체 위치를 썼을 때 호출
 * @returns {string}
 */
function resolveBackupDir(getPath, onFallback) {
  let docError;
  try {
    return path.join(getPath('documents'), BACKUP_DIR_NAME);
  } catch (err) {
    docError = err;
  }

  let dir;
  try {
    dir = path.join(getPath('userData'), BACKUP_DIR_NAME);
  } catch {
    dir = path.join(os.homedir(), BACKUP_DIR_NAME);
  }
  if (onFallback) {
    try {
      onFallback({ error: docError, dir });
    } catch {
      /* 기록 실패가 경로 결정을 막으면 안 된다 */
    }
  }
  return dir;
}

module.exports = { BACKUP_DIR_NAME, resolveBackupDir };
