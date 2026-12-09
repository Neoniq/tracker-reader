import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ArgumentError, AuthRequiredError, CommandExecutionError } from "@jackwener/opencli/errors";
import { issuePattern, trackerOrigin, validImageRefs } from "./issue-key.mjs";

const commentsPanel = ".issue-activity-section__feed-tab-panel_panel_comments .comments";
const imageBatchSize = 3;
const maxImageSide = 2560;
export const maxImageData = 3_500_000;
export const maxImageResultData = 16_000_000;

// Runs in Chrome. It only inspects the active document and returns plain data.
async function collectPage(origin, path, requestedImages = [], captureKey) {
  if (location.origin !== origin || location.pathname !== path) {
    return { error: "Select the requested issue tab." };
  }

  const title = document.querySelector("h1")?.innerText.trim();
  const description = document.querySelector(".entity-description-desktop__description-editor .editable-formatter__content");
  const discussion = document.querySelector(".issue-activity-section__feed-tab-panel_panel_comments .comments");
  if (!title || !description || !discussion) {
    return { error: "The issue description and Comments panel must be loaded in the active tab." };
  }

  const imageElements = new Map();
  const requested = new Set(requestedImages);
  const inlineImages = [];
  const attachmentImages = [];
  const encoder = new TextEncoder();
  const collectImages = async (root, section, commentId, attached = false) => {
    const entries = [];
    if (!root) return entries;
    for (const [index, image] of [...root.querySelectorAll("img[src]")].entries()) {
      const source = image.getAttribute("src");
      if (!source || !image.getClientRects().length) continue;
      const digest = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify([path, section, index, source])));
      const ref = "img-" + Array.from(new Uint8Array(digest).slice(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("");
      const cardName = image.closest(".ep-file-badge__figure")?.querySelector(".ep-file-badge__text")?.innerText;
      const name = (cardName || image.getAttribute("alt"))?.trim() || null;
      const info = {
        ref, name, width: Number(image.getAttribute("width")) || undefined,
        height: Number(image.getAttribute("height")) || undefined, commentId,
      };
      imageElements.set(ref, { image, commentId, attached });
      (attached ? attachmentImages : inlineImages).push(info);
      entries.push({ image, ref });
    }
    return entries;
  };

  const loadImage = async (entry) => {
    let source = new URL(entry.image.currentSrc || entry.image.src, location.href);
    if (source.origin !== origin || source.protocol !== "https:") return null;
    if (entry.attached) {
      const link = entry.image.closest("a.ep-file-badge__link[href]");
      if (link) {
        const inline = new URL(link.href);
        const isOriginal = inline.origin === origin && /^\/ajax\/v2\/attachments\/\d+$/.test(inline.pathname)
          && source.pathname === inline.pathname + "/thumbnail" && inline.searchParams.has("inline");
        if (isOriginal) source = inline;
      }
    }
    const image = new Image();
    image.src = source.href;
    await Promise.race([image.decode().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 4500))]);
    return image.complete && image.naturalWidth && image.naturalHeight ? image : null;
  };

  const imagePreview = (image, previewId) => {
    if (!image || location.origin !== origin || location.pathname !== path) return null;
    try {
      // Draw only the selected image on an opaque top layer in the reader's temporary tab.
      const dialog = document.createElement("dialog");
      dialog.id = previewId;
      Object.assign(dialog.style, {
        position: "fixed", inset: "0", margin: "0", width: "100vw", height: "100vh", maxWidth: "none",
        maxHeight: "none", padding: "0", border: "0", background: "#fff", display: "block",
        overflow: "hidden", boxSizing: "border-box",
      });
      const scale = Math.min(1, (innerWidth - 16) / image.naturalWidth, (innerHeight - 16) / image.naturalHeight);
      if (scale <= 0) return null;
      Object.assign(image.style, {
        position: "absolute", left: "8px", top: "8px", display: "block", width: Math.max(1, Math.floor(image.naturalWidth * scale)) + "px",
        height: Math.max(1, Math.floor(image.naturalHeight * scale)) + "px", objectFit: "contain",
        maxWidth: "none", maxHeight: "none", margin: "0", padding: "0", border: "0",
      });
      dialog.append(image);
      document.body.append(dialog);
      dialog.showModal();
      const rect = image.getBoundingClientRect();
      if (document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) !== image) {
        return null;
      }
      const x = Math.ceil(rect.left + scrollX);
      const y = Math.ceil(rect.top + scrollY);
      const width = Math.floor(rect.right + scrollX) - x;
      const height = Math.floor(rect.bottom + scrollY) - y;
      return { clip: { x, y, width, height, scale: 1 }, sourceWidth: image.naturalWidth, sourceHeight: image.naturalHeight };
    } catch {
      return null;
    }
  };

  function markBody(element, text, entries, anchors) {
    if (!entries.length && !anchors.length) return { text, inlineLinks: [] };
    const refs = new Map(entries.map(({ image, ref }) => [image, ref]));
    const linkSpans = new Map(anchors.map((anchor) => [anchor, { href: anchor.href }]));
    const positions = [...text.matchAll(/\S/g)].map(({ index }) => index);
    const compact = text.replace(/\s/g, "");
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    const placements = [];
    const unplaced = [];
    const range = document.createRange();
    let consumed = 0;
    let aligned = true;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (refs.has(node)) {
        const ref = refs.get(node);
        const marker = "[Картинка " + ref + "]";
        if (aligned) {
          const block = node.closest("p,li,div,blockquote,td");
          const startsBlock = Boolean(block && block !== element && block.firstChild === node);
          const position = startsBlock && consumed > 0
            ? positions[consumed] ?? text.length
            : consumed > 0 ? positions[consumed - 1] + 1 : 0;
          placements.push({ position, marker, startsBlock });
        } else {
          unplaced.push(marker);
        }
      } else if (node.nodeType === Node.TEXT_NODE) {
        const piece = node.data.replace(/\s/g, "");
        if (!piece) continue;
        range.selectNodeContents(node);
        if (!range.getClientRects().length) continue;
        const link = linkSpans.get(node.parentElement?.closest("a[href]"));
        if (compact.startsWith(piece, consumed)) {
          if (link && aligned) {
            link.start ??= positions[consumed];
            link.end = positions[consumed + piece.length - 1] + 1;
          } else if (link) {
            link.incomplete = true;
          }
          consumed += piece.length;
        } else {
          if (link) link.incomplete = true;
          aligned = false;
        }
      }
    }
    const edits = placements.map(({ position, marker, startsBlock }) => {
      const separator = position === 0 || /\s/.test(text[position - 1]) ? "" : " ";
      const suffix = position < text.length && !/\s/.test(text[position]) ? " " : "";
      const annotation = startsBlock ? marker + "\n" : separator + marker + suffix;
      return { position, annotation };
    });
    let marked = text;
    for (const { position, annotation } of [...edits].reverse()) {
      marked = marked.slice(0, position) + annotation + marked.slice(position);
    }
    const inlineLinks = [...linkSpans.values()].flatMap(({ start, end, href, incomplete }) => {
      if (incomplete || start === undefined || text.slice(start, end) === href) return [];
      if (edits.some(({ position }) => position > start && position < end)) return [];
      let adjustedStart = start;
      let adjustedEnd = end;
      for (const { position, annotation } of edits) {
        if (position <= start) adjustedStart += annotation.length;
        if (position < end) adjustedEnd += annotation.length;
      }
      return [{ start: adjustedStart, end: adjustedEnd, href }];
    });
    if (unplaced.length) marked += "\n\nИзображения, позиция не определена: " + unplaced.join(" ");
    return { text: marked, inlineLinks };
  }

  const read = (element, attachments, images, badges = []) => {
    const sourceText = element.innerText.replaceAll("\u00a0", " ").trim();
    const bodyAnchors = [...element.querySelectorAll("a[href]")].filter(({ href }) => /^https?:\/\//.test(href));
    const { text: markedText, inlineLinks } = markBody(element, sourceText, images, bodyAnchors);
    const text = badges.length
      ? markedText + "\n\n" + badges.map(({ ref }) => "[Картинка во вложении " + ref + "]").join(" ")
      : markedText;
    const anchors = [...bodyAnchors, ...(attachments?.querySelectorAll("a[href]") ?? [])];
    const links = [...new Set(anchors.map((a) => a.href).filter((href) => /^https?:\/\//.test(href) && !sourceText.includes(href)))];
    const imageRefs = [...images, ...badges].map(({ ref }) => ref);
    return { text, sourceText, imageRefs, inlineLinks, ...(links.length && { links }) };
  };

  const readLabel = (element) => (element?.innerText ?? "").replace(/\s+/g, " ").trim();
  const readDate = (element) => element?.dateTime || readLabel(element);
  const [createdAt, updatedAt] = document.querySelectorAll(".action-bar__description .issue-dates-header time");
  const statusCategory = readLabel(document.querySelector(".page-issue__sidebar .IssueStatus .status-label__label"))
    .replace(/^[^:]+:\s*/, "");
  const filesTab = document.querySelector('button.ep-activity-section__tab[id$=":t:files"]');
  const attachmentCount = filesTab ? Number(readLabel(filesTab.querySelector(".g-tab__counter"))) : null;
  const descriptionImages = await collectImages(description, "description");

  const fields = document.querySelector(".page-issue__sidebar .sidebar");
  const sidebarFields = fields ? [...fields.querySelectorAll(".FieldView")].flatMap((field) => {
    const name = readLabel(field.querySelector(".FieldView-Title"));
    const content = field.querySelector(".FieldView-Value");
    if (!name || !content) return [];

    const tracking = content.querySelector(".TimeTracking");
    if (tracking) {
      return [{
        name,
        value: {
          spent: readLabel(tracking.querySelector(".TimeTracking-spent")),
          estimate: readLabel(tracking.querySelector(".TimeTracking-estimation")),
        },
      }];
    }

    const people = field.matches(".FieldView_type_user") || Boolean(content.querySelector(".Bubble_data_user"));
    const items = [...content.querySelectorAll(".FieldView-Item")];
    const values = items.map((item) => {
      const time = item.querySelector("time");
      const label = item.querySelector(".IssueStatus-Text") ?? item.querySelector(".Bubble-Text") ?? item;
      return time ? readDate(time) : readLabel(label);
    }).filter(Boolean);
    if (!items.length && !field.matches(".FieldView_empty")) {
      const plainValue = readLabel(content.querySelector(".FieldView-List"));
      if (plainValue) values.push(plainValue);
    }
    return [{ name, value: values, people }];
  }) : null;

  const relations = document.querySelector(".issue-links");
  const relatedIssues = [];
  for (const table of relations?.querySelectorAll("table.entity-table") ?? []) {
    let relation = "";
    for (const row of table.querySelectorAll("tbody > tr")) {
      const group = row.querySelector(".entity-table__group-header-cell .collapse-header__content");
      if (group) {
        relation = readLabel(group.querySelector(".issues-group-header__link") ?? group).replace(/\s+\d+$/, "");
        continue;
      }
      const cell = (id) => row.querySelector(".table__cell_id_" + id);
      const key = readLabel(cell("key")?.querySelector(".issue-key__full-key") ?? cell("key"));
      if (!key) continue;
      const updated = cell("updated");
      relatedIssues.push({
        relation,
        key,
        type: readLabel(cell("type")?.querySelector(".icon-refuge__hidden-label") ?? cell("type")),
        title: readLabel(cell("summary")?.querySelector(".summary-cell__text") ?? cell("summary")),
        status: readLabel(cell("status")?.querySelector(".status-label__label") ?? cell("status")),
        assignee: readLabel(cell("assignee")?.querySelector(".user-picker__label-text, .g-user-label__text")),
        updated: readDate(updated?.querySelector("time, .date-time-cell-value") ?? updated),
      });
    }
  }
  const count = Number.parseInt(readLabel(relations?.querySelector(".internal-links-collapse .issue-links-collapse-title__count")), 10);

  const comments = [];
  for (const card of discussion.querySelectorAll("article.comment_view_comment")) {
    const text = card.querySelector(".comment-view__text");
    if (!card.id || !text) return { error: "Comments are still loading or their layout has changed." };
    const attachments = card.querySelector(".comment-view__attachments");
    const images = await collectImages(text, card.id, card.id);
    const badges = await collectImages(attachments, card.id + "-attachments", card.id, true);
    const readBody = !requested.size || [...images, ...badges].some(({ ref }) => requested.has(ref));
    comments.push({
      id: card.id,
      at: card.querySelector(".comment-header__created-at")?.dateTime || null,
      author: card.querySelector(".comment-header__author")?.innerText.trim() || null,
      ...(readBody ? read(text, attachments, images, badges) : {}),
    });
  }

  if (requested.size) {
    const allowed = new Map([...imageElements].filter(([ref]) => requested.has(ref)));
    const rendered = new Map();
    globalThis[captureKey] = {
      async load(refs) {
        rendered.clear();
        await Promise.all(refs.map(async (ref) => {
          const entry = allowed.get(ref);
          if (!entry || location.origin !== origin || location.pathname !== path) return;
          const image = await loadImage(entry).catch(() => null);
          if (image) rendered.set(ref, image);
        }));
      },
      show(ref, previewId) {
        return imagePreview(rendered.get(ref), previewId);
      },
    };
    return {
      selected: [...allowed].map(([ref, { commentId, attached }]) => ({
        ref, commentId, placement: attached ? "attachment" : "inline",
      })),
      comments,
      description: descriptionImages.some(({ ref }) => requested.has(ref))
        ? read(description, null, descriptionImages)
        : undefined,
      metadata: { fields: sidebarFields, relatedIssues },
    };
  }
  return {
    title,
    description: read(description, null, descriptionImages),
    comments,
    metadata: {
      fields: sidebarFields, statusCategory: statusCategory || null,
      createdAt: readDate(createdAt) || null, updatedAt: readDate(updatedAt) || null,
      relatedIssues, relatedIssueCount: Number.isNaN(count) ? undefined : count,
      attachmentCount: Number.isFinite(attachmentCount) ? attachmentCount : null,
      attachments: attachmentCount === 0 ? [] : null,
      inlineImages, attachmentImages,
    },
  };
}

// Invoked only in a tab owned by the reader. Selecting its files panel does not edit the issue.
async function collectFilesPanel(origin, path, expected) {
  if (location.origin !== origin || location.pathname !== path) return null;
  const tab = document.querySelector('button.ep-activity-section__tab[id$=":t:files"]');
  if (!tab || tab.disabled) return null;
  if (tab.getAttribute("aria-selected") !== "true") tab.click();

  const panel = () => document.querySelector(".issue-activity-section__feed-tab-panel_panel_files");
  const text = (element) => element?.innerText.trim() || null;
  const readTableRow = (row) => {
    const cell = (id) => row.querySelector(".ep-files-feed-table__cell_id_" + id);
    const created = cell("createdAt");
    return {
      name: text(cell("name")?.querySelector(".ep-files-feed-name-cell__text") ?? cell("name")),
      format: text(cell("mimetype")),
      size: text(cell("size")),
      addedAt: created?.querySelector("time")?.dateTime || text(created),
    };
  };
  const readTile = (tile) => ({
    name: text(tile.querySelector(".ep-file-badge__text")),
    format: null,
    size: null,
    addedAt: tile.querySelector("time")?.dateTime || null,
  });
  let attachments = null;
  for (let attempt = 0; attempt < 16; attempt++) {
    const files = panel()?.querySelector(".files-feed");
    if (files?.querySelector(".empty-screen-placeholder")) return [];
    if (files) {
      const table = [...files.querySelectorAll(".ep-files-feed-table__row")].map(readTableRow);
      const tiles = [...files.querySelectorAll(".ep-file-badge__figure")].map(readTile);
      const entries = (table.length ? table : tiles).filter(({ name }) => name);
      if (entries.length) attachments = entries;
      if (attachments?.length >= expected) break;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return attachments;
}

async function openIssue(page, issue) {
  if (typeof issue !== "string" || !issuePattern.test(issue)) throw new ArgumentError("Expected a valid issue key.");
  try {
    await page.goto(trackerOrigin + "/" + issue);
    await page.wait({ selector: commentsPanel, timeout: 15_000 });
  } catch {
    const url = await page.getCurrentUrl?.().catch(() => undefined);
    const host = url ? new URL(url).hostname : "";
    if (host === "auth.cloud.yandex.ru" || host === "passport.yandex.ru") {
      throw new AuthRequiredError(host, "Sign in to the issue tracker in Chrome.");
    }
    throw new CommandExecutionError("The issue did not load.", "Check that Chrome is open and the issue is accessible.");
  }
}

export async function collectIssue(page, issue, { includeAttachments = false } = {}) {
  await openIssue(page, issue);
  const path = "/" + issue;
  const snapshot = await page.evaluate(collectPage, trackerOrigin, path);
  if (!snapshot || snapshot.error) {
    throw new CommandExecutionError("The issue page is not ready.", "Check that its description and comments are visible.");
  }
  const capturedAt = Date.now();
  if (includeAttachments && snapshot.metadata?.attachmentCount > 0) {
    snapshot.metadata.attachments = await page.evaluate(collectFilesPanel, trackerOrigin, path, snapshot.metadata.attachmentCount);
  }
  return { issue, capturedAt, ...snapshot };
}

export async function collectImagePreviews(page, issue, refs) {
  if (!validImageRefs(refs)) throw new ArgumentError("Pass image references from the issue text.");
  if (!issuePattern.test(issue)) throw new ArgumentError("Expected a valid issue key.");
  await openIssue(page, issue);
  const captureKey = "issue-images-" + randomUUID();
  const { selected, comments, description, metadata } = await page.evaluate(collectPage, trackerOrigin, "/" + issue, refs, captureKey);
  if (!Array.isArray(selected)) throw new CommandExecutionError("The issue images are not available.");
  const { protectBody } = protectIssueContent(issuePeople(comments, metadata));
  const context = new Map(comments.filter(({ text }) => text).map((comment) => [comment.id, protectBody(comment).text]));
  if (description?.text) context.set(undefined, protectBody(description).text);

  const images = [];
  const viewport = maxImageSide + 16;
  await page.cdp("Emulation.setDeviceMetricsOverride", {
    width: viewport, height: viewport, deviceScaleFactor: 1, mobile: false,
  });
  try {
    for (let offset = 0; offset < selected.length; offset += imageBatchSize) {
      const batch = selected.slice(offset, offset + imageBatchSize);
      await page.evaluate((key, batchRefs) => globalThis[key].load(batchRefs), captureKey, batch.map(({ ref }) => ref));
      for (const image of batch) {
        const entry = { ...image, context: context.get(image.commentId) };
        const previewId = "issue-preview-" + randomUUID();
        try {
          const preview = await page.evaluate((key, ref, id) => globalThis[key].show(ref, id), captureKey, entry.ref, previewId);
          const clip = preview?.clip;
          if (!clip || clip.width < 1 || clip.height < 1 || clip.width > maxImageSide || clip.height > maxImageSide
            || !Object.values(clip).every(Number.isFinite) || clip.x < 0 || clip.y < 0 || clip.scale !== 1) {
            images.push(entry);
            continue;
          }
          const options = { clip, captureBeyondViewport: true };
          const png = await page.cdp("Page.captureScreenshot", { ...options, format: "png" });
          let data = png?.data;
          let mimeType = "image/png";
          if (data?.length > maxImageData) {
            const jpeg = await page.cdp("Page.captureScreenshot", { ...options, format: "jpeg", quality: 96 });
            data = jpeg?.data;
            mimeType = "image/jpeg";
          }
          images.push({
            ...entry, data, mimeType, width: clip.width, height: clip.height,
            sourceWidth: preview.sourceWidth, sourceHeight: preview.sourceHeight,
          });
        } catch {
          images.push(entry);
        } finally {
          await page.evaluate((id) => document.getElementById(id)?.remove(), previewId).catch(() => {});
        }
      }
    }
  } finally {
    await page.evaluate((key) => delete globalThis[key], captureKey).catch(() => {});
    await page.cdp("Emulation.clearDeviceMetricsOverride").catch(() => {});
  }
  return images;
}

const sourceUrl = /(?:https?:\/\/|\/\/)?(?:[\w-]+\.)*tracker\.(?:cloud\.)?yandex\.(?:ru|com)(?![\p{L}\d.-])(?::\d+)?(?:[/?#][^\s<>"'()[\]]*)?/giu;
const sourceName = /(?<![\p{L}\p{N}])(?:yandex[\s.-]*tracker|яндекс[\s.-]*трекер|трекер\p{L}*\s+яндекс)\p{L}*(?![\p{L}\p{N}])/giu;

function issuePeople(comments, metadata) {
  return [
    ...comments.map(({ author }) => author),
    ...(metadata?.fields ?? []).flatMap(({ people, value }) => people ? value : []),
    ...(metadata?.relatedIssues ?? []).map(({ assignee }) => assignee),
  ];
}

function protectIssueContent(people) {
  const surnames = new Map();
  for (const person of people) {
    const name = person?.trim().split(/\s+/) ?? [];
    if (name.length > 1) {
      const surname = name.at(-1);
      surnames.set(surname.toLowerCase(), Array.from(surname)[0].toUpperCase() + ".");
    }
  }

  const alternatives = [...surnames.keys()].sort((a, b) => b.length - a.length)
    .map((surname) => surname.replace(/[.*+?^{}$()|[\]\\]/g, "\\$&"));
  const surnamePattern = alternatives.length
    ? new RegExp("(?<![\\p{L}\\p{M}])(?:" + alternatives.join("|") + ")(?![\\p{L}\\p{M}])", "giu")
    : null;

  const protectText = (text) => {
    const withoutSource = text
      .replace(sourceUrl, (url) => "[ссылка на задачу]" + (url.match(/[.,!?;:]+$/)?.[0] ?? ""))
      .replace(sourceName, "трекер");
    return surnamePattern ? withoutSource.replace(surnamePattern, (surname, offset) => {
      const initial = surnames.get(surname.toLowerCase());
      if (!initial) return surname;
      return withoutSource[offset + surname.length] === "." ? initial.slice(0, -1) : initial;
    }) : withoutSource;
  };
  const safeLink = (href) => {
    try {
      const { protocol } = new URL(href);
      if (!["http:", "https:"].includes(protocol) || /[<>\s]/.test(href)) return false;
      const decoded = decodeURIComponent(href);
      return protectText(decoded) === decoded;
    } catch {
      return false;
    }
  };
  const protectBody = ({ text, links = [], inlineLinks = [] }) => {
    const keptLinks = links.filter(safeLink);
    const protectedText = protectText(text);
    let formatted = "";
    let cursor = 0;
    for (const { start, end, href } of inlineLinks) {
      if (!safeLink(href)) continue;
      const prefix = protectText(text.slice(0, start));
      const throughLink = protectText(text.slice(0, end));
      if (prefix.length < cursor || throughLink.length <= prefix.length
        || !protectedText.startsWith(prefix) || !protectedText.startsWith(throughLink)) continue;
      const label = protectedText.slice(prefix.length, throughLink.length).replace(/[\\[\]]/g, "\\$&");
      const destination = /[()]/.test(href) ? "<" + href + ">" : href;
      formatted += protectedText.slice(cursor, prefix.length) + "[" + label + "](" + destination + ")";
      cursor = throughLink.length;
    }
    const body = { text: formatted + protectedText.slice(cursor) };
    if (keptLinks.length) body.links = keptLinks;
    return body;
  };
  const protectPerson = (person) => {
    const name = person?.trim().split(/\s+/) ?? [];
    const display = name.length > 1
      ? name[0] + " " + surnames.get(name.at(-1).toLowerCase())
      : name[0] && Array.from(name[0])[0].toUpperCase() + ".";
    return display ? protectText(display) : null;
  };
  const protectComment = ({ id, at, author, ...body }) => {
    return { id, at, author: protectPerson(author), ...protectBody(body) };
  };
  const protectImage = ({ ref, name, width, height, commentId }) => ({
    ref, name: name ? protectText(name) : name, width, height, commentId,
  });
  const protectMetadata = ({
    fields, relatedIssues, relatedIssueCount, statusCategory, createdAt, updatedAt,
    attachmentCount, attachments, inlineImages, attachmentImages,
  }) => ({
    fields: fields?.map(({ name, value, people }) => ({
      name: protectText(name),
      value: Array.isArray(value)
        ? value.map(people ? protectPerson : protectText)
        : { spent: protectText(value.spent), estimate: protectText(value.estimate) },
    })) ?? null,
    statusCategory: statusCategory ? protectText(statusCategory) : statusCategory,
    createdAt: createdAt ? protectText(createdAt) : createdAt,
    updatedAt: updatedAt ? protectText(updatedAt) : updatedAt,
    relatedIssues: relatedIssues.map(({ relation, key, type, title, status, assignee, updated }) => ({
      relation: protectText(relation),
      key: protectText(key),
      type: protectText(type),
      title: protectText(title),
      status: protectText(status),
      assignee: protectPerson(assignee),
      updated: protectText(updated),
    })),
    relatedIssueCount,
    attachmentCount,
    attachments: attachments?.map(({ name, format, size, addedAt }) => ({
      name: protectText(name),
      format: format ? protectText(format) : format,
      size: size ? protectText(size) : size,
      addedAt: addedAt ? protectText(addedAt) : addedAt,
    })) ?? attachments,
    inlineImages: inlineImages?.map(protectImage),
    attachmentImages: attachmentImages?.map(protectImage),
  });
  return { protectText, protectBody, protectComment, protectMetadata };
}

export function createReader(
  databasePath = process.env.TRACKER_READER_DB || join(import.meta.dirname, "..", "checkpoints.sqlite"),
  collect,
) {
  const db = new DatabaseSync(databasePath);
  db.exec("PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS checkpoints (issue TEXT PRIMARY KEY, taken_at INTEGER NOT NULL, hashes TEXT NOT NULL); CREATE TABLE IF NOT EXISTS image_checkpoints (issue TEXT PRIMARY KEY, refs TEXT NOT NULL)");
  const load = db.prepare("SELECT taken_at, hashes FROM checkpoints WHERE issue = ?");
  const save = db.prepare("INSERT INTO checkpoints VALUES (?, ?, ?) ON CONFLICT(issue) DO UPDATE SET taken_at = excluded.taken_at, hashes = excluded.hashes");
  const loadImages = db.prepare("SELECT refs FROM image_checkpoints WHERE issue = ?");
  const saveImages = db.prepare("INSERT INTO image_checkpoints VALUES (?, ?) ON CONFLICT(issue) DO UPDATE SET refs = excluded.refs");

  return async (requestedIssue, { full = false } = {}) => {
    const includeAttachments = full || !requestedIssue || !load.get(requestedIssue);
    const { issue, title, description, comments, metadata, capturedAt } = await collect(requestedIssue, { includeAttachments });
    const ids = new Set(comments.map((comment) => comment.id));
    if (ids.size !== comments.length) throw new CommandExecutionError("The issue contains duplicate comment IDs.");
    const { protectText, protectBody, protectComment, protectMetadata } = protectIssueContent(issuePeople(comments, metadata));

    db.exec("BEGIN IMMEDIATE");
    try {
      const previous = load.get(issue);
      if (previous && capturedAt < previous.taken_at) throw new CommandExecutionError("A newer snapshot was already read. Retry.");
      const hashes = new Map(previous ? JSON.parse(previous.hashes) : []);
      const previousImages = loadImages.get(issue);
      const imageRefs = new Map(previousImages ? JSON.parse(previousImages.refs) : []);
      const newComments = [];
      const editedComments = [];
      for (const comment of comments) {
        const hash = createHash("sha256").update(JSON.stringify([comment.sourceText ?? comment.text, comment.links ?? []])).digest("hex");
        const refs = comment.imageRefs?.join(",") ?? "";
        const oldHash = hashes.get(comment.id);
        const oldImageRefs = imageRefs.get(comment.id);
        if (!oldHash) newComments.push(comment);
        else if (oldHash !== hash || (oldImageRefs !== undefined && oldImageRefs !== refs)) editedComments.push(comment);
        hashes.set(comment.id, hash);
        imageRefs.set(comment.id, refs);
      }
      const result = previous && !full
        ? { issue, newComments: newComments.map(protectComment), editedComments: editedComments.map(protectComment) }
        : {
          issue,
          title: protectText(title),
          description: protectBody(description),
          ...(metadata && { metadata: protectMetadata(metadata) }),
          comments: comments.map(protectComment),
        };
      save.run(issue, capturedAt, JSON.stringify([...hashes]));
      saveImages.run(issue, JSON.stringify([...imageRefs]));
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
}

