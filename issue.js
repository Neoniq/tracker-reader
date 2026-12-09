import { cli, Strategy } from "@jackwener/opencli/registry";
import { resolveIssue } from "./lib/issue-key.mjs";
import { collectIssue, createReader } from "./lib/reader.mjs";

cli({
  site: "tracker-reader",
  name: "issue",
  description: "Read a task, its fields and comments",
  access: "read",
  example: "opencli tracker-reader issue EXAMPLE-123 -f json",
  domain: "tracker.yandex.ru",
  strategy: Strategy.UI,
  browser: true,
  navigateBefore: false,
  siteSession: "ephemeral",
  defaultWindowMode: "background",
  args: [
    { name: "issue", type: "string", positional: true, help: "Issue key" },
    { name: "branch", type: "string", valueRequired: true, help: "Branch containing one issue key" },
    { name: "delta", type: "bool", default: false, help: "Return only new and edited comments after the first read" },
    { name: "timeout", type: "int", default: 110, help: "Browser command timeout in seconds" },
  ],
  columns: ["issue", "data"],
  defaultFormat: "json",
  func: async (page, { issue, branch, delta }) => {
    const selector = {
      ...(issue !== undefined && { issue }),
      ...(branch !== undefined && { branch }),
    };
    const key = await resolveIssue(selector);
    const read = createReader(undefined, (requestedIssue, options) => collectIssue(page, requestedIssue, options));
    const data = await read(key, { full: !delta });
    return [{ issue: data.issue, data }];
  },
});
