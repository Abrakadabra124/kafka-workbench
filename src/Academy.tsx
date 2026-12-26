import {
  ArrowUpRight,
  BookOpenCheck,
  CloudCheck,
  CloudOff,
  RefreshCw,
  UserRound,
} from 'lucide-react';
import { accountUrl, type AcademyBridge, type AcademyView } from './academy-bridge';
import './academy.css';

export type AcademyProps = { bridge: AcademyBridge; view: AcademyView };

export function AccountLink() {
  return (
    <a className="academy-link" href={accountUrl} target="_blank" rel="noopener noreferrer">
      Аккаунт в Академии <ArrowUpRight size={16} aria-hidden="true" />
    </a>
  );
}

export function ProfileStart({ bridge, view }: AcademyProps) {
  if (view.page === 'opening')
    return (
      <main className="startup">
        <p role="status">Открываем рабочее пространство…</p>
      </main>
    );
  const choice = view.page === 'choice';
  return (
    <main className="academy-start">
      <section className="academy-card" aria-labelledby="academy-title">
        <div className="academy-brand">
          <BookOpenCheck size={22} /> Engineering Academy / Kafka
        </div>
        <h1 id="academy-title">
          {choice ? 'С чего начать обучение?' : 'Проверить вход в Академию'}
        </h1>
        {view.account && (
          <p className="academy-person">
            <UserRound size={18} />
            {view.account.name}
          </p>
        )}
        {choice && (
          <>
            <p>
              Вы впервые открываете Kafka с этим аккаунтом. Если на этом компьютере уже есть ваш
              прогресс, его можно один раз скопировать в профиль Академии.
            </p>
            <p>
              Скопируются ответы, заметки, этапы занятий, расследования, история лаборатории и
              черновики этого браузера. Локальный оригинал сохранится. Если за компьютером учился
              другой человек, начните с чистого профиля.
            </p>
          </>
        )}
        {view.warning && (
          <p role="alert" className="error">
            {view.warning}
          </p>
        )}
        <div className="academy-actions">
          {choice ? (
            <>
              <button
                className="primary"
                disabled={view.busy}
                onClick={() => bridge.choose('copy')}
              >
                Скопировать локальный прогресс
              </button>
              <button
                className="outline"
                disabled={view.busy}
                onClick={() => bridge.choose('separate')}
              >
                Начать с чистого профиля
              </button>
            </>
          ) : (
            <button className="primary" onClick={bridge.retry}>
              Повторить вход
            </button>
          )}
          <button className="text" disabled={view.busy} onClick={bridge.stayLocal}>
            Остаться в локальном режиме
          </button>
        </div>
        <div className="academy-foot">
          <AccountLink />
          <span>Управление входом и выходом</span>
        </div>
      </section>
    </main>
  );
}

export function AccountStrip({ bridge, view }: AcademyProps) {
  if (!view.account && !view.localOverride) return null;
  const pending = view.sync === 'pending';
  return (
    <section aria-label="Профиль обучения" className="academy-strip">
      <div className="academy-identity">
        <UserRound size={17} />
        {view.account ? (
          <>
            <span>Вход через Академию</span>
            <strong>{view.account.name}</strong>
          </>
        ) : (
          <strong>Локальный профиль</strong>
        )}
      </div>
      {view.account ? (
        <>
          <div className="academy-sync" data-pending={pending} aria-live="polite">
            {pending ? <CloudOff size={17} /> : <CloudCheck size={17} />}
            <span>
              {pending
                ? 'Ожидает синхронизации'
                : view.sync === 'done'
                  ? 'Синхронизировано'
                  : 'Синхронизация…'}
            </span>
          </div>
          {pending && (
            <button className="text" onClick={bridge.retry}>
              <RefreshCw size={15} /> Повторить синхронизацию
            </button>
          )}
          <button className="text" onClick={bridge.stayLocal}>
            Открыть локальный профиль
          </button>
        </>
      ) : (
        <button className="text" onClick={bridge.useAcademy}>
          Войти через Академию
        </button>
      )}
      <AccountLink />
      {view.copyFailed && (
        <div className="academy-copy-warning">
          <span role="alert">
            Копирование черновиков этого браузера не подтверждено. Проверьте доступ к хранилищу и
            свободное место. При повторе сохранятся ваши новые правки.
          </span>
          <button className="outline" disabled={view.busy} onClick={bridge.retryCopy}>
            Повторить копирование черновиков
          </button>
        </div>
      )}
    </section>
  );
}
