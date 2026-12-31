import { useSyncExternalStore } from 'react';
import PromptBar from './PromptBar';
import { hermesChat, requestHermesSend, requestHermesStop } from '../../lib/hermes-chat-state';

export default function HermesComposer() {
  const { busy } = useSyncExternalStore(hermesChat.subscribe, hermesChat.getSnapshot, hermesChat.getServerSnapshot);
  return <PromptBar
    className="hm-composer"
    inputId="hm-chat-input"
    placeholder="Perintahkan Hermes…"
    sources={[]}
    commands={[]}
    models={[]}
    efforts={[]}
    background="var(--color-slate-100)"
    color="var(--color-slate-700)"
    menuBackground="var(--color-white)"
    sparkColor="var(--color-chart-2)"
    radius={24}
    busy={busy}
    onSend={requestHermesSend}
    onStop={requestHermesStop}
  />;
}
