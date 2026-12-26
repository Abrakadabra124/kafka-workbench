import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import '@fontsource/inter/cyrillic-400.css';
import '@fontsource/inter/cyrillic-500.css';
import '@fontsource/inter/cyrillic-600.css';
import '@fontsource/inter/cyrillic-700.css';
import '@fontsource/inter/latin-400.css';
import '@fontsource/inter/latin-500.css';
import '@fontsource/inter/latin-600.css';
import '@fontsource/inter/latin-700.css';
import App from './App';
import './styles.css';
import './motion-ui.css';
import './studio.css';
import './interiors.css';
import { AcademyBridge } from './academy-bridge';
import { ProfileStart } from './Academy';

class Boundary extends React.Component<React.PropsWithChildren, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <main className="startup">
        <h1>Не удалось открыть тренажёр</h1>
        <p>Прогресс остаётся в локальной базе. Перезагрузите страницу.</p>
        <button onClick={() => location.reload()}>Перезагрузить</button>
      </main>
    ) : (
      this.props.children
    );
  }
}
const root = createRoot(document.getElementById('root')!);
const bridge: AcademyBridge = new AcademyBridge((view, close) => {
  const render = () =>
    root.render(
      <React.StrictMode>
        <Boundary key={view.revision}>
          {view.page === 'ready' ? (
            <App bridge={bridge} view={view} />
          ) : (
            <ProfileStart bridge={bridge} view={view} />
          )}
        </Boundary>
      </React.StrictMode>,
    );
  if (close) flushSync(render);
  else render();
});
bridge.start();
