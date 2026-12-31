// Traces: BASED-TAB-TRANSACTION-CLOSE
import { useStore } from "../store";
import { Dialog } from "./Dialog";

const btn = "px-3 py-1.5 text-[length:var(--fs-base)] rounded border";

export function TransactionConfirmDialog() {
  const pending = useStore((s) => s.transactionConfirm);
  const answer = useStore((s) => s.answerTransactionConfirm);
  if (!pending) return null;
  const many = pending.tabs.length > 1;
  return (
    <Dialog title={many ? "Open transactions" : "Open transaction"} onClose={() => void answer("cancel")}>
      <div className="px-5 py-4 space-y-2 text-[length:var(--fs-base)] text-paper-dim">
        <p>{many ? "These tabs have changes that are not committed:" : "This tab has changes that are not committed:"}</p>
        <ul className="list-disc pl-5">
          {pending.tabs.map((t) => (
            <li key={t.id} className="truncate">
              {t.title}
            </li>
          ))}
        </ul>
      </div>
      <div className="px-5 pb-4 flex justify-end gap-2">
        <button data-autofocus className={`${btn} border-line text-paper-dim hover:bg-ink-800`} onClick={() => void answer("cancel")}>
          Cancel
        </button>
        <button className={`${btn} border-err/50 text-err hover:bg-err/10`} onClick={() => void answer("rollback")}>
          Roll back and {pending.action}
        </button>
        <button className={`${btn} border-brass/50 bg-brass/15 text-brass hover:bg-brass/25`} onClick={() => void answer("commit")}>
          Commit and {pending.action}
        </button>
      </div>
    </Dialog>
  );
}
