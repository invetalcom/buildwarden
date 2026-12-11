import { parentPort, workerData } from "node:worker_threads";
import { compactSessionUsage, LocalSessionUsage, type SessionUsageRoot } from "./local-session-usage";
import type { UsageReportWindow } from "./usage-cost-report";
const scanner = new LocalSessionUsage(workerData as { cacheFilePath: string; legacyCacheFilePath?: string });
parentPort!.on("message", (request: { roots: SessionUsageRoot[]; force: boolean; exclude: UsageReportWindow["exclude"] }) => {
  void scanner.load(request.roots, request.force).then(
    (result) => parentPort!.postMessage({ result: { ...result, records: compactSessionUsage(result.records, request.exclude) } }),
    () => parentPort!.postMessage({ error: "Could not scan local usage history." }),
  );
});
