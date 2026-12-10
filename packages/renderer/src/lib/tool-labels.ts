/** Names agents use for their tools, in the words the timeline shows. Anything else is read from the name itself. */
const TOOL_LABELS: Record<string, string> = {
  agent: "Subagent",
  askuserquestion: "Ask question",
  bashoutput: "Read command output",
  deletefile: "Delete",
  editfile: "Edit",
  enterplanmode: "Start planning",
  exitplanmode: "Propose plan",
  killshell: "Stop command",
  listfiles: "List files",
  notebookedit: "Edit notebook",
  readfile: "Read",
  runshell: "Shell",
  searchrepo: "Search",
  task: "Subagent",
  taskcreate: "Add task",
  taskget: "Read task",
  tasklist: "List tasks",
  taskoutput: "Read task output",
  taskstop: "Stop task",
  taskupdate: "Update task",
  todowrite: "Update plan",
  tool: "Tool",
  toolsearch: "Find tools",
  webfetch: "Fetch page",
  websearch: "Search web",
  writefile: "Write",
};

/** A tool's name as people read it: `read_file` becomes "Read" and `schedule_wakeup` "Schedule wakeup". */
export const toolLabel = (toolName: string): string => {
  const known = TOOL_LABELS[toolName.toLowerCase().replace(/[^a-z0-9]+/g, "")];
  if (known) return known;
  const words = (toolName.split("__").at(-1) ?? toolName)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\-\s]+/g, " ")
    .trim()
    .toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : toolName;
};

const isWindowsPath = (path: string): boolean => /^[a-z]:[\\/]/i.test(path);
const comparable = (path: string): string => {
  const slashes = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return isWindowsPath(path) ? slashes.toLowerCase() : slashes;
};

/** A path inside the run's workspace, relative to it; every other path as it is. */
export const workspaceRelativePath = (path: string, workspaceRoot: string | null | undefined): string => {
  if (!workspaceRoot?.trim()) return path;
  const root = comparable(workspaceRoot.trim());
  const target = comparable(path);
  if (!root || target === root) return root ? "." : path;
  // Lower-casing a path can change its length outside ASCII; then its tail cannot be cut out of the original.
  if (!target.startsWith(`${root}/`) || target.length !== path.replace(/[\\/]+$/, "").length) return path;
  return path.slice(root.length + 1).replace(/\\/g, "/");
};

/** A command without the `cd <workspace> &&` agents put in front of it; it runs there anyway. */
export const withoutWorkspaceCd = (command: string, workspaceRoot: string | null | undefined): string => {
  if (!workspaceRoot?.trim()) return command;
  const match = /^\s*(?:cd|Set-Location)\s+(?:"([^"]+)"|'([^']+)'|(\S+?))\s*(?:&&|;)\s*([\s\S]+)$/.exec(command);
  if (!match) return command;
  const directory = match[1] ?? match[2] ?? match[3] ?? "";
  // Git Bash writes C:\\repo as /c/repo.
  const native = directory.replace(/^\/([a-z])\//i, "$1:/");
  return [directory, native].some((path) => comparable(path) === comparable(workspaceRoot.trim())) ? match[4]! : command;
};
