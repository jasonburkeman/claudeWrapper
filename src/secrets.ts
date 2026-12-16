// Local secrets file shared by the repo connectors (GitHub, GitLab). One JSON file, separate from
// state.json, written with owner-only permissions (0600; on Windows the file inherits the
// user-profile ACL, which is already per-user). null path: kept in memory only (tests, demo).

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface Secrets {
  github?: { token: string; login: string; savedAt: string };
  gitlab?: { token: string; login: string; savedAt: string; baseUrl: string };
}

export function defaultSecretsPath(): string {
  return join(homedir(), ".claudewrapper", "secrets.json");
}

export class SecretStore {
  private memory: Secrets = {};
  constructor(readonly path: string | null) {}

  read(): Secrets {
    if (!this.path) return this.memory;
    try { return JSON.parse(readFileSync(this.path, "utf8")) as Secrets; } catch { return {}; }
  }

  /** Read, change, write back. Each connector only touches its own key. */
  update(fn: (s: Secrets) => void): void {
    const s = this.read();
    fn(s);
    if (!this.path) { this.memory = s; return; }
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
    renameSync(tmp, this.path);
    try { chmodSync(this.path, 0o600); } catch { /* Windows: per-user profile ACL applies */ }
  }
}
