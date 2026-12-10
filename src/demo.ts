// Sample projects and sessions for demo mode. Turns run through the real router and the
// simulated query(), so badges, costs and cache hit rates come from the same code as live mode.

import type { SessionManager } from "./manager.js";
import { mockSettings } from "./mock.js";

export async function seedDemo(m: SessionManager): Promise<void> {
  const saved = mockSettings.delayMs;
  mockSettings.delayMs = 0;
  try {
    await seed(m);
  } finally {
    mockSettings.delayMs = saved;
  }
}

async function seed(m: SessionManager): Promise<void> {
  const api = m.createProject("payments-api", "C:\\dev\\payments-api", { budgetUSD: 50 });
  const site = m.createProject("marketing-site", "C:\\dev\\marketing-site", { maxTier: 2, budgetUSD: 10 });
  m.setProjectRepo(api.id, "demo-user/payments-api"); // Today view: sample cw/ branches to merge

  // 1. Security work: goes to Opus and stays there (floor), even for a trivial follow-up.
  const sec = m.createSession(api.id, { title: "Rotate JWT signing keys" });
  await m.send(sec.id, "Plan how to rotate the JWT signing secret without logging users out");
  await m.send(sec.id, "ok, now rename the env var to JWT_SIGNING_KEY_V2");

  // 2. Simple work: starts on Haiku.
  const simple = m.createSession(site.id, { title: "Copy tweaks" });
  await m.send(simple.id, "rename the 'Get started' button to 'Start free trial'");
  await m.send(simple.id, "thanks!");

  // 3. Ordinary work that escalates on pushback, then drops back down later.
  const dbg = m.createSession(api.id, { title: "Webhook retries" });
  await m.send(dbg.id, "add retry with backoff to the webhook sender");
  await m.send(dbg.id, "still failing with the same error on the second retry");
  await m.send(dbg.id, "looks fixed, write a short summary of the change for the PR");

  // 4. A pinned session.
  const pinned = m.createSession(site.id, { title: "Landing page redesign", pin: 3 });
  await m.send(pinned.id, "propose a new information architecture for the landing page");
}
