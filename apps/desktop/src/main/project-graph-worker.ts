import { parentPort, workerData } from "node:worker_threads";
import { readProjectSourceCandidates } from "@buildwarden/git-service";
import { buildDependencyGraphSnapshotForProjectGraph, gitGraphSources } from "./project-graph-utils";

const { repoPath, git } = workerData as { repoPath: string; git: boolean };
const sources = git ? gitGraphSources(repoPath, await readProjectSourceCandidates(repoPath)) : undefined;
parentPort?.postMessage(buildDependencyGraphSnapshotForProjectGraph(repoPath, sources));
