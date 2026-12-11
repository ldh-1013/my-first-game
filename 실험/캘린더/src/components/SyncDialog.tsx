import { Cloud, CloudOff, RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  connectSync,
  disconnectSync,
  loadSyncConfig,
  syncNow,
  useSyncStatus,
} from '../utils/sync';
import styles from './SyncDialog.module.css';

interface SyncDialogProps {
  open: boolean;
  onClose: () => void;
}

/** '방금', '3분 전' — 마지막 동기화 시각을 짧게 */
function formatAgo(timestamp: number): string {
  const minutes = Math.floor((Date.now() - timestamp) / 60_000);
  if (minutes < 1) return '방금';
  if (minutes < 60) return `${minutes}분 전`;
  return `${Math.floor(minutes / 60)}시간 전`;
}

/**
 * 'Claude 연결' 창. 서버 주소와 비밀번호를 넣고 연결/연결 끊기를 한다.
 *
 * 연결되어 있으면 상태(마지막 동기화, 못 보낸 개수, 오류)를 보여 주고,
 * 안 되어 있으면 입력칸을 보여 준다. 실제로 주고받는 일은 utils/sync.ts가 한다.
 */
export function SyncDialog({ open, onClose }: SyncDialogProps) {
  const { phase, lastSyncAt, error, pending } = useSyncStatus();
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const connected = phase !== 'off';
  const config = connected ? loadSyncConfig() : null;

  // 창을 열 때마다 입력칸을 비운다 (비밀번호가 화면에 남아 있지 않도록).
  // onClose와 묶지 않고 따로 둔 이유: 부모가 다시 그려질 때마다 새 onClose가 오는데,
  // 그때마다 입력 중인 비밀번호가 지워지면 안 되기 때문이다.
  useEffect(() => {
    if (!open) return;
    setToken('');
    setFormError(null);
  }, [open]);

  // Esc로 닫기
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

  if (!open) return null;

  const handleConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setFormError(null);
    const message = await connectSync(url, token);
    setBusy(false);
    if (message) setFormError(message);
    else setToken('');
  };

  return (
    <div className={styles.overlay} onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Claude 연결"
        className={styles.dialog}
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className={styles.title}>
          {connected ? <Cloud size={17} aria-hidden /> : <CloudOff size={17} aria-hidden />} Claude
          연결
        </h3>

        {connected && config ? (
          <>
            <p className={styles.message}>
              일정이 서버와 동기화되고 있어요. Claude에서 이 캘린더 커넥터를 쓰면 일정을 읽고
              추가할 수 있어요.
            </p>
            <p className={styles.detail}>{config.url}</p>
            <p className={styles.detail}>
              {phase === 'syncing'
                ? '주고받는 중…'
                : lastSyncAt
                  ? `마지막 동기화: ${formatAgo(lastSyncAt)}`
                  : '아직 동기화 전이에요'}
              {pending > 0 && ` · 보낼 변경 ${pending}개`}
            </p>
            {error && <p className={styles.error}>{error}</p>}
            <div className={styles.actions}>
              <button type="button" className={styles.cancelButton} onClick={disconnectSync}>
                연결 끊기
              </button>
              <button
                type="button"
                className={styles.confirmButton}
                onClick={() => void syncNow()}
                disabled={phase === 'syncing'}
              >
                <RefreshCw size={13} aria-hidden /> 지금 동기화
              </button>
            </div>
          </>
        ) : (
          <form onSubmit={(e) => void handleConnect(e)}>
            <p className={styles.message}>
              배포한 캘린더 서버 주소와 비밀번호(CALENDAR_SECRET)를 넣으면 이 기기의 일정이 서버로
              올라가고, Claude가 추가한 일정도 받아 와요. 연결을 끊어도 이 기기의 일정은 그대로예요.
            </p>
            <label className={styles.field}>
              <span>서버 주소</span>
              <input
                className={styles.input}
                type="url"
                placeholder="https://my-calendar-mcp.이름.workers.dev"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                autoFocus
                required
              />
            </label>
            <label className={styles.field}>
              <span>비밀번호</span>
              <input
                className={styles.input}
                type="password"
                autoComplete="off"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                required
              />
            </label>
            {formError && <p className={styles.error}>{formError}</p>}
            <div className={styles.actions}>
              <button type="button" className={styles.cancelButton} onClick={onClose}>
                닫기
              </button>
              <button type="submit" className={styles.confirmButton} disabled={busy}>
                {busy ? '연결 중…' : '연결'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
