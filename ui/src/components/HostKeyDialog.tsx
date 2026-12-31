// Traces: BASED-TUNNEL-HOST-KEY
import { useStore } from "../store";
import { Dialog } from "./Dialog";

const btn = "px-3 py-1.5 text-[length:var(--fs-base)] rounded border";

export function HostKeyDialog() {
  const prompt = useStore((s) => s.hostKeyPrompt);
  const answer = useStore((s) => s.answerHostKey);
  if (!prompt) return null;
  const { host, port, type, fingerprint, known } = prompt.info;
  return (
    <Dialog title={known ? "SSH host key changed" : "New SSH host"} onClose={() => void answer(false)}>
      <div className="px-5 py-4 space-y-3 text-[length:var(--fs-base)] text-paper-dim">
        {known ? (
          <p>
            <span className="font-bold text-err">{host}:{port} sent a different key than before.</span> Someone could be between you and the server, or an
            administrator replaced the key. Ask the administrator before you trust it.
          </p>
        ) : (
          <p>
            based has not connected to {host}:{port} before. Compare this fingerprint with the one from the server's administrator.
          </p>
        )}
        <dl className="space-y-1">
          {known && (
            <>
              <dt className="font-bold">Trusted before</dt>
              <dd className="font-mono text-[length:var(--fs-sm)] break-all select-text">{known}</dd>
            </>
          )}
          <dt className="font-bold">{known ? `Sent now (${type})` : `Fingerprint (${type})`}</dt>
          <dd className="font-mono text-[length:var(--fs-sm)] break-all select-text text-paper">{fingerprint}</dd>
        </dl>
      </div>
      <div className="px-5 pb-4 flex justify-end gap-2">
        <button data-autofocus className={`${btn} border-line text-paper-dim hover:bg-ink-800`} onClick={() => void answer(false)}>
          Cancel
        </button>
        <button
          className={`${btn} ${known ? "border-err/50 text-err hover:bg-err/10" : "border-brass/50 bg-brass/15 text-brass hover:bg-brass/25"}`}
          onClick={() => void answer(true)}
        >
          {known ? "Trust the new key" : "Trust and connect"}
        </button>
      </div>
    </Dialog>
  );
}
