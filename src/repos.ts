// What the repo connectors (GitHub, GitLab) have in common: a masked status, a token you can add and
// remove, a list of repos, and a clone into a new local folder. Read-only on the remote side.

export type ProviderId = "github" | "gitlab";

export interface RemoteRepo {
  provider: ProviderId;
  /** GitHub: owner/name. GitLab: the full path, which can have subgroups (group/sub/name). */
  fullName: string;
  name: string;
  owner: string;
  private: boolean;
  description: string | null;
  defaultBranch: string;
  updatedAt: string;
  /** https clone URL, without credentials. */
  cloneUrl: string;
  /** The repo's page in a browser. */
  webUrl: string;
}

export interface ConnectorStatus {
  id: ProviderId;
  connected: boolean;
  login: string | null;
  /** First 4 and last 4 characters only; the token itself never leaves the server. */
  tokenHint: string | null;
  savedAt: string | null;
  /** GitLab: the server (https://gitlab.com or a self-managed one). */
  baseUrl?: string | null;
}

export interface RepoProvider {
  readonly id: ProviderId;
  status(): ConnectorStatus;
  disconnect(): ConnectorStatus;
  repos(): Promise<RemoteRepo[]>;
  clone(repo: string, parentDir: string, folderName?: string): Promise<{ path: string; fullName: string }>;
}
