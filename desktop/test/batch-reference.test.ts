import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultFakeReply, type FakeGwConfig } from "../src/main/adapter/fakeGateway";
import { IpcDispatcher, type ShellOps } from "../src/main/ipcHandlers";
import { Services } from "../src/main/services";
import { planBatch, validDraftRows } from "../src/shared/batchParse";
import { VERIFIED_CAPABILITIES } from "../src/shared/capabilities";
import { allowedActions } from "../src/shared/jobMachine";
import { makeHarness, seedAccounts, type Harness } from "./helpers";

let h: Harness;
afterEach(() => h?.close());

const csv = "prompt,kind,mode,reference,repeat\nsource,image,text,,1\nmove,video,reference,,1\nzoom,video,reference,,1";
async function setup(gw: FakeGwConfig | null = {}, imageTimeout = 3000, videoTimeout = 3000) {
  h = makeHarness(gw ? { gw: () => gw, httpTimings: { timeoutMs: { image: imageTimeout, video: videoTimeout, chat: 3000 } } } : {});
  const [account] = await seedAccounts(h, ["Mây"]);
  const services = new Services({
    repo: h.repo, coord: h.coord, media: h.media,
    os: { trashItem: async () => undefined, showItemInFolder: () => undefined, openPath: async () => "", copyFileToClipboard: () => undefined },
    emit: () => undefined, logFiles: () => [], appInfo: () => ({}),
  });
  const ipc = new IpcDispatcher(h.coord, services, {} as ShellOps, { testMode: false, log: () => undefined });
  const settings = { kind: "video", mode: "text", repeat: 1, firstImageReference: true, accountPref: account } as const;
  const parse = (text: string) => services.parseBatch(text, settings, "batch.csv").rows;
  const { id } = h.coord.saveDraft({ name: "Source", settings, rows: parse(csv) });
  const jobs = () => h.repo.jobsForBatch(id);
  const sent = () => h.gwCfg(account).sent ?? [];
  return {
    id, ipc, parse, account, sent, jobs, start: () => services.startBatch(id),
    states: () => jobs().map((j) => j.state), batch: () => h.repo.getBatch(id)!,
  };
}

