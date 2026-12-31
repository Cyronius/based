// Traces: BASED-EXPORT-FULL
import { useStore, type ExportJob } from "../store";
import { plural } from "../lib/plural";
import { IconButton } from "./IconButton";

function text({ state, file, rows, message, copy }: ExportJob): string {
  if (copy) return state === "running" ? `${copy.phase === "read" ? "Reading" : "Writing"} ${file} to ${copy.to} · ${plural(rows, "row")}` : `Copy to ${copy.to}: ${message}`;
  if (state === "choosing") return "Choose a file for the export…";
  if (state === "running") return `Exporting ${file} · ${plural(rows, "row")}`;
  if (state === "done") return `Saved ${file} · ${plural(rows, "row")}${message ? `. ${message}` : ""}`;
  return `Export of ${file} failed: ${message}`;
}

export function ExportStatus() {
  const jobs = useStore((s) => s.exports);
  const dismiss = useStore((s) => s.dismissExport);
  return jobs.map((job) => {
    const running = job.state === "running";
    const color = job.state === "error" ? "text-err" : job.state === "done" ? "text-ok" : "text-brass";
    return (
      <span key={job.id} className={`flex items-center gap-1 shrink-0 max-w-[28rem] ${color}`}>
        <span role={job.state === "error" ? "alert" : job.state === "done" ? "status" : undefined} className="truncate" title={text(job)}>
          {text(job)}
        </span>
        {job.state !== "choosing" && (
          <IconButton
            size="sm"
            className="text-faint hover:text-paper"
            title={running ? (job.copy ? "Cancel copy" : "Cancel export") : "Close"}
            aria-label={running ? (job.copy ? "Cancel copy" : "Cancel export") : "Close"}
            onClick={running ? job.cancel : () => dismiss(job.id)}
          >
            ✕
          </IconButton>
        )}
      </span>
    );
  });
}
