import { cli, Strategy } from "@jackwener/opencli/registry";
import { ArgumentError } from "@jackwener/opencli/errors";
import { issuePattern, validImageRefs } from "./lib/issue-key.mjs";
import { collectImagePreviews, maxImageData, maxImageResultData } from "./lib/reader.mjs";

cli({
  site: "tracker-reader",
  name: "images",
  description: "Read selected task images in their comment order",
  access: "read",
  example: "opencli tracker-reader images EXAMPLE-123 img-0123456789abcdef -f json",
  domain: "tracker.yandex.ru",
  strategy: Strategy.UI,
  browser: true,
  navigateBefore: false,
  siteSession: "ephemeral",
  defaultWindowMode: "background",
  args: [
    { name: "issue", type: "string", positional: true, required: true, help: "Issue key" },
    { name: "refs", type: "string", positional: true, required: true, help: "Comma-separated image references from the issue" },
    { name: "timeout", type: "int", default: 110, help: "Browser command timeout in seconds" },
  ],
  columns: ["issue", "data"],
  defaultFormat: "json",
  validateArgs: ({ issue, refs }) => {
    if (!issuePattern.test(issue)) throw new ArgumentError("Expected a valid issue key.");
    if (!validImageRefs(refs.split(","))) throw new ArgumentError("Pass image references from the issue text.");
  },
  func: async (page, { issue, refs }) => {
    const requested = refs.split(",");
    const images = await collectImagePreviews(page, issue, requested);
    const found = new Set(images.map(({ ref }) => ref));
    const missing = requested.filter((ref) => !found.has(ref)).map((ref) => ({ ref }));
    let responseSize = 0;
    const data = [...images, ...missing].map(({ data, mimeType, ...image }) => {
      if (typeof data !== "string" || data.length > maxImageData) return { ...image, status: "unavailable" };
      if (responseSize + data.length > maxImageResultData) return { ...image, status: "response_size_limit" };
      responseSize += data.length;
      return { ...image, data, mimeType };
    });
    return [{ issue, data }];
  },
});