async function until(check: () => boolean) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > 6000) throw new Error("Batch did not reach expected state");
    h.coord.runScheduler();
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("first image batch recovery", () => {
  it("drops only visible errors and keeps original rows for switching the mode back off", async () => {
    const { parse } = await setup();
    const rows = parse(csv + "\nbad,video,reference,,9");
    const plan = planBatch(rows, true, VERIFIED_CAPABILITIES);
    expect(plan).toMatchObject({ validCount: 3, errorCount: 1 });
    const kept = validDraftRows(rows, plan);
    expect(kept).toEqual(rows.slice(0, 3));
    expect(planBatch(kept, true, VERIFIED_CAPABILITIES)).toMatchObject({ totalJobs: 3, batchError: null });
    expect(planBatch(kept, false, VERIFIED_CAPABILITIES).errorCount).toBe(2);
  });

  it("waits beyond the text grace for the actual source before dispatching either video", async () => {
    const { start, states, sent, batch } = await setup({ reply: (p) => p.startsWith("Generate an image")
      ? { ...defaultFakeReply(p), text: "Đang tạo ảnh cho anh", filesLateMs: 450 } : defaultFakeReply(p) });
    await start();
    await until(() => batch().state === "done" || states()[0] === "needs_review");
    expect(states()).toEqual(["completed", "completed", "completed"]);
    expect(sent().map((s) => s.items[0].type)).toEqual(["text", "image", "image"]);
  });

  it("rechecks a timed-out HTTP turn via IPC without a second send or disclosing its session", async () => {
    const { start, jobs, sent, batch, ipc, states } = await setup({ reply: (p) => p.startsWith("Generate an image")
      ? { ...defaultFakeReply(p), filesLateMs: 700 } : defaultFakeReply(p) }, 300);
    await start();
    await until(() => states()[0] === "needs_review");
    const [source] = jobs();
    expect(states()).toEqual(["needs_review", "queued", "queued"]);
    const view = h.coord.jobDetail(source.id).job;
    expect(allowedActions(view.state, view)).toContain("importFromHistory");
    expect(view).not.toHaveProperty("remoteSessionId");
    expect(source.remoteSessionId).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 750));
    const result = await ipc.dispatch("job.resolveReview", { jobId: source.id, resolution: "import" });
    expect(result).toMatchObject({ ok: true, data: { state: "downloading" } });
    expect(JSON.stringify(result)).not.toContain(source.remoteSessionId!);
    await until(() => batch().state === "done");
    expect(states()).toEqual(["completed", "completed", "completed"]);
    expect(sent().filter((s) => s.sessionId === source.remoteSessionId)).toHaveLength(1);
    expect(sent()).toHaveLength(3);
  });

  it("reopens a finished batch while retrieving a late video without a new generation", async () => {
    const { start, jobs, sent, batch, states } = await setup({ reply: (p) => p.includes("zoom")
      ? { ...defaultFakeReply(p), filesLateMs: 700 } : defaultFakeReply(p) }, 3000, 300);
    await start();
    await until(() => batch().state === "done");
    expect(states()).toEqual(["completed", "completed", "needs_review"]);
    await new Promise((resolve) => setTimeout(resolve, 750));
    h.coord.resolveReview(jobs()[2].id, "import");
    expect(batch().state).toBe("running");
    await until(() => batch().state === "done");
    expect(states()).toEqual(["completed", "completed", "completed"]);
    expect(sent()).toHaveLength(3);
  });

  it.each([false, true])("uses the successful reply's first image after partial download, duplicate=%s", async (duplicate) => {
    const image = (name: string) => fs.readFileSync(path.join(import.meta.dirname, "fixtures/media", name));
    const old = image("coffee.jpg");
    const next = duplicate ? old : image("flowers.jpg");
    let again = false;
    const { start, jobs, sent, batch, states } = await setup({ reply: (p) => !p.startsWith("Generate an image") ? defaultFakeReply(p) : {
      text: "Here", files: again
        ? [{ name: "new.jpg", mime: "image/jpeg", bytes: next }, { name: "last.jpg", mime: "image/jpeg", bytes: image("waves.jpg") }]
        : [{ name: "old.jpg", mime: "image/jpeg", bytes: old }, { name: "broken.jpg", mime: "image/jpeg", bytes: Buffer.from("invalid") }],
    } });
    await start();
    await until(() => states()[0] === "needs_review");
    const [source] = jobs();
    expect(h.repo.assetsForJob(source.id)).toHaveLength(1);
    expect(sent()).toHaveLength(1);
    again = true;
    h.coord.resolveReview(source.id, "resend");
    await until(() => batch().state === "done");
    expect(states()).toEqual(["completed", "completed", "completed"]);
    expect(sent()).toHaveLength(4);
    const pinned = h.repo.getAsset(batch().settings.firstImageAssetId!)!;
    expect(fs.readFileSync(pinned.path).equals(next)).toBe(true);
    for (const send of sent().slice(2)) expect(send.items[0]).toMatchObject({ type: "image", data_base64: next.toString("base64") });
  });

  it.each([true, false])("keeps pause and retry consistent, individual retry=%s", async (individual) => {
    let fail = true;
    const { start, id, batch, jobs, sent, states } = await setup({ completeMs: 150, reply: (p) =>
      fail ? { status: "failed", text: "The image service failed" } : defaultFakeReply(p) });
    await start();
    await until(() => states()[0] === "generating");
    h.coord.pauseBatch(id);
    await until(() => states()[0] === "failed");
    expect(states()).toEqual(["failed", "held", "held"]);
    fail = false;
    if (individual) {
      h.coord.retryJob(jobs()[0].id);
      h.coord.runScheduler();
      expect(batch().state).toBe("paused");
      expect(states()).toEqual(["held", "held", "held"]);
      expect(sent()).toHaveLength(1);
      h.coord.resumeBatch(id);
    } else h.coord.retryFailed(id);
    expect(batch().state).toBe("running");
    await until(() => batch().state === "done");
    expect(states()).toEqual(["completed", "completed", "completed"]);
    expect(sent()).toHaveLength(4);
  });

  it.each([true, false])("recovers a cancelled source only on explicit request, individual retry=%s", async (individual) => {
    const { id, batch, start, jobs, states, sent, ipc } = await setup({ completeMs: 150 });
    await start();
    await until(() => states()[0] === "generating");
    const [source, skipped] = jobs();
    h.coord.cancelJob(skipped.id);
    h.coord.cancelJob(source.id);
    await until(() => batch().state === "done");
    await h.coord.idle();
    expect(states()).toEqual(["cancelled", "cancelled", "failed"]);
    expect((await ipc.dispatch("batch.retryFailed", { id })).ok).toBe(false);
    expect(() => h.coord.retryJob(jobs()[2].id)).toThrow(/dòng đầu/);
    expect(sent()).toHaveLength(1);
    if (individual) h.coord.retryJob(source.id);
    else expect((await ipc.dispatch("batch.retryFailed", { id, restartSource: true })).ok).toBe(true);
    expect(batch().state).toBe("running");
    await until(() => states()[0] === "generating");
    expect(states()).toEqual(["generating", "cancelled", "queued"]);
    await until(() => batch().state === "done");
    expect(states()).toEqual(["completed", "cancelled", "completed"]);
    expect(sent()).toHaveLength(3);
    expect(sent()[2].items[0].type).toBe("image");
  });

  it("never resends a refused source or retries dependents without it", async () => {
    const { id, start, batch, sent, states } = await setup({ reply: () => ({ status: "failed", text: "Against our policy" }) });
    await start();
    await until(() => batch().state === "done");
    expect(() => h.coord.retryFailed(id, true)).toThrow();
    expect(states()).toEqual(["failed", "failed", "failed"]);
    expect(sent()).toHaveLength(1);
  });

  it("restores the resume control for old stranded rows and uses the pinned UI output", async () => {
    const { id, start, batch, states, jobs } = await setup(null);
    await start();
    h.coord.pauseBatch(id);
    h.repo.updateBatch(id, { state: "running" });
    h.repo.updateJob(jobs()[0].id, { state: "queued" }, h.clock.t);
    h.coord.recover();
    h.coord.runScheduler();
    expect(states()).toEqual(["held", "held", "held"]);
    expect(batch().state).toBe("paused");
    h.coord.resumeBatch(id);
    await until(() => batch().state === "done");
    expect(states()).toEqual(["completed", "completed", "completed"]);
    const [source, ...followers] = jobs();
    expect(source.execPath).toBe("ui");
    const asset = h.repo.getAsset(batch().settings.firstImageAssetId!)!;
    for (const j of followers) expect(h.repo.getRef(j.referenceIds[0])?.sha256).toBe(asset.sha256);
  });
});
