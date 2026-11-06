import assert from "node:assert/strict";
import { readFile, stat, writeFile, rm } from "node:fs/promises";
import { extname, isAbsolute, join } from "node:path";

// Every matching input is handled locally, including the held input used to
// expose the running composer's Side chat button. No prompt reaches a model.
export const fileExtensionSource = `
import { readFile, writeFile, access } from "node:fs/promises";
import { join } from "node:path";
export default function (pi) {
  pi.on("input", async (event, ctx) => {
    if (!event.text.startsWith("E2E file ")) return { action: "continue" };
    const title = event.text.split("\\n")[0].trim();
    const entries = [...event.text.matchAll(/^\\d+\\. ("(?:[^"\\\\]|\\\\.)*") \\(original name: ("(?:[^"\\\\]|\\\\.)*")\\)$/gm)];
    const files = await Promise.all(entries.map(async match => {
      const path = JSON.parse(match[1]);
      return { path, name: JSON.parse(match[2]), data: (await readFile(path)).toString("base64") };
    }));
    await writeFile(join(ctx.cwd, "file-capture.json"), JSON.stringify({ text: event.text, files, images: event.images }));
    if (title.endsWith(" hold")) {
      ctx.ui.notify(title + " waiting");
      const release = join(ctx.cwd, title.replaceAll(" ", "-") + ".release");
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        if (await access(release).then(() => true, () => false)) break;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    ctx.ui.notify(title + " captured");
    return { action: "handled" };
  });
}`;

const documentPicker = (page) => page.locator('input[type="file"][accept*=".pdf"]');
const fileChips = (page) => page.getByRole("button", { name: "Remove file", exact: true });

export async function checkFileAttachments(page, project, artifacts, width) {
  // Unicode, spaces and quotes exercise the JSON-quoted original-name annotation;
  // non-ASCII text and binary PDF bytes catch accidental decoding/re-encoding.
  const fixtures = [
    { name: '报告 "draft".txt', mimeType: "text/plain", buffer: Buffer.from("E2E 文档\r\noriginal bytes\n", "utf8") },
    { name: "fixture report.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n%\xff\xfe\x00\n%%EOF\n", "latin1") },
  ];
  const allPaths = new Set();
  for (const entry of ["picker", "drop"]) {
    const input = page.locator("textarea").last();
    const text = `E2E file ${width} ${entry}`;
    await input.fill(text);
    if (entry === "picker") {
      // Exercise the visible document button and its actual chooser binding.
      const chooserPromise = page.waitForEvent("filechooser");
      await page.getByRole("button", { name: "Attach file", exact: true }).click();
      await (await chooserPromise).setFiles(fixtures);
    } else {
      await input.evaluate((element, documents) => {
        const transfer = new DataTransfer();
        for (const file of documents) {
          const bytes = Uint8Array.from(atob(file.data), char => char.charCodeAt(0));
          transfer.items.add(new File([bytes], file.name, { type: file.mimeType }));
        }
        element.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
      }, fixtures.map(({ name, mimeType, buffer }) => ({ name, mimeType, data: buffer.toString("base64") })));
    }
    await fileChips(page).last().waitFor({ state: "visible" });
    await page.waitForFunction(() => [...document.querySelectorAll('button[aria-label="Remove file"]')].length === 2);
    for (const file of fixtures) await page.getByTitle(file.name, { exact: true }).waitFor();
    await page.screenshot({ path: join(artifacts, `files-${entry}-${width}.png`) });
    const requestPromise = page.waitForRequest(request => request.method() === "POST"
      && /\/api\/agent\/[^/]+$/.test(new URL(request.url()).pathname)
      && request.postDataJSON()?.message === text);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const sent = (await requestPromise).postDataJSON();
    await page.getByText(`${text} captured`, { exact: true }).waitFor();
    await page.getByRole("button", { name: "Stop agent", exact: true }).waitFor({ state: "hidden" });
    const captured = JSON.parse(await readFile(join(project, "file-capture.json"), "utf8"));
    assert.deepEqual(sent.files, fixtures.map(({ name, mimeType, buffer }) => ({ name, mimeType, data: buffer.toString("base64") })));
    assert.ok(!sent.images?.length, "Documents must use files, not inline image inputs");
    assert.equal(captured.files.length, fixtures.length, "Input hook must receive every annotated server path");
    assert.ok(captured.text.startsWith(`${text} \n\n[Attached files on this server (temporary):\n`));
    assert.ok(captured.text.endsWith("\nUse these paths to read the files.]"));
    for (const [index, file] of captured.files.entries()) {
      assert.equal(file.name, fixtures[index].name, "Original name survives JSON annotation quoting");
      assert.equal(file.data, fixtures[index].buffer.toString("base64"));
      assert.ok(isAbsolute(file.path), "Attachment annotation must contain a server-side absolute path");
      assert.equal(extname(file.path), extname(fixtures[index].name));
      assert.ok(!allPaths.has(file.path), "Each submission must materialize a fresh file");
      allPaths.add(file.path);
      assert.deepEqual(await readFile(file.path), fixtures[index].buffer);
      if (process.platform !== "win32") assert.equal((await stat(file.path)).mode & 0o777, 0o600);
    }
    assert.equal(await fileChips(page).count(), 0, "Accepted send clears document chips");
  }

  // Hold an input in the real extension preflight, so the running composer is
  // exercised without streaming a model or synthesizing React component state.
  const text = `E2E file ${width} hold`;
  const release = join(project, text.replaceAll(" ", "-") + ".release");
  const forkRequests = [];
  const recordFork = request => {
    if (request.method() === "POST" && /\/api\/sessions\/[^/]+\/fork$/.test(new URL(request.url()).pathname)) forkRequests.push(request.url());
  };
  await rm(release, { force: true });
  page.on("request", recordFork);
  try {
    await page.locator("textarea").last().fill(text);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.getByText(`${text} waiting`, { exact: true }).waitFor();
    const input = page.locator("textarea").last();
    await input.fill("Keep this document in the current composer");
    const side = page.getByRole("button", { name: "Side chat", exact: true });
    await side.waitFor({ state: "visible" });
    assert.equal(await side.isEnabled(), true, "Text-only draft can open a side chat");
    await documentPicker(page).setInputFiles([fixtures[0]]);
    await fileChips(page).waitFor({ state: "visible" });
    assert.equal(await side.isDisabled(), true, "Document attachment disables the text-only side-chat action");
    // DOM click also respects disabled, and catches accidental loss of that attribute.
    await side.evaluate(button => button.click());
    assert.equal(await input.inputValue(), "Keep this document in the current composer");
    assert.equal(await fileChips(page).count(), 1, "Side-chat attempt must preserve the document chip");
    assert.deepEqual(forkRequests, [], "Disabled Side chat must not create a session");
    await page.screenshot({ path: join(artifacts, `files-side-chat-guard-${width}.png`) });
    await fileChips(page).click();
    assert.equal(await side.isEnabled(), true, "Removing the document re-enables side chat");
    await input.fill("");
  } finally {
    await writeFile(release, "release");
    page.off("request", recordFork);
  }
  await page.getByText(`${text} captured`, { exact: true }).waitFor();
  await page.getByRole("button", { name: "Stop agent", exact: true }).waitFor({ state: "hidden" });
  console.log(`PASS: ${width}px document picker/drop, request files, original names/bytes, private server files and side-chat attachment guard`);
}
